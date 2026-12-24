package logres

import (
	"bufio"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
)

// FlagSyncResult is the platform's response to POST /api/applications/{app}/flags/sync.
type FlagSyncResult struct {
	ApplicationCode string   `json:"applicationCode"`
	Created         uint32   `json:"created"`
	Updated         uint32   `json:"updated"`
	Orphaned        uint32   `json:"orphaned"`
	SyncedKeys      []string `json:"syncedKeys"`
	Revision        string   `json:"revision"`
}

type syncFlagsBody struct {
	Flags []syncFlagItem `json:"flags"`
}

type syncFlagItem struct {
	Key            string   `json:"key"`
	ValueType      string   `json:"valueType"`
	AllowedValues  []string `json:"allowedValues,omitempty"`
	DefaultValue   any      `json:"defaultValue"`
	Description    string   `json:"description,omitempty"`
	Lifecycle      string   `json:"lifecycle,omitempty"`
	Governance     string   `json:"governance,omitempty"`
	ExposeToClient bool     `json:"exposeToClient,omitempty"`
	ReviewAfter    string   `json:"reviewAfter,omitempty"`
}

func buildSyncFlagsBody(defs []flags.Definition) syncFlagsBody {
	items := make([]syncFlagItem, 0, len(defs))
	for _, d := range defs {
		items = append(items, syncFlagItem{
			Key:            d.Key,
			ValueType:      string(d.ValueType),
			AllowedValues:  d.AllowedValues,
			DefaultValue:   d.DefaultAny(),
			Description:    d.Description,
			Lifecycle:      string(d.Lifecycle),
			Governance:     string(d.Governance),
			ExposeToClient: d.ExposeToClient,
			ReviewAfter:    d.ReviewAfter,
		})
	}
	return syncFlagsBody{Flags: items}
}

// SyncFeatureFlags sends the application's code-declared feature flags to
// POST /api/applications/{app}/flags/sync. Metadata is updated without overwriting runtime
// overrides or kill switches.
func (c *PlatformClient) SyncFeatureFlags(ctx context.Context, defs []flags.Definition) (FlagSyncResult, error) {
	h, err := c.admin()
	if err != nil {
		return FlagSyncResult{}, err
	}
	raw, err := h.call(ctx, "POST", c.appPath()+"/flags/sync", nil, buildSyncFlagsBody(defs))
	if err != nil {
		return FlagSyncResult{}, err
	}
	var out FlagSyncResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return FlagSyncResult{}, &PlatformError{msg: "the platform's answer to the feature-flag sync could not be read", cause: err}
	}
	return out, nil
}

// syncFlags sends the declared feature flags to POST /api/applications/{app}/flags/sync as
// CategoryFlags. A dry run reports the keys it would send and makes no request.
func (p *Platform) syncFlags(ctx context.Context, mode SyncMode) CategoryResult {
	defs := p.flags.Definitions()
	if len(defs) == 0 {
		return CategoryResult{Category: CategoryFlags, Outcome: OutcomeSkipped}
	}
	keys := make([]string, len(defs))
	for i, d := range defs {
		keys[i] = d.Key
	}
	res := CategoryResult{Category: CategoryFlags, Sent: len(keys), Codes: keys}
	if mode == SyncDryRun {
		res.Outcome = OutcomeWouldSync
		return res
	}
	out, err := p.client.SyncFeatureFlags(ctx, defs)
	if err != nil {
		res.Outcome, res.Message = OutcomeFailed, err.Error()
		return res
	}
	res.Outcome = OutcomeSynced
	res.Created = int(out.Created)
	res.Updated = int(out.Updated)
	if len(out.SyncedKeys) > 0 {
		res.Codes = out.SyncedKeys
	}
	if out.Orphaned > 0 {
		res.Message = fmt.Sprintf("%d orphaned", out.Orphaned)
	}
	return res
}

// PlatformFlags returns a [flags.DriverFactory] backed by the FlowCatalyst platform
// (flags contract section 5):
//
//   - Snapshots are loaded with conditional GET (If-None-Match / 304) from
//     GET /api/applications/{app}/flags/snapshot.
//   - Live invalidations stream over SSE from GET /api/applications/{app}/flags/watch with
//     automatic reconnect and fallback polling handled by [flags.Flags].
//   - Management writes (used by flagsadmin) proxy to the platform and forward X-On-Behalf-Of
//     from [fw.Context] so delegated client-admin changes are audited under the human caller.
//
// Building the driver fails with [ErrDisabled] when the flowcatalyst module is disabled.
func PlatformFlags(client *PlatformClient) flags.DriverFactory {
	return func(_ context.Context, b *fw.Boot, defs []flags.Definition) (flags.DriverResult, error) {
		if client == nil || !client.Enabled() {
			return flags.DriverResult{}, ErrDisabled
		}
		drv := newPlatformFlagsDriver(client, defs, b.Clock())
		return flags.DriverResult{
			Source:  drv,
			Manager: drv,
			Name:    "platform",
		}, nil
	}
}

type platformFlagsDriver struct {
	client *PlatformClient
	defs   []flags.Definition
	byKey  map[string]flags.Definition
	clock  fw.Clock

	mu         sync.RWMutex
	lastRev    string
	lastSnap   flags.Snapshot
	lastLoaded time.Time
}

func newPlatformFlagsDriver(client *PlatformClient, defs []flags.Definition, clock fw.Clock) *platformFlagsDriver {
	if clock == nil {
		clock = fw.SystemClock()
	}
	copied := make([]flags.Definition, len(defs))
	byKey := make(map[string]flags.Definition, len(defs))
	for i, d := range defs {
		d.AllowedValues = slices.Clone(d.AllowedValues)
		copied[i] = d
		byKey[d.Key] = d
	}
	return &platformFlagsDriver{
		client: client,
		defs:   copied,
		byKey:  byKey,
		clock:  clock,
	}
}

// Load implements [flags.SnapshotSource].
func (d *platformFlagsDriver) Load(ctx context.Context, sinceRevision string) (flags.Snapshot, bool, error) {
	h, err := d.client.admin()
	if err != nil {
		return flags.Snapshot{}, false, err
	}
	ifNoneMatch := ""
	if sinceRevision != "" {
		ifNoneMatch = `"` + strings.Trim(sinceRevision, `"`) + `"`
	}
	status, etag, raw, err := h.getConditional(ctx, d.client.appPath()+"/flags/snapshot", ifNoneMatch)
	if err != nil {
		return flags.Snapshot{}, false, err
	}
	if status == http.StatusNotModified {
		return flags.Snapshot{}, false, nil
	}
	var wire platformSnapshotWire
	if err := json.Unmarshal(raw, &wire); err != nil {
		return flags.Snapshot{}, false, &PlatformError{msg: "the platform's feature-flag snapshot could not be read", cause: err}
	}
	rev := wire.Revision
	if rev == "" && etag != "" {
		rev = strings.Trim(strings.TrimPrefix(etag, "W/"), `"`)
	}
	snap := wire.toSnapshot(rev)

	// Learn clientIdentifier -> clientId aliases for canonical cache consistency.
	for _, st := range snap.Flags {
		for clientID, ov := range st.ClientOverrides {
			if ov.ClientIdentifier != "" {
				d.client.aliases.learn(ov.ClientIdentifier, clientID)
			}
		}
	}

	d.mu.Lock()
	d.lastRev = snap.Revision
	d.lastSnap = snap
	d.lastLoaded = d.clock.Now()
	d.mu.Unlock()
	return snap, true, nil
}

// Watch implements [flags.SnapshotSource], consuming the platform's SSE revision stream.
func (d *platformFlagsDriver) Watch(ctx context.Context, onChange func()) error {
	h, err := d.client.admin()
	if err != nil {
		return err
	}
	resp, err := h.openStream(ctx, d.client.appPath()+"/flags/watch")
	if err != nil {
		return err
	}
	if resp == nil {
		return &PlatformError{msg: "the platform returned no stream response"}
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 4096), 256*1024)

	var eventName string
	var dataLines []string
	dispatch := func() {
		if len(dataLines) == 0 {
			eventName = ""
			return
		}
		payload := strings.Join(dataLines, "\n")
		ev := eventName
		eventName = ""
		dataLines = dataLines[:0]
		if ev != "" && ev != "rev" {
			return
		}
		var msg struct {
			Revision string `json:"revision"`
		}
		if json.Unmarshal([]byte(payload), &msg) != nil {
			onChange()
			return
		}
		d.mu.RLock()
		cur := d.lastRev
		d.mu.RUnlock()
		if msg.Revision == "" || msg.Revision != cur {
			onChange()
		}
	}

	for scanner.Scan() {
		line := strings.TrimSuffix(scanner.Text(), "\r")
		if line == "" {
			dispatch()
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if after, ok := strings.CutPrefix(line, "event:"); ok {
			eventName = strings.TrimSpace(after)
		} else if after, ok := strings.CutPrefix(line, "data:"); ok {
			dataLines = append(dataLines, strings.TrimSpace(after))
		}
	}
	if err := scanner.Err(); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	if ctx.Err() != nil {
		return nil
	}
	return io.EOF
}

// SyncDefinitions implements [flags.Manager].
func (d *platformFlagsDriver) SyncDefinitions(ctx context.Context, defs []flags.Definition) error {
	_, err := d.client.SyncFeatureFlags(ctx, defs)
	return mapFlagPlatformError(err)
}

// ListFlags implements [flags.Manager] using the latest platform snapshot combined with declared
// definitions, requiring only the application service account's read permission.
func (d *platformFlagsDriver) ListFlags(ctx context.Context) ([]flags.ManagedFlag, error) {
	snap, updatedAt, err := d.freshSnapshot(ctx)
	if err != nil {
		return nil, mapFlagPlatformError(err)
	}
	byKey := make(map[string]flags.FlagState, len(snap.Flags))
	for _, st := range snap.Flags {
		byKey[st.Key] = st
	}
	out := make([]flags.ManagedFlag, 0, max(len(d.defs), len(snap.Flags)))
	seen := make(map[string]bool, len(d.defs))
	for _, def := range d.defs {
		seen[def.Key] = true
		st, ok := byKey[def.Key]
		if !ok {
			st = flags.FlagState{Key: def.Key, ValueType: def.ValueType}
		}
		out = append(out, flags.ManagedFlag{
			Definition: def,
			InCode:     true,
			State:      st,
			UpdatedAt:  updatedAt,
		})
	}
	for _, st := range snap.Flags {
		if seen[st.Key] {
			continue
		}
		out = append(out, flags.ManagedFlag{
			Definition: flags.Definition{
				Key:        st.Key,
				ValueType:  st.ValueType,
				Lifecycle:  flags.LifecycleRelease,
				Governance: flags.GovernanceOperatorsOnly,
			},
			InCode:    false,
			State:     st,
			UpdatedAt: updatedAt,
		})
	}
	return out, nil
}

// GetFlag implements [flags.Manager].
func (d *platformFlagsDriver) GetFlag(ctx context.Context, key string) (flags.ManagedFlag, error) {
	list, err := d.ListFlags(ctx)
	if err != nil {
		return flags.ManagedFlag{}, err
	}
	for _, mf := range list {
		if mf.Definition.Key == key {
			return mf, nil
		}
	}
	return flags.ManagedFlag{}, flags.ErrNotFound
}

// UpdateFlag implements [flags.Manager] by calling PATCH /api/applications/{app}/flags/{key}.
func (d *platformFlagsDriver) UpdateFlag(ctx context.Context, cx fw.Context, key string, in flags.UpdateFlagInput) (flags.ManagedFlag, error) {
	h, err := d.client.admin()
	if err != nil {
		return flags.ManagedFlag{}, err
	}
	body := make(map[string]any)
	if in.Killed != nil {
		body["killed"] = *in.Killed
	}
	if in.ClearDefault {
		body["clearDefaultOverride"] = true
	} else if in.SetDefault {
		// Explicit map entry ensures boolean false is never dropped by omitempty.
		body["defaultOverride"] = in.DefaultValue
	}
	if in.SetRules {
		rules := in.Rules
		if rules == nil {
			rules = []flags.Rule{}
		}
		body["rules"] = rules
	}
	path := d.client.appPath() + "/flags/" + pathSegment(key)
	if _, err := h.callHeaders(ctx, "PATCH", path, nil, onBehalfHeader(cx), body); err != nil {
		return flags.ManagedFlag{}, mapFlagPlatformError(err)
	}
	return d.reloadOne(ctx, key)
}

// SetClientOverride implements [flags.Manager] by calling
// PUT /api/applications/{app}/flags/{key}/clients/{clientId} with X-On-Behalf-Of. The platform makes
// the check of AsClient itself, for every change that carries that header, and writes the audit row.
func (d *platformFlagsDriver) SetClientOverride(ctx context.Context, cx fw.Context, key string, clientID string, in flags.ClientOverrideInput) (flags.ManagedFlag, error) {
	h, err := d.client.admin()
	if err != nil {
		return flags.ManagedFlag{}, err
	}
	body := make(map[string]any)
	if in.ClearValue {
		body["clearValue"] = true
	} else if in.SetValue {
		// Explicit map entry ensures boolean false is never dropped by omitempty.
		body["value"] = in.Value
	}
	if in.SetSubRules {
		subRules := in.SubRules
		if subRules == nil {
			subRules = []flags.Rule{}
		}
		body["subRules"] = subRules
	}
	if in.Locked != nil {
		body["locked"] = *in.Locked
	}
	path := d.client.appPath() + "/flags/" + pathSegment(key) + "/clients/" + pathSegment(clientID)
	if _, err := h.callHeaders(ctx, "PUT", path, nil, onBehalfHeader(cx), body); err != nil {
		return flags.ManagedFlag{}, mapFlagPlatformError(err)
	}
	return d.reloadOne(ctx, key)
}

// DeleteClientOverride implements [flags.Manager] by calling
// DELETE /api/applications/{app}/flags/{key}/clients/{clientId} with X-On-Behalf-Of.
func (d *platformFlagsDriver) DeleteClientOverride(ctx context.Context, cx fw.Context, key string, clientID string, _ flags.DeleteOverrideInput) (flags.ManagedFlag, error) {
	h, err := d.client.admin()
	if err != nil {
		return flags.ManagedFlag{}, err
	}
	path := d.client.appPath() + "/flags/" + pathSegment(key) + "/clients/" + pathSegment(clientID)
	if _, err := h.callHeaders(ctx, "DELETE", path, nil, onBehalfHeader(cx), nil); err != nil {
		return flags.ManagedFlag{}, mapFlagPlatformError(err)
	}
	return d.reloadOne(ctx, key)
}

// DeleteOrphan implements [flags.Manager] by calling DELETE /api/applications/{app}/flags/{key}.
func (d *platformFlagsDriver) DeleteOrphan(ctx context.Context, cx fw.Context, key string) error {
	h, err := d.client.admin()
	if err != nil {
		return err
	}
	path := d.client.appPath() + "/flags/" + pathSegment(key)
	if _, err := h.callHeaders(ctx, "DELETE", path, nil, onBehalfHeader(cx), nil); err != nil {
		return mapFlagPlatformError(err)
	}
	_, _, _ = d.Load(ctx, "")
	return nil
}

func (d *platformFlagsDriver) freshSnapshot(ctx context.Context) (flags.Snapshot, time.Time, error) {
	d.mu.RLock()
	curRev := d.lastRev
	d.mu.RUnlock()

	if _, _, err := d.Load(ctx, curRev); err != nil {
		return flags.Snapshot{}, time.Time{}, err
	}
	d.mu.RLock()
	snap := d.lastSnap
	ts := d.lastLoaded
	d.mu.RUnlock()
	return snap, ts, nil
}

func (d *platformFlagsDriver) reloadOne(ctx context.Context, key string) (flags.ManagedFlag, error) {
	if _, _, err := d.Load(ctx, ""); err != nil {
		return flags.ManagedFlag{}, mapFlagPlatformError(err)
	}
	return d.GetFlag(ctx, key)
}

func onBehalfHeader(cx fw.Context) map[string]string {
	p, ok := cx.Principal()
	if !ok || p.IsZero() {
		return nil
	}
	return map[string]string{"X-On-Behalf-Of": p.String()}
}

func mapFlagPlatformError(err error) error {
	if err == nil {
		return nil
	}
	pe, ok := errors.AsType[*PlatformError](err)
	if !ok {
		return err
	}
	code := strings.ToUpper(pe.Code())
	switch code {
	case "FLAG_LOCKED", "LOCKED":
		return fmt.Errorf("%w: %s", flags.ErrLocked, errMsg(pe))
	case "FLAG_OPERATORS_ONLY", "FLAG_LOCK_OPERATORS_ONLY", "OPERATORS_ONLY":
		return fmt.Errorf("%w: %s", flags.ErrOperatorsOnly, errMsg(pe))
	}
	switch pe.Kind() {
	case KindNotFound:
		return fmt.Errorf("%w: %s", flags.ErrNotFound, errMsg(pe))
	case KindForbidden:
		return fmt.Errorf("%w: %s", flags.ErrOperatorsOnly, errMsg(pe))
	case KindRejected:
		if pe.Status() == http.StatusConflict {
			return fmt.Errorf("%w: %s", flags.ErrConflict, errMsg(pe))
		}
		return fmt.Errorf("%w: %s", flags.ErrValidation, errMsg(pe))
	case KindOther:
	}
	return err
}

func errMsg(pe *PlatformError) string {
	if pe.ServerMessage() != "" {
		return pe.ServerMessage()
	}
	return pe.Error()
}

type platformSnapshotWire struct {
	Application string             `json:"application"`
	Revision    string             `json:"revision"`
	Flags       []platformFlagWire `json:"flags"`
}

type platformFlagWire struct {
	Key             string                                `json:"key"`
	ValueType       flags.ValueType                       `json:"valueType"`
	Killed          bool                                  `json:"killed"`
	DefaultValue    any                                   `json:"defaultValue"`
	Salt            string                                `json:"salt"`
	Rules           []flags.Rule                          `json:"rules"`
	ClientOverrides map[string]platformClientOverrideWire `json:"clientOverrides"`
}

type platformClientOverrideWire struct {
	ClientIdentifier string       `json:"clientIdentifier"`
	Locked           bool         `json:"locked"`
	Value            any          `json:"value"`
	SubRules         []flags.Rule `json:"subRules"`
}

func (w platformSnapshotWire) toSnapshot(rev string) flags.Snapshot {
	states := make([]flags.FlagState, 0, len(w.Flags))
	for _, f := range w.Flags {
		var overrides map[string]flags.ClientOverride
		if len(f.ClientOverrides) > 0 {
			overrides = make(map[string]flags.ClientOverride, len(f.ClientOverrides))
			for cid, ov := range f.ClientOverrides {
				overrides[cid] = flags.ClientOverride{
					ClientIdentifier: ov.ClientIdentifier,
					Locked:           ov.Locked,
					Value:            ov.Value,
					SubRules:         ov.SubRules,
				}
			}
		}
		states = append(states, flags.FlagState{
			Key:             f.Key,
			ValueType:       f.ValueType,
			Killed:          f.Killed,
			DefaultValue:    f.DefaultValue,
			Salt:            f.Salt,
			Rules:           f.Rules,
			ClientOverrides: overrides,
		})
	}
	return flags.Snapshot{
		Revision: rev,
		Flags:    states,
	}
}

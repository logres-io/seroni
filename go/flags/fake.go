package flags

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"

	"seroni.logres.io/go/fw"
)

// Fake is the in-memory driver implementing both SnapshotSource and Manager for unit tests and
// local stubs. All methods are safe for concurrent use.
type Fake struct {
	mu       sync.RWMutex
	clock    fw.Clock
	rev      int64
	flags    map[string]*ManagedFlag
	watchers map[int]func()
	nextW    int
}

var (
	_ SnapshotSource = (*Fake)(nil)
	_ Manager        = (*Fake)(nil)
)

// NewFake returns an empty in-memory flag store. If clock is nil, fw.SystemClock is used.
func NewFake(clock fw.Clock) *Fake {
	if clock == nil {
		clock = fw.SystemClock()
	}
	return &Fake{
		clock:    clock,
		rev:      1,
		flags:    map[string]*ManagedFlag{},
		watchers: map[int]func(){},
	}
}

// NewFakeFlags builds a ready-to-use Flags evaluator backed by a new Fake for tests.
func NewFakeFlags(defs ...Definition) (*Flags, *Fake) {
	fake := NewFake(fw.SystemClock())
	if len(defs) > 0 {
		if err := fake.SyncDefinitions(context.Background(), defs); err != nil { //nolint:forbidigo // test helper
			panic(err)
		}
	}
	f, err := New(defs, fake, WithManager(fake), WithDriverName("memory"))
	if err != nil {
		panic(err)
	}
	_ = f.Refresh(context.Background()) //nolint:forbidigo // test helper
	return f, fake
}

// Load implements SnapshotSource.
func (f *Fake) Load(_ context.Context, sinceRevision string) (Snapshot, bool, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	revStr := strconv.FormatInt(f.rev, 10)
	if sinceRevision != "" && sinceRevision == revStr {
		return Snapshot{}, false, nil
	}
	keys := make([]string, 0, len(f.flags))
	for k := range f.flags {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	states := make([]FlagState, 0, len(keys))
	for _, k := range keys {
		if mf := f.flags[k]; mf != nil {
			states = append(states, cloneState(mf.State))
		}
	}
	return Snapshot{Revision: revStr, Flags: states}, true, nil
}

// Watch implements SnapshotSource by receiving in-process notifications whenever the Fake mutates.
func (f *Fake) Watch(ctx context.Context, onChange func()) error {
	f.mu.Lock()
	id := f.nextW
	f.nextW++
	f.watchers[id] = onChange
	f.mu.Unlock()

	<-ctx.Done()

	f.mu.Lock()
	delete(f.watchers, id)
	f.mu.Unlock()
	return nil
}

func (f *Fake) notifyLocked() {
	f.rev++
	ws := make([]func(), 0, len(f.watchers))
	for _, w := range f.watchers {
		ws = append(ws, w)
	}
	go func() {
		for _, w := range ws {
			w()
		}
	}()
}

// SyncDefinitions implements Manager.
func (f *Fake) SyncDefinitions(_ context.Context, defs []Definition) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.clock.Now()
	seen := make(map[string]bool, len(defs))
	for _, d := range defs {
		if err := d.Validate(); err != nil {
			return fmt.Errorf("%w: %w", ErrValidation, err)
		}
		seen[d.Key] = true
		existing, ok := f.flags[d.Key]
		if !ok {
			f.flags[d.Key] = &ManagedFlag{
				Definition: d,
				InCode:     true,
				State: FlagState{
					Key:             d.Key,
					ValueType:       d.ValueType,
					Salt:            d.Key,
					ClientOverrides: map[string]ClientOverride{},
				},
				Version:   1,
				UpdatedAt: now,
			}
			continue
		}
		existing.Definition = d
		existing.InCode = true
		existing.State.ValueType = d.ValueType
		existing.UpdatedAt = now
	}
	for k, mf := range f.flags {
		if !seen[k] {
			mf.InCode = false
		}
	}
	f.notifyLocked()
	return nil
}

// ListFlags implements Manager.
func (f *Fake) ListFlags(_ context.Context) ([]ManagedFlag, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	keys := make([]string, 0, len(f.flags))
	for k := range f.flags {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	out := make([]ManagedFlag, 0, len(keys))
	for _, k := range keys {
		if mf := f.flags[k]; mf != nil {
			out = append(out, cloneManaged(*mf))
		}
	}
	return out, nil
}

// GetFlag implements Manager.
func (f *Fake) GetFlag(_ context.Context, key string) (ManagedFlag, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	mf, ok := f.flags[key]
	if !ok {
		return ManagedFlag{}, ErrNotFound
	}
	return cloneManaged(*mf), nil
}

// UpdateFlag implements Manager.
func (f *Fake) UpdateFlag(_ context.Context, _ fw.Context, key string, in UpdateFlagInput) (ManagedFlag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mf, ok := f.flags[key]
	if !ok {
		return ManagedFlag{}, ErrNotFound
	}
	if in.SetDefault && !mf.Definition.ValidateValue(in.DefaultValue) {
		return ManagedFlag{}, fmt.Errorf("%w: invalid default value for %q", ErrValidation, key)
	}
	if in.SetRules {
		for _, r := range in.Rules {
			if err := r.Validate(mf.Definition); err != nil {
				return ManagedFlag{}, fmt.Errorf("%w: %w", ErrValidation, err)
			}
		}
	}
	if in.Killed != nil {
		mf.State.Killed = *in.Killed
	}
	if in.ClearDefault {
		mf.State.DefaultValue = nil
	} else if in.SetDefault {
		mf.State.DefaultValue = in.DefaultValue
	}
	if in.SetRules {
		mf.State.Rules = cloneRules(in.Rules)
	}
	mf.Version++
	mf.UpdatedAt = f.clock.Now()
	f.notifyLocked()
	return cloneManaged(*mf), nil
}

// SetClientOverride implements Manager.
func (f *Fake) SetClientOverride(_ context.Context, _ fw.Context, key, clientID string, in ClientOverrideInput) (ManagedFlag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mf, ok := f.flags[key]
	if !ok {
		return ManagedFlag{}, ErrNotFound
	}
	if strings.TrimSpace(clientID) == "" {
		return ManagedFlag{}, fmt.Errorf("%w: client id is required", ErrValidation)
	}
	if in.SetValue && !mf.Definition.ValidateValue(in.Value) {
		return ManagedFlag{}, fmt.Errorf("%w: invalid override value for %q", ErrValidation, key)
	}
	if in.SetSubRules {
		for _, r := range in.SubRules {
			if err := r.Validate(mf.Definition); err != nil {
				return ManagedFlag{}, fmt.Errorf("%w: %w", ErrValidation, err)
			}
		}
	}
	if mf.State.ClientOverrides == nil {
		mf.State.ClientOverrides = map[string]ClientOverride{}
	}
	ov := mf.State.ClientOverrides[clientID]
	if in.AsClient {
		if err := ClientMayChange(mf.Definition, ov); err != nil {
			return ManagedFlag{}, err
		}
	}
	if in.ClientIdentifier != "" {
		ov.ClientIdentifier = in.ClientIdentifier
	}
	if in.ClearValue {
		ov.Value = nil
	} else if in.SetValue {
		ov.Value = in.Value
	}
	if in.SetSubRules {
		ov.SubRules = cloneRules(in.SubRules)
	}
	if in.Locked != nil {
		ov.Locked = *in.Locked
	}
	mf.State.ClientOverrides[clientID] = ov
	mf.Version++
	mf.UpdatedAt = f.clock.Now()
	f.notifyLocked()
	return cloneManaged(*mf), nil
}

// DeleteClientOverride implements Manager.
func (f *Fake) DeleteClientOverride(_ context.Context, _ fw.Context, key, clientID string, in DeleteOverrideInput) (ManagedFlag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mf, ok := f.flags[key]
	if !ok {
		return ManagedFlag{}, ErrNotFound
	}
	if in.AsClient {
		if err := ClientMayChange(mf.Definition, mf.State.ClientOverrides[clientID]); err != nil {
			return ManagedFlag{}, err
		}
	}
	delete(mf.State.ClientOverrides, clientID)
	mf.Version++
	mf.UpdatedAt = f.clock.Now()
	f.notifyLocked()
	return cloneManaged(*mf), nil
}

// DeleteOrphan implements Manager.
func (f *Fake) DeleteOrphan(_ context.Context, _ fw.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	mf, ok := f.flags[key]
	if !ok {
		return ErrNotFound
	}
	if mf.InCode {
		return fmt.Errorf("%w: cannot delete flag %q still declared in code", ErrValidation, key)
	}
	delete(f.flags, key)
	f.notifyLocked()
	return nil
}

// SetBool sets the global default of a bool flag in tests (creating an entry if absent).
func (f *Fake) SetBool(flag BoolFlag, value bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mf := f.ensureLocked(flag.Definition())
	mf.State.DefaultValue = value
	mf.State.Killed = false
	mf.Version++
	mf.UpdatedAt = f.clock.Now()
	f.notifyLocked()
}

// SetBoolForClient sets a client override for a bool flag in tests.
func (f *Fake) SetBoolForClient(flag BoolFlag, client fw.ClientID, value bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mf := f.ensureLocked(flag.Definition())
	ov := mf.State.ClientOverrides[client.String()]
	ov.Value = value
	mf.State.ClientOverrides[client.String()] = ov
	mf.Version++
	mf.UpdatedAt = f.clock.Now()
	f.notifyLocked()
}

// SetEnum sets the global default of an enum flag in tests.
func (f *Fake) SetEnum(def Definition, value string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mf := f.ensureLocked(def)
	mf.State.DefaultValue = value
	mf.State.Killed = false
	mf.Version++
	mf.UpdatedAt = f.clock.Now()
	f.notifyLocked()
}

// SetEnumForClient sets a client override for an enum flag in tests.
func (f *Fake) SetEnumForClient(def Definition, client fw.ClientID, value string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mf := f.ensureLocked(def)
	ov := mf.State.ClientOverrides[client.String()]
	ov.Value = value
	mf.State.ClientOverrides[client.String()] = ov
	mf.Version++
	mf.UpdatedAt = f.clock.Now()
	f.notifyLocked()
}

// Kill toggles the global master kill switch on key in tests.
func (f *Fake) Kill(key string, killed bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if mf, ok := f.flags[key]; ok {
		mf.State.Killed = killed
		mf.Version++
		mf.UpdatedAt = f.clock.Now()
		f.notifyLocked()
	}
}

func (f *Fake) ensureLocked(def Definition) *ManagedFlag {
	if mf, ok := f.flags[def.Key]; ok {
		if mf.State.ClientOverrides == nil {
			mf.State.ClientOverrides = map[string]ClientOverride{}
		}
		return mf
	}
	mf := &ManagedFlag{
		Definition: def,
		InCode:     true,
		State: FlagState{
			Key:             def.Key,
			ValueType:       def.ValueType,
			Salt:            def.Key,
			ClientOverrides: map[string]ClientOverride{},
		},
		Version:   1,
		UpdatedAt: f.clock.Now(),
	}
	f.flags[def.Key] = mf
	return mf
}

func cloneManaged(m ManagedFlag) ManagedFlag {
	m.Definition.AllowedValues = slices.Clone(m.Definition.AllowedValues)
	m.State = cloneState(m.State)
	return m
}

func cloneState(s FlagState) FlagState {
	s.Rules = cloneRules(s.Rules)
	if s.ClientOverrides != nil {
		cp := make(map[string]ClientOverride, len(s.ClientOverrides))
		for k, ov := range s.ClientOverrides {
			ov.SubRules = cloneRules(ov.SubRules)
			cp[k] = ov
		}
		s.ClientOverrides = cp
	}
	return s
}

func cloneRules(rules []Rule) []Rule {
	if len(rules) == 0 {
		return nil
	}
	out := make([]Rule, len(rules))
	for i, r := range rules {
		rCopy := r
		if len(r.Clauses) > 0 {
			rCopy.Clauses = make([]Clause, len(r.Clauses))
			for j, c := range r.Clauses {
				c.Values = slices.Clone(c.Values)
				rCopy.Clauses[j] = c
			}
		}
		if r.Rollout != nil {
			ro := *r.Rollout
			rCopy.Rollout = &ro
		}
		out[i] = rCopy
	}
	return out
}

// Package flagsadmin is the headless admin section for feature flags (flags contract section 7):
// section id "flags", path /admin/flags, direct in-process Go methods for server-rendered pages,
// and typed OpenAPI operations under /api/admin/flags with two-tier governance:
//   - {app}:admin:flags:view          (client admins see CLIENT_MANAGED flags & own client override; operators see all)
//   - {app}:admin:flags:manage-client (client admins may edit unlocked CLIENT_MANAGED overrides for own client)
//   - {app}:admin:flags:manage        (operators-only ANCHOR: kill switch, global default, global rules, locks, any client, simulator)
package flagsadmin

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/openapi"
	"seroni.logres.io/go/httpfw/validate"
)

// SectionID is the id of the section; its path is /admin/flags.
const SectionID = "flags"

// View returns {app}:admin:flags:view.
func View(application fw.ApplicationCode) string {
	return application.String() + ":admin:flags:view"
}

// ManageClient returns {app}:admin:flags:manage-client (delegable to clientManaged roles).
func ManageClient(application fw.ApplicationCode) string {
	return application.String() + ":admin:flags:manage-client"
}

// Manage returns {app}:admin:flags:manage (operators-only ANCHOR permission).
func Manage(application fw.ApplicationCode) string {
	return application.String() + ":admin:flags:manage"
}

// ---- wire types ----

// FlagValue is a constrained flag value on the wire: strictly a JSON boolean or string (enum
// variant), matching the bool-and-enum-only contract and emitted as OpenAPI oneOf [boolean, string].
type FlagValue struct {
	raw any
}

// BoolValue constructs a boolean FlagValue.
func BoolValue(v bool) FlagValue { return FlagValue{raw: v} }

// EnumValue constructs a string/enum FlagValue.
func EnumValue(v string) FlagValue { return FlagValue{raw: v} }

// Any returns the underlying bool or string value (or nil when unset).
func (v FlagValue) Any() any { return v.raw }

// IsZero reports whether v is unset.
func (v FlagValue) IsZero() bool { return v.raw == nil }

// JSONSchema implements openapi.SchemaProvider.
func (FlagValue) JSONSchema() openapi.Schema {
	return openapi.OneOf(openapi.TypeOf[bool](), openapi.TypeOf[string]())
}

// MarshalJSON encodes the bool or string value directly.
func (v FlagValue) MarshalJSON() ([]byte, error) {
	if v.raw == nil {
		return []byte("null"), nil
	}
	return json.Marshal(v.raw)
}

// UnmarshalJSON accepts only JSON boolean or string values.
func (v *FlagValue) UnmarshalJSON(data []byte) error {
	var raw any
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	switch x := raw.(type) {
	case nil:
		v.raw = nil
		return nil
	case bool:
		v.raw = x
		return nil
	case string:
		v.raw = x
		return nil
	default:
		return fmt.Errorf("flag value must be a boolean or string, got %T", raw)
	}
}

func flagValuePtr(raw any) *FlagValue {
	if raw == nil {
		return nil
	}
	v := FlagValue{raw: raw}
	return &v
}

// ClauseWire is one targeting clause on the wire.
type ClauseWire struct {
	Attribute string   `json:"attribute"`
	Op        string   `json:"op"`
	Values    []string `json:"values"`
}

// RolloutWire is a rule's deterministic percentage rollout on the wire.
type RolloutWire struct {
	Percent  int32  `json:"percent"`
	BucketBy string `json:"bucketBy,omitzero"`
}

// RuleWire is one ordered targeting rule on the wire.
type RuleWire struct {
	ID      string       `json:"id"`
	Clauses []ClauseWire `json:"clauses"`
	Rollout *RolloutWire `json:"rollout,omitzero"`
	Value   FlagValue    `json:"value"`
}

// ClientOverrideWire is one client's override on the wire.
type ClientOverrideWire struct {
	ClientID         string     `json:"clientId"`
	ClientIdentifier string     `json:"clientIdentifier,omitzero"`
	Locked           bool       `json:"locked"`
	Value            *FlagValue `json:"value,omitzero"`
	SubRules         []RuleWire `json:"subRules,omitzero"`
}

// FlagItem is one feature flag returned by list and get endpoints.
type FlagItem struct {
	Key             string               `json:"key"`
	ValueType       string               `json:"valueType"`
	AllowedValues   []string             `json:"allowedValues,omitzero"`
	CodeDefault     FlagValue            `json:"codeDefault"`
	Description     string               `json:"description,omitzero"`
	Lifecycle       string               `json:"lifecycle"`
	Governance      string               `json:"governance"`
	ExposeToClient  bool                 `json:"exposeToClient"`
	ReviewAfter     string               `json:"reviewAfter,omitzero"`
	InCode          bool                 `json:"inCode"`
	Killed          bool                 `json:"killed"`
	DefaultOverride *FlagValue           `json:"defaultOverride,omitzero"`
	Rules           []RuleWire           `json:"rules,omitzero"`
	ClientOverrides []ClientOverrideWire `json:"clientOverrides"`
	Version         int64                `json:"version"`
	UpdatedAt       time.Time            `json:"updatedAt"`
}

// FlagList wraps all visible flags (not paged; an application has tens of flags).
type FlagList struct {
	Items []FlagItem `json:"items"`
}

// UpdateFlagBody updates operator-controlled properties of a flag.
type UpdateFlagBody struct {
	Killed          *bool      `json:"killed,omitzero"`
	DefaultOverride *FlagValue `json:"defaultOverride,omitzero"`
	SetDefault      bool       `json:"setDefault,omitzero"`
	ClearDefault    bool       `json:"clearDefault,omitzero"`
	Rules           []RuleWire `json:"rules,omitzero"`
	SetRules        bool       `json:"setRules,omitzero"`
}

// ClientOverrideBody creates or updates one client's override on a flag.
type ClientOverrideBody struct {
	Value       *FlagValue `json:"value,omitzero"`
	SetValue    bool       `json:"setValue,omitzero"`
	ClearValue  bool       `json:"clearValue,omitzero"`
	SubRules    []RuleWire `json:"subRules,omitzero"`
	SetSubRules bool       `json:"setSubRules,omitzero"`
	Locked      *bool      `json:"locked,omitzero"`
}

// SimulateBody runs an in-memory evaluation simulation for a flag.
type SimulateBody struct {
	Client        string            `json:"client"`
	Principal     string            `json:"principal,omitzero"`
	PrincipalKind string            `json:"principalKind,omitzero"`
	Tier          string            `json:"tier,omitzero"`
	Roles         []string          `json:"roles,omitzero"`
	Attrs         map[string]string `json:"attrs,omitzero"`
}

// SimulateResult is the explainable output of simulating a flag evaluation.
type SimulateResult struct {
	Key    string    `json:"key"`
	Value  FlagValue `json:"value"`
	Reason string    `json:"reason"`
	RuleID string    `json:"ruleId,omitzero"`
}

// Option configures [Declare].
type Option func(*options)

type options struct {
	operatorsOnly bool
}

// OperatorsOnly marks the entire flags section operators-only (required when the application's
// admin area is declared with admin.OperatorsOnly()).
func OperatorsOnly() Option { return func(o *options) { o.operatorsOnly = true } }

var (
	keyPath    = httpfw.Path[string]("key")
	clientPath = httpfw.Path[string]("clientId")

	updateRules   = validate.None[UpdateFlagBody]()
	overrideRules = validate.None[ClientOverrideBody]()
	simulateRules = validate.Of(
		validate.FieldOf(func(b *SimulateBody) *string { return &b.Client }, validate.NotBlank(), validate.MaxLength(100)),
	)
)

// Admin is the declared feature-flags admin section; call [Admin.Build] once [flags.Build] runs.
type Admin struct {
	app            fw.ApplicationCode
	operatorsOnly  bool
	managePerm     fw.Permission
	listOp         httpfw.Operation[httpfw.NoBody, FlagList]
	getOp          httpfw.Operation[httpfw.NoBody, FlagItem]
	updateOp       httpfw.Operation[UpdateFlagBody, FlagItem]
	setOverrideOp  httpfw.Operation[ClientOverrideBody, FlagItem]
	delOverrideOp  httpfw.Operation[httpfw.NoBody, FlagItem]
	simulateOp     httpfw.Operation[SimulateBody, SimulateResult]
	deleteOrphanOp httpfw.Operation[httpfw.NoBody, httpfw.NoBody]
}

// Service exposes direct in-process Go methods for server-rendered admin pages (templ / Datastar)
// enforcing the exact same authorization and governance rules as the HTTP operations.
type Service struct {
	flags      *flags.Flags
	managePerm fw.Permission
}

func permission(text string) fw.Permission {
	p, err := fw.ParsePermission(text)
	if err != nil {
		panic("flagsadmin: " + err.Error())
	}
	return p
}

// Declare registers the flags admin section and declares its typed operations.
func Declare(adm *admin.Declared, opts ...Option) *Admin {
	var o options
	for _, opt := range opts {
		opt(&o)
	}
	if adm.OperatorsOnly() {
		o.operatorsOnly = true
	}
	app := adm.Application()
	web := adm.Web()
	httpfw.NameType[ClauseWire](web, "AdminFlagClause")
	httpfw.NameType[RolloutWire](web, "AdminFlagRollout")
	httpfw.NameType[RuleWire](web, "AdminFlagRule")
	httpfw.NameType[ClientOverrideWire](web, "AdminFlagClientOverride")
	httpfw.NameType[FlagItem](web, "AdminFlag")
	httpfw.NameType[FlagList](web, "AdminFlagList")
	httpfw.NameType[UpdateFlagBody](web, "AdminFlagUpdateBody")
	httpfw.NameType[ClientOverrideBody](web, "AdminFlagClientOverrideBody")
	httpfw.NameType[SimulateBody](web, "AdminFlagSimulateBody")
	httpfw.NameType[SimulateResult](web, "AdminFlagSimulateResult")

	view := permission(View(app))
	manageClient := permission(ManageClient(app))
	manage := permission(Manage(app))

	a := &Admin{app: app, operatorsOnly: o.operatorsOnly, managePerm: manage}

	listB := httpfw.Get[FlagList]("/api/admin/flags").
		ID("listAdminFlags").Summary("List feature flags visible to the caller").Tag("admin").
		Permission(view)
	getB := httpfw.Get[FlagItem]("/api/admin/flags/{key}").
		ID("getAdminFlag").Summary("Read one feature flag and its visible client overrides").Tag("admin").
		Path(keyPath).Permission(view).
		Error(http.StatusNotFound, "FLAG_NOT_FOUND", "no feature flag has this key")
	setOvB := httpfw.Put[ClientOverrideBody, FlagItem]("/api/admin/flags/{key}/clients/{clientId}", overrideRules).
		ID("setAdminFlagClientOverride").Summary("Set or update a client override on a feature flag").Tag("admin").
		Path(keyPath, clientPath).Permission(manageClient).
		Error(http.StatusNotFound, "FLAG_NOT_FOUND", "no feature flag has this key").
		Error(http.StatusForbidden, "FLAG_OPERATORS_ONLY", "only platform operators may change this flag or lock").
		Error(http.StatusForbidden, "FLAG_LOCKED", "this client override is locked by an operator").
		Error(http.StatusForbidden, "CLIENT_FORBIDDEN", "caller may not edit another client's override")
	delOvB := httpfw.Delete[FlagItem]("/api/admin/flags/{key}/clients/{clientId}").
		ID("deleteAdminFlagClientOverride").Summary("Remove a client override on a feature flag").Tag("admin").
		Path(keyPath, clientPath).Permission(manageClient).
		Error(http.StatusNotFound, "FLAG_NOT_FOUND", "no feature flag has this key").
		Error(http.StatusForbidden, "FLAG_OPERATORS_ONLY", "only platform operators may change this flag").
		Error(http.StatusForbidden, "FLAG_LOCKED", "this client override is locked by an operator").
		Error(http.StatusForbidden, "CLIENT_FORBIDDEN", "caller may not edit another client's override")

	if o.operatorsOnly {
		listB = listB.OperatorsOnly()
		getB = getB.OperatorsOnly()
		setOvB = setOvB.Permission(manage).OperatorsOnly()
		delOvB = delOvB.Permission(manage).OperatorsOnly()
	}

	a.listOp = listB.Build()
	a.getOp = getB.Build()
	a.updateOp = httpfw.Patch[UpdateFlagBody, FlagItem]("/api/admin/flags/{key}", updateRules).
		ID("updateAdminFlag").Summary("Update master kill switch, global default, or targeting rules").Tag("admin").
		Path(keyPath).Permission(manage).OperatorsOnly().
		Error(http.StatusNotFound, "FLAG_NOT_FOUND", "no feature flag has this key").Build()
	a.setOverrideOp = setOvB.Build()
	a.delOverrideOp = delOvB.Build()
	a.simulateOp = httpfw.Post[SimulateBody, SimulateResult]("/api/admin/flags/{key}/simulate", simulateRules).
		ID("simulateAdminFlag").Summary("Simulate evaluating a feature flag for a sample context").Tag("admin").
		Path(keyPath).Permission(manage).OperatorsOnly().
		Error(http.StatusNotFound, "FLAG_NOT_FOUND", "no feature flag has this key").Build()
	a.deleteOrphanOp = httpfw.Delete[httpfw.NoBody]("/api/admin/flags/{key}").
		ID("deleteAdminOrphanFlag").Summary("Delete an orphaned flag no longer declared in code").Tag("admin").
		Path(keyPath).Permission(manage).OperatorsOnly().
		Error(http.StatusNotFound, "FLAG_NOT_FOUND", "no feature flag has this key").Build()

	sec := admin.NewSection(SectionID, "Feature flags", "/admin/flags", View(app)).
		WithIcon("i-lucide-flag").
		WithDescription("Runtime feature flags, kill switches and per-client overrides.").
		Serving(a.listOp, a.getOp, a.updateOp, a.setOverrideOp, a.delOverrideOp, a.simulateOp, a.deleteOrphanOp)
	if o.operatorsOnly {
		sec = sec.OperatorsOnly()
	}
	adm.Section(sec)
	return a
}

// Build binds the HTTP operations onto routes and returns the direct Go Service for SSR pages.
func (a *Admin) Build(routes *httpfw.Routes, f *flags.Flags) *Service {
	svc := &Service{flags: f, managePerm: a.managePerm}

	routes.Bind(httpfw.Handle(a.listOp, func(ctx context.Context, cx fw.Context, _ httpfw.In[httpfw.NoBody]) (FlagList, error) {
		items, err := svc.List(ctx, cx)
		if err != nil {
			return FlagList{}, err
		}
		return FlagList{Items: items}, nil
	}))
	routes.Bind(httpfw.Handle(a.getOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (FlagItem, error) {
		return svc.Get(ctx, cx, keyPath.Value(in.Params))
	}))
	routes.Bind(httpfw.Handle(a.updateOp, func(ctx context.Context, cx fw.Context, in httpfw.In[UpdateFlagBody]) (FlagItem, error) {
		return svc.Update(ctx, cx, keyPath.Value(in.Params), in.Body)
	}))
	routes.Bind(httpfw.Handle(a.setOverrideOp, func(ctx context.Context, cx fw.Context, in httpfw.In[ClientOverrideBody]) (FlagItem, error) {
		return svc.SetClientOverride(ctx, cx, keyPath.Value(in.Params), clientPath.Value(in.Params), in.Body)
	}))
	routes.Bind(httpfw.Handle(a.delOverrideOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (FlagItem, error) {
		return svc.DeleteClientOverride(ctx, cx, keyPath.Value(in.Params), clientPath.Value(in.Params))
	}))
	routes.Bind(httpfw.Handle(a.simulateOp, func(_ context.Context, cx fw.Context, in httpfw.In[SimulateBody]) (SimulateResult, error) {
		return svc.Simulate(cx, keyPath.Value(in.Params), in.Body)
	}))
	routes.Bind(httpfw.Handle(a.deleteOrphanOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		return httpfw.NoBody{}, svc.DeleteOrphan(ctx, cx, keyPath.Value(in.Params))
	}))
	return svc
}

func (s *Service) isOperatorManager(cx fw.Context) bool {
	return cx.IsPlatformOperator() && cx.HasPermission(s.managePerm)
}

func (s *Service) manager() (flags.Manager, error) {
	m, ok := s.flags.Manager()
	if !ok {
		return nil, httpfw.NewError(http.StatusNotImplemented, "FLAGS_READ_ONLY", "configured flags driver does not support writes")
	}
	return m, nil
}

// List returns all flags visible to cx (operators see all; client users see CLIENT_MANAGED flags
// and only their own client's override).
func (s *Service) List(ctx context.Context, cx fw.Context) ([]FlagItem, error) {
	m, ok := s.flags.Manager()
	isOp := cx.IsPlatformOperator()
	if !ok {
		defs := s.flags.Definitions()
		out := make([]FlagItem, 0, len(defs))
		for _, d := range defs {
			if !isOp && d.Governance != flags.GovernanceClientManaged {
				continue
			}
			out = append(out, projectFlag(flags.ManagedFlag{Definition: d, InCode: true, State: flags.FlagState{Key: d.Key, ValueType: d.ValueType}}, cx, isOp))
		}
		return out, nil
	}
	all, err := m.ListFlags(ctx)
	if err != nil {
		return nil, mapErr(err)
	}
	out := make([]FlagItem, 0, len(all))
	for _, mf := range all {
		if !isOp && mf.Definition.Governance != flags.GovernanceClientManaged {
			continue
		}
		out = append(out, projectFlag(mf, cx, isOp))
	}
	return out, nil
}

// Get returns one visible flag by key.
func (s *Service) Get(ctx context.Context, cx fw.Context, key string) (FlagItem, error) {
	m, err := s.manager()
	if err != nil {
		return FlagItem{}, err
	}
	mf, err := m.GetFlag(ctx, key)
	if err != nil {
		return FlagItem{}, mapErr(err)
	}
	isOp := cx.IsPlatformOperator()
	if !isOp && mf.Definition.Governance != flags.GovernanceClientManaged {
		return FlagItem{}, httpfw.NewError(http.StatusNotFound, "FLAG_NOT_FOUND", "no feature flag is named '"+key+"'")
	}
	return projectFlag(mf, cx, isOp), nil
}

// Update applies operator-level updates (kill switch, global default, global rules).
func (s *Service) Update(ctx context.Context, cx fw.Context, key string, body UpdateFlagBody) (FlagItem, error) {
	if !s.isOperatorManager(cx) {
		return FlagItem{}, httpfw.NewError(http.StatusForbidden, "FLAG_OPERATORS_ONLY", "only platform operators may modify global flag settings")
	}
	m, err := s.manager()
	if err != nil {
		return FlagItem{}, err
	}
	rules, err := rulesFromWire(body.Rules)
	if err != nil {
		return FlagItem{}, httpfw.NewError(http.StatusBadRequest, "VALIDATION", err.Error())
	}
	var defVal any
	if body.DefaultOverride != nil {
		defVal = body.DefaultOverride.Any()
	}
	updated, err := m.UpdateFlag(ctx, cx, key, flags.UpdateFlagInput{
		Killed:       body.Killed,
		DefaultValue: defVal,
		SetDefault:   body.SetDefault,
		ClearDefault: body.ClearDefault,
		Rules:        rules,
		SetRules:     body.SetRules,
	})
	if err != nil {
		return FlagItem{}, mapErr(err)
	}
	s.flags.LogChange(ctx, cx, "UpdateFeatureFlag", key, "")
	_ = s.flags.Refresh(ctx)
	return projectFlag(updated, cx, true), nil
}

// SetClientOverride creates or updates a client override, enforcing governance, client confinement,
// and operator locks.
func (s *Service) SetClientOverride(ctx context.Context, cx fw.Context, key, clientID string, body ClientOverrideBody) (FlagItem, error) {
	m, err := s.manager()
	if err != nil {
		return FlagItem{}, err
	}
	mf, err := m.GetFlag(ctx, key)
	if err != nil {
		return FlagItem{}, mapErr(err)
	}
	isOp := s.isOperatorManager(cx)
	if !isOp {
		if mf.Definition.Governance != flags.GovernanceClientManaged {
			return FlagItem{}, httpfw.NewError(http.StatusForbidden, "FLAG_OPERATORS_ONLY", "flag '"+key+"' is operators-only")
		}
		if body.Locked != nil {
			return FlagItem{}, httpfw.NewError(http.StatusForbidden, "FLAG_OPERATORS_ONLY", "only platform operators may lock or unlock a client override")
		}
		if err := checkClientConfinement(cx, clientID); err != nil {
			return FlagItem{}, err
		}
		if ov, exists := findClientOverride(mf.State.ClientOverrides, clientID); exists && ov.Locked {
			return FlagItem{}, httpfw.NewError(http.StatusForbidden, "FLAG_LOCKED", "client override for '"+key+"' is locked by an operator")
		}
	}
	subRules, err := rulesFromWire(body.SubRules)
	if err != nil {
		return FlagItem{}, httpfw.NewError(http.StatusBadRequest, "VALIDATION", err.Error())
	}
	var ovVal any
	if body.Value != nil {
		ovVal = body.Value.Any()
	}
	updated, err := m.SetClientOverride(ctx, cx, key, clientID, flags.ClientOverrideInput{
		Value:       ovVal,
		SetValue:    body.SetValue,
		ClearValue:  body.ClearValue,
		SubRules:    subRules,
		SetSubRules: body.SetSubRules,
		Locked:      body.Locked,
		AsClient:    !isOp,
	})
	if err != nil {
		return FlagItem{}, mapErr(err)
	}
	s.flags.LogChange(ctx, cx, "SetFeatureFlagClientOverride", key, clientID)
	_ = s.flags.Refresh(ctx)
	return projectFlag(updated, cx, isOp), nil
}

// DeleteClientOverride removes a client override, enforcing governance, client confinement, and locks.
func (s *Service) DeleteClientOverride(ctx context.Context, cx fw.Context, key, clientID string) (FlagItem, error) {
	m, err := s.manager()
	if err != nil {
		return FlagItem{}, err
	}
	mf, err := m.GetFlag(ctx, key)
	if err != nil {
		return FlagItem{}, mapErr(err)
	}
	isOp := s.isOperatorManager(cx)
	if !isOp {
		if mf.Definition.Governance != flags.GovernanceClientManaged {
			return FlagItem{}, httpfw.NewError(http.StatusForbidden, "FLAG_OPERATORS_ONLY", "flag '"+key+"' is operators-only")
		}
		if err := checkClientConfinement(cx, clientID); err != nil {
			return FlagItem{}, err
		}
		if ov, exists := findClientOverride(mf.State.ClientOverrides, clientID); exists && ov.Locked {
			return FlagItem{}, httpfw.NewError(http.StatusForbidden, "FLAG_LOCKED", "client override for '"+key+"' is locked by an operator")
		}
	}
	updated, err := m.DeleteClientOverride(ctx, cx, key, clientID, flags.DeleteOverrideInput{AsClient: !isOp})
	if err != nil {
		return FlagItem{}, mapErr(err)
	}
	s.flags.LogChange(ctx, cx, "DeleteFeatureFlagClientOverride", key, clientID)
	_ = s.flags.Refresh(ctx)
	return projectFlag(updated, cx, isOp), nil
}

// Simulate runs an in-memory evaluation of key against body (operators-only).
func (s *Service) Simulate(cx fw.Context, key string, body SimulateBody) (SimulateResult, error) {
	if !s.isOperatorManager(cx) {
		return SimulateResult{}, httpfw.NewError(http.StatusForbidden, "FLAG_OPERATORS_ONLY", "only platform operators may simulate evaluations")
	}
	res, ok := s.flags.Simulate(key, flags.EvalContext{
		Client:        body.Client,
		Principal:     body.Principal,
		PrincipalKind: body.PrincipalKind,
		Tier:          body.Tier,
		Roles:         body.Roles,
		Attrs:         body.Attrs,
	})
	if !ok {
		return SimulateResult{}, httpfw.NewError(http.StatusNotFound, "FLAG_NOT_FOUND", "no declared feature flag is named '"+key+"'")
	}
	return SimulateResult{
		Key:    key,
		Value:  FlagValue{raw: res.Value},
		Reason: string(res.Reason),
		RuleID: res.RuleID,
	}, nil
}

// DeleteOrphan deletes an orphaned flag (operators-only).
func (s *Service) DeleteOrphan(ctx context.Context, cx fw.Context, key string) error {
	if !s.isOperatorManager(cx) {
		return httpfw.NewError(http.StatusForbidden, "FLAG_OPERATORS_ONLY", "only platform operators may delete orphaned flags")
	}
	m, err := s.manager()
	if err != nil {
		return err
	}
	if err := m.DeleteOrphan(ctx, cx, key); err != nil {
		return mapErr(err)
	}
	s.flags.LogChange(ctx, cx, "DeleteFeatureFlag", key, "")
	_ = s.flags.Refresh(ctx)
	return nil
}

func checkClientConfinement(cx fw.Context, targetClient string) error {
	callerClient := cx.Client()
	if callerClient == fw.PlatformClient || callerClient.String() != targetClient {
		return httpfw.NewError(http.StatusForbidden, "CLIENT_FORBIDDEN", "caller may only manage overrides for their own client")
	}
	return nil
}

func findClientOverride(overrides map[string]flags.ClientOverride, target string) (flags.ClientOverride, bool) {
	if ov, ok := overrides[target]; ok {
		return ov, true
	}
	for _, ov := range overrides {
		if ov.ClientIdentifier != "" && ov.ClientIdentifier == target {
			return ov, true
		}
	}
	return flags.ClientOverride{}, false
}

func projectFlag(mf flags.ManagedFlag, cx fw.Context, isOp bool) FlagItem {
	item := FlagItem{
		Key:             mf.Definition.Key,
		ValueType:       string(mf.Definition.ValueType),
		AllowedValues:   slices.Clone(mf.Definition.AllowedValues),
		CodeDefault:     FlagValue{raw: mf.Definition.DefaultAny()},
		Description:     mf.Definition.Description,
		Lifecycle:       string(mf.Definition.Lifecycle),
		Governance:      string(mf.Definition.Governance),
		ExposeToClient:  mf.Definition.ExposeToClient,
		ReviewAfter:     mf.Definition.ReviewAfter,
		InCode:          mf.InCode,
		Killed:          mf.State.Killed,
		DefaultOverride: flagValuePtr(mf.State.DefaultValue),
		ClientOverrides: []ClientOverrideWire{},
		Version:         mf.Version,
		UpdatedAt:       mf.UpdatedAt,
	}
	if isOp {
		item.Rules = rulesToWire(mf.State.Rules)
	}
	keys := make([]string, 0, len(mf.State.ClientOverrides))
	for cid := range mf.State.ClientOverrides {
		keys = append(keys, cid)
	}
	slices.Sort(keys)
	callerClient := cx.Client().String()
	for _, cid := range keys {
		ov := mf.State.ClientOverrides[cid]
		if !isOp && cid != callerClient && ov.ClientIdentifier != callerClient {
			continue
		}
		item.ClientOverrides = append(item.ClientOverrides, ClientOverrideWire{
			ClientID:         cid,
			ClientIdentifier: ov.ClientIdentifier,
			Locked:           ov.Locked,
			Value:            flagValuePtr(ov.Value),
			SubRules:         rulesToWire(ov.SubRules),
		})
	}
	return item
}

func rulesToWire(rules []flags.Rule) []RuleWire {
	if len(rules) == 0 {
		return nil
	}
	out := make([]RuleWire, len(rules))
	for i, r := range rules {
		clauses := make([]ClauseWire, len(r.Clauses))
		for j, c := range r.Clauses {
			clauses[j] = ClauseWire{Attribute: c.Attribute, Op: string(c.Op), Values: slices.Clone(c.Values)}
		}
		var ro *RolloutWire
		if r.Rollout != nil {
			ro = &RolloutWire{Percent: int32(r.Rollout.Percent), BucketBy: r.Rollout.BucketBy}
		}
		out[i] = RuleWire{ID: r.ID, Clauses: clauses, Rollout: ro, Value: FlagValue{raw: r.Value}}
	}
	return out
}

func rulesFromWire(rules []RuleWire) ([]flags.Rule, error) {
	if len(rules) == 0 {
		return nil, nil
	}
	out := make([]flags.Rule, len(rules))
	for i, r := range rules {
		clauses := make([]flags.Clause, len(r.Clauses))
		for j, c := range r.Clauses {
			op, ok := flags.ParseOp(c.Op)
			if !ok {
				return nil, errors.New("unknown clause operator: " + c.Op)
			}
			clauses[j] = flags.Clause{Attribute: c.Attribute, Op: op, Values: slices.Clone(c.Values)}
		}
		var ro *flags.Rollout
		if r.Rollout != nil {
			ro = &flags.Rollout{Percent: int(r.Rollout.Percent), BucketBy: r.Rollout.BucketBy}
		}
		out[i] = flags.Rule{ID: strings.TrimSpace(r.ID), Clauses: clauses, Rollout: ro, Value: r.Value.Any()}
	}
	return out, nil
}

func mapErr(err error) error {
	switch {
	case errors.Is(err, flags.ErrNotFound):
		return httpfw.NewError(http.StatusNotFound, "FLAG_NOT_FOUND", err.Error())
	case errors.Is(err, flags.ErrLocked):
		return httpfw.NewError(http.StatusForbidden, "FLAG_LOCKED", err.Error())
	case errors.Is(err, flags.ErrOperatorsOnly):
		return httpfw.NewError(http.StatusForbidden, "FLAG_OPERATORS_ONLY", err.Error())
	case errors.Is(err, flags.ErrValidation):
		return httpfw.NewError(http.StatusBadRequest, "VALIDATION", err.Error())
	case errors.Is(err, flags.ErrConflict):
		return httpfw.NewError(http.StatusConflict, "CONFLICT", err.Error())
	case errors.Is(err, flags.ErrReadOnly):
		return httpfw.NewError(http.StatusNotImplemented, "FLAGS_READ_ONLY", err.Error())
	default:
		return err
	}
}

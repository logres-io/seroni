package flags

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"seroni.logres.io/go/fw"
)

// EvalReason explains which step of the deterministic evaluation order produced a result.
type EvalReason string

// Evaluation reasons.
const (
	ReasonCodeDefault    EvalReason = "CODE_DEFAULT"
	ReasonKilled         EvalReason = "KILLED"
	ReasonClientRule     EvalReason = "CLIENT_RULE"
	ReasonClientOverride EvalReason = "CLIENT_OVERRIDE"
	ReasonGlobalRule     EvalReason = "GLOBAL_RULE"
	ReasonGlobalDefault  EvalReason = "GLOBAL_DEFAULT"
	ReasonFallbackError  EvalReason = "FALLBACK_ERROR"
)

// Op is one of the 7 supported clause operators.
type Op string

// Supported targeting operators.
const (
	OpEq        Op = "eq"
	OpNeq       Op = "neq"
	OpIn        Op = "in"
	OpNotIn     Op = "not_in"
	OpPrefix    Op = "prefix"
	OpSemverGte Op = "semver_gte"
	OpSemverLt  Op = "semver_lt"
)

// ParseOp parses a clause operator strictly.
func ParseOp(raw string) (Op, bool) {
	switch Op(raw) {
	case OpEq:
		return OpEq, true
	case OpNeq:
		return OpNeq, true
	case OpIn:
		return OpIn, true
	case OpNotIn:
		return OpNotIn, true
	case OpPrefix:
		return OpPrefix, true
	case OpSemverGte:
		return OpSemverGte, true
	case OpSemverLt:
		return OpSemverLt, true
	}
	return "", false
}

// EvalContext is the explicit input to flag evaluation, derived from fw.Context plus optional
// roles and domain/device attributes.
type EvalContext struct {
	Client        string            `json:"client"`
	Principal     string            `json:"principal,omitzero"`
	PrincipalKind string            `json:"principalKind,omitzero"`
	Tier          string            `json:"tier,omitzero"`
	Roles         []string          `json:"roles,omitzero"`
	Attrs         map[string]string `json:"attrs,omitzero"`
}

// FromContext builds an EvalContext from an explicit framework Context.
func FromContext(cx fw.Context) EvalContext {
	ec := EvalContext{Client: cx.Client().String()}
	if p, ok := cx.Principal(); ok {
		ec.Principal = p.String()
	}
	if k, ok := cx.PrincipalKind(); ok {
		ec.PrincipalKind = k.String()
	}
	if tier, ok := cx.Tier(); ok {
		ec.Tier = tier
	}
	return ec
}

// WithRoles returns a copy carrying roles for "role" targeting clauses.
func (c EvalContext) WithRoles(roles ...string) EvalContext {
	c.Roles = slices.Clone(roles)
	return c
}

// WithAttr returns a copy with attr.<key> = value attached.
func (c EvalContext) WithAttr(key, value string) EvalContext {
	next := make(map[string]string, len(c.Attrs)+1)
	maps.Copy(next, c.Attrs)
	next[key] = value
	c.Attrs = next
	return c
}

// WithAttrs returns a copy merging all entries of attrs.
func (c EvalContext) WithAttrs(attrs map[string]string) EvalContext {
	if len(attrs) == 0 {
		return c
	}
	next := make(map[string]string, len(c.Attrs)+len(attrs))
	maps.Copy(next, c.Attrs)
	maps.Copy(next, attrs)
	c.Attrs = next
	return c
}

// Result is the typed output of evaluating a flag, including the reason and matched rule id.
type Result[T any] struct {
	Value  T          `json:"value"`
	Reason EvalReason `json:"reason"`
	RuleID string     `json:"ruleId,omitzero"`
}

// Clause matches one EvalContext attribute with a fixed operator.
type Clause struct {
	Attribute string   `json:"attribute"`
	Op        Op       `json:"op"`
	Values    []string `json:"values"`
}

// Validate checks a clause's attribute, operator, and values.
func (c Clause) Validate() error {
	if !isValidAttribute(c.Attribute) {
		return fmt.Errorf("invalid clause attribute %q", c.Attribute)
	}
	if _, ok := ParseOp(string(c.Op)); !ok {
		return fmt.Errorf("invalid clause operator %q", c.Op)
	}
	if len(c.Values) == 0 {
		return fmt.Errorf("clause on %q requires at least one value", c.Attribute)
	}
	if c.Op == OpSemverGte || c.Op == OpSemverLt {
		if _, ok := parseSemver(c.Values[0]); !ok {
			return fmt.Errorf("clause on %q has invalid semver %q", c.Attribute, c.Values[0])
		}
	}
	return nil
}

func isValidAttribute(attr string) bool {
	switch attr {
	case "client", "principal", "principalKind", "tier", "role":
		return true
	}
	if name, ok := strings.CutPrefix(attr, "attr."); ok {
		return len(name) > 0 && len(name) <= 64
	}
	return false
}

// Rollout enables deterministic percentage bucketing for a rule.
type Rollout struct {
	Percent  int    `json:"percent"`
	BucketBy string `json:"bucketBy,omitzero"` // "client" (default), "principal", or "attr.<key>"
}

// Validate checks rollout bounds and bucketBy attribute.
func (r Rollout) Validate() error {
	if r.Percent < 0 || r.Percent > 100 {
		return fmt.Errorf("rollout percent %d must be 0..100", r.Percent)
	}
	by := r.BucketBy
	if by == "" {
		return nil
	}
	if by == "client" || by == "principal" {
		return nil
	}
	if name, ok := strings.CutPrefix(by, "attr."); ok && len(name) > 0 && len(name) <= 64 {
		return nil
	}
	return fmt.Errorf("invalid rollout bucketBy %q", by)
}

// Rule is one ordered targeting rule (clauses are ANDed; optional rollout percentage).
type Rule struct {
	ID      string   `json:"id"`
	Clauses []Clause `json:"clauses"`
	Rollout *Rollout `json:"rollout,omitzero"`
	Value   any      `json:"value"`
}

// Validate checks a rule against def's value constraints.
func (r Rule) Validate(def Definition) error {
	if strings.TrimSpace(r.ID) == "" {
		return fmt.Errorf("rule id is required")
	}
	for _, c := range r.Clauses {
		if err := c.Validate(); err != nil {
			return fmt.Errorf("rule %q: %w", r.ID, err)
		}
	}
	if r.Rollout != nil {
		if err := r.Rollout.Validate(); err != nil {
			return fmt.Errorf("rule %q: %w", r.ID, err)
		}
	}
	if !def.ValidateValue(r.Value) {
		return fmt.Errorf("rule %q: value %v is invalid for flag %q (%s)", r.ID, r.Value, def.Key, def.ValueType)
	}
	return nil
}

// ClientOverride holds per-client flag settings: an optional value, optional sub-rules, and an
// operator-controlled lock flag.
type ClientOverride struct {
	ClientIdentifier string `json:"clientIdentifier,omitzero"`
	Locked           bool   `json:"locked,omitzero"`
	Value            any    `json:"value,omitzero"`
	SubRules         []Rule `json:"subRules,omitzero"`
}

// FlagState is the runtime ruleset for a single flag inside a Snapshot.
type FlagState struct {
	Key             string                    `json:"key"`
	ValueType       ValueType                 `json:"valueType"`
	Killed          bool                      `json:"killed"`
	DefaultValue    any                       `json:"defaultValue,omitzero"`
	Salt            string                    `json:"salt,omitzero"`
	Rules           []Rule                    `json:"rules,omitzero"`
	ClientOverrides map[string]ClientOverride `json:"clientOverrides,omitzero"`
}

// Snapshot is an immutable, revisioned set of runtime flag states for an application.
type Snapshot struct {
	Application string      `json:"application,omitzero"`
	Revision    string      `json:"revision"`
	Flags       []FlagState `json:"flags"`
}

// indexedFlag pre-indexes client overrides by both map key (canonical client id) and clientIdentifier
// alias so hot-path evaluation is O(1) with zero allocations.
type indexedFlag struct {
	state   FlagState
	clients map[string]*ClientOverride
}

type indexedSnapshot struct {
	revision string
	byKey    map[string]*indexedFlag
}

func indexSnapshot(s Snapshot) *indexedSnapshot {
	idx := &indexedSnapshot{
		revision: s.Revision,
		byKey:    make(map[string]*indexedFlag, len(s.Flags)),
	}
	for i := range s.Flags {
		st := s.Flags[i]
		cm := make(map[string]*ClientOverride, len(st.ClientOverrides)*2)
		for cid, ov := range st.ClientOverrides {
			ovCopy := ov
			cm[cid] = &ovCopy
			if ovCopy.ClientIdentifier != "" && ovCopy.ClientIdentifier != cid {
				if _, exists := cm[ovCopy.ClientIdentifier]; !exists {
					cm[ovCopy.ClientIdentifier] = &ovCopy
				}
			}
		}
		idx.byKey[st.Key] = &indexedFlag{state: st, clients: cm}
	}
	return idx
}

// EvaluateAny runs the deterministic 4-step evaluation algorithm for def against state (may be nil)
// and evalCtx. Invalid or mismatched runtime values never panic: they return def.DefaultAny() with
// ReasonFallbackError.
func EvaluateAny(def Definition, state *FlagState, evalCtx EvalContext) Result[any] {
	if state == nil {
		return Result[any]{Value: def.DefaultAny(), Reason: ReasonCodeDefault}
	}
	var cm map[string]*ClientOverride
	if len(state.ClientOverrides) > 0 {
		cm = make(map[string]*ClientOverride, len(state.ClientOverrides)*2)
		for cid, ov := range state.ClientOverrides {
			ovCopy := ov
			cm[cid] = &ovCopy
			if ovCopy.ClientIdentifier != "" && ovCopy.ClientIdentifier != cid {
				if _, exists := cm[ovCopy.ClientIdentifier]; !exists {
					cm[ovCopy.ClientIdentifier] = &ovCopy
				}
			}
		}
	}
	return evalIndexed(def, &indexedFlag{state: *state, clients: cm}, evalCtx)
}

func evalIndexed(def Definition, f *indexedFlag, evalCtx EvalContext) Result[any] {
	if f == nil {
		return Result[any]{Value: def.DefaultAny(), Reason: ReasonCodeDefault}
	}
	st := &f.state

	// Step 2: master kill switch always wins.
	if st.Killed {
		return Result[any]{Value: def.OffValueAny(), Reason: ReasonKilled}
	}

	// Step 3: per-client override (indexed by canonical id and clientIdentifier alias).
	if evalCtx.Client != "" && len(f.clients) > 0 {
		if ov, ok := f.clients[evalCtx.Client]; ok {
			for i := range ov.SubRules {
				r := &ov.SubRules[i]
				if matchRule(r, st.Salt, def.Key, evalCtx) {
					return checkedResult(def, r.Value, ReasonClientRule, r.ID)
				}
			}
			if ov.Value != nil {
				return checkedResult(def, ov.Value, ReasonClientOverride, "")
			}
		}
	}

	// Step 4: global targeting rules (ordered, first match wins).
	for i := range st.Rules {
		r := &st.Rules[i]
		if matchRule(r, st.Salt, def.Key, evalCtx) {
			return checkedResult(def, r.Value, ReasonGlobalRule, r.ID)
		}
	}

	// Step 5: stored global default, else code default.
	if st.DefaultValue != nil {
		return checkedResult(def, st.DefaultValue, ReasonGlobalDefault, "")
	}
	return Result[any]{Value: def.DefaultAny(), Reason: ReasonCodeDefault}
}

func checkedResult(def Definition, raw any, reason EvalReason, ruleID string) Result[any] {
	if !def.ValidateValue(raw) {
		return Result[any]{Value: def.DefaultAny(), Reason: ReasonFallbackError}
	}
	return Result[any]{Value: raw, Reason: reason, RuleID: ruleID}
}

func matchRule(r *Rule, salt, flagKey string, evalCtx EvalContext) bool {
	for i := range r.Clauses {
		if !matchClause(&r.Clauses[i], evalCtx) {
			return false
		}
	}
	if r.Rollout != nil {
		return matchRollout(r.Rollout, salt, flagKey, evalCtx)
	}
	return true
}

func matchClause(c *Clause, evalCtx EvalContext) bool {
	if len(c.Values) == 0 {
		return false
	}
	if c.Attribute == "role" {
		return matchRoleClause(c.Op, c.Values, evalCtx.Roles)
	}
	val, ok := lookupSingleAttr(c.Attribute, evalCtx)
	if !ok || val == "" {
		return false
	}
	switch c.Op {
	case OpEq, OpIn:
		return slices.Contains(c.Values, val)
	case OpNeq, OpNotIn:
		return !slices.Contains(c.Values, val)
	case OpPrefix:
		for _, p := range c.Values {
			if p != "" && strings.HasPrefix(val, p) {
				return true
			}
		}
		return false
	case OpSemverGte:
		a, okA := parseSemver(val)
		b, okB := parseSemver(c.Values[0])
		return okA && okB && compareSemver(a, b) >= 0
	case OpSemverLt:
		a, okA := parseSemver(val)
		b, okB := parseSemver(c.Values[0])
		return okA && okB && compareSemver(a, b) < 0
	}
	return false
}

func matchRoleClause(op Op, values, roles []string) bool {
	if len(roles) == 0 {
		return false
	}
	switch op {
	case OpEq, OpIn:
		for _, r := range roles {
			if slices.Contains(values, r) {
				return true
			}
		}
		return false
	case OpNeq, OpNotIn:
		for _, r := range roles {
			if slices.Contains(values, r) {
				return false
			}
		}
		return true
	case OpPrefix:
		for _, r := range roles {
			for _, p := range values {
				if p != "" && strings.HasPrefix(r, p) {
					return true
				}
			}
		}
		return false
	case OpSemverGte, OpSemverLt:
		return false
	}
	return false
}

func lookupSingleAttr(attr string, evalCtx EvalContext) (string, bool) {
	switch attr {
	case "client":
		return evalCtx.Client, evalCtx.Client != ""
	case "principal":
		return evalCtx.Principal, evalCtx.Principal != ""
	case "principalKind":
		return evalCtx.PrincipalKind, evalCtx.PrincipalKind != ""
	case "tier":
		return evalCtx.Tier, evalCtx.Tier != ""
	}
	if name, ok := strings.CutPrefix(attr, "attr."); ok {
		v, exists := evalCtx.Attrs[name]
		return v, exists && v != ""
	}
	return "", false
}

// RolloutBucket returns the deterministic bucket 0..99 for (salt, flagKey, bucketVal) using the
// platform's SHA-256 big-endian uint64 % 100 formula.
func RolloutBucket(salt, flagKey, bucketVal string) int {
	sum := sha256.Sum256([]byte(salt + ":" + flagKey + ":" + bucketVal))
	return int(binary.BigEndian.Uint64(sum[:8]) % 100)
}

func matchRollout(r *Rollout, salt, flagKey string, evalCtx EvalContext) bool {
	if r.Percent <= 0 {
		return false
	}
	if r.Percent >= 100 {
		return true
	}
	by := r.BucketBy
	if by == "" {
		by = "client"
	}
	var bucketVal string
	switch by {
	case "client":
		bucketVal = evalCtx.Client
	case "principal":
		bucketVal = evalCtx.Principal
	default:
		if name, ok := strings.CutPrefix(by, "attr."); ok {
			bucketVal = evalCtx.Attrs[name]
		}
	}
	if bucketVal == "" {
		return false
	}
	return RolloutBucket(salt, flagKey, bucketVal) < r.Percent
}

type semver struct {
	major, minor, patch uint64
	pre                 []string
}

func parseSemver(raw string) (semver, bool) {
	s := strings.TrimPrefix(raw, "v")
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	var pre []string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		prePart := s[idx+1:]
		if prePart == "" {
			return semver{}, false
		}
		pre = strings.Split(prePart, ".")
		if slices.Contains(pre, "") {
			return semver{}, false
		}
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return semver{}, false
	}
	maj, ok1 := parseSemverNum(parts[0])
	minV, ok2 := parseSemverNum(parts[1])
	pat, ok3 := parseSemverNum(parts[2])
	if !ok1 || !ok2 || !ok3 {
		return semver{}, false
	}
	return semver{major: maj, minor: minV, patch: pat, pre: pre}, true
}

func parseSemverNum(s string) (uint64, bool) {
	if s == "" || (len(s) > 1 && s[0] == '0') {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.ParseUint(s, 10, 64)
	return v, err == nil
}

func compareSemver(a, b semver) int {
	if a.major != b.major {
		return cmpUint64(a.major, b.major)
	}
	if a.minor != b.minor {
		return cmpUint64(a.minor, b.minor)
	}
	if a.patch != b.patch {
		return cmpUint64(a.patch, b.patch)
	}
	if len(a.pre) == 0 && len(b.pre) == 0 {
		return 0
	}
	if len(a.pre) == 0 {
		return 1 // release > prerelease
	}
	if len(b.pre) == 0 {
		return -1
	}
	n := min(len(a.pre), len(b.pre))
	for i := range n {
		if a.pre[i] == b.pre[i] {
			continue
		}
		an, aIsNum := parseSemverNum(a.pre[i])
		bn, bIsNum := parseSemverNum(b.pre[i])
		switch {
		case aIsNum && bIsNum:
			return cmpUint64(an, bn)
		case aIsNum && !bIsNum:
			return -1
		case !aIsNum && bIsNum:
			return 1
		default:
			return strings.Compare(a.pre[i], b.pre[i])
		}
	}
	return cmpInt(len(a.pre), len(b.pre))
}

func cmpUint64(a, b uint64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func cmpInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

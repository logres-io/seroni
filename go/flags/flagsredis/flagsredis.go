// Package flagsredis is the Redis feature-flag driver (flags contract section 5): stores flag
// records in a Redis hash (<prefix>flags), tracks a monotonic revision counter (<prefix>rev), and
// publishes wake-ups on Pub/Sub channel <prefix>changed for sub-second cross-replica invalidation.
//
// The prefix is the application's own ([PrefixFor]) unless [Prefix] sets another. A write goes
// through only while the revision is the one its records were read at, and is otherwise read and
// made again, so a start-up sync cannot undo what an operator changed at that moment.
package flagsredis

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"

	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/redisfw"
)

// DefaultPrefix is what every application's default prefix starts with; see [PrefixFor].
const DefaultPrefix = "fw:flags:"

// PrefixFor is the default key prefix of an application, "fw:flags:<app>:". Two applications on one
// Redis must not share a prefix: each start would mark the other's flags as gone from the code.
func PrefixFor(app string) string { return DefaultPrefix + app + ":" }

// MaxPrefixLength is the longest prefix accepted.
const MaxPrefixLength = 100

// Option configures [Driver].
type Option func(*options)

type options struct {
	connection string
	prefix     string
	prefixSet  bool
}

// Connection uses a named Redis instance instead of the default one.
func Connection(name string) Option { return func(o *options) { o.connection = name } }

// Prefix sets the Redis key and Pub/Sub channel prefix (default [PrefixFor] the application).
func Prefix(p string) Option { return func(o *options) { o.prefix, o.prefixSet = p, true } }

// Driver returns a flags.DriverFactory backed by Redis on clients.
func Driver(clients *redisfw.Clients, opts ...Option) flags.DriverFactory {
	var o options
	for _, opt := range opts {
		opt(&o)
	}
	return func(ctx context.Context, b *fw.Boot, defs []flags.Definition) (flags.DriverResult, error) {
		o := o
		if !o.prefixSet {
			o.prefix = PrefixFor(b.AppName())
		}
		if strings.TrimSpace(o.prefix) == "" {
			return flags.DriverResult{}, errors.New("flagsredis: prefix must not be blank")
		}
		if n := utf8.RuneCountInString(o.prefix); n > MaxPrefixLength {
			return flags.DriverResult{}, fmt.Errorf("flagsredis: prefix length %d exceeds %d", n, MaxPrefixLength)
		}
		c, ok := clients.Default()
		if o.connection != "" {
			named, err := clients.Get(o.connection)
			if err != nil {
				return flags.DriverResult{}, err
			}
			c, ok = named, true
		}
		if !ok {
			return flags.DriverResult{}, errors.New("flagsredis: no redis instance is configured")
		}
		st := NewStore(c.Redis(), o.prefix, b.Clock())
		if len(defs) > 0 {
			if err := st.SyncDefinitions(ctx, defs); err != nil {
				return flags.DriverResult{}, err
			}
		}
		return flags.DriverResult{Source: st, Manager: st, Name: "redis"}, nil
	}
}

// Store implements flags.SnapshotSource and flags.Manager against standalone Redis or Valkey.
type Store struct {
	client  *redis.Client
	hashKey string
	revKey  string
	channel string
	clock   fw.Clock
}

var (
	_ flags.SnapshotSource = (*Store)(nil)
	_ flags.Manager        = (*Store)(nil)
)

// NewStore creates a Redis-backed feature flag store with the given key prefix, normally
// [PrefixFor] the application. An empty one is [DefaultPrefix], which every application shares.
func NewStore(client *redis.Client, prefix string, clock fw.Clock) *Store {
	if prefix == "" {
		prefix = DefaultPrefix
	}
	if clock == nil {
		clock = fw.SystemClock()
	}
	return &Store{
		client:  client,
		hashKey: prefix + "flags",
		revKey:  prefix + "rev",
		channel: prefix + "changed",
		clock:   clock,
	}
}

type storedRecord struct {
	Key            string                          `json:"key"`
	ValueType      flags.ValueType                 `json:"valueType"`
	AllowedValues  []string                        `json:"allowedValues,omitzero"`
	DefaultBool    bool                            `json:"defaultBool,omitzero"`
	DefaultEnum    string                          `json:"defaultEnum,omitzero"`
	Description    string                          `json:"description,omitzero"`
	Lifecycle      flags.Lifecycle                 `json:"lifecycle"`
	Governance     flags.Governance                `json:"governance"`
	ExposeToClient bool                            `json:"exposeToClient,omitzero"`
	ReviewAfter    string                          `json:"reviewAfter,omitzero"`
	InCode         bool                            `json:"inCode"`
	Killed         bool                            `json:"killed"`
	DefaultValue   any                             `json:"defaultValue,omitzero"`
	Salt           string                          `json:"salt"`
	Rules          []flags.Rule                    `json:"rules,omitzero"`
	Overrides      map[string]flags.ClientOverride `json:"overrides,omitzero"`
	Version        int64                           `json:"version"`
	UpdatedAt      time.Time                       `json:"updatedAt"`
}

func (r storedRecord) toManaged() flags.ManagedFlag {
	overrides := r.Overrides
	if overrides == nil {
		overrides = map[string]flags.ClientOverride{}
	}
	return flags.ManagedFlag{
		Definition: flags.Definition{
			Key:            r.Key,
			ValueType:      r.ValueType,
			AllowedValues:  r.AllowedValues,
			DefaultBool:    r.DefaultBool,
			DefaultEnum:    r.DefaultEnum,
			Description:    r.Description,
			Lifecycle:      r.Lifecycle,
			Governance:     r.Governance,
			ExposeToClient: r.ExposeToClient,
			ReviewAfter:    r.ReviewAfter,
		},
		InCode: r.InCode,
		State: flags.FlagState{
			Key:             r.Key,
			ValueType:       r.ValueType,
			Killed:          r.Killed,
			DefaultValue:    r.DefaultValue,
			Salt:            r.Salt,
			Rules:           r.Rules,
			ClientOverrides: overrides,
		},
		Version:   r.Version,
		UpdatedAt: r.UpdatedAt,
	}
}

func fromManaged(m flags.ManagedFlag) storedRecord {
	return storedRecord{
		Key:            m.Definition.Key,
		ValueType:      m.Definition.ValueType,
		AllowedValues:  m.Definition.AllowedValues,
		DefaultBool:    m.Definition.DefaultBool,
		DefaultEnum:    m.Definition.DefaultEnum,
		Description:    m.Definition.Description,
		Lifecycle:      m.Definition.Lifecycle,
		Governance:     m.Definition.Governance,
		ExposeToClient: m.Definition.ExposeToClient,
		ReviewAfter:    m.Definition.ReviewAfter,
		InCode:         m.InCode,
		Killed:         m.State.Killed,
		DefaultValue:   m.State.DefaultValue,
		Salt:           m.State.Salt,
		Rules:          m.State.Rules,
		Overrides:      m.State.ClientOverrides,
		Version:        m.Version,
		UpdatedAt:      m.UpdatedAt,
	}
}

// Load implements flags.SnapshotSource.
func (s *Store) Load(ctx context.Context, sinceRevision string) (flags.Snapshot, bool, error) {
	rev, err := s.client.Get(ctx, s.revKey).Result()
	if errors.Is(err, redis.Nil) {
		rev = "0"
	} else if err != nil {
		return flags.Snapshot{}, false, fmt.Errorf("flagsredis: read revision: %w", err)
	}
	if sinceRevision != "" && sinceRevision == rev {
		return flags.Snapshot{}, false, nil
	}
	managed, err := s.ListFlags(ctx)
	if err != nil {
		return flags.Snapshot{}, false, err
	}
	states := make([]flags.FlagState, 0, len(managed))
	for _, m := range managed {
		states = append(states, m.State)
	}
	return flags.Snapshot{Revision: rev, Flags: states}, true, nil
}

// Watch implements flags.SnapshotSource using Redis Pub/Sub.
func (s *Store) Watch(ctx context.Context, onChange func()) error {
	ps := s.client.Subscribe(ctx, s.channel)
	defer func() { _ = ps.Close() }()

	if _, err := ps.Receive(ctx); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return fmt.Errorf("flagsredis: subscribe %s: %w", s.channel, err)
	}
	onChange()
	ch := ps.Channel()
	for {
		select {
		case <-ctx.Done():
			return nil
		case _, ok := <-ch:
			if !ok {
				return errors.New("flagsredis: pubsub channel closed")
			}
			onChange()
		}
	}
}

// SyncDefinitions implements flags.Manager without overwriting runtime overrides.
func (s *Store) SyncDefinitions(ctx context.Context, defs []flags.Definition) error {
	for _, d := range defs {
		if err := d.Validate(); err != nil {
			return fmt.Errorf("%w: %w", flags.ErrValidation, err)
		}
	}
	return s.write(ctx, func() (map[string]any, []string, error) {
		updates, err := s.declared(ctx, defs)
		return updates, nil, err
	})
}

// declared is every record that defs change: what the code decides is new, all else is as stored.
func (s *Store) declared(ctx context.Context, defs []flags.Definition) (map[string]any, error) {
	existing, err := s.loadAllMap(ctx)
	if err != nil {
		return nil, err
	}
	now := s.clock.Now().UTC()
	seen := make(map[string]bool, len(defs))
	updates := make(map[string]any, len(defs)+len(existing))

	for _, d := range defs {
		seen[d.Key] = true
		rec, ok := existing[d.Key]
		if !ok {
			rec = storedRecord{
				Key:       d.Key,
				Salt:      d.Key,
				Overrides: map[string]flags.ClientOverride{},
				Version:   1,
			}
		}
		rec.ValueType = d.ValueType
		rec.AllowedValues = d.AllowedValues
		rec.DefaultBool = d.DefaultBool
		rec.DefaultEnum = d.DefaultEnum
		rec.Description = d.Description
		rec.Lifecycle = d.Lifecycle
		rec.Governance = d.Governance
		rec.ExposeToClient = d.ExposeToClient
		rec.ReviewAfter = d.ReviewAfter
		rec.InCode = true
		rec.UpdatedAt = now
		raw, err := json.Marshal(rec)
		if err != nil {
			return nil, err
		}
		updates[d.Key] = string(raw)
	}

	for k, rec := range existing {
		if !seen[k] && rec.InCode {
			rec.InCode = false
			rec.UpdatedAt = now
			raw, err := json.Marshal(rec)
			if err != nil {
				return nil, err
			}
			updates[k] = string(raw)
		}
	}
	return updates, nil
}

// ListFlags implements flags.Manager.
func (s *Store) ListFlags(ctx context.Context) ([]flags.ManagedFlag, error) {
	all, err := s.loadAllMap(ctx)
	if err != nil {
		return nil, err
	}
	keys := make([]string, 0, len(all))
	for k := range all {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	out := make([]flags.ManagedFlag, 0, len(keys))
	for _, k := range keys {
		out = append(out, all[k].toManaged())
	}
	return out, nil
}

// GetFlag implements flags.Manager.
func (s *Store) GetFlag(ctx context.Context, key string) (flags.ManagedFlag, error) {
	raw, err := s.client.HGet(ctx, s.hashKey, key).Bytes()
	if errors.Is(err, redis.Nil) {
		return flags.ManagedFlag{}, flags.ErrNotFound
	}
	if err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsredis: get %q: %w", key, err)
	}
	var rec storedRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return flags.ManagedFlag{}, fmt.Errorf("flagsredis: decode %q: %w", key, err)
	}
	return rec.toManaged(), nil
}

// UpdateFlag implements flags.Manager.
func (s *Store) UpdateFlag(ctx context.Context, _ fw.Context, key string, in flags.UpdateFlagInput) (flags.ManagedFlag, error) {
	return s.change(ctx, key, func(mf *flags.ManagedFlag) error {
		if in.SetDefault && !mf.Definition.ValidateValue(in.DefaultValue) {
			return fmt.Errorf("%w: invalid default value for %q", flags.ErrValidation, key)
		}
		if in.SetRules {
			for _, r := range in.Rules {
				if err := r.Validate(mf.Definition); err != nil {
					return fmt.Errorf("%w: %w", flags.ErrValidation, err)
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
			mf.State.Rules = in.Rules
		}
		return nil
	})
}

// SetClientOverride implements flags.Manager.
func (s *Store) SetClientOverride(ctx context.Context, _ fw.Context, key, clientID string, in flags.ClientOverrideInput) (flags.ManagedFlag, error) {
	if strings.TrimSpace(clientID) == "" {
		return flags.ManagedFlag{}, fmt.Errorf("%w: client id is required", flags.ErrValidation)
	}
	return s.change(ctx, key, func(mf *flags.ManagedFlag) error {
		if in.SetValue && !mf.Definition.ValidateValue(in.Value) {
			return fmt.Errorf("%w: invalid override value for %q", flags.ErrValidation, key)
		}
		if in.SetSubRules {
			for _, r := range in.SubRules {
				if err := r.Validate(mf.Definition); err != nil {
					return fmt.Errorf("%w: %w", flags.ErrValidation, err)
				}
			}
		}
		if mf.State.ClientOverrides == nil {
			mf.State.ClientOverrides = map[string]flags.ClientOverride{}
		}
		ov := mf.State.ClientOverrides[clientID]
		if in.AsClient {
			if err := flags.ClientMayChange(mf.Definition, ov); err != nil {
				return err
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
			ov.SubRules = in.SubRules
		}
		if in.Locked != nil {
			ov.Locked = *in.Locked
		}
		mf.State.ClientOverrides[clientID] = ov
		return nil
	})
}

// DeleteClientOverride implements flags.Manager.
func (s *Store) DeleteClientOverride(ctx context.Context, _ fw.Context, key, clientID string, in flags.DeleteOverrideInput) (flags.ManagedFlag, error) {
	return s.change(ctx, key, func(mf *flags.ManagedFlag) error {
		if in.AsClient {
			if err := flags.ClientMayChange(mf.Definition, mf.State.ClientOverrides[clientID]); err != nil {
				return err
			}
		}
		delete(mf.State.ClientOverrides, clientID)
		return nil
	})
}

// DeleteOrphan implements flags.Manager.
func (s *Store) DeleteOrphan(ctx context.Context, _ fw.Context, key string) error {
	return s.write(ctx, func() (map[string]any, []string, error) {
		mf, err := s.GetFlag(ctx, key)
		if err != nil {
			return nil, nil, err
		}
		if mf.InCode {
			return nil, nil, fmt.Errorf("%w: cannot delete flag %q still declared in code", flags.ErrValidation, key)
		}
		return nil, []string{key}, nil
	})
}

func (s *Store) loadAllMap(ctx context.Context) (map[string]storedRecord, error) {
	rawMap, err := s.client.HGetAll(ctx, s.hashKey).Result()
	if err != nil {
		return nil, fmt.Errorf("flagsredis: hgetall: %w", err)
	}
	out := make(map[string]storedRecord, len(rawMap))
	for k, v := range rawMap {
		var rec storedRecord
		if err := json.Unmarshal([]byte(v), &rec); err != nil {
			return nil, fmt.Errorf("flagsredis: decode %q: %w", k, err)
		}
		out[k] = rec
	}
	return out, nil
}

// change reads one flag, applies edit to it and writes it back as its next version.
func (s *Store) change(ctx context.Context, key string, edit func(*flags.ManagedFlag) error) (flags.ManagedFlag, error) {
	var changed flags.ManagedFlag
	err := s.write(ctx, func() (map[string]any, []string, error) {
		mf, err := s.GetFlag(ctx, key)
		if err != nil {
			return nil, nil, err
		}
		if err := edit(&mf); err != nil {
			return nil, nil, err
		}
		mf.Version++
		mf.UpdatedAt = s.clock.Now().UTC()
		raw, err := json.Marshal(fromManaged(mf))
		if err != nil {
			return nil, nil, err
		}
		changed = mf
		return map[string]any{key: string(raw)}, nil, nil
	})
	if err != nil {
		return flags.ManagedFlag{}, err
	}
	return changed, nil
}

// maxWriteAttempts bounds how often one write is made again because others wrote in between.
const maxWriteAttempts = 25

// commitScript writes only while the revision is still ARGV[1]. ARGV[2] is the number of
// field and value pairs that follow; the rest are fields to delete.
var commitScript = redis.NewScript(`
if (redis.call('GET', KEYS[2]) or '0') ~= ARGV[1] then return 0 end
local last = 2 + 2 * tonumber(ARGV[2])
for i = 3, last, 2 do redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1]) end
for i = last + 1, #ARGV do redis.call('HDEL', KEYS[1], ARGV[i]) end
local rev = redis.call('INCR', KEYS[2])
redis.call('PUBLISH', KEYS[3], tostring(rev))
return rev
`)

// write makes one change of the store. work reads what it needs and returns the records to set and
// the keys to delete; it runs again when another writer raised the revision meanwhile, so it must
// have no effect of its own.
func (s *Store) write(ctx context.Context, work func() (set map[string]any, del []string, err error)) error {
	for attempt := range maxWriteAttempts {
		// The revision first: a write after this line makes the commit refuse.
		rev, err := s.client.Get(ctx, s.revKey).Result()
		if errors.Is(err, redis.Nil) {
			rev = "0"
		} else if err != nil {
			return fmt.Errorf("flagsredis: read revision: %w", err)
		}
		set, del, err := work()
		if err != nil {
			return err
		}
		args := make([]any, 0, 2+2*len(set)+len(del))
		args = append(args, rev, len(set))
		for k, v := range set {
			args = append(args, k, v)
		}
		for _, k := range del {
			args = append(args, k)
		}
		done, err := commitScript.Run(ctx, s.client, []string{s.hashKey, s.revKey, s.channel}, args...).Int64()
		if err != nil {
			return fmt.Errorf("flagsredis: write: %w", err)
		}
		if done != 0 {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(rand.N(time.Duration(attempt+1) * 2 * time.Millisecond)): //nolint:gosec // G404: a random wait, not a secret
		}
	}
	return errors.New("flagsredis: write: others changed the flags the whole time")
}

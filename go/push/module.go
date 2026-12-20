package push

import (
	"context"
	"embed"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/internal/pushrow"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/usecase"
)

// ModuleID is the push module's id and its configuration component.
const ModuleID = "push"

// platformClient is how a stream token and a ticket name the platform client.
var platformClient = fw.PlatformClient.String()

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the files of the tables a push host keeps: fw_push_outbox, fw_push_log
// (partitioned by day on logged_at since V0002) and fw_push_log_head. The module contributes no
// migration set of its own: a service holds no such table (push contract section 18), and the
// platform's push gateway creates them with its own migrations, copying these files.
func Migrations() fs.FS {
	sub, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		panic(err) // embedded above
	}
	return sub
}

// Driver is the value of push.driver.
type Driver string

// The log drivers (push contract section 4).
const (
	DriverPostgres Driver = "postgres"
	DriverRedis    Driver = "redis"
	// DriverPlatform publishes through the platform's push gateway (push contract section 12 and
	// amendment 17.17): the module writes PUSH rows to the application's outbox, serves no routes
	// and runs no relay, hub or retention loop. It is the only driver of a service (push contract
	// section 18) and the default of push.driver.
	DriverPlatform Driver = "platform"
)

// Declared is the push module's declaration, from [Declare]: its settings and its topic rules.
type Declared struct {
	driver          config.Handle[Driver]
	redisInstance   config.Handle[string]
	retention       config.Handle[time.Duration]
	maxDataBytes    config.Handle[int]
	maxTopics       config.Handle[int]
	relayBatch      config.Handle[int]
	relayInterval   config.Handle[time.Duration]
	relayLease      config.Handle[time.Duration]
	streamBuffer    config.Handle[int]
	maxLifetime     config.Handle[time.Duration]
	recent          config.Handle[int]
	maxStreams      config.Handle[int]
	maxPerPrincipal config.Handle[int]
	streamSecret    config.Handle[config.Secret]
	ticketKey       config.Handle[config.Secret]

	rules    []Rule
	problems []string
}

// DeclareOption changes how [DeclareWith] declares the module.
type DeclareOption func(*declareOptions)

type declareOptions struct {
	optionalTicketKey bool
	hostedMigrations  bool // the tests' seam (hostedForTest): contribute the host's migration set
}

// ExternalMigrations is accepted and changes nothing: the module contributes no migration set (a
// service holds no push table, push contract section 18), so there is none to leave out. The
// platform gateway, which keeps fw_push_outbox, fw_push_log and fw_push_log_head, creates them
// with migrations of its own, byte for byte as the files of [Migrations], in their order.
func ExternalMigrations() DeclareOption { return func(*declareOptions) {} }

// OptionalTicketKey makes push.ticket.key optional, for a host that mints no tickets (a
// multi-application gateway, [MultiApplication]). Without a key [Pushes.Ticket] fails and
// GET {base}/push/keys lists no key; a single-application host still needs the key to verify the
// tickets it receives, and Build reports its absence.
func OptionalTicketKey() DeclareOption { return func(o *declareOptions) { o.optionalTicketKey = true } }

func atLeastOne(v int) string {
	if v < 1 {
		return fmt.Sprintf("must be at least 1, was %d", v)
	}
	return ""
}

// DeclareWith is a deprecated alias for [Declare], which now accepts options directly.
func DeclareWith(app *fw.App, opts ...DeclareOption) *Declared { return Declare(app, opts...) }

// Declare declares the push module (push contract section 10): the settings push.* and the claim
// on the configuration component "push" (a misspelt key under it fails start-up). It declares no
// migration set. A service uses three of the settings, push.driver (only platform), push.max-data-bytes
// and push.ticket.key; the others belong to a host and are ignored, with one warning, when set
// (push contract section 18). Options such as [OptionalTicketKey] may be passed directly.
func Declare(app *fw.App, opts ...DeclareOption) *Declared {
	var do declareOptions
	for _, f := range opts {
		f(&do)
	}
	m := app.Module(ModuleID)
	m.ClaimComponent("push")
	if do.hostedMigrations {
		m.Migrations(Migrations())
	}
	ticketKey := config.SecretValue("push.ticket.key",
		"Ticket signing keys: <kid>:<base64url of a 32-byte Ed25519 seed>, comma-separated, the current key first, then the previous one.")
	if !do.optionalTicketKey {
		ticketKey = ticketKey.Required()
	}
	return &Declared{
		driver: config.Declare(m, config.Enum("push.driver", "Where the push log lives. A service has one value, platform, the default: the platform's push gateway holds the log and delivers, and the application writes PUSH rows to its outbox. postgres (fw_push_log) and redis (a Redis stream) are the drivers of a multi-application host such as the push gateway, whose default, when this is not set, is postgres; a service that sets either fails to start.",
			DriverPostgres, DriverRedis, DriverPlatform).WithDefault(DriverPlatform)),
		redisInstance: config.Declare(m, config.String("push.redis-instance",
			"A host setting, ignored by a service. The Redis instance of the redis driver (default: the default instance).")),
		retention: config.Declare(m, config.Duration("push.retention",
			"A host setting, ignored by a service. How long the log keeps a push for clients that resume (10m to 24h).").
			WithDefault(24*time.Hour).Checked(config.Between(10*time.Minute, 24*time.Hour))),
		maxDataBytes: config.Declare(m, config.Int("push.max-data-bytes",
			"Largest push data, in bytes of JSON (1 to 65536).").WithDefault(pushrow.DefaultMaxDataBytes).Checked(config.Between(1, pushrow.MaxDataBytes))),
		maxTopics: config.Declare(m, config.Int("push.max-topics",
			"A host setting, ignored by a service. Most topics one subscribe may ask for (1 to 1000).").WithDefault(100).Checked(config.Between(1, 1000))),
		relayBatch: config.Declare(m, config.Int("push.relay.batch",
			"A host setting, ignored by a service. Most outbox rows one relay run moves (1 to 5000).").WithDefault(500).Checked(config.Between(1, 5000))),
		relayInterval: config.Declare(m, config.Duration("push.relay.interval",
			"A host setting, ignored by a service. Longest wait between relay runs, and the hubs' poll (50ms to 10s).").
			WithDefault(time.Second).Checked(config.Between(50*time.Millisecond, 10*time.Second))),
		relayLease: config.Declare(m, config.Duration("push.relay.lease",
			"A host setting, ignored by a service. The relay lock's lease: how long pushes wait to be logged after the relay's instance died; refreshed every third of it (1s to 60s).").
			WithDefault(5*time.Second).Checked(config.Between(time.Second, time.Minute))),
		streamBuffer: config.Declare(m, config.Int("push.stream.buffer",
			"A host setting, ignored by a service. Pushes a stream may fall behind before it is ended (16 to 10000).").WithDefault(256).Checked(config.Between(16, 10_000))),
		maxLifetime: config.Declare(m, config.Duration("push.stream.max-lifetime",
			"A host setting, ignored by a service. Longest life of a stream token (1m to 24h).").WithDefault(time.Hour).Checked(config.Between(time.Minute, 24*time.Hour))),
		recent: config.Declare(m, config.Int("push.recent",
			"A host setting, ignored by a service. Recent pushes each instance keeps in memory for replays (0 to 1000000).").WithDefault(10_000).Checked(config.Between(0, 1_000_000))),
		maxStreams: config.Declare(m, config.Int("push.max-streams",
			"A host setting, ignored by a service. Most streams open on one instance (at least 1).").WithDefault(50_000).Checked(atLeastOne)),
		maxPerPrincipal: config.Declare(m, config.Int("push.max-streams-per-principal",
			"A host setting, ignored by a service. Most streams of one principal on one instance (at least 1).").WithDefault(20).Checked(atLeastOne)),
		streamSecret: config.Declare(m, config.SecretValue("push.stream.secret",
			"A host setting, ignored by a service. The key that signs stream tokens (HMAC-SHA256), at least 32 characters, the same on every instance. Required unless push.driver is platform (checked by Build).")),
		ticketKey: config.Declare(m, ticketKey),
	}
}

// Topic declares a rule (push contract 6.3): who may subscribe to the topics of pattern without a
// ticket. A pattern with neither {principal} nor [Requires] is refused (a start-up problem); its
// first segment must be the application's code.
//
//	pd.Topic("fulfil:order:{id}", push.Requires("fulfil:order:view")) // any order of the stream's client
//	pd.Topic("fulfil:user:{principal}")                              // only your own
func (d *Declared) Topic(pattern string, opts ...RuleOption) {
	r, err := NewRule(pattern, opts...)
	if err != nil {
		d.problems = append(d.problems, err.Error())
		return
	}
	d.rules = append(d.rules, r)
}

// PublicTopic declares a deliberately open topic pattern: anyone may subscribe, with or without
// credentials.
func (d *Declared) PublicTopic(pattern string) {
	r, err := NewPublicRule(pattern)
	if err != nil {
		d.problems = append(d.problems, err.Error())
		return
	}
	d.rules = append(d.rules, r)
}

// Option configures [Declared.Build].
type Option func(*options)

type options struct {
	auth     Authenticator
	app      string
	base     string
	redisLog func(ctx context.Context, b *fw.Boot, instance string) (Log, error)
	multi    *multiApp
	parts    *partitions.Partitions
	// hostSingle lets the package's own tests build a single-application host; no exported
	// option sets it, because a service does not host (push contract section 18).
	hostSingle bool
}

// Authenticate sets how a subscribe request is authenticated: [AuthModule] for the auth module.
// Without it every subscribe is unauthenticated and needs tickets.
func Authenticate(a Authenticator) Option { return func(o *options) { o.auth = a } }

// Application sets the application code: the first segment of every topic, the iss of the tickets
// this host mints and the only issuer it accepts. Default: the application's name.
func Application(code fw.ApplicationCode) Option {
	return func(o *options) { o.app = code.String() }
}

// BasePath puts the routes under a path ("/api" serves /api/push/subscriptions). Default: none.
func BasePath(path string) Option { return func(o *options) { o.base = path } }

// RedisLog gives the A2 driver, used when push.driver is redis; it gets push.redis-instance ("" for
// the default instance).
func RedisLog(f func(ctx context.Context, b *fw.Boot, instance string) (Log, error)) Option {
	return func(o *options) { o.redisLog = f }
}

// LogTable declares fw_push_log, the A1 log's table, for the partition manager (push contract
// amendment 18): partitioned by day on logged_at, three days created ahead, a partition dropped
// once its whole day ended 24 hours ago. It takes no retention: push.retention is at most 24 hours,
// and anything shorter is the edge the push-retention loop moves, below which no row is read. Give
// it to partitions.WithTable and the built partitions to [LogPartitions]; [Declared.Build] refuses
// to start the postgres driver otherwise.
//
//	parts, err := partitions.Build(ctx, b, partsDecl, dbs, partitions.WithTable(push.LogTable()))
//	pushes, err := pd.Build(ctx, b, db, lk, push.LogPartitions(parts))
func LogTable() partitions.Table {
	return partitions.Table{
		Name: logTable, By: partitions.ByColumn("logged_at"), Interval: partitions.Day, Ahead: 3,
		Retention: partitions.DropAfter(24 * time.Hour),
	}
}

// LogPartitions gives the built partition manager, which must hold [LogTable]. It is required when
// push.driver is postgres: the log's rows go to the partition of the day they are logged in, and
// only the partition manager creates and drops those. The redis and platform drivers do not use it.
func LogPartitions(parts *partitions.Partitions) Option {
	return func(o *options) { o.parts = parts }
}

type settings struct {
	maxData, maxTopics int
	retention          time.Duration
}

// Pushes is the built push module: publishing, tickets, the routes and the stream ends.
type Pushes struct {
	app     string
	db      *database.DB
	log     Log
	hub     *hub
	relay   *relay
	granter *granter
	tokens  streamTokens
	keysSet *ticketKeys
	jwks    []byte
	auth    Authenticator
	clock   fw.Clock
	logger  *slog.Logger
	metrics *hubMetrics
	cfg     settings
	routes  *httpfw.Routes

	platform *usecase.OutboxWriter // non-nil: push.driver=platform, pushes go to the outbox

	multi       *multiApp // non-nil: many applications ([MultiApplication])
	drainSignal chan struct{}
	drainOnce   sync.Once
}

// hostSettingKeys are the settings only a host reads: a service that sets one has it ignored, with
// one warning (push contract section 18). A test keeps the list equal to the declared settings
// other than push.driver, push.max-data-bytes and push.ticket.key.
var hostSettingKeys = []string{
	"push.redis-instance", "push.retention", "push.max-topics", "push.relay.batch", "push.relay.interval",
	"push.relay.lease", "push.stream.buffer", "push.stream.max-lifetime", "push.recent", "push.max-streams",
	"push.max-streams-per-principal", "push.stream.secret",
}

// problemServiceDriver is the start-up problem of a service whose push.driver is postgres or redis.
const problemServiceDriver = "a service does not host push streams (ruling 2026-12-18): remove push.driver or set it to platform; the Logres push gateway delivers"

// settingsSet returns which of keys a file or the environment gave a value, in the order of keys.
func settingsSet(b *fw.Boot, keys []string) []string {
	var set []string
	for _, st := range b.SettingStatuses() {
		if st.State == config.StateSet && slices.Contains(keys, st.Key) {
			set = append(set, st.Key)
		}
	}
	slices.SortFunc(set, func(x, y string) int { return slices.Index(keys, x) - slices.Index(keys, y) })
	return set
}

// Build builds the module. Only a multi-application host ([MultiApplication], the platform's push
// gateway) hosts streams. Any other application is a service (push contract section 18): its
// push.driver is platform, which is its default; postgres or redis is a start-up problem on
// push.driver. A service holds no log, hub, relay, route or migration; every host setting it sets
// is ignored, with one warning naming the keys. What follows is the host's build.
//
// db is the default database instance (the outbox, and the A1 log), lk
// the lock instances (the relay is gated by svc:push-relay on the default one). It registers the
// loops push-relay (gated, with the lease push.relay.lease; a relay that stops cleanly releases the
// lock) and push-retention (every minute it moves the log's retention edge to the clock less
// push.retention), the health check push:log, the hub (started with the application, stopped at
// shutdown) and the routes. With push.driver postgres, call it after partitions.Build and give it
// [LogPartitions]: the table fw_push_log must be registered with the partition manager
// ([LogTable]), and Build refuses to start without it. Every problem found is reported at once as
// a *fw.StartupError.
func (d *Declared) Build(ctx context.Context, b *fw.Boot, db *database.DB, lk *locks.Locks, opts ...Option) (*Pushes, error) {
	o := options{app: b.AppName()}
	for _, f := range opts {
		f(&o)
	}
	driver := d.driver.Get(b)
	var problems []fw.Problem
	bad := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	host := o.multi != nil || o.hostSingle
	if o.multi != nil && !slices.Contains(settingsSet(b, []string{"push.driver"}), "push.driver") {
		driver = DriverPostgres // the default of a host; the default of a service is platform
	}
	if !host && driver != DriverPlatform {
		bad("push.driver", problemServiceDriver)
		driver = DriverPlatform // the one problem; the checks of the host's drivers add none
	}
	platform := driver == DriverPlatform
	for _, msg := range d.problems {
		bad("", msg)
	}
	if !pushrow.IsApplication(o.app) && o.multi == nil {
		bad("", "the application code must match [a-z][a-z0-9-]*: "+o.app)
	}
	for _, r := range d.rules {
		if o.multi == nil && r.pat.application() != o.app {
			bad("", fmt.Sprintf("push rule %s: a topic starts with the application's code (%s)", r.Pattern(), o.app))
		}
	}
	if o.multi != nil {
		if o.multi.rules == nil || o.multi.keys == nil {
			bad("", errNoProviders.Error())
		}
		if len(d.rules) > 0 {
			bad("", "a multi-application host takes its rules from the RuleProvider only; the rules declared on push.Declared are not used")
		}
	}
	if o.base != "" && (!strings.HasPrefix(o.base, "/") || strings.HasSuffix(o.base, "/")) {
		bad("", "the base path starts with / and does not end with one: "+o.base)
	}
	switch {
	case db == nil:
		bad("", "push needs the default database instance")
	case lk == nil && !platform:
		bad("", "push needs the lock instances")
	}
	secret, hasSecret := d.streamSecret.Lookup(b)
	switch {
	case platform:
		// the gateway signs the stream tokens: an application that moves between hosting push and
		// the gateway by configuration keeps its secret set, and it is unused
	case !hasSecret:
		bad("push.stream.secret", "required unless push.driver is platform; at least 32 characters")
	case len(secret.Reveal()) < 32:
		bad("push.stream.secret", "must be at least 32 characters")
	}
	if platform && o.multi != nil {
		bad("push.driver", "platform cannot be the driver of a multi-application host (the gateway publishes to its own log)")
	}
	var keys *ticketKeys
	var err error
	if text, set := d.ticketKey.Lookup(b); o.multi == nil || (set && text.Reveal() != "") {
		if !set {
			bad("push.ticket.key", "required: the application verifies the tickets it receives (and with push.driver=platform syncs its public keys to the gateway)")
		} else if keys, err = parseTicketKeys(text.Reveal()); err != nil {
			bad("push.ticket.key", err.Error())
		}
	}
	if platform {
		if ignored := settingsSet(b, hostSettingKeys); !host && len(ignored) > 0 {
			b.Logger(ModuleID).WarnContext(ctx, "push: a service does not host push streams (ruling 2026-12-18); these host settings are ignored: "+strings.Join(ignored, ", "))
		}
		if o.auth != nil {
			b.Logger(ModuleID).WarnContext(ctx, "push: push.driver=platform serves no routes; Authenticate(...) is not used")
		}
		if o.redisLog != nil {
			b.Logger(ModuleID).WarnContext(ctx, "push: push.driver=platform keeps no log; RedisLog(...) is not used")
		}
	}
	var gate *locks.Gate
	if lk != nil && !platform {
		if gate, err = locks.ServiceGate(lk, relayLoop, d.relayLease.Get(b)); err != nil {
			bad("", "the relay's lock: "+err.Error())
		}
	}
	if driver == DriverRedis && o.redisLog == nil {
		bad("push.driver", "is redis, but Build was not given push.RedisLog(...)")
	}
	if driver == DriverPostgres && (o.parts == nil || !slices.Contains(o.parts.Tables(), logTable)) {
		bad(logTable, "the table "+logTable+" is not registered with the partition manager: add partitions.WithTable(push.LogTable()) to partitions.Build, "+
			"give the result to this Build with push.LogPartitions(parts), and build the partitions before this module")
	}
	if len(problems) > 0 || (keys == nil && o.multi == nil) {
		return nil, &fw.StartupError{Problems: problems}
	}

	if platform {
		return d.buildPlatform(b, db, o, keys)
	}
	var log Log = NewPostgresLog(db)
	if driver == DriverRedis {
		instance, _ := d.redisInstance.Lookup(b)
		if log, err = o.redisLog(ctx, b, instance); err != nil {
			return nil, fmt.Errorf("push: the redis log: %w", err)
		}
	}
	m, err := newHubMetrics(b.Metrics())
	if err != nil {
		return nil, err
	}
	logger := b.Logger(ModuleID)
	interval := d.relayInterval.Get(b)
	jwks := []byte(`{"keys":[]}`) // a multi-application host that mints nothing has no key to list
	if keys != nil {
		if jwks, err = keys.jwks(); err != nil {
			return nil, err
		}
	}
	p := &Pushes{
		app: o.app, db: db, log: log, auth: o.auth, clock: b.Clock(), logger: logger, metrics: m,
		tokens: streamTokens{secret: []byte(secret.Reveal())}, keysSet: keys, jwks: jwks,
		cfg:     settings{maxData: d.maxDataBytes.Get(b), maxTopics: d.maxTopics.Get(b), retention: d.retention.Get(b)},
		granter: &granter{application: o.app, rules: append([]Rule(nil), d.rules...), keys: keys, maxLifetime: d.maxLifetime.Get(b), multi: o.multi},
		multi:   o.multi, drainSignal: make(chan struct{}),
	}
	p.hub = newHub(log, logger, b.Clock(), m, hubConfig{
		buffer: d.streamBuffer.Get(b), recent: d.recent.Get(b), maxStreams: d.maxStreams.Get(b),
		maxPerPrincipal: d.maxPerPrincipal.Get(b), poll: interval, perApp: o.multi != nil,
	})
	// the last id and the newest push.recent pushes, before anything is served
	if err := p.hub.warm(ctx); err != nil {
		return nil, err
	}
	p.relay = &relay{db: db, log: log, clock: b.Clock(), m: m, batch: d.relayBatch.Get(b), interval: interval}

	hubCtx, stopHub := context.WithCancel(context.WithoutCancel(ctx))
	hubDone := make(chan struct{})
	var hubStarted atomic.Bool
	b.OnStarted("push:hub", func(ctx context.Context) error {
		hubStarted.Store(true)
		go func() {
			defer close(hubDone)
			p.hub.run(hubCtx)
		}()
		// streams open only once the hub follows the log, so no end of streams is missed; if the
		// driver cannot follow yet, the hub polls and the start goes on
		wait := time.NewTimer(10 * time.Second)
		defer wait.Stop()
		select {
		case <-p.hub.following:
		case <-wait.C:
			logger.WarnContext(ctx, "push: the hub does not follow the log yet; it polls every push.relay.interval meanwhile")
		case <-ctx.Done():
			return ctx.Err()
		}
		return nil
	})
	b.OnShutdown("push:hub", func(context.Context) error {
		p.Drain() // a host that serves Handler has no server to begin the drain: end its streams now
		stopHub()
		if hubStarted.Load() {
			<-hubDone
		}
		return nil
	})
	b.Loop(relayLoop, background.Options{Interval: interval, Gate: gate}, p.relay.run)
	// retention: A1 moves the edge below which no row is read (its partitions are dropped by the
	// partition manager), A2 deletes
	b.Loop("push-retention", background.Options{Interval: time.Minute}, func(ctx context.Context, _ background.Tick) error {
		_, err := log.Prune(ctx, p.clock.Now().Add(-p.cfg.retention))
		return err
	})
	b.Health("push:log", fw.Informational, log.Ping)

	rt := httpfw.NewRoutes(ModuleID)
	rt.Handle("POST "+o.base+"/push/subscriptions", p.subscribe)
	rt.Handle("GET "+o.base+"/push/stream", p.listen)
	rt.Handle("GET "+o.base+"/push/keys", p.keys)
	p.routes = rt
	return p, nil
}

// Routes is the module's route table: POST {base}/push/subscriptions, GET {base}/push/stream and
// GET {base}/push/keys. Pass it among the tables of httpfw.NewServer. With push.driver=platform it
// is empty (the gateway serves the routes), so a host that passes it keeps working.
func (p *Pushes) Routes() *httpfw.Routes { return p.routes }

// UsesPlatform reports whether push.driver is platform: pushes are PUSH rows of the application's
// outbox, delivered by the platform's push gateway, which also serves the routes and holds the log.
func (p *Pushes) UsesPlatform() bool { return p.platform != nil }

// ErrPlatformDriver is what the operations that need a local log or hub return when push.driver is
// platform: the platform's gateway owns them.
var ErrPlatformDriver = errors.New("push: push.driver is platform, the platform's push gateway owns the log and the streams")

// Rules returns the declared topic rules (data, for a gateway to apply).
func (p *Pushes) Rules() []Rule { return append([]Rule(nil), p.granter.rules...) }

// RunnerOption passes push.max-data-bytes to the use-case runner, so usecase.Push refuses what
// Publish refuses: usecase.NewRunner(b, outbox, db, pushes.RunnerOption()). The runner writes every
// push as a PUSH row of the application's outbox, whatever the options it is given.
func (p *Pushes) RunnerOption() usecase.RunnerOption {
	return usecase.WithPushMaxDataBytes(p.cfg.maxData)
}

// ErrHostOptions is returned when a host is given a publish option: the options (the push's id, a
// message group, no message group, a client code) are members of a service's PUSH row, and a host
// writes its own log, which has none of them.
var ErrHostOptions = errors.New("push: publish options are for a service's PUSH row; a host's log has none of them")

// Publish writes a push in the transaction a framework helper handed the caller (logres.Once; push
// contract section 2), for cx's client, only if tx commits: for a service a PUSH row of the
// application's outbox, which the Logres push gateway delivers (section 18); for a host a row of
// its own log's outbox and a notification. A use case uses usecase.Push instead. opts are the
// options of that step (usecase.PushID, usecase.PushMessageGroup, usecase.PushUngrouped,
// usecase.PushClientCode) and mean the same here; a host refuses them with [ErrHostOptions]. The
// error is an [*InvalidPushError] for data over push.max-data-bytes or a refused option, or the
// database's.
func (p *Pushes) Publish(ctx context.Context, tx *database.Tx, cx fw.Context, push Push, opts ...usecase.PushOption) error {
	if tx == nil {
		return errors.New("push: Publish needs the transaction it was handed (PublishAlone writes in one of its own)")
	}
	return p.publish(ctx, dbtx.Raw(tx), cx, push, opts...)
}

// publish is Publish on the pgx transaction, for the module and the framework's own workers.
func (p *Pushes) publish(ctx context.Context, tx pgx.Tx, cx fw.Context, push Push, opts ...usecase.PushOption) error {
	if cx.IsZero() {
		return fw.ErrZeroContext
	}
	if push.IsZero() {
		return errors.New("push: Publish of the zero Push (use push.New)")
	}
	if err := p.checkSize(push); err != nil {
		return err
	}
	if p.platform != nil {
		return p.writePlatform(ctx, tx, Publication{Context: cx, Push: push, Options: opts})
	}
	if len(opts) > 0 {
		return ErrHostOptions
	}
	return pushrow.Insert(ctx, tx, push.topic, push.typ, cx.Client(), push.data, p.clock.Now())
}

// writePlatform writes the items as PUSH rows of the application's outbox, in order, in tx (push
// contract amendment 17.17): the row id is a TSID, the message group the topic.
func (p *Pushes) writePlatform(ctx context.Context, tx pgx.Tx, items ...Publication) error {
	pp := make([]usecase.PlatformPush, len(items))
	for i, it := range items {
		pp[i] = usecase.PlatformPush{Context: it.Context, Step: usecase.Push(it.Push.topic, it.Push.typ, jsontext.Value(it.Push.data), it.Options...)}
	}
	return p.platform.WritePushes(ctx, dbtx.New(tx), pp...)
}

// checkSize refuses data over the limit: push.max-data-bytes, or on a multi-application host the
// application's own ([AppLimits.MaxDataBytes]).
func (p *Pushes) checkSize(push Push) error {
	limit := p.maxDataFor(push.topic)
	if len(push.data) <= limit {
		return nil
	}
	which := "push.max-data-bytes"
	if p.multi != nil {
		which = "the limit of application " + applicationOf(push.topic)
	}
	return &InvalidPushError{Reason: pushrow.DataTooLarge, Message: fmt.Sprintf("the data is %d bytes, more than %d (%s)", len(push.data), limit, which)}
}

// Publication is a push and the Context whose client it is for, one item of [Pushes.PublishBatch].
// Options are the item's publish options, as [Pushes.Publish] takes them: a service's only.
type Publication struct {
	Context fw.Context
	Push    Push
	Options []usecase.PushOption
}

// PublishBatch writes pushes, each for its own Context's client, in a transaction the caller owns,
// with one statement: either every row and the notification exist when tx commits, or none. It
// is the host's call (the platform gateway, which begins its own transactions on its own pool), so
// it takes the pgx transaction; a service's code has a *database.Tx and calls [Pushes.Publish]. Every
// item is checked first (a zero Context, a zero Push, data over the limit), so a refused item is
// reported, with its position, before anything is written. The rows get outbox ids in the order
// given, so the log keeps that order. An empty batch writes nothing. The platform gateway writes
// the items of an ingest request with it.
func (p *Pushes) PublishBatch(ctx context.Context, tx pgx.Tx, items ...Publication) error {
	if len(items) == 0 {
		return nil
	}
	rows := make([]pushrow.Row, len(items))
	for i, it := range items {
		switch {
		case it.Context.IsZero():
			return fmt.Errorf("push: PublishBatch item %d: %w", i, fw.ErrZeroContext)
		case it.Push.IsZero():
			return fmt.Errorf("push: PublishBatch item %d: the zero Push (use push.New)", i)
		}
		if err := p.checkSize(it.Push); err != nil {
			return fmt.Errorf("push: PublishBatch item %d: %w", i, err)
		}
		if p.platform == nil && len(it.Options) > 0 {
			return fmt.Errorf("push: PublishBatch item %d: %w", i, ErrHostOptions)
		}
		rows[i] = pushrow.Row{Topic: it.Push.topic, Type: it.Push.typ, Client: it.Context.Client(), Data: it.Push.data}
	}
	if p.platform != nil {
		return p.writePlatform(ctx, tx, items...)
	}
	return pushrow.InsertBatch(ctx, tx, rows, p.clock.Now())
}

// PublishBatchAlone is [Pushes.PublishBatch] in a transaction of its own on the default database
// instance.
func (p *Pushes) PublishBatchAlone(ctx context.Context, items ...Publication) error {
	return pgx.BeginTxFunc(ctx, p.db.Pool(), pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		return p.PublishBatch(ctx, tx, items...)
	})
}

// Handler serves the module's three routes (POST {base}/push/subscriptions, GET {base}/push/stream,
// GET {base}/push/keys, the base being [BasePath]) as an http.Handler, for a host that has no
// httpfw server: mount it at the base path in the host's own router (it matches the full path, so
// do not strip the prefix). It runs the routes through the framework's dispatcher: the error
// envelope, the correlation id, the body limit, and an access log that never holds the query (the
// stream token) or a body. Its drain signal is [Pushes.Drain], which the host calls when it
// shuts down; opts are the dispatcher's own (httpfw.WithMaxBodyBytes, httpfw.WithMetrics, ...) and
// come after the module's (httpfw.WithLogger, WithClock, WithDrain). The host does CORS and
// anything else around it.
func (p *Pushes) Handler(opts ...httpfw.Option) (http.Handler, error) {
	base := []httpfw.Option{httpfw.WithLogger(p.logger), httpfw.WithClock(p.clock), httpfw.WithDrain(p.drainSignal)}
	return httpfw.Compile([]*httpfw.Routes{p.routes}, append(base, opts...)...)
}

// Drain begins the module's drain, for a host without an httpfw server to do it (and for one that
// has): every open stream ends at once with the reason drain, and a subscribe or a listen after it
// is answered 503 (push contract section 8 and amendment 17.11). It is safe to call more than once,
// and the module calls it itself when the application shuts down.
func (p *Pushes) Drain() {
	p.drainOnce.Do(func() { close(p.drainSignal) })
	if p.hub != nil {
		p.hub.drain()
	}
}

// PublishAlone is [Pushes.Publish] in a transaction of its own on the default database instance.
func (p *Pushes) PublishAlone(ctx context.Context, cx fw.Context, push Push, opts ...usecase.PushOption) error {
	return pgx.BeginTxFunc(ctx, p.db.Pool(), pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		return p.publish(ctx, tx, cx, push, opts...)
	})
}

// Cursor returns the push cursor for a snapshot (push contract section 9.1): the id of the newest
// push this instance has dispatched, as a decimal string, "0" for an empty log. An endpoint that
// returns state a client keeps current by pushes returns the cursor with it, and the client opens
// its first listen with the cursor as Last-Event-ID (field-js: the lastEventId option of
// PushStream), so a change committed between the read and the listen is not missed.
//
// Call it BEFORE reading the state: before the read transaction takes its snapshot (in a REPEATABLE
// READ transaction, before its first statement; in READ COMMITTED, before the state query). Every
// push at or below the cursor was in the log when the cursor was read, and the relay logs a push
// only after the publishing transaction committed, so the change behind it is visible to a state
// read that starts afterwards. A change the snapshot lacks therefore has a push above the cursor,
// and the listen delivers it. A push for a change the snapshot already holds is harmless: pushes
// are signals to read again.
//
// The cursor may lag the log (this instance has not dispatched the newest pushes yet). That is safe,
// since a lagging cursor only replays more pushes; it costs no I/O.
//
// With push.driver=platform the platform's gateway owns the log, so this host has no cursor: Cursor
// returns "" (use [Pushes.HasCursor] to tell). A client that opens its first listen without a
// Last-Event-ID gets pushes from the moment it is subscribed, so the gap between the state read and
// the listen is closed by the client reading the state once more when its stream reports
// "subscribed" (contract amendment 17.17). A platform API for the gateway's cursor is future work.
func (p *Pushes) Cursor() string {
	if p.hub == nil {
		return ""
	}
	return strconv.FormatInt(p.hub.lastID(), 10)
}

// HasCursor reports whether [Pushes.Cursor] returns a real cursor: false with push.driver=platform.
func (p *Pushes) HasCursor() bool { return p.hub != nil }

// TicketOptions binds a ticket further ([Pushes.TicketWith]).
type TicketOptions struct {
	// ProofKey binds the ticket to a DPoP key (cnf.jkt): the subscribe request must be
	// authenticated with a field token bound to it (auth.FieldPrincipal.KeyThumbprint).
	ProofKey string
	// StreamExpiry is the latest the stream may live (stream-exp); zero for the default, exp plus
	// push.stream.max-lifetime.
	StreamExpiry time.Time
}

// Ticket mints a ticket (push contract 6.4) granting topics (patterns as in rules, each placeholder
// matching any one segment, at most 100) to whoever holds it, for cx's client, valid for
// [TicketTTL]. It checks nothing about who may read the topics: mint it only after an access check
// of the application's own, for an authenticated caller. Where a reader asks for topics the
// declared rules can decide, use [Pushes.TicketUnderRules] (the checked mint), or mount
// [Pushes.TicketRoutes] and write no endpoint at all.
func (p *Pushes) Ticket(cx fw.Context, topics ...string) (string, error) {
	return p.TicketWith(cx, TicketOptions{}, topics...)
}

// TicketWith is [Pushes.Ticket] with a key binding or a stream expiry.
func (p *Pushes) TicketWith(cx fw.Context, o TicketOptions, topics ...string) (string, error) {
	if cx.IsZero() {
		return "", fw.ErrZeroContext
	}
	if p.keysSet == nil {
		return "", ErrNoTicketKey
	}
	if len(topics) == 0 || len(topics) > MaxTicketTopics {
		return "", fmt.Errorf("push: a ticket grants 1 to %d topic patterns", MaxTicketTopics)
	}
	for _, t := range topics {
		pat, err := parsePattern(t)
		if err != nil {
			return "", fmt.Errorf("push: %w", err)
		}
		if pat.application() != p.app {
			return "", fmt.Errorf("push: a ticket grants this application's topics (%s) only: %s", p.app, t)
		}
	}
	now := p.clock.Now()
	c := ticketClaims{
		Iss: p.app, Aud: TicketAudience, Client: cx.Client().String(), Topics: topics,
		Iat: now.Unix(), Exp: now.Add(TicketTTL).Unix(),
	}
	if pr, ok := cx.Principal(); ok {
		c.Sub = pr.String()
	}
	if o.ProofKey != "" {
		c.Cnf = &cnfClaim{JKT: o.ProofKey}
	}
	if !o.StreamExpiry.IsZero() {
		c.StreamExp = o.StreamExpiry.Unix()
	}
	return p.keysSet.sign(c)
}

// EndStreams ends the open streams of a holder on every instance, with auth-expired (push contract
// section 7: a revoked field login family, a session signed out). The clients subscribe again.
func (p *Pushes) EndStreams(ctx context.Context, h Holder) error {
	if h.IsZero() {
		return errors.New("push: EndStreams of a holder that names nobody")
	}
	if p.hub == nil {
		return ErrPlatformDriver // the platform ends the streams of a sign-out and of a revoked field login itself
	}
	p.hub.endHolder(h)
	return p.log.End(ctx, h)
}

// EndPrincipal is EndStreams for one principal.
func (p *Pushes) EndPrincipal(ctx context.Context, principal string) error {
	return p.EndStreams(ctx, Holder{Principal: principal})
}

// buildPlatform builds the module for push.driver=platform (push contract amendment 17.17): pushes
// are PUSH rows of the application's outbox, which the platform's outbox processor hands to the
// push gateway. The module keeps no log, hub, relay, retention loop or health check, serves no
// routes and needs no push.stream.secret; it still holds the topic rules and the ticket keys
// (tickets are minted here and verified by the gateway, which gets the public keys and the rules
// from the flowcatalyst module's sync, [Pushes.GatewaySync]).
func (d *Declared) buildPlatform(b *fw.Boot, db *database.DB, o options, keys *ticketKeys) (*Pushes, error) {
	if keys == nil {
		return nil, errors.New("push: push.driver=platform needs push.ticket.key") // Build reports it first
	}
	jwks, err := keys.jwks()
	if err != nil {
		return nil, err
	}
	return &Pushes{
		app: o.app, db: db, auth: o.auth, clock: b.Clock(), logger: b.Logger(ModuleID),
		keysSet: keys, jwks: jwks, routes: httpfw.NewRoutes(ModuleID),
		cfg:      settings{maxData: d.maxDataBytes.Get(b), maxTopics: d.maxTopics.Get(b), retention: d.retention.Get(b)},
		granter:  &granter{application: o.app, rules: append([]Rule(nil), d.rules...), keys: keys, maxLifetime: d.maxLifetime.Get(b)},
		platform: usecase.NewOutboxWriter(b.Ids(), b.Clock()), drainSignal: make(chan struct{}),
	}, nil
}

// GatewayRule is a topic rule as the platform's sync endpoint takes it.
type GatewayRule struct {
	Pattern  string   `json:"pattern"`
	Requires []string `json:"requires,omitempty"`
	Public   bool     `json:"public,omitzero"`
}

// GatewaySync is the body of the platform's POST /api/applications/{appCode}/push/sync (the
// platform's push-gateway specification section 8): the declared rules and the JWKS of the public
// ticket keys, a declarative full replace.
type GatewaySync struct {
	Rules []GatewayRule  `json:"rules"`
	Keys  jsontext.Value `json:"keys"`
}

// GatewaySync returns what the application syncs to the platform's gateway: the rules declared on
// [Declared] and the JWKS of push.ticket.key (the same set GET /push/keys lists). The flowcatalyst
// module sends it at start-up and with `sync` when push.driver is platform.
func (p *Pushes) GatewaySync() GatewaySync {
	rules := make([]GatewayRule, 0, len(p.granter.rules))
	for _, r := range p.granter.rules {
		rules = append(rules, GatewayRule{Pattern: r.Pattern(), Requires: r.Required(), Public: r.Public()})
	}
	return GatewaySync{Rules: rules, Keys: jsontext.Value(p.jwks)}
}

// Application returns the application code: the first segment of every topic and the iss of the
// tickets this host mints.
func (p *Pushes) Application() string { return p.app }

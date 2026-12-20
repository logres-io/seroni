package logres

import (
	"embed"
	"io/fs"
	"net/url"
	"regexp"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
)

// ModuleID is the module's id (a key of fw_schema_history; it does not change with the settings'
// spelling). The settings are logres.*, with flowcatalyst.* still read as their legacy keys.
const ModuleID = "flowcatalyst"

// The component the settings live under, and the legacy component their older spelling lives under
// (config-and-code contract section 3.5 and 8a).
const (
	settingsComponent       = "logres"
	legacySettingsComponent = "flowcatalyst"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's migration set as embedded: V0001 creates fw_dispatch_once, the
// table behind [Once] (the Java module's file, byte for byte).
func Migrations() fs.FS {
	sub, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		panic(err) // the directory is embedded above
	}
	return sub
}

func positive(d time.Duration) string {
	if d <= 0 {
		return "must be positive"
	}
	return ""
}

var pathPattern = regexp.MustCompile(`^(/[A-Za-z0-9._~-]+)+$`)

type settings struct {
	enabled       config.Handle[bool]
	baseURL       config.Handle[url.URL]
	application   config.Handle[string]
	clientID      config.Handle[string]
	clientSecret  config.Handle[config.Secret]
	timeout       config.Handle[time.Duration]
	targetBaseURL config.Handle[url.URL]
	syncOnBoot    config.Handle[bool]
	staleAfter    config.Handle[time.Duration]

	rEnabled        config.Handle[bool]
	rPath           config.Handle[string]
	rSigningSecret  config.Handle[config.Secret]
	rBearerToken    config.Handle[config.Secret]
	rDispatchSecret config.Handle[config.Secret]
	rDispatchBearer config.Handle[config.Secret]
	rJobsSecret     config.Handle[config.Secret]
	rJobsBearer     config.Handle[config.Secret]
	rRequireSig     config.Handle[bool]
	rDispatchTO     config.Handle[time.Duration]
	rJobTO          config.Handle[time.Duration]
	rLockLease      config.Handle[time.Duration]
	rRetryDelay     config.Handle[time.Duration]
	rOnceRetention  config.Handle[time.Duration]
	rOncePurge      config.Handle[time.Duration]
}

func declareSettings(d *fw.Declarer) settings {
	s := settings{}
	s.enabled = config.Declare(d, config.Bool("logres.enabled",
		"Whether the Logres module is active; when false no setting below is needed.").WithDefault(true).WithLegacyKey("flowcatalyst.enabled"))
	s.baseURL = config.Declare(d, config.URL("logres.base-url", "Base URL of the Logres platform. Required while enabled.").WithLegacyKey("flowcatalyst.base-url"))
	s.application = config.Declare(d, config.String("logres.application",
		"This application's code on the platform, [a-z][a-z0-9-]*. Required while enabled.").WithLegacyKey("flowcatalyst.application"))
	s.clientID = config.Declare(d, config.String("logres.client-id",
		"OAuth client id of the application's service account. Required while enabled.").WithLegacyKey("flowcatalyst.client-id"))
	s.clientSecret = config.Declare(d, config.SecretValue("logres.client-secret",
		"OAuth client secret of the application's service account. Required while enabled.").WithLegacyKey("flowcatalyst.client-secret"))
	s.timeout = config.Declare(d, config.Duration("logres.timeout", "Timeout of requests to the platform.").
		WithDefault(30*time.Second).Checked(positive).WithLegacyKey("flowcatalyst.timeout"))
	s.targetBaseURL = config.Declare(d, config.URL("logres.subscription-target-base-url",
		"Base URL that subscription targets given as a path (/webhooks/orders) resolve against.").WithLegacyKey("flowcatalyst.subscription-target-base-url"))
	s.syncOnBoot = config.Declare(d, config.Bool("logres.sync.on-boot",
		"Sync definitions to the platform at start-up. Normally the deploy runs 'sync' instead.").WithDefault(false).WithLegacyKey("flowcatalyst.sync.on-boot"))
	s.staleAfter = config.Declare(d, config.Duration("logres.outbox.stale-after",
		"The 'outbox' health check is down when the oldest undelivered outbox row is older than this.").
		WithDefault(5*time.Minute).Checked(positive).WithLegacyKey("flowcatalyst.outbox.stale-after"))
	s.rEnabled = config.Declare(d, config.Bool("logres.receivers.enabled",
		"Mount the receiver routes. False mounts neither /dispatch nor /scheduled-jobs even when handlers are registered "+
			"(start-up warns). With true, a receiver that has no handler answers 404.").WithDefault(true).WithLegacyKey("flowcatalyst.receivers.enabled"))
	s.rPath = config.Declare(d, config.String("logres.receivers.path",
		"Path prefix of the receivers: {path}/dispatch and {path}/scheduled-jobs.").WithDefault("/fc").
		Checked(func(p string) string {
			if !pathPattern.MatchString(p) {
				return "must be a path of literal segments starting with '/' and without a trailing '/'"
			}
			return ""
		}).WithLegacyKey("flowcatalyst.receivers.path"))
	s.rSigningSecret = config.Declare(d, config.SecretValue("logres.receivers.signing-secret",
		"The shared signing secret of the service account that signs deliveries to this application; used by each receiver "+
			"without its own. Required for a receiver with handlers when require-signature is true and it has no secret of its own.").WithLegacyKey("flowcatalyst.receivers.signing-secret"))
	s.rBearerToken = config.Declare(d, config.SecretValue("logres.receivers.bearer-token",
		"Shared bearer token; when set, deliveries must also carry 'Authorization: Bearer <token>' (AND-ed with the signature).").WithLegacyKey("flowcatalyst.receivers.bearer-token"))
	s.rDispatchSecret = config.Declare(d, config.SecretValue("logres.receivers.dispatch.signing-secret",
		"Signing secret for deliveries to the dispatch receiver (the subscription's or connection's service account). "+
			"Falls back to logres.receivers.signing-secret.").WithLegacyKey("flowcatalyst.receivers.dispatch.signing-secret"))
	s.rDispatchBearer = config.Declare(d, config.SecretValue("logres.receivers.dispatch.bearer-token",
		"Bearer token for the dispatch receiver. Falls back to logres.receivers.bearer-token.").WithLegacyKey("flowcatalyst.receivers.dispatch.bearer-token"))
	s.rJobsSecret = config.Declare(d, config.SecretValue("logres.receivers.scheduled-jobs.signing-secret",
		"Signing secret for deliveries to the scheduled-job receiver (the application's service account). "+
			"Falls back to logres.receivers.signing-secret.").WithLegacyKey("flowcatalyst.receivers.scheduled-jobs.signing-secret"))
	s.rJobsBearer = config.Declare(d, config.SecretValue("logres.receivers.scheduled-jobs.bearer-token",
		"Bearer token for the scheduled-job receiver. Falls back to logres.receivers.bearer-token.").WithLegacyKey("flowcatalyst.receivers.scheduled-jobs.bearer-token"))
	s.rRequireSig = config.Declare(d, config.Bool("logres.receivers.require-signature",
		"Refuse unsigned deliveries. False accepts them (start-up logs a warning).").WithDefault(true).WithLegacyKey("flowcatalyst.receivers.require-signature"))
	s.rDispatchTO = config.Declare(d, config.Duration("logres.receivers.dispatch-timeout",
		"How long a dispatch-job handler may run before it is cancelled and the platform is answered 503. "+
			"Keep it below the job's timeout (platform default 30s).").WithDefault(25*time.Second).Checked(positive).WithLegacyKey("flowcatalyst.receivers.dispatch-timeout"))
	s.rJobTO = config.Declare(d, config.Duration("logres.receivers.job-timeout",
		"How long a scheduled job may run when its firing has no timeoutSeconds; then its context is cancelled "+
			"and a tracked job is reported as failed.").WithDefault(10*time.Minute).Checked(positive).WithLegacyKey("flowcatalyst.receivers.job-timeout"))
	s.rLockLease = config.Declare(d, config.Duration("logres.receivers.job-lock-lease",
		"Lease of the scheduled-job overlap lock, refreshed every third of it while the job runs: how long a crashed run blocks the next one.").
		WithDefault(10*time.Minute).Checked(config.Between(time.Second, 24*time.Hour)).WithLegacyKey("flowcatalyst.receivers.job-lock-lease"))
	s.rRetryDelay = config.Declare(d, config.Duration("logres.receivers.completion-retry-delay",
		"Wait before the first retry of a failed scheduled-job completion call; it doubles for each of the 3 retries.").
		WithDefault(time.Second).Checked(config.Between(time.Duration(0), time.Minute)).WithLegacyKey("flowcatalyst.receivers.completion-retry-delay"))
	s.rOnceRetention = config.Declare(d, config.Duration("logres.receivers.once-retention",
		"How long Once keeps its records; older rows are purged. Keep it longer than the platform can redeliver a job.").
		WithDefault(30*24*time.Hour).Checked(positive).WithLegacyKey("flowcatalyst.receivers.once-retention"))
	s.rOncePurge = config.Declare(d, config.Duration("logres.receivers.once-purge-interval",
		"How often the background purge of old fw_dispatch_once rows runs.").WithDefault(time.Hour).Checked(positive).WithLegacyKey("flowcatalyst.receivers.once-purge-interval"))
	return s
}

// Declared is the module's declaration, from [Declare].
type Declared struct {
	s   settings
	reg *registry
	// adm is the admin registry given to AdminDefinitions: its operators-only sections are what
	// client-managed roles are checked against.
	adm *admin.Declared
	// adminProblems are the declaration problems of AdminDefinitions, reported by Build.
	adminProblems []fw.Problem
	// adminWithoutRole is true after AdminDefinitions(adm, WithoutAdminRole()) added permissions only.
	adminWithoutRole bool
}

// Declare declares the module: it claims the component logres and the legacy component flowcatalyst,
// declares every logres.* setting (each also read as flowcatalyst.*, with a warning) and contributes
// the migration set that creates fw_dispatch_once (module flowcatalyst). Definitions are contributed through
// [Declared.Definitions]; the sync command and the receivers are made by [Build].
func Declare(app *fw.App) *Declared {
	d := app.Module(ModuleID)
	d.ClaimComponent(settingsComponent)
	d.ClaimLegacyComponent(legacySettingsComponent)
	d.Migrations(Migrations())
	return &Declared{s: declareSettings(d), reg: &registry{}}
}

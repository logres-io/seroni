package logres_test

import (
	"context"
	"errors"
	"fmt"
	"os"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/secrets"
)

// Platform.Sync pushes the definitions to the platform. A dry run makes no request and reports what
// would be sent; an apply sends every category, and returns a *SyncError carrying the report when
// any category failed. The framework's own "sync" command does this too; call it yourself to sync
// from an admin action or a deploy hook.
func ExamplePlatform_Sync() {
	sync := func(ctx context.Context, fc *logres.Platform) error {
		report, err := fc.Sync(ctx, logres.SyncApply)
		for _, line := range report.Describe() {
			fmt.Println(line)
		}
		if failed, ok := errors.AsType[*logres.SyncError](err); ok {
			return fmt.Errorf("%d categories failed: %w", len(failed.Report.Categories), err)
		}
		return err
	}
	_ = sync
}

// SyncReport reports one result per category. Of finds a category's result; Describe gives the lines
// the sync command prints.
func ExampleSyncReport() {
	report := logres.SyncReport{
		Mode: logres.SyncApply,
		Categories: []logres.CategoryResult{
			{Category: logres.CategoryRoles, Outcome: logres.OutcomeSynced, Sent: 2, Created: 1, Updated: 1},
			{Category: logres.CategoryEventTypes, Outcome: logres.OutcomeSkipped, Message: "nothing declared"},
			{Category: logres.CategorySubscriptions, Outcome: logres.OutcomeFailed, Message: "the platform answered 503"},
		},
	}
	for _, line := range report.Describe() {
		fmt.Println(line)
	}
	roles, _ := report.Of(logres.CategoryRoles)
	fmt.Println(roles.Created, report.HasFailures())
	// Output:
	// ROLES           SYNCED     sent=2 created=1 updated=1 deleted=0
	// EVENT_TYPES     SKIPPED    - nothing declared
	// SUBSCRIPTIONS   FAILED     - the platform answered 503
	// 1 true
}

// Category and Outcome print as the words the sync command uses.
func ExampleCategory_String() {
	fmt.Println(logres.CategoryScheduledJobs, logres.OutcomeWouldSync)
	// Output: SCHEDULED_JOBS WOULD_SYNC
}

// Platform.DispatchTarget gives the absolute URL of one of this service's dispatch endpoints, as the
// platform must be given it: the target of a dispatch job the application sends to itself.
func ExamplePlatform_DispatchTarget() {
	target := func(fc *logres.Platform) (string, error) {
		return fc.DispatchTarget("billing") // "" is the default endpoint
	}
	_ = target
}

// Platform.Routes returns the receivers' routes, mounted at flowcatalyst.receivers.path and verified
// by the signing secret, for the HTTP server. Calling it seals the receivers: register every handler
// first.
func ExamplePlatform_Routes() {
	routes := func(fc *logres.Platform) error {
		rt, err := fc.Routes()
		if err != nil {
			return err
		}
		_ = rt // pass to httpfw.NewServer(b, web, []*httpfw.Routes{rt})
		return nil
	}
	_ = routes
}

// Platform.Client gives the platform client (the application's service account). Application code
// checks Enabled, since a disabled module fails every call with ErrDisabled, and distinguishes
// failures by their PlatformError kind.
func ExamplePlatform_Client() {
	probe := func(ctx context.Context, fc *logres.Platform) error {
		c := fc.Client()
		if !c.Enabled() {
			return nil
		}
		principal, err := c.ServicePrincipal(ctx)
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "calling the platform as", principal)
		return c.VerifyCredentials(ctx)
	}
	_ = probe
}

// PlatformError is what a failed platform call returns. Kind says what it means; ServerMessage is
// the platform's own words, meant for the person who made the request. Log the error; show the
// person only the ServerMessage of a KindRejected failure.
func ExamplePlatformError() {
	describe := func(err error) string {
		var pe *logres.PlatformError
		if !errors.As(err, &pe) {
			return "not a platform error"
		}
		switch pe.Kind() {
		case logres.KindRejected:
			return pe.ServerMessage()
		case logres.KindNotFound:
			return "no such record"
		case logres.KindForbidden:
			return "the service account may not do this"
		case logres.KindOther: // unreachable, a timeout, a server error, a refused credential
		}
		return "the platform is unavailable"
	}
	fmt.Println(describe(errors.New("boom")))
	// Output: not a platform error
}

// PlatformClient.CompleteJobInstance and LogJobInstance report on a scheduled-job instance. The
// receivers do this for you; call them directly only for work that finishes after the handler
// returned.
func ExamplePlatformClient_CompleteJobInstance() {
	finish := func(ctx context.Context, c *logres.PlatformClient, instanceID string) error {
		if err := c.LogJobInstance(ctx, instanceID, logres.LogInfo, "export finished"); err != nil {
			return err
		}
		return c.CompleteJobInstance(ctx, instanceID, logres.CompletionSuccess, []byte(`{"rows":120}`))
	}
	_ = finish
}

// PlatformClient.RevealConfigSecret reads a secret platform-config property, for a client, as the
// application's service account. The value is a config.Secret: it prints without its text.
func ExamplePlatformClient_RevealConfigSecret() {
	reveal := func(ctx context.Context, c *logres.PlatformClient) error {
		s, err := c.RevealConfigSecret(ctx, "carrier", "api-key", "acme")
		if err != nil {
			return err
		}
		fmt.Println(s.Section, s.Property, s.Value) // the value prints as a redaction
		return nil
	}
	_ = reveal
}

// PlatformClient.SetConfigSecret writes a secret platform-config property for a client ("" for the
// global value).
func ExamplePlatformClient_SetConfigSecret() {
	rotate := func(ctx context.Context, c *logres.PlatformClient, newKey string) error {
		return c.SetConfigSecret(ctx, "carrier", "api-key", "acme", config.NewSecret(newKey))
	}
	_ = rotate
}

// PlatformSecrets is the secrets driver that keeps per-client secrets as platform-config properties.
// Give it to secrets.Build as a store; Section picks another section than the default.
func ExamplePlatformSecrets() {
	build := func(ctx context.Context, b *fw.Boot, sd *secrets.Declared, fc *logres.Platform) (*secrets.Resolver, error) {
		return secrets.Build(ctx, b, sd,
			secrets.WithStore("platform", logres.PlatformSecrets(fc.Client())),
			secrets.WithStore("carriers", logres.PlatformSecrets(fc.Client()).Section("carriers")),
			secrets.DefaultStore("platform"))
	}
	_ = build
}

// PlatformFlags is the feature-flag driver that reads flags from the platform. Give it to flags.Build
// with flags.WithDriver; the declared flags are also synced when the module is built with WithFlags.
func ExamplePlatformFlags() {
	driver := func(fc *logres.Platform) any { return logres.PlatformFlags(fc.Client()) }
	_ = driver
}

// WithMail gives Build the application's declared mail types so the sync sends them (category
// CategoryMailTypes), and OnMailOutcomes receives what happened to each mail on its own named
// endpoint, declaring the subscription for it.
func ExampleOnMailOutcomes() {
	wire := func(ctx context.Context, b *fw.Boot, d *logres.Declared, md *mail.Declared) error {
		fc, err := logres.Build(ctx, b, d, logres.WithMail(md))
		if err != nil {
			return err
		}
		return logres.OnMailOutcomes(fc, logres.MailOutcomesEndpoint,
			func(ctx context.Context, cx fw.Context, meta logres.DeliveryMeta, o logres.MailOutcome) (logres.DispatchResult, error) {
				switch m := o.(type) {
				case logres.MailBounced:
					if m.Permanent {
						fmt.Fprintln(os.Stderr, "stop mailing", m.Reference) // not the address: it is personal data
					}
				case logres.MailDropped:
					fmt.Fprintln(os.Stderr, "dropped:", m.Reason)
				case logres.MailSent, logres.MailDelivered, logres.MailComplained,
					logres.MailTypePaused, logres.MailTypeResumed:
					// nothing to do here for these; the switch names every outcome so a new one is noticed
				}
				return logres.Ack{}, nil
			})
	}
	_ = wire
}

// MailOutcomeEvents lists the event types of the platform's mail outcomes, in the contract's order.
func ExampleMailOutcomeEvents() {
	events := logres.MailOutcomeEvents()
	fmt.Println(len(events), events[0], logres.MailOutcomePattern)
	// Output: 7 platform:mail:delivery:sent platform:mail:*
}

// Metering gives the metering module its platform half (quota checks as the service account) and adds
// the declared meters to the sync. Call it in the build function after Build.
func ExampleMetering() {
	wire := func(ctx context.Context, b *fw.Boot, fc *logres.Platform, md *metering.Declared) (*metering.Meters, error) {
		return metering.Build(ctx, b, md, metering.WithPlatform(logres.Metering(fc, md)))
	}
	_ = wire
}

// WithFlags gives Build the application's declared feature flags so the sync sends them (category
// CategoryFlags). The flags module's Declared and Flags both qualify.
func ExampleWithFlags() {
	wire := func(ctx context.Context, b *fw.Boot, d *logres.Declared, fd *flags.Declared) (*logres.Platform, error) {
		return logres.Build(ctx, b, d, logres.WithFlags(fd))
	}
	_ = wire
}

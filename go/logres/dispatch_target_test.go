package logres_test

import (
	"strings"
	"testing"

	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/usecase"
)

// The address of a dispatch endpoint of this service, for a dispatch job or a durable timer the
// application sends to itself (flowcatalyst contract section 4, named dispatch endpoints):
// Platform.DispatchTarget.

const targetBaseEnv = "FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL"

func TestTheTargetOfANamedDispatchEndpointIsTheBaseTheReceiversPathAndTheName(t *testing.T) {
	var wired string
	startRig(t, rigOptions{
		env: map[string]string{targetBaseEnv: "https://orders.example.com"},
		register: func(fc *logres.Platform) error {
			if err := logres.OnDispatchNamed(fc.Receivers(), "reminders", "orders:reminders:*", ack); err != nil {
				return err
			}
			// asked once, in the build function: the use case that writes the job is given the value
			target, err := fc.DispatchTarget("reminders")
			if err != nil {
				return err
			}
			wired = target
			return nil
		},
	})
	if wired != "https://orders.example.com/fc/dispatch/reminders" {
		t.Fatalf("the target: %s", wired)
	}
	// it is a target a dispatch job accepts
	if _, err := usecase.NewDispatchJob("orders:reminders:send", wired); err != nil {
		t.Fatalf("a job to the endpoint: %v", err)
	}
}

func TestTheTargetOfADispatchEndpointFollowsTheSettings(t *testing.T) {
	for name, c := range map[string]struct {
		env      map[string]string
		endpoint string
		want     string
	}{
		"a named endpoint": {
			map[string]string{targetBaseEnv: "https://orders.example.com"},
			"reminders",
			"https://orders.example.com/fc/dispatch/reminders",
		},
		"the default endpoint": {
			map[string]string{targetBaseEnv: "https://orders.example.com"},
			"",
			"https://orders.example.com/fc/dispatch",
		},
		"a base with a trailing slash": {
			map[string]string{targetBaseEnv: "https://orders.example.com/"},
			"reminders",
			"https://orders.example.com/fc/dispatch/reminders",
		},
		"a base with a path and a trailing slash, the default endpoint": {
			map[string]string{targetBaseEnv: "https://gateway.example.com/orders/"},
			"",
			"https://gateway.example.com/orders/fc/dispatch",
		},
		"another receivers path": {
			map[string]string{targetBaseEnv: "https://orders.example.com", "FLOWCATALYST_RECEIVERS_PATH": "/hooks/platform"},
			"reminders",
			"https://orders.example.com/hooks/platform/dispatch/reminders",
		},
		"the longest name": {
			map[string]string{targetBaseEnv: "https://orders.example.com"},
			"a" + strings.Repeat("-", 62) + "z",
			"https://orders.example.com/fc/dispatch/a" + strings.Repeat("-", 62) + "z",
		},
		// nothing ties a target to a registered endpoint, and the module need not be enabled
		"a disabled module": {
			map[string]string{targetBaseEnv: "https://orders.example.com", "FLOWCATALYST_ENABLED": "false"},
			"reminders",
			"https://orders.example.com/fc/dispatch/reminders",
		},
		"receivers that are not mounted": {
			map[string]string{targetBaseEnv: "https://orders.example.com", "FLOWCATALYST_RECEIVERS_ENABLED": "false"},
			"reminders",
			"https://orders.example.com/fc/dispatch/reminders",
		},
	} {
		r := startRig(t, rigOptions{env: c.env})
		got, err := r.fc.DispatchTarget(c.endpoint)
		if err != nil || got != c.want {
			t.Errorf("%s: %q %v, want %q", name, got, err, c.want)
		}
	}
}

func TestTheTargetOfADispatchEndpointRefusesAMalformedNameAndAServiceWithoutABaseURL(t *testing.T) {
	r := startRig(t, rigOptions{env: map[string]string{targetBaseEnv: "https://orders.example.com"}})
	for _, name := range []string{"BadName", "a/b", "-reminders", "a b", "../scheduled-jobs", strings.Repeat("a", 65)} {
		got, err := r.fc.DispatchTarget(name)
		if err == nil || got != "" || !strings.Contains(err.Error(), "is malformed: use [a-z0-9][a-z0-9._-]{0,63}") {
			t.Errorf("%q: %q %v", name, got, err)
		}
	}
	// the wording is the one a registration on a malformed name gets
	_, err := r.fc.DispatchTarget("BadName")
	if reg := logres.OnDispatchNamed(r.fc.Receivers(), "BadName", evt, ack); reg == nil || err == nil || err.Error() != reg.Error() {
		t.Errorf("the target's error %q, the registration's %q", err, reg)
	}

	// no base URL: enabled or not, a named endpoint or the default one
	for name, env := range map[string]map[string]string{
		"enabled":  nil,
		"disabled": {"FLOWCATALYST_ENABLED": "false"},
	} {
		none := startRig(t, rigOptions{env: env})
		for _, endpoint := range []string{"reminders", ""} {
			got, err := none.fc.DispatchTarget(endpoint)
			if err == nil || got != "" || !strings.Contains(err.Error(), "flowcatalyst.subscription-target-base-url is not set") ||
				!strings.Contains(err.Error(), "must be an absolute URL") {
				t.Errorf("%s, endpoint %q, without a base URL: %q %v", name, endpoint, got, err)
			}
		}
	}
}

package logres_test

import (
	"errors"
	"testing"

	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
)

// Platform.PushBaseURL: the base of the platform's push gateway, which the application hands to
// the UI module so a server-rendered page can listen there (server-rendered-ui contract section 21
// rule 6).

func TestThePushBaseURLIsThePlatformsAPI(t *testing.T) {
	p := fakeplatform.Start()
	t.Cleanup(p.Close)
	// asked once, in the build function, like DispatchTarget
	var wired string
	r := startRig(t, rigOptions{
		env: map[string]string{
			"FLOWCATALYST_BASE_URL":      p.BaseURL() + "/", // a trailing slash is not kept
			"FLOWCATALYST_CLIENT_ID":     fakeplatform.ClientID,
			"FLOWCATALYST_CLIENT_SECRET": fakeplatform.ClientSecret,
		},
		register: func(fc *logres.Platform) error {
			base, err := fc.PushBaseURL()
			wired = base
			return err
		},
	})
	if want := p.BaseURL() + "/api"; wired != want {
		t.Fatalf("PushBaseURL in the build function: %q, want %q", wired, want)
	}
	if got, err := r.fc.PushBaseURL(); err != nil || got != wired {
		t.Fatalf("PushBaseURL: %q %v", got, err)
	}
}

func TestADisabledModuleHasNoPushBaseURL(t *testing.T) {
	r := startRig(t, rigOptions{env: map[string]string{"FLOWCATALYST_ENABLED": "false"}})
	if got, err := r.fc.PushBaseURL(); got != "" || !errors.Is(err, logres.ErrDisabled) {
		t.Errorf("PushBaseURL of a disabled module: %q %v", got, err)
	}
}

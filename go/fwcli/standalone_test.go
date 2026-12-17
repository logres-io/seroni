package fwcli

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestStandaloneFlagGeneratesPlatformDisabledLocalConfig(t *testing.T) {
	for _, base := range []Answers{plain, plainJava, plainRust, plainTS} {
		a := base
		a.Standalone = true
		lang := a.Lang
		if lang == "" {
			lang = LangGo
		}
		t.Run(lang, func(t *testing.T) {
			out := rendered(t, a)
			localCfg, ok := out["config/application-local.yaml"]
			if !ok {
				t.Fatal("missing config/application-local.yaml")
			}
			if !strings.Contains(string(localCfg), "enabled: false") {
				t.Fatalf("expected flowcatalyst.enabled: false in standalone local config, got:\n%s", localCfg)
			}
			var rec Record
			if err := json.Unmarshal(out[recordPath], &rec); err != nil {
				t.Fatal(err)
			}
			if !rec.Answers.Standalone {
				t.Fatalf("expected .fw/template.json answers.standalone=true")
			}
			var buf bytes.Buffer
			printNext(&buf, "svc", a)
			if strings.Contains(buf.String(), "logres start") || strings.Contains(buf.String(), "fcdev start") {
				t.Fatalf("standalone printNext should not require logres:\n%s", buf.String())
			}
		})
	}
}

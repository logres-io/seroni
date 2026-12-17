package platformadmin_test

import (
	"testing"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/logres/platformadmin"
)

// TestPayloadTextVector runs conformance/admin/payload-text.json: an event payload and an event type's
// schema are shown as the platform wrote them, not as a decoder would write them again.
func TestPayloadTextVector(t *testing.T) {
	t.Parallel()
	var v struct {
		Cases []struct {
			Name   string  `json:"name"`
			JSON   string  `json:"json"`
			Status int     `json:"status"`
			Text   *string `json:"text"`
		} `json:"cases"`
	}
	vectorFile(t, "payload-text.json", &v)
	if len(v.Cases) == 0 {
		t.Fatal("the vector has no cases")
	}
	r := startRig(t, rigOptions{declare: func(adm *admin.Declared) []platformadmin.Part {
		return []platformadmin.Part{platformadmin.DeclareCatalog(adm), platformadmin.DeclareActivity(adm)}
	}})
	held := []string{"orders:admin:*:*"}
	r.platform.RespondGet("/api/dispatch-jobs/event/ev_1", 200, `[]`)
	for _, c := range v.Cases { //nolint:paralleltest // one rig, whose platform answers change per case
		t.Run(c.Name, func(t *testing.T) {
			r.platform.RespondGet("/api/events/ev_1", 200, `{"id":"ev_1","type":"orders:a:b:c","source":"s","time":"t","data":`+c.JSON+`}`)
			r.platform.RespondGet("/api/event-types/et_1", 200,
				`{"id":"et_1","code":"orders:a:b:c","application":"orders","specVersions":[{"version":"0.9","status":"OLD"},{"version":"1.0","status":"CURRENT","schema":`+c.JSON+`}]}`)
			event, eventType := r.get("/api/admin/events/ev_1", held), r.get("/api/admin/event-types/et_1", held)
			if event.status != c.Status || eventType.status != c.Status {
				t.Fatalf("status %d and %d, want %d: %s", event.status, eventType.status, c.Status, event.body)
			}
			if c.Status != 200 {
				if code := event.tree()["error"]; code != "PLATFORM_ERROR" {
					t.Fatalf("error %v", code)
				}
				return
			}
			version, _ := eventType.tree()["versions"].([]any)[1].(map[string]any) //nolint:forcetypeassert // two versions were sent
			for what, got := range map[string]any{"data": event.tree()["data"], "schema": version["schema"]} {
				switch {
				case c.Text == nil && got != nil:
					t.Errorf("%s is %q, want none", what, got)
				case c.Text != nil && got != *c.Text:
					t.Errorf("%s is %q, want %q", what, got, *c.Text)
				}
			}
		})
	}
}

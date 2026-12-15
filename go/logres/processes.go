package logres

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"seroni.logres.io/go/process"
)

// ProcessScenario defines a Scenario declaration synced from an application to FlowCatalyst.
type ProcessScenario struct {
	Code                 string   `json:"code"`
	Name                 string   `json:"name"`
	Description          string   `json:"description,omitempty"`
	InputEventTypes      []string `json:"inputEventTypes"`
	AllowedDispatchCodes []string `json:"allowedDispatchCodes"`
	DefaultManagerCode   string   `json:"defaultManagerCode,omitempty"`
}

// ScenarioCandidate describes one selectable Process Manager flow for a (Scenario, Client).
type ScenarioCandidate struct {
	ManagerID        string `json:"managerId"`
	ManagerCode      string `json:"managerCode"`
	Name             string `json:"name"`
	Description      string `json:"description,omitempty"`
	OwnerApplication string `json:"ownerApplication"`
	OwnerAppType     string `json:"ownerApplicationType"`
	ExecutorKind     string `json:"executorKind"`
	Scope            string `json:"scope"` // DEFAULT | SHARED | CLIENT_CUSTOM
	LiveVersion      int    `json:"liveVersion"`
	Active           bool   `json:"active"`
	Mermaid          string `json:"mermaid"`
}

// ScenarioDrainingCount reports active in-flight instances still running on a previous flow.
type ScenarioDrainingCount struct {
	ManagerID       string `json:"managerId"`
	ManagerCode     string `json:"managerCode"`
	ActiveInstances int64  `json:"activeInstances"`
}

// ScenarioCandidates is the platform response for GET /api/process-managers/scenarios/{code}/candidates.
type ScenarioCandidates struct {
	Scenario        ProcessScenario         `json:"scenario"`
	ClientID        string                  `json:"clientId"`
	ActiveManagerID string                  `json:"activeManagerId,omitempty"`
	ActiveCode      string                  `json:"activeManagerCode,omitempty"`
	IsDefault       bool                    `json:"isDefault"`
	BoundBy         string                  `json:"boundBy,omitempty"`
	BoundAt         *time.Time              `json:"boundAt,omitempty"`
	Draining        []ScenarioDrainingCount `json:"draining"`
	Candidates      []ScenarioCandidate     `json:"candidates"`
}

// ProcessManagerClient calls FlowCatalyst's Process Manager & Scenario APIs using a bearer token
// provider (e.g., Platform.Client().Token).
type ProcessManagerClient struct {
	BaseURL string
	Token   func(ctx context.Context) (string, error)
	HTTP    *http.Client
}

func (c *ProcessManagerClient) httpClient() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{Timeout: 15 * time.Second}
}

func (c *ProcessManagerClient) doJSON(ctx context.Context, method, path string, reqBody, out any) error {
	var body io.Reader
	if reqBody != nil {
		b, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.Token != nil {
		tok, err := c.Token(ctx)
		if err != nil {
			return err
		}
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("flowcatalyst process-managers %s %s: HTTP %d: %s", method, path, resp.StatusCode, string(msg))
	}
	if out != nil && resp.StatusCode != http.StatusNoContent {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

// SyncScenarios syncs an application's declared Process Scenarios to the platform.
func (c *ProcessManagerClient) SyncScenarios(ctx context.Context, appCode string, scenarios []ProcessScenario) error {
	return c.doJSON(ctx, http.MethodPost, "/api/applications/"+url.PathEscape(appCode)+"/process-scenarios/sync",
		map[string]any{"scenarios": scenarios}, nil)
}

// ListCandidates fetches all available flows (default + shared + client_code custom flows)
// and active draining counts for (scenarioCode, clientID).
func (c *ProcessManagerClient) ListCandidates(ctx context.Context, scenarioCode, clientID string) (*ScenarioCandidates, error) {
	path := fmt.Sprintf("/api/process-managers/scenarios/%s/candidates?clientId=%s",
		url.PathEscape(scenarioCode), url.QueryEscape(clientID))
	var out ScenarioCandidates
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// SetScenarioBinding selects managerCode as the active flow for (clientID, scenarioCode).
func (c *ProcessManagerClient) SetScenarioBinding(ctx context.Context, clientID, scenarioCode, managerCode string) error {
	path := fmt.Sprintf("/api/clients/%s/process-scenarios/%s",
		url.PathEscape(clientID), url.PathEscape(scenarioCode))
	return c.doJSON(ctx, http.MethodPut, path, map[string]string{"managerCode": managerCode}, nil)
}

// ClearScenarioBinding reverts (clientID, scenarioCode) back to the Scenario's default flow.
func (c *ProcessManagerClient) ClearScenarioBinding(ctx context.Context, clientID, scenarioCode string) error {
	path := fmt.Sprintf("/api/clients/%s/process-scenarios/%s",
		url.PathEscape(clientID), url.PathEscape(scenarioCode))
	return c.doJSON(ctx, http.MethodDelete, path, nil, nil)
}

// DeclareProcessManagers adds every Process Manager's deterministic Mermaid diagram from reg
// into Platform's synced Process catalog definitions.
func DeclareProcessManagers(p *Platform, reg *process.Registry) {
	if p == nil || reg == nil {
		return
	}
	for _, def := range reg.Definitions() {
		code := def.Code()
		exists := false
		for _, existing := range p.catalog.processes {
			if existing.Code == code {
				exists = true
				break
			}
		}
		if exists {
			continue
		}
		tags := []string{"process-manager"}
		if sc := def.ScenarioCode(); sc != "" {
			tags = append(tags, "scenario:"+sc)
		}
		p.catalog.processes = append(p.catalog.processes, Process{
			Code:        code,
			Name:        def.Name(),
			Description: def.Description(),
			Body:        def.Mermaid(),
			DiagramType: "mermaid",
			Tags:        tags,
		})
	}
}

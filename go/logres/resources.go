package logres

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"

	"seroni.logres.io/go/mcp"
)

// WithMCP gives the module the MCP module's declaration (MCP contract section 4.4): while
// mcp.enabled is true, sync (and sync on boot) declares the endpoint to the platform as a protected
// resource, POST /api/applications/{app}/resources/sync with {uri: the canonical mcp.public-url,
// name: "{application} tools"}, as the category [CategoryResources], last. The platform then issues
// an agent a token for the endpoint (RFC 8707 resource, aud the endpoint), the only token the
// endpoint accepts. With the endpoint disabled nothing is sent.
func WithMCP(d *mcp.Declared) BuildOption { return func(c *buildConfig) { c.mcp = d } }

// The platform's refusals of a resource that the sync explains (the platform's MCP authorization
// specification, section 2.1).
const (
	codeResourceTaken    = "RESOURCE_TAKEN"
	codeResourceReserved = "RESOURCE_RESERVED"
	codeResourceInvalid  = "RESOURCE_URI_INVALID"
)

type resourceSyncItem struct {
	URI  string `json:"uri"`
	Name string `json:"name"`
}

type resourceSyncBody struct {
	Resources []resourceSyncItem `json:"resources"`
}

type resourceSyncAnswer struct {
	Created     int      `json:"created"`
	Updated     int      `json:"updated"`
	Deleted     int      `json:"deleted"`
	SyncedCodes []string `json:"syncedCodes"`
}

// syncResources sends the MCP endpoint as the application's one protected resource. The platform
// takes the payload as the set (a resource of the application not listed is deleted), so nothing is
// sent while the endpoint is disabled: a process that does not serve it (a worker with
// mcp.enabled false) never withdraws the resource another serves. A dry run reports the URI and
// makes no request. A refusal is a failed category with a message that says what to do.
func (p *Platform) syncResources(ctx context.Context, mode SyncMode) CategoryResult {
	res := CategoryResult{Category: CategoryResources}
	resource, ok, err := p.cfg.mcp.ProtectedResource(p.b)
	if err != nil {
		res.Outcome, res.Message = OutcomeFailed, "the MCP endpoint cannot be declared as a resource: "+err.Error()
		return res
	}
	if !ok {
		res.Outcome = OutcomeSkipped
		return res
	}
	res.Sent, res.Codes = 1, []string{resource.URI}
	if mode == SyncDryRun {
		res.Outcome = OutcomeWouldSync
		return res
	}
	h, err := p.client.admin()
	if err != nil {
		res.Outcome, res.Message = OutcomeFailed, err.Error()
		return res
	}
	body := resourceSyncBody{Resources: []resourceSyncItem{{URI: resource.URI, Name: resource.Name}}}
	raw, err := h.call(ctx, "POST", p.client.appPath()+"/resources/sync", nil, body)
	if err != nil {
		res.Outcome, res.Message = OutcomeFailed, resourceRefusal(resource.URI, err)
		return res
	}
	var out resourceSyncAnswer
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			res.Outcome, res.Message = OutcomeFailed, fmt.Sprintf("the platform's answer to the resources sync cannot be read: %v", err)
			return res
		}
	}
	res.Outcome = OutcomeSynced
	res.Created, res.Updated, res.Deleted = out.Created, out.Updated, out.Deleted
	if len(out.SyncedCodes) > 0 {
		res.Codes = out.SyncedCodes
	}
	return res
}

// resourceRefusal says why the platform refused the endpoint's resource and what to do.
func resourceRefusal(uri string, err error) string {
	pe, ok := errors.AsType[*PlatformError](err)
	if !ok {
		return err.Error()
	}
	said := ""
	if pe.ServerMessage() != "" {
		said = " (the platform says: " + pe.ServerMessage() + ")"
	}
	switch pe.Code() {
	case codeResourceTaken:
		return "the platform refused the MCP endpoint " + uri + " as a resource: RESOURCE_TAKEN, another application holds it" + said +
			". Set mcp.public-url to this application's own address, or have an operator resolve it; until then agents cannot get a token for the endpoint"
	case codeResourceReserved:
		return "the platform refused the MCP endpoint " + uri + " as a resource: RESOURCE_RESERVED, it is on the platform's own origin" + said +
			". Serve the endpoint at this application's own address (mcp.public-url)"
	case codeResourceInvalid:
		return "the platform refused the MCP endpoint " + uri + " as a resource: RESOURCE_URI_INVALID" + said
	}
	return err.Error() + said
}

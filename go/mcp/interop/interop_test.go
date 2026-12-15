// Package interop checks the framework's MCP endpoint against the official MCP Go SDK's client, in
// both protocol eras. It is a module of its own so that the SDK is not a dependency of the
// framework.
package interop

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/mcp"
)

type thing struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type renameBody struct {
	Name string `json:"name"`
}

var (
	read   = fw.MustPermission("things:thing:read")
	manage = fw.MustPermission("things:thing:manage")
	door   = fw.MustPermission("things:admin:mcp:call")

	thingID = httpfw.Path[string]("thingId")
	rules   = validate.Of(validate.Field("name", func(b renameBody) string { return b.Name }, validate.NotBlank()))

	getOp = httpfw.Get[thing]("/api/things/{thingId}").ID("getThing").Summary("Read a thing").
		Path(thingID).Permission(read).Build()
	renameOp = httpfw.Post[renameBody, thing]("/api/things/{thingId}/rename", rules).ID("renameThing").Summary("Rename a thing").
			Path(thingID).Permission(manage).Build()
)

type resolver struct{}

func (resolver) Resolve(r *http.Request) (fw.Context, error) {
	if r.Header.Get("Authorization") != "Bearer agent" {
		return fw.Context{}, httpfw.Unauthenticated("authentication is required")
	}
	cx, err := fw.NewContext(fw.MustClientID("acme"), fw.NewCorrelationID())
	if err != nil {
		return fw.Context{}, err
	}
	return cx.WithPrincipalOfKind(fw.MustPrincipalID("agent"), fw.PrincipalService).WithPermissions(door, read, manage), nil
}

// ResolveResource implements httpfw.ResourceResolver: the token "agent" stands for one issued for
// the endpoint (the audience rule itself is checked by the auth module's tests).
func (rv resolver) ResolveResource(r *http.Request, _ httpfw.ResourceAudience) (fw.Context, error) {
	return rv.Resolve(r)
}

// bearer adds the agent's token to every request.
type bearer struct{ token string }

func (b bearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	if b.token != "" {
		r.Header.Set("Authorization", "Bearer "+b.token)
	}
	return http.DefaultTransport.RoundTrip(r)
}

func serve(t *testing.T) string {
	t.Helper()
	env := map[string]string{
		"APP_ENV": "test", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0", "MCP_ENABLED": "true",
		"MCP_PUBLIC_URL": "http://127.0.0.1/mcp", "MCP_AUTHORIZATION_SERVER": "http://127.0.0.1",
	}
	app := fw.New("things", fw.WithEnvironment(env), fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard))
	web := httpfw.Declare(app)
	web.Operations(getOp, renameOp)
	agents := mcp.Declare(app, web)
	agents.Tools(
		mcp.ToolFor(getOp, "get_thing", "Read one thing by its id."),
		mcp.ToolFor(renameOp, "rename_thing", "Give a thing a new name.").Writes().Idempotent(),
	)
	agents.Instructions("Things, for a test.")
	var base string
	run, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		rt := httpfw.NewRoutes("things")
		rt.Bind(httpfw.Handle(getOp, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (thing, error) {
			if thingID.Value(in.Params) == "missing" {
				return thing{}, httpfw.NotFound("there is no such thing")
			}
			return thing{ID: thingID.Value(in.Params), Name: "A thing"}, nil
		}))
		rt.Bind(httpfw.Handle(renameOp, func(_ context.Context, _ fw.Context, in httpfw.In[renameBody]) (thing, error) {
			return thing{ID: thingID.Value(in.Params), Name: in.Body.Name}, nil
		}))
		routes, err := agents.Build(b, mcp.Options{Limit: func(next httpfw.HandlerFunc) httpfw.HandlerFunc { return next }})
		if err != nil {
			return nil, err
		}
		srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{rt, routes}, httpfw.WithResolver(resolver{}))
		if err != nil {
			return nil, err
		}
		b.OnStarted("port", func(context.Context) error {
			base = fmt.Sprintf("http://127.0.0.1:%d", srv.Port())
			return nil
		})
		return srv, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return base
}

func connect(t *testing.T, base, token, version string) (*sdk.ClientSession, error) {
	t.Helper()
	client := sdk.NewClient(&sdk.Implementation{Name: "interop", Version: "1"}, nil)
	transport := &sdk.StreamableClientTransport{
		Endpoint: base + "/mcp", HTTPClient: &http.Client{Transport: bearer{token}}, DisableStandaloneSSE: true,
	}
	return client.Connect(t.Context(), transport, &sdk.ClientSessionOptions{ProtocolVersion: version})
}

func textOf(t *testing.T, res *sdk.CallToolResult) string {
	t.Helper()
	if len(res.Content) == 0 {
		t.Fatal("no content")
	}
	tc, ok := res.Content[0].(*sdk.TextContent)
	if !ok {
		t.Fatalf("content is a %T", res.Content[0])
	}
	return tc.Text
}

func TestTheOfficialClientListsAndCallsToolsInBothEras(t *testing.T) {
	base := serve(t)
	for _, version := range []string{"2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"} {
		t.Run(version, func(t *testing.T) {
			session, err := connect(t, base, "agent", version)
			if err != nil {
				t.Fatalf("connect: %v", err)
			}
			defer session.Close()
			init := session.InitializeResult()
			if init == nil || init.Capabilities == nil || init.Capabilities.Tools == nil || init.Instructions != "Things, for a test." {
				t.Errorf("what the server said of itself: %+v", init)
			}
			if init != nil && init.ProtocolVersion != version {
				t.Errorf("negotiated %q, asked for %q", init.ProtocolVersion, version)
			}
			list, err := session.ListTools(t.Context(), nil)
			if err != nil {
				t.Fatalf("tools/list: %v", err)
			}
			if len(list.Tools) != 2 || list.Tools[0].Name != "get_thing" || list.Tools[1].Name != "rename_thing" {
				t.Fatalf("the tools: %+v", list.Tools)
			}
			get, rename := list.Tools[0], list.Tools[1]
			if get.Title != "Read a thing" || get.Annotations == nil || !get.Annotations.ReadOnlyHint || get.InputSchema == nil || get.OutputSchema == nil {
				t.Errorf("get_thing: %+v", get)
			}
			if rename.Annotations == nil || rename.Annotations.ReadOnlyHint || !rename.Annotations.IdempotentHint ||
				rename.Annotations.DestructiveHint == nil || *rename.Annotations.DestructiveHint {
				t.Errorf("rename_thing's hints: %+v", rename.Annotations)
			}

			res, err := session.CallTool(t.Context(), &sdk.CallToolParams{Name: "get_thing", Arguments: map[string]any{"thingId": "th_1"}})
			if err != nil {
				t.Fatalf("get_thing: %v", err)
			}
			if res.IsError || textOf(t, res) != `{"id":"th_1","name":"A thing"}` {
				t.Errorf("get_thing: %+v %s", res, textOf(t, res))
			}
			if m, ok := res.StructuredContent.(map[string]any); !ok || m["id"] != "th_1" {
				t.Errorf("the structured content: %#v", res.StructuredContent)
			}

			res, err = session.CallTool(t.Context(), &sdk.CallToolParams{
				Name: "rename_thing", Arguments: map[string]any{"thingId": "th_1", "body": map[string]any{"name": "Lamp"}},
			})
			if err != nil || res.IsError || textOf(t, res) != `{"id":"th_1","name":"Lamp"}` {
				t.Errorf("rename_thing: %v %+v", err, res)
			}

			// a refusal of the operation reaches the model as a tool error, not as a protocol error
			res, err = session.CallTool(t.Context(), &sdk.CallToolParams{Name: "get_thing", Arguments: map[string]any{"thingId": "missing"}})
			if err != nil || !res.IsError || !strings.Contains(textOf(t, res), `"error":"NOT_FOUND"`) {
				t.Errorf("a missing thing: %v %+v", err, res)
			}
			res, err = session.CallTool(t.Context(), &sdk.CallToolParams{
				Name: "rename_thing", Arguments: map[string]any{"thingId": "th_1", "body": map[string]any{"name": " "}},
			})
			if err != nil || !res.IsError || !strings.Contains(textOf(t, res), `"name":"NOT_BLANK`) {
				t.Errorf("a blank name: %v %+v", err, res)
			}
			if _, err = session.CallTool(t.Context(), &sdk.CallToolParams{Name: "no_such_tool"}); err == nil || !strings.Contains(err.Error(), "Unknown tool") {
				t.Errorf("an unknown tool: %v", err)
			}
		})
	}
}

func TestTheOfficialClientIsRefusedWithoutAToken(t *testing.T) {
	base := serve(t)
	if session, err := connect(t, base, "", ""); err == nil {
		_ = session.Close()
		t.Fatal("connected without a token")
	}
	if session, err := connect(t, base, "stolen", ""); err == nil {
		_ = session.Close()
		t.Fatal("connected with a token the application does not know")
	}
}

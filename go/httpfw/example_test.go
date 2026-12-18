package httpfw_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
)

// Wire types are plain structs with JSON tags; the OpenAPI document is written from them.
type (
	ShipmentView struct {
		ID      string `json:"id"`
		Carrier string `json:"carrier"`
		Status  string `json:"status"`
	}
	BookShipmentBody struct {
		Carrier string `json:"carrier"`
	}
)

var (
	bookRules = validate.Of(
		validate.FieldOf(func(b *BookShipmentBody) *string { return &b.Carrier }, validate.NotBlank(), validate.OneOf("dhl", "ups")),
	)
	shipmentID = httpfw.Path[string]("shipmentId")
	limit      = httpfw.Query[int32]("limit").Default(20)

	// Shipments is the group every shipment operation shares: prefix, tag and a documented 404.
	Shipments = httpfw.NewGroup("/api/shipments").Tag("shipments")
	Shipment  = Shipments.Group("/{shipmentId}").Path(shipmentID).
			Error(404, "SHIPMENT_NOT_FOUND", "there is no such shipment")

	GetShipmentOp = httpfw.Get[ShipmentView](Shipment.At("")).ID("getShipment").Summary("Read a shipment").Build()
	BookShipOp    = httpfw.Post[BookShipmentBody, ShipmentView](Shipments.At(""), bookRules).
			ID("bookShipment").Summary("Book a shipment").Status(http.StatusCreated).Build()
	ListOp = httpfw.Get[[]ShipmentView](Shipments.At("")).ID("listShipments").Query(limit).Build()
)

// serve sends one request through a compiled dispatcher and prints the status and body.
func serve(d *httpfw.Dispatcher, method, target, body string) {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	d.ServeHTTP(w, r)
	out, _ := io.ReadAll(w.Result().Body)
	fmt.Println(w.Code, strings.TrimSpace(string(out)))
}

// A typed operation is a value written once with a builder: the method and path, the body
// validator, the response type, an id and the errors it may answer. The OpenAPI document, the
// router and MCP tools all read this one value.
func ExampleGet() {
	op := httpfw.Get[ShipmentView]("/api/shipments/{shipmentId}").
		ID("getShipment").Summary("Read a shipment").
		Path(shipmentID).Tag("shipments").
		Error(404, "SHIPMENT_NOT_FOUND", "there is no such shipment").Build()
	fmt.Println(op.ID(), op.Info().Method, op.Info().Pattern)
	// Output: getShipment GET /api/shipments/{shipmentId}
}

// Post, Put and Patch take the body validator; PostNoBody and Delete have no body, and an
// operation's Status sets the success status.
func ExamplePost() {
	op := httpfw.Post[BookShipmentBody, ShipmentView]("/api/shipments", bookRules).
		ID("bookShipment").Status(http.StatusCreated).Build()
	fmt.Println(op.Info().Method, op.Info().Pattern)
	// Output: POST /api/shipments
}

// PostNoBody is a POST that takes no body, such as an action on a resource.
func ExamplePostNoBody() {
	op := httpfw.PostNoBody[ShipmentView]("/api/shipments/{shipmentId}/dispatch").
		ID("dispatchShipment").Path(shipmentID).Build()
	fmt.Println(op.Info().Method, op.Info().Pattern)
	// Output: POST /api/shipments/{shipmentId}/dispatch
}

// Put replaces a resource from a validated body.
func ExamplePut() {
	op := httpfw.Put[BookShipmentBody, ShipmentView]("/api/shipments/{shipmentId}", bookRules).
		ID("replaceShipment").Path(shipmentID).Build()
	fmt.Println(op.Info().Method)
	// Output: PUT
}

// Patch changes part of a resource from a validated body.
func ExamplePatch() {
	op := httpfw.Patch[BookShipmentBody, ShipmentView]("/api/shipments/{shipmentId}", bookRules).
		ID("amendShipment").Path(shipmentID).Build()
	fmt.Println(op.Info().Method)
	// Output: PATCH
}

// Delete is a DELETE without a body.
func ExampleDelete() {
	op := httpfw.Delete[httpfw.NoBody]("/api/shipments/{shipmentId}").
		ID("cancelShipment").Path(shipmentID).Status(http.StatusNoContent).Build()
	fmt.Println(op.Info().Method, op.Info().ID)
	// Output: DELETE cancelShipment
}

// A Group holds what its operations share: the prefix, a tag, a permission, path parameters and
// documented errors. Group.At builds an operation's path from it.
func ExampleNewGroup() {
	read := fw.MustPermission("shipping:shipment:read")
	shipments := httpfw.NewGroup("/api/shipments").Tag("shipments").Permission(read)
	one := shipments.Group("/{shipmentId}").Path(shipmentID)
	op := httpfw.Get[ShipmentView](one.At("")).ID("getShipment").Build()
	fmt.Println(shipments.Prefix(), one.Prefix())
	fmt.Println(op.Info().Pattern, op.Info().Permission, op.Info().Group)
	// Output:
	// /api/shipments /api/shipments/{shipmentId}
	// /api/shipments/{shipmentId} shipping:shipment:read /api/shipments/{shipmentId}
}

// Path and Query declare typed parameters; the handler reads them from In.Params with Value.
// A query parameter is required, has a default, is Optional or a List.
func ExampleQuery() {
	status := httpfw.Query[string]("status").Optional()
	tags := httpfw.Query[string]("tag").List()
	op := httpfw.Get[[]ShipmentView]("/api/shipments").ID("listShipments").Query(limit, status, tags).Build()

	d, err := httpfw.Compile([]*httpfw.Routes{func() *httpfw.Routes {
		rt := httpfw.NewRoutes("shipping")
		rt.Bind(httpfw.Handle(op, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) ([]ShipmentView, error) {
			st, filtered := status.Value(in.Params)
			fmt.Println(limit.Value(in.Params), st, filtered, tags.Value(in.Params))
			return nil, nil
		}))
		return rt
	}()})
	if err != nil {
		panic(err)
	}
	serve(d, "GET", "/api/shipments?status=open&tag=a&tag=b", "")
	// Output:
	// 20 open true [a b]
	// 200 []
}

// Handle ties an operation to its handler; Routes.Bind registers the pair and Compile checks all
// the tables together and builds the Dispatcher, an http.Handler. Here the handler returns a value
// directly; a failure is a returned error.
func ExampleHandle() {
	rt := httpfw.NewRoutes("shipping")
	rt.Bind(httpfw.Handle(GetShipmentOp, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (ShipmentView, error) {
		id := shipmentID.Value(in.Params)
		if id != "s-1" {
			return ShipmentView{}, httpfw.NotFound("no shipment " + id)
		}
		return ShipmentView{ID: id, Carrier: "dhl", Status: "BOOKED"}, nil
	}))
	d, err := httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithLogger(slog.New(slog.NewTextHandler(io.Discard, nil))))
	if err != nil {
		panic(err)
	}
	serve(d, "GET", "/api/shipments/s-1", "")
	serve(d, "GET", "/api/shipments/s-2", "")
	// Output:
	// 200 {"id":"s-1","carrier":"dhl","status":"BOOKED"}
	// 404 {"error":"NOT_FOUND","message":"no shipment s-2"}
}

// A body is decoded strictly and checked by the operation's validator before the handler runs;
// every field error comes back at once.
func ExampleCompile() {
	rt := httpfw.NewRoutes("shipping")
	rt.Bind(httpfw.Handle(BookShipOp, func(_ context.Context, _ fw.Context, in httpfw.In[BookShipmentBody]) (ShipmentView, error) {
		return ShipmentView{ID: "s-9", Carrier: in.Body.Carrier, Status: "BOOKED"}, nil
	}))
	d, err := httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithDeclared(BookShipOp), httpfw.WithMaxBodyBytes(64<<10))
	if err != nil {
		panic(err)
	}
	serve(d, "POST", "/api/shipments", `{"carrier":"dhl"}`)
	serve(d, "POST", "/api/shipments", `{"carrier":"post"}`)
	// Output:
	// 201 {"id":"s-9","carrier":"dhl","status":"BOOKED"}
	// 400 {"error":"VALIDATION","message":"request is invalid","details":{"carrier":"NOT_ONE_OF: must be one of: dhl, ups"}}
}

// Handler errors become the error envelope. NewError, NotFound, Forbidden, Unauthenticated and
// Validation make the common ones; an ErrorSpec declares an expected error once, for the
// operation's documentation and for the handler that returns it.
func ExampleNewErrorSpec() {
	staleShipment := httpfw.NewErrorSpec(409, "STALE_SHIPMENT", "the shipment was changed by someone else")
	op := httpfw.Post[BookShipmentBody, ShipmentView]("/api/shipments", bookRules).
		ID("bookShipment").ErrorSpec(staleShipment).Build()

	rt := httpfw.NewRoutes("shipping")
	rt.Bind(httpfw.Handle(op, func(context.Context, fw.Context, httpfw.In[BookShipmentBody]) (ShipmentView, error) {
		return ShipmentView{}, staleShipment.WithMessage("reload shipment s-1 and try again")
	}))
	d, err := httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithDeclared(op))
	if err != nil {
		panic(err)
	}
	serve(d, "POST", "/api/shipments", `{"carrier":"ups"}`)
	// Output: 409 {"error":"STALE_SHIPMENT","message":"reload shipment s-1 and try again"}
}

// NewError builds an error with a status, a code, a message and optional details; Forbidden,
// Unauthenticated and Validation are the common shapes.
func ExampleNewError() {
	err := httpfw.NewError(422, "CARRIER_CLOSED", "the carrier is closed today",
		httpfw.Detail{Key: "carrier", Value: "dhl"})
	fmt.Println(err.Status(), err.Code(), err.Details())
	fmt.Println(httpfw.Forbidden("NOT_YOURS", "not your shipment").Status(),
		httpfw.Unauthenticated("sign in").Status(), httpfw.Validation("bad").Status(), httpfw.NotFound("x").Code())
	// Output:
	// 422 CARRIER_CLOSED map[carrier:dhl]
	// 403 401 400 NOT_FOUND
}

// Routes.Handle registers a plain handler for a path that is not a typed operation: a page, a
// webhook, a download. The pattern carries the method ("GET /health-page"). A handler returns an
// error and the framework answers it; JSON, Text, HTML, Bytes, Redirect and NoContent write
// the success.
func ExampleRoutes_Handle() {
	rt := httpfw.NewRoutes("pages")
	rt.Handle("GET /shipments/{id}/label", func(w http.ResponseWriter, r *http.Request) error {
		return httpfw.JSON(w, 200, map[string]string{"label": "LBL-" + r.PathValue("id")})
	})
	rt.Handle("GET /old-labels", func(w http.ResponseWriter, _ *http.Request) error {
		httpfw.Redirect(w, "/shipments")
		return nil
	})
	d, err := httpfw.Compile([]*httpfw.Routes{rt})
	if err != nil {
		panic(err)
	}
	serve(d, "GET", "/shipments/s-1/label", "")
	// Output: 200 {"label":"LBL-s-1"}
}

// Routes.Use wraps every route of one table with middleware: a Middleware takes the next handler
// and returns a handler.
func ExampleRoutes_Use() {
	rt := httpfw.NewRoutes("pages")
	rt.Use(func(next httpfw.HandlerFunc) httpfw.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) error {
			w.Header().Set("X-Served-By", "shipping")
			return next(w, r)
		}
	})
	rt.Handle("GET /ping", func(w http.ResponseWriter, _ *http.Request) error {
		httpfw.Text(w, 200, "pong")
		return nil
	})
	d, err := httpfw.Compile([]*httpfw.Routes{rt})
	if err != nil {
		panic(err)
	}
	w := httptest.NewRecorder()
	d.ServeHTTP(w, httptest.NewRequest("GET", "/ping", nil))
	fmt.Println(w.Code, w.Header().Get("X-Served-By"), w.Body.String())
	// Output: 200 shipping pong
}

// Route options: With adds route middleware, MaxBody lowers the body limit, AcceptForms lets a
// route take form posts and Options combines several. A route that needs a signed-in caller uses
// HandleContext, which gives the handler the resolved fw.Context.
func ExampleRoutes_HandleContext() {
	var resolver httpfw.ContextResolver // the sessions module's resolver, in a real application
	rt := httpfw.NewRoutes("pages")
	rt.HandleContext("POST /shipments/import", func(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
		httpfw.Text(w, 200, "imported for "+cx.Client().String())
		return nil
	}, httpfw.Options(httpfw.MaxBody(1<<20), httpfw.AcceptForms()))
	_, _ = httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithResolver(resolver))
}

// WriteError is how a hand-written handler answers a failure it has handled itself; the response
// helpers JSON, Text, HTML, Bytes, NoContent and Redirect write success.
func ExampleWriteError() {
	w := httptest.NewRecorder()
	httpfw.WriteError(w, httpfw.NotFound("no such shipment"))
	fmt.Println(w.Code)
	w = httptest.NewRecorder()
	httpfw.HTML(w, 200, "<p>ok</p>")
	fmt.Println(w.Code, w.Header().Get("Content-Type"))
	w = httptest.NewRecorder()
	httpfw.NoContent(w)
	fmt.Println(w.Code)
	// Output:
	// 404
	// 200 text/html; charset=utf-8
	// 204
}

// DecodeJSON reads a request body strictly, QueryValue and QueryValues read the query string:
// the tools of a hand-written handler, which only work inside the dispatcher.
func ExampleDecodeJSON() {
	rt := httpfw.NewRoutes("imports")
	rt.Handle("POST /import", func(w http.ResponseWriter, r *http.Request) error {
		body, err := httpfw.DecodeJSON[BookShipmentBody](r)
		if err != nil {
			return err
		}
		mode, _, err := httpfw.QueryValue(r, "mode")
		if err != nil {
			return err
		}
		httpfw.Text(w, 200, body.Carrier+" "+mode)
		return nil
	})
	d, err := httpfw.Compile([]*httpfw.Routes{rt})
	if err != nil {
		panic(err)
	}
	serve(d, "POST", "/import?mode=dry", `{"carrier":"dhl"}`)
	// Output: 200 dhl dry
}

// CSRF guards: SessionsGuard is applied by the sessions module; PublicFormGuard is for an
// application's own public unsafe routes, such as a sign-up form.
func ExamplePublicFormGuard() {
	base, err := url.Parse("https://shop.acme.example")
	if err != nil {
		fmt.Println(err)
		return
	}
	guard := httpfw.PublicFormGuard(base)
	rt := httpfw.NewRoutes("signup")
	rt.Handle("POST /signup", func(w http.ResponseWriter, _ *http.Request) error {
		httpfw.NoContent(w)
		return nil
	}, httpfw.With(guard.Middleware(), httpfw.SecurityHeaders()), httpfw.AcceptForms())
	_, _ = httpfw.Compile([]*httpfw.Routes{rt})
}

// NewServer builds the HTTP server in an fw module's build function; the options carry the
// resolver, tracing and metrics.
func ExampleNewServer() {
	build := func(b *fw.Boot, web *httpfw.Declared, routes []*httpfw.Routes, resolver httpfw.ContextResolver) error {
		srv, err := httpfw.NewServer(b, web, routes, httpfw.WithResolver(resolver), httpfw.WithEnvironment("production"))
		_ = srv
		return err
	}
	_ = build
}

// Declare runs at declaration time: it adds the http.* settings, and the application declares its
// operations and the OpenAPI document's title before Launch, so the openapi command needs no
// configuration or database.
func ExampleDeclare() {
	declare := func(app *fw.App) *httpfw.Declared {
		web := httpfw.Declare(app)
		web.Info("shipping", "1")
		web.Operations(GetShipmentOp, BookShipOp, ListOp)
		httpfw.NameType[ShipmentView](web, "Shipment")
		return web
	}
	_ = declare
}

// OpenAPI writes the document of the declared operations without a database, configuration or
// network, which is what the openapi command prints. Problems (a path parameter missing from the
// pattern, an operation declared twice) come back as a list.
func ExampleDeclared_OpenAPI() {
	app := fw.New("shipping")
	web := httpfw.Declare(app)
	web.Info("shipping", "1")
	web.Operations(GetShipmentOp, BookShipOp)
	httpfw.NameType[ShipmentView](web, "Shipment")

	doc, problems := web.OpenAPI()
	fmt.Println(len(problems), strings.Contains(string(doc), `"operationId": "getShipment"`) || strings.Contains(string(doc), `"operationId":"getShipment"`))
	fmt.Println(web.Declares(GetShipmentOp), len(web.Problems()))
	// Output:
	// 0 true
	// true 0
}

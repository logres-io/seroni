package sampleitem

import (
	"context"
	"net/http"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// View is a sample item on the wire. The wire types are separate from the aggregate:
// the OpenAPI document is written from them, and a change to the aggregate does not change the API
// by accident.
type View struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	Status    Status    `json:"status"`
	Flagged   bool      `json:"flagged"`
	Version   int64     `json:"version"`
	OpenedAt  time.Time `json:"openedAt"`
	ChangedAt time.Time `json:"changedAt"`
}

// Page is one page of a list: NextCursor goes in as after for the next page, and is absent on the
// last one.
type Page[T any] struct {
	Items      []T     `json:"items"`
	NextCursor *string `json:"nextCursor,omitzero"`
}

// MaxPageSize is the most rows a page has.
const MaxPageSize = 100

// BadCursor is the code of a list call whose after is not a sample item id.
const BadCursor = "BAD_CURSOR"

var (
	statusParam = httpfw.Query[Status]("status").Optional()
	limitParam  = httpfw.Query[int32]("limit").Default(25)
	afterParam  = httpfw.Query[string]("after").Optional()
)

// SampleItems is the group of the JSON operations: the prefix, the tag and the read permission
// they share. A write names its own permission.
var SampleItems = httpfw.NewGroup("/api/sample-items").Tag("sample-items").Permission(Read)

// The JSON operations: values written once, declared by [DeclareAPI] for the OpenAPI document and
// bound by [API.Bind]. Each names the errors it can answer with.
var (
	// ListOp is GET /api/sample-items.
	ListOp = httpfw.Get[Page[View]](SampleItems.At("")).
		ID("listSampleItems").Summary("List the client's sample items, newest first").
		Query(statusParam, limitParam, afterParam).
		Error(http.StatusBadRequest, BadCursor, "after is not the id of a sample item").Build()

	// OpenOp is POST /api/sample-items.
	OpenOp = httpfw.Post[OpenBody, View](SampleItems.At(""), OpenRules).
		ID("openSampleItem").Summary("Open a sample item").
		Status(http.StatusCreated).Permission(Manage).Build()
)

// DeclareAPI declares the operations at declaration time, so `openapi` writes the document with no
// database and no configuration, and names their types in it.
func DeclareAPI(web *httpfw.Declared) {
	httpfw.NameType[View](web, "SampleItem")
	httpfw.NameType[Page[View]](web, "SampleItemPage")
	httpfw.NameType[OpenBody](web, "OpenSampleItemBody")
	web.Operations(ListOp, OpenOp)
}

// API serves the JSON operations. A write runs a use case; a failed one is answered with its
// error, which the framework maps to its status and code.
type API struct {
	UseCases *UseCases
	DB       *database.DB
	Store    Store
}

// Bind binds the operations to a route table.
func (a *API) Bind(rt *httpfw.Routes) {
	rt.Bind(httpfw.Handle(ListOp, a.list))
	rt.Bind(httpfw.Handle(OpenOp, a.open))
}

func (a *API) list(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (Page[View], error) {
	status, _ := statusParam.Value(in.Params)
	after, _ := afterParam.Value(in.Params)
	if _, ok := ParseID(after); after != "" && !ok {
		return Page[View]{}, httpfw.NewError(http.StatusBadRequest, BadCursor, "after is not the id of a sample item")
	}
	size := int(max(1, min(limitParam.Value(in.Params), MaxPageSize)))
	items, more, err := List(ctx, a.DB, cx.Client(), status, after, size)
	if err != nil {
		return Page[View]{}, err
	}
	page := Page[View]{Items: make([]View, 0, len(items))}
	for _, l := range items {
		page.Items = append(page.Items, viewOf(l.Item, l.Version))
	}
	if more {
		next := page.Items[len(page.Items)-1].ID
		page.NextCursor = &next
	}
	return page, nil
}

func (a *API) open(ctx context.Context, cx fw.Context, in httpfw.In[OpenBody]) (View, error) {
	done, err := a.UseCases.Open.Run(ctx, cx, OpenCmd(in.Body))
	if err != nil {
		return View{}, err
	}
	ev, _ := done.Event()
	itemID, _ := ParseID(ev.ID)
	loaded, found, err := a.Store.Find(ctx, a.DB, cx.Client(), itemID)
	if err != nil {
		return View{}, err
	}
	if !found {
		return View{}, notFound()
	}
	return viewOf(loaded.Get(), loaded.Version()), nil
}

func viewOf(s SampleItem, version int64) View {
	return View{
		ID: s.ID.String(), Title: s.Title, Status: s.Status, Flagged: s.Flagged, Version: version,
		OpenedAt: s.OpenedAt, ChangedAt: s.ChangedAt,
	}
}

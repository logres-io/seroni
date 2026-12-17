package a

import (
	"context"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

var (
	idParam     = httpfw.Path[string]("id")
	statusQuery = httpfw.Query[string]("status").Optional()
	limitQuery  = httpfw.Query[int32]("limit").Default(20)
)

var getOp = httpfw.Get[httpfw.NoBody]("/api/items/{id}").
	ID("getItem").Summary("Get").Tag("items").
	Path(idParam).Build()

var listOp = httpfw.Get[httpfw.NoBody]("/api/items").
	ID("listItems").Summary("List").Tag("items").
	Query(statusQuery).Build()

type api struct{}

func (a *api) get(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
	_ = idParam.Value(in.Params)
	_, _ = statusQuery.Value(in.Params) // want `parameter statusQuery is read via Value\(in\.Params\) but not declared on operation getOp`
	return httpfw.NoBody{}, nil
}

func (a *api) bind(rt *httpfw.Routes) {
	rt.Bind(httpfw.Handle(getOp, a.get))
	rt.Bind(httpfw.Handle(listOp, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		_, _ = statusQuery.Value(in.Params)
		_ = limitQuery.Value(in.Params) // want `parameter limitQuery is read via Value\(in\.Params\) but not declared on operation listOp`
		return httpfw.NoBody{}, nil
	}))
}

var (
	items = httpfw.NewGroup("/api/boxes").Tag("boxes")
	item  = items.Group("/{id}").Path(idParam)

	openOp = httpfw.Get[httpfw.NoBody](item.At("/open")).ID("openBox").Build()
	sealOp = httpfw.Get[httpfw.NoBody](items.At("/seal")).ID("sealBox").Build()
)

func (a *api) bindGroups(rt *httpfw.Routes) {
	rt.Bind(httpfw.Handle(openOp, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		_ = idParam.Value(in.Params) // declared by the group
		return httpfw.NoBody{}, nil
	}))
	rt.Bind(httpfw.Handle(sealOp, func(_ context.Context, _ fw.Context, in httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		_ = idParam.Value(in.Params) // want `parameter idParam is read via Value\(in\.Params\) but not declared on operation sealOp`
		return httpfw.NoBody{}, nil
	}))
}

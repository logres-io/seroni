package fwtest_test

import (
	"context"
	"net/http"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
)

type createItemBody struct {
	Name string `json:"name"`
}

type itemView struct {
	Client string `json:"client"`
	Name   string `json:"name"`
}

func TestClientInMemoryRequestsCookiesAndAssertions(t *testing.T) {
	t.Parallel()
	createOp := httpfw.Post[createItemBody, itemView]("/items", validate.For(func(b *createItemBody) []validate.FieldRule {
		return []validate.FieldRule{
			validate.Bind(&b.Name, validate.NotBlank()),
		}
	})).ID("createItem").Tag("items").Status(http.StatusCreated).RequiresContext().Build()

	rt := httpfw.NewRoutes("test")
	rt.Bind(httpfw.Handle(createOp, func(_ context.Context, cx fw.Context, in httpfw.In[createItemBody]) (itemView, error) {
		return itemView{Client: cx.Client().String(), Name: in.Body.Name}, nil
	}))
	rt.Handle("POST /cookie", func(w http.ResponseWriter, _ *http.Request) error {
		http.SetCookie(w, &http.Cookie{Name: "sid", Value: "abc", Path: "/"})
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
	rt.Handle("GET /cookie", func(w http.ResponseWriter, r *http.Request) error {
		ck, err := r.Cookie("sid")
		if err != nil {
			return httpfw.NotFound("no cookie")
		}
		return httpfw.JSON(w, http.StatusOK, map[string]string{"sid": ck.Value})
	})

	disp, err := httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithResolver(fwtest.ContextResolver()))
	if err != nil {
		t.Fatal(err)
	}

	c := fwtest.NewClient(t, disp)
	// Missing context -> 401 UNAUTHENTICATED.
	c.Post("/items", createItemBody{Name: "widget"}).AssertError(http.StatusUnauthorized, "UNAUTHENTICATED")

	// Acting as a client -> 201 + JSON decode, and validation error assertion.
	acme := c.As(fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("prn_ann")))
	got := fwtest.DecodeJSON[itemView](acme.Post("/items", createItemBody{Name: "widget"}).AssertCreated())
	if got.Client != "acme" || got.Name != "widget" {
		t.Fatalf("got %+v", got)
	}
	acme.Post("/items", createItemBody{Name: "  "}).AssertValidationError("name")

	// Cookie jar persists across requests on the same Client.
	c.Post("/cookie", nil).AssertNoContent()
	res := fwtest.DecodeJSON[map[string]string](c.Get("/cookie").AssertOK())
	if res["sid"] != "abc" {
		t.Fatalf("cookie response = %v", res)
	}
}

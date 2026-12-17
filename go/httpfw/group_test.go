package httpfw_test

import (
	"context"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/openapi"
)

var (
	gStale    = httpfw.NewErrorSpec(409, "STALE", "changed by someone else")
	gNotFound = httpfw.NewErrorSpec(404, "BOX_NOT_FOUND", "there is no such box")

	boxes = httpfw.NewGroup("/api/boxes").Tag("boxes").Permission(read).ErrorSpec(gStale)
	box   = boxes.Group("/{id}").Path(pID).ErrorSpec(gNotFound)

	listBoxes = httpfw.Get[itemView](boxes.At("")).ID("listBoxes").Build()
	getBox    = httpfw.Get[itemView](box.At("")).ID("getBox").Tag("extra").Build()
	openBox   = httpfw.Post[itemBody, itemView](box.At("/open"), itemRules).ID("openBox").
			Permission(manage).Error(409, "STALE", "opened by someone else").Build()
)

func TestAnOperationInAGroupTakesItsPrefixAndDefaults(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		op         httpfw.Described
		pattern    string
		permission string
		group      string
	}{
		{listBoxes, "/api/boxes", "items:item:read", "/api/boxes"},
		{getBox, "/api/boxes/{id}", "items:item:read", "/api/boxes/{id}"},
		{openBox, "/api/boxes/{id}/open", "items:item:manage", "/api/boxes/{id}"},
	} {
		info := c.op.Info()
		if info.Pattern != c.pattern || info.Permission.String() != c.permission || info.Group != c.group {
			t.Errorf("%s: got %s %s %s", info.ID, info.Pattern, info.Permission, info.Group)
		}
	}
}

func TestAGroupDocumentsItsTagsAndErrorsAndAnOperationOverridesAnError(t *testing.T) {
	t.Parallel()
	web := httpfw.Declare(fw.New("boxes"))
	web.Info("boxes", "1")
	web.Security("auth", "bearer", openapi.Bearer("JWT"))
	web.Operations(listBoxes, getBox, openBox)
	doc, problems := web.OpenAPI()
	if len(problems) > 0 {
		t.Fatalf("problems: %v", problems)
	}
	text := strings.Join(strings.Fields(string(doc)), "")
	for _, want := range []string{
		`"/api/boxes/{id}/open"`,
		`"tags":["boxes","extra"]`,
		"thereisnosuchbox",
		"openedbysomeoneelse",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %s in the document", want)
		}
	}
	// listBoxes and getBox document the group's STALE; openBox documents its own instead
	if n := strings.Count(text, "changedbysomeoneelse"); n != 2 {
		t.Errorf("the group's STALE should be documented by two operations, got %d", n)
	}
}

func TestAGroupsRouteOptionsApplyWhenItsOperationsAreBound(t *testing.T) {
	t.Parallel()
	small := httpfw.NewGroup("/api/small").With(httpfw.MaxBody(8))
	op := httpfw.Post[itemBody, itemView](small.At("/items"), itemRules).ID("smallItem").Build()
	rt := httpfw.NewRoutes("small")
	rt.Bind(httpfw.Handle(op, func(context.Context, fw.Context, httpfw.In[itemBody]) (itemView, error) {
		return itemView{ID: "1", Colour: "RED"}, nil
	}))
	d := compile(t, []httpfw.Option{httpfw.WithDeclared(op)}, rt)
	r := do(d, "POST", "/api/small/items", `{"name":"a long enough body","qty":1}`, "Content-Type", "application/json")
	if r.status != 413 {
		t.Errorf("got %d %s", r.status, r.body)
	}
}

func TestAnOperationCannotLiftTheGroupsOperatorsOnly(t *testing.T) {
	t.Parallel()
	ops := httpfw.NewGroup("/api/ops").OperatorsOnly()
	op := httpfw.Get[itemView](ops.At("/x")).ID("opsX").Permission(read).Build()
	if !op.Info().OperatorsOnly {
		t.Error("the operation lost the group's OperatorsOnly")
	}
}

func TestANestedGroupIsUnchangedWhenItsParentIsExtended(t *testing.T) {
	t.Parallel()
	parent := httpfw.NewGroup("/api/p")
	child := parent.Group("/c")
	_ = parent.Tag("later").Permission(manage)
	op := httpfw.Get[itemView](child.At("")).ID("child").Build()
	if info := op.Info(); info.Permission != (fw.Permission{}) || info.Pattern != "/api/p/c" {
		t.Errorf("got %s %s", info.Pattern, info.Permission)
	}
}

func TestGroupMistakesAreStartupProblemsAndNeverPanics(t *testing.T) {
	t.Parallel()
	okHandler := func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (itemView, error) { return itemView{}, nil }
	bad := httpfw.NewGroup("api/bad/")
	noSlash := httpfw.Get[itemView](bad.At("x")).ID("badGroup").Build()
	undeclaredParam := httpfw.Get[itemView](httpfw.NewGroup("/api/{thing}").At("")).ID("thing").Build()
	unbound := httpfw.Get[itemView](boxes.At("/unbound")).ID("unboundBox").Build()

	rt := httpfw.NewRoutes("bad")
	rt.Bind(httpfw.Handle(noSlash, okHandler))
	rt.Bind(httpfw.Handle(undeclaredParam, okHandler))
	_, err := httpfw.Compile([]*httpfw.Routes{rt},
		httpfw.WithResolver(fixedContext()), httpfw.WithDeclared(noSlash, undeclaredParam, unbound))
	if err == nil {
		t.Fatal("want start-up problems")
	}
	text := err.Error()
	for _, want := range []string{
		"group prefix 'api/bad/' must start with /",
		"the suffix 'x' given to At must be empty or start with /",
		"{thing} in the pattern /api/{thing} is not declared",
		"operation unboundBox of the group /api/boxes is declared but not bound",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in\n%s", want, text)
		}
	}
}

func TestAWriteNeverTakesTheGroupsPermission(t *testing.T) {
	t.Parallel()
	okBody := func(context.Context, fw.Context, httpfw.In[itemBody]) (itemView, error) { return itemView{}, nil }
	okNone := func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (itemView, error) { return itemView{}, nil }
	seal := httpfw.Post[itemBody, itemView](box.At("/seal"), itemRules).ID("sealBox").Build()
	drop := httpfw.Delete[itemView](box.At("")).ID("dropBox").Build()

	rt := httpfw.NewRoutes("writes")
	rt.Bind(httpfw.Handle(seal, okBody))
	rt.Bind(httpfw.Handle(drop, okNone))
	_, err := httpfw.Compile([]*httpfw.Routes{rt},
		httpfw.WithResolver(fixedContext()), httpfw.WithDeclared(seal, drop))
	if err == nil {
		t.Fatal("want start-up problems for writes without a permission of their own")
	}
	for _, want := range []string{
		"POST /api/boxes/{id}/seal is a write in a group with the permission " + read.String(),
		"DELETE /api/boxes/{id} is a write in a group with the permission " + read.String(),
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in\n%s", want, err.Error())
		}
	}

	// A write in a group with no permission is checked as any other operation is.
	plain := httpfw.NewGroup("/api/notes").Tag("notes")
	note := httpfw.Post[itemBody, itemView](plain.At(""), itemRules).ID("addNote").Build()
	if got := note.Info().Permission; got != (fw.Permission{}) {
		t.Errorf("addNote permission = %v, want none", got)
	}
	ok := httpfw.NewRoutes("notes")
	ok.Bind(httpfw.Handle(note, okBody))
	if _, err := httpfw.Compile([]*httpfw.Routes{ok},
		httpfw.WithResolver(fixedContext()), httpfw.WithDeclared(note)); err != nil {
		t.Errorf("a write in a group without a permission: %v", err)
	}
}

func TestTheZeroGroupIsARootWithNoDefaults(t *testing.T) {
	t.Parallel()
	var root httpfw.Group
	op := httpfw.Get[itemView](root.At("/api/root")).ID("root").Build()
	if info := op.Info(); info.Pattern != "/api/root" || info.Group != "" {
		t.Errorf("got %q %q", info.Pattern, info.Group)
	}
}

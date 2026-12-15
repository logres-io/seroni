package sampleitem

import (
	"context"
	"maps"
	"net/http"
	"net/url"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/ui/ds"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/i18n"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/look"
	"seroni.logres.io/go/ui/views"
)

// ListPath is the list page.
const ListPath = "/sample-items"

// PageSize is the rows of a list page.
const PageSize = 25

// Flashes are the messages a redirect can carry, by key. The key is a constant, never request data;
// the text is the catalog's flash.<key>, and the English here is its fallback.
var Flashes = map[string]look.Flash{
	"sample-item-opened": {Kind: look.FlashSuccess, Summary: "Sample item opened."},
	"sample-item-closed": {Kind: look.FlashSuccess, Summary: "Sample item closed."},
}

// Pages are the server-rendered pages: the list with its status filter, its pages and the open
// form; the detail page with the close action. Each page checks the permission it shows data
// under; each write runs a use case, which checks its own.
type Pages struct {
	UI       *fwui.Module
	UseCases *UseCases
	DB       *database.DB
	Store    Store
}

// Register adds the routes. The two that take a form post say so (httpfw.AcceptForms), so the
// sessions' CSRF check accepts a form body there and nowhere else.
func (p *Pages) Register(rt *httpfw.Routes) {
	rt.HandleContext("GET "+ListPath, p.list)
	rt.HandleContext("POST "+ListPath, p.open, httpfw.AcceptForms())
	rt.HandleContext("GET "+ListPath+"/{id}", p.detail)
	rt.HandleContext("POST "+ListPath+"/{id}/close", p.close, httpfw.AcceptForms())
}

func (p *Pages) list(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	return p.listPage(w, r, cx, openForm{}, http.StatusOK)
}

func (p *Pages) listPage(w http.ResponseWriter, r *http.Request, cx fw.Context, form openForm, status int) error {
	if !cx.HasPermission(Read) {
		return p.forbidden(w, r)
	}
	q := r.URL.Query()
	filter := Status(q.Get("status"))
	if !filter.Valid() {
		filter = ""
	}
	items, more, err := List(r.Context(), p.DB, cx.Client(), filter, q.Get("after"), PageSize)
	if err != nil {
		return err
	}
	v := listView{Status: filter, Items: items, Filtered: filter != "", CanOpen: cx.HasPermission(Manage), Form: form}
	if more {
		v.Older = listHref(filter, items[len(items)-1].Item.ID.String())
	}
	ctx := p.UI.Views().Context(r)
	return p.UI.Views().Page(w, r, i18n.T(ctx, "sampleitem.list.title"), listPage(v), views.WithStatus(status))
}

// open is the open form's post: post, redirect, get. A problem is shown next to its field, and the
// page is answered 422 with what was typed.
func (p *Pages) open(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	if !cx.HasPermission(Manage) {
		return httpfw.Forbidden("FORBIDDEN", "Permission "+Manage.String()+" is required.")
	}
	ctx := p.UI.Views().Context(r)
	body := OpenBody{Title: r.PostFormValue("title")}
	form := openForm{Title: body.Title, Errors: map[string]string{}}
	for _, fe := range OpenRules.Validate(body) {
		form.Errors[fe.Field] = i18n.Validation(ctx, fe.Code, nil, fe.Message)
	}
	if len(form.Errors) == 0 {
		done, err := p.UseCases.Open.Run(r.Context(), cx, OpenCmd(body))
		if err == nil {
			ev, _ := done.Event()
			return p.UI.Views().SeeOther(w, r, ListPath+"/"+ev.ID, "sample-item-opened")
		}
		f, answered := p.UI.Fail(w, r, err)
		if answered {
			return nil
		}
		if !f.Rerender() {
			return err
		}
		maps.Copy(form.Errors, f.Details)
		if len(f.Details) == 0 {
			form.Error = f.Message
		}
	}
	return p.listPage(w, r, cx, form, http.StatusUnprocessableEntity)
}

func (p *Pages) detail(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	if !cx.HasPermission(Read) {
		return p.forbidden(w, r)
	}
	item, found, err := p.find(r.Context(), cx, r.PathValue("id"))
	if err != nil {
		return err
	}
	ctx := p.UI.Views().Context(r)
	if !found {
		return p.UI.Views().Page(w, r, i18n.T(ctx, "sampleitem.notfound.title"), notFoundPage(), views.WithStatus(http.StatusNotFound))
	}
	return p.UI.Views().Page(w, r, item.Title, detailPage(item, cx.HasPermission(Manage)))
}

// close runs the Close use case. A Datastar request is answered with a patch of the panel and a
// flash message; a native post with a redirect to the detail page.
func (p *Pages) close(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	raw := r.PathValue("id")
	done, err := p.UseCases.Close.Run(r.Context(), cx, CloseCmd{ID: raw})
	if err != nil {
		if _, answered := p.UI.Fail(w, r, err); answered {
			return nil
		}
		return err
	}
	if !ds.IsDatastar(r) {
		return p.UI.Views().SeeOther(w, r, ListPath+"/"+url.PathEscape(raw), "sample-item-closed")
	}
	item, found, err := p.find(r.Context(), cx, raw)
	if err != nil {
		return err
	}
	ctx := p.UI.Views().Context(r)
	return p.UI.Views().Stream(w, r, func(patches *views.Patches) error {
		if found {
			if err := patches.Outer(detailPanel(item, cx.HasPermission(Manage))); err != nil {
				return err
			}
		}
		if !done.Changed() {
			return nil
		}
		return patches.Flash(look.FlashSuccess, i18n.T(ctx, "flash.sample-item-closed"), "")
	})
}

func (p *Pages) find(ctx context.Context, cx fw.Context, raw string) (SampleItem, bool, error) {
	itemID, ok := ParseID(raw)
	if !ok {
		return SampleItem{}, false, nil
	}
	loaded, found, err := p.Store.Find(ctx, p.DB, cx.Client(), itemID)
	return loaded.Get(), found, err
}

func (p *Pages) forbidden(w http.ResponseWriter, r *http.Request) error {
	ctx := p.UI.Views().Context(r)
	return p.UI.Views().Page(w, r, i18n.T(ctx, "sampleitem.forbidden.title"), forbiddenPage(), views.WithStatus(http.StatusForbidden))
}

func itemHref(s SampleItem) string {
	return ListPath + "/" + url.PathEscape(s.ID.String())
}

func listHref(status Status, after string) string {
	q := url.Values{}
	if status != "" {
		q.Set("status", string(status))
	}
	if after != "" {
		q.Set("after", after)
	}
	if len(q) == 0 {
		return ListPath
	}
	return ListPath + "?" + q.Encode()
}

func newestHref(v listView) string { return listHref(v.Status, "") }

func clearHref(filtered bool) string {
	if filtered {
		return ListPath
	}
	return ""
}

func activeFilters(filtered bool) int {
	if filtered {
		return 1
	}
	return 0
}

func describedBy(f openForm, field, errorID string) string {
	if f.Errors[field] == "" {
		return ""
	}
	return errorID
}

func emptyState(ctx context.Context, v listView) *kit.EmptyStateProps {
	if len(v.Items) > 0 {
		return nil
	}
	return &kit.EmptyStateProps{Message: i18n.T(ctx, "sampleitem.list.empty"), Icon: "inbox", ClearHref: clearHref(v.Filtered), Status: true}
}

func statusLabel(ctx context.Context, s Status) string {
	if s == StatusClosed {
		return i18n.T(ctx, "sampleitem.status.closed")
	}
	return i18n.T(ctx, "sampleitem.status.open")
}

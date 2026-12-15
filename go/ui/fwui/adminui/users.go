package adminui

import (
	"net/http"
	"net/url"
	"slices"
	"strings"

	"seroni.logres.io/go/ui/ds"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
)

// The users page's operations.
const (
	opInvite = "inviteAdminUser"
	opResend = "resendAdminInvitation"
	opRevoke = "revokeAdminInvitation"
	opRoles  = "listAdminRoles"
)

// The ids of the users page's dialogs.
const (
	inviteDialogID = "admin-invite"
	revokeDialogID = "admin-revoke"
	linkDialogID   = "admin-invite-link"
)

// userRow is one row of the users page, whichever list it came from.
type userRow struct {
	ID, Name, Email, ClientID string
	Roles                     []string
	Invitation                string
	Inactive                  bool
}

// usersModel is what the users page renders.
type usersModel struct {
	Query     listQuery
	Rows      []userRow
	Next      string
	Failure   *failure
	CanInvite bool
	Invite    inviteForm
	Done      string
	// Link is an invitation link to show once, with the name of the person it is for.
	Link, LinkFor string
}

// inviteForm is the invite dialog's state: the values, the roles to choose from and the errors.
type inviteForm struct {
	Open      bool
	Email     string
	Name      string
	ClientID  string
	Roles     []string
	AsLink    bool
	Choices   []roleView // the application's roles; empty: a comma-separated field
	Errors    map[string]string
	FormError string
}

func (f inviteForm) err(field string) string { return f.Errors[field] }

// usersAction is what the user drawer may offer.
type usersAction struct {
	CanResend, CanRevoke bool
}

var showChoices = []string{"PENDING", "EXPIRED", "INACTIVE"}

func (p *Pages) users(w http.ResponseWriter, r *http.Request, v *viewer) error {
	m, err := p.usersModel(r, v, readList(r, v.section.Path, "show", "q"))
	if err != nil {
		return err
	}
	return p.list(w, r, v, v.t("admin.section.users.title"), usersPage(m), views.WithPageFlashes(doneFlash(v, m.Done)...))
}

// usersModel reads one page of users, or of invitations when the filter asks for them.
func (p *Pages) usersModel(r *http.Request, v *viewer, q listQuery) (usersModel, error) {
	if !slices.Contains(showChoices, q.get("show")) {
		q.filters.Del("show")
	}
	m := usersModel{Query: q, CanInvite: p.can(v.cx, opInvite), Done: r.URL.Query().Get("done")}
	if m.CanInvite {
		m.Invite.Choices = p.roleChoices(r, v)
	}
	if show := q.get("show"); show == "PENDING" || show == "EXPIRED" {
		query := p.operationQuery(q)
		query.Set("status", show)
		res, err := p.call(r, "listAdminInvitations", nil, query, nil)
		if err != nil {
			return m, err
		}
		page, f := decode[pageOf[invitationView]](v.ctx, res)
		// the platform does not search invitations: the page that came back is filtered here
		needle := strings.ToLower(q.get("q"))
		for _, i := range page.Items {
			if needle == "" || strings.Contains(strings.ToLower(i.Name+" "+i.Email), needle) {
				m.Rows = append(m.Rows, userRow{ID: i.UserID, Name: i.Name, Email: i.Email, ClientID: i.ClientID, Roles: i.Roles, Invitation: i.Status})
			}
		}
		m.Next, m.Failure = page.NextCursor, f
		return m, nil
	}
	query := p.operationQuery(q, "q")
	if q.get("show") == "INACTIVE" {
		query.Set("active", "false")
	}
	res, err := p.call(r, "listAdminUsers", nil, query, nil)
	if err != nil {
		return m, err
	}
	page, f := decode[pageOf[userView]](v.ctx, res)
	for _, u := range page.Items {
		m.Rows = append(m.Rows, userRow{ID: u.ID, Name: u.Name, Email: u.Email, ClientID: u.ClientID, Roles: u.Roles, Invitation: u.Invitation, Inactive: !u.Active})
	}
	m.Next, m.Failure = page.NextCursor, f
	return m, nil
}

// roleChoices are the application's roles for the invite form, when the viewer may read them (one
// page of the largest size); nil otherwise, and the form takes the names as text.
func (p *Pages) roleChoices(r *http.Request, v *viewer) []roleView {
	if !p.can(v.cx, opRoles) {
		return nil
	}
	res, err := p.call(r, opRoles, nil, url.Values{"limit": {"200"}}, nil)
	if err != nil {
		return nil
	}
	page, f := decode[pageOf[roleView]](v.ctx, res)
	if f != nil {
		return nil
	}
	return page.Items
}

// doneFlash is the message a finished action's redirect names (a fixed key, never text).
func doneFlash(v *viewer, done string) []kit.FlashMessageProps {
	switch done {
	case "invited", "resent", "revoked":
		return []kit.FlashMessageProps{{Kind: kit.FlashSuccess, Summary: v.t("admin.users.done." + done)}}
	}
	return nil
}

func (p *Pages) user(w http.ResponseWriter, r *http.Request, v *viewer) error {
	id := r.PathValue("id")
	u, f, err := p.loadUser(r, v, id)
	if err != nil {
		return err
	}
	title := u.Name
	if f != nil {
		title = v.t("admin.users.drawer")
	}
	acts := p.userActions(v)
	return p.record(w, r, v, id, title, f, userDrawer(u, acts), userRecord(u, acts), views.WithPageFlashes(doneFlash(v, r.URL.Query().Get("done"))...))
}

func (p *Pages) loadUser(r *http.Request, v *viewer, id string) (userView, *failure, error) {
	res, err := p.call(r, "getAdminUser", map[string]string{"id": id}, nil, nil)
	if err != nil {
		return userView{}, nil, err
	}
	u, f := decode[userView](v.ctx, res)
	return u, f, nil
}

func (p *Pages) userActions(v *viewer) usersAction {
	return usersAction{CanResend: p.can(v.cx, opResend), CanRevoke: p.can(v.cx, opRevoke)}
}

// readInvite reads the invite form's fields.
func readInvite(r *http.Request) inviteForm {
	_ = r.ParseForm()
	f := inviteForm{
		Email: strings.TrimSpace(r.PostForm.Get("email")), Name: strings.TrimSpace(r.PostForm.Get("name")),
		ClientID: strings.TrimSpace(r.PostForm.Get("clientId")), AsLink: r.PostForm.Get("link") != "",
	}
	for _, role := range r.PostForm["roles"] {
		f.Roles = append(f.Roles, kit.TagValues([]string{role})...)
	}
	f.Roles = slices.Compact(f.Roles)
	return f
}

func (p *Pages) invite(w http.ResponseWriter, r *http.Request, v *viewer) error {
	if !p.can(v.cx, opInvite) {
		return p.refuse(w, r, v.cx)
	}
	form := readInvite(r)
	res, err := p.call(r, opInvite, nil, nil, inviteBody{
		Email: form.Email, Name: form.Name, ClientID: form.ClientID, Roles: form.Roles,
		SendInvitation: !form.AsLink, ReturnInviteLink: form.AsLink,
	})
	if err != nil {
		return err
	}
	done, f := decode[inviteResultView](v.ctx, res)
	if f != nil {
		form.Open, form.Errors = true, f.Details
		if len(f.Details) == 0 {
			form.FormError = f.Message
		}
		form.Choices = p.roleChoices(r, v)
		if ds.IsDatastar(r) {
			return p.ui.Views().Stream(w, r, func(pt *views.Patches) error { return pt.Outer(inviteDialog(form)) })
		}
		m, err := p.usersModel(r, v, listQuery{path: v.section.Path, filters: url.Values{}})
		if err != nil {
			return err
		}
		m.Invite = form
		status := http.StatusUnprocessableEntity
		if f.Status >= 500 || f.Status == http.StatusForbidden || f.Status == http.StatusNotFound {
			status = f.Status
		}
		return p.render(w, r, v, v.t("admin.section.users.title"), nil, usersPage(m), views.WithStatus(status))
	}
	if done.InviteLink != "" {
		w.Header().Set("Cache-Control", "no-store")
	}
	if !ds.IsDatastar(r) {
		if done.InviteLink == "" {
			return p.ui.Views().SeeOther(w, r, v.section.Path+"?done=invited", "")
		}
		m, err := p.usersModel(r, v, listQuery{path: v.section.Path, filters: url.Values{}})
		if err != nil {
			return err
		}
		m.Link, m.LinkFor = done.InviteLink, form.Name
		return p.render(w, r, v, v.t("admin.section.users.title"), nil, usersPage(m))
	}
	m, err := p.usersModel(r, v, listQuery{path: v.section.Path, filters: url.Values{}})
	if err != nil {
		return err
	}
	return p.ui.Views().Stream(w, r, func(pt *views.Patches) error {
		if err := pt.Outer(usersList(m)); err != nil {
			return err
		}
		if err := pt.Replace("#"+inviteDialogID, inviteDialog(inviteForm{Choices: m.Invite.Choices})); err != nil {
			return err
		}
		if done.InviteLink != "" {
			if err := pt.Inner("#"+dialogsID, linkDialog(done.InviteLink, form.Name, "")); err != nil {
				return err
			}
			return pt.Flash(kit.FlashSuccess, v.t("admin.users.done.link"), "")
		}
		return pt.Flash(kit.FlashSuccess, v.t("admin.users.done.invited"), form.Email)
	})
}

func (p *Pages) resend(w http.ResponseWriter, r *http.Request, v *viewer) error {
	if !p.can(v.cx, opResend) {
		return p.refuse(w, r, v.cx)
	}
	id := r.PathValue("id")
	_ = r.ParseForm()
	asLink := r.PostForm.Get("link") == "true"
	res, err := p.call(r, opResend, map[string]string{"id": id}, nil, resendBody{ReturnInviteLink: asLink})
	if err != nil {
		return err
	}
	done, f := decode[resendResultView](v.ctx, res)
	if done.InviteLink != "" {
		w.Header().Set("Cache-Control", "no-store")
	}
	return p.afterUserAction(w, r, v, id, f, "resent", done.InviteLink, done.ExpiresAt)
}

func (p *Pages) revoke(w http.ResponseWriter, r *http.Request, v *viewer) error {
	if !p.can(v.cx, opRevoke) {
		return p.refuse(w, r, v.cx)
	}
	id := r.PathValue("id")
	res, err := p.call(r, opRevoke, map[string]string{"id": id}, nil, nil)
	if err != nil {
		return err
	}
	_, f := decode[struct{}](v.ctx, res)
	return p.afterUserAction(w, r, v, id, f, "revoked", "", "")
}

// afterUserAction answers a resend or a revoke: the failure, or the user again with a message and,
// for a new link, the dialog that shows it once.
func (p *Pages) afterUserAction(w http.ResponseWriter, r *http.Request, v *viewer, id string, f *failure, done, link, expires string) error {
	if f != nil {
		if ds.IsDatastar(r) {
			return p.ui.Views().Stream(w, r, func(pt *views.Patches) error { return failurePatch(v, pt, f) })
		}
		return p.render(w, r, v, v.t("admin.users.drawer"), []kit.Crumb{{Label: id}}, failureAlert(f), views.WithStatus(f.Status))
	}
	u, uf, err := p.loadUser(r, v, id)
	if err != nil {
		return err
	}
	acts := p.userActions(v)
	if !ds.IsDatastar(r) {
		if link == "" {
			return p.ui.Views().SeeOther(w, r, recordHref(v.section.Path, id)+"?done="+done, "")
		}
		page := userRecord(u, acts)
		if uf != nil {
			page = failureAlert(uf)
		}
		return p.render(w, r, v, u.Name, []kit.Crumb{{Label: u.Name}}, linkPage(page, linkDialog(link, u.Name, expires)))
	}
	return p.ui.Views().Stream(w, r, func(pt *views.Patches) error {
		if uf == nil {
			if err := pt.Inner("#"+drawerID, userDrawer(u, acts)); err != nil {
				return err
			}
		}
		if link != "" {
			if err := pt.Inner("#"+dialogsID, linkDialog(link, u.Name, expires)); err != nil {
				return err
			}
			return pt.Flash(kit.FlashSuccess, v.t("admin.users.done.link"), "")
		}
		return pt.Flash(kit.FlashSuccess, v.t("admin.users.done."+done), u.Email)
	})
}

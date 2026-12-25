package clientlifecycle

import (
	"context"
	"errors"
	"math"
	"net/http"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/longrun"
)

// SectionID is the id of the admin section of the registry (contract section 13).
const SectionID = "clients"

// ViewPermission is the permission that shows the admin section: {application}:admin:clients:view.
func ViewPermission(application fw.ApplicationCode) string {
	return application.String() + ":admin:clients:view"
}

// ManagePermission is the permission an operator needs to act on a client from the admin section
// (start a failed transition again, run the reconcile, start an export, confirm a near date, purge
// without an export): {application}:admin:clients:manage. The section is operators only: the
// application's sync refuses a role a client manages that grants it.
func ManagePermission(application fw.ApplicationCode) string {
	return application.String() + ":admin:clients:manage"
}

// permission parses a permission made from the application's code, which is valid.
func permission(text string) fw.Permission {
	p, err := fw.ParsePermission(text)
	if err != nil {
		panic("clientlifecycle: " + err.Error())
	}
	return p
}

// managePermission is ManagePermission of the application the module is connected for.
func (r *Registry) managePermission() (fw.Permission, error) {
	app, err := fw.ParseApplicationCode(r.applicationCode())
	if err != nil {
		return fw.Permission{}, err
	}
	return fw.ParsePermission(ManagePermission(app))
}

// ClientView is a client's row as the admin section shows it.
type ClientView struct {
	Client                 string    `json:"client"`
	PlatformID             string    `json:"platformId,omitzero"`
	State                  State     `json:"state"`
	PlatformEntitled       bool      `json:"platformEntitled"`
	PlatformStatus         string    `json:"platformStatus,omitzero"`
	PlatformRevision       int64     `json:"platformRevision"`
	PlatformCheckedAt      time.Time `json:"platformCheckedAt,omitzero"`
	FirstSeenAt            time.Time `json:"firstSeenAt"`
	OnboardedAt            time.Time `json:"onboardedAt,omitzero"`
	SuspendedAt            time.Time `json:"suspendedAt,omitzero"`
	ResumedAt              time.Time `json:"resumedAt,omitzero"`
	OffboardingID          string    `json:"offboardingId,omitzero"`
	OffboardingAnnouncedAt time.Time `json:"offboardingAnnouncedAt,omitzero"`
	OffboardDate           time.Time `json:"offboardDate,omitzero"`
	PurgeAt                time.Time `json:"purgeAt,omitzero"`
	DateConfirmedBy        string    `json:"dateConfirmedBy,omitzero"`
	ExportedAt             time.Time `json:"exportedAt,omitzero"`
	ExportRunID            string    `json:"exportRunId,omitzero"`
	LatestExportRunID      string    `json:"latestExportRunId,omitzero"`
	PurgeForcedBy          string    `json:"purgeForcedBy,omitzero"`
	PurgeStartedAt         time.Time `json:"purgeStartedAt,omitzero"`
	KeyDestroyedAt         time.Time `json:"keyDestroyedAt,omitzero"`
	PurgedAt               time.Time `json:"purgedAt,omitzero"`
	RunID                  string    `json:"runId,omitzero"`
	RunTransition          string    `json:"runTransition,omitzero"`
	PendingTransition      string    `json:"pendingTransition,omitzero"`
	FailureCode            string    `json:"failureCode,omitzero"`
	FailureAt              time.Time `json:"failureAt,omitzero"`
	Failures               int32     `json:"failures"`
	UpdatedAt              time.Time `json:"updatedAt"`
}

// ViewOf is the admin view of a row.
func ViewOf(c Client) ClientView {
	return ClientView{
		Client: c.Code.String(), PlatformID: c.PlatformID, State: c.State, PlatformEntitled: c.PlatformEntitled,
		PlatformStatus: c.PlatformStatus, PlatformRevision: c.PlatformRevision, PlatformCheckedAt: c.PlatformCheckedAt,
		FirstSeenAt: c.FirstSeenAt, OnboardedAt: c.OnboardedAt, SuspendedAt: c.SuspendedAt, ResumedAt: c.ResumedAt,
		OffboardingID: c.OffboardingID, OffboardingAnnouncedAt: c.OffboardingAnnouncedAt, OffboardDate: c.OffboardDate,
		PurgeAt: c.PurgeAt, DateConfirmedBy: c.DateConfirmedBy, ExportedAt: c.ExportedAt, ExportRunID: c.ExportRunID,
		LatestExportRunID: c.LatestExportRunID, PurgeForcedBy: c.PurgeForcedBy, PurgeStartedAt: c.PurgeStartedAt,
		KeyDestroyedAt: c.KeyDestroyedAt, PurgedAt: c.PurgedAt, RunID: c.RunID, RunTransition: c.RunTransition,
		PendingTransition: c.PendingTransition, FailureCode: c.FailureCode, FailureAt: c.FailureAt, Failures: int32(min(c.Failures, math.MaxInt32)),
		UpdatedAt: c.UpdatedAt,
	}
}

// ClientList is the list of the admin section.
type ClientList struct {
	Items []ClientView `json:"items"`
}

// ReconciledView is what one pass of the reconcile did, as the admin section answers it.
type ReconciledView struct {
	Listed      int32 `json:"listed"`
	Differences int32 `json:"differences"`
	Failures    int32 `json:"failures"`
	Purges      int32 `json:"purges"`
	Reports     int32 `json:"reports"`
}

func reconciledView(r Reconciled) ReconciledView {
	n := func(v int) int32 { return int32(min(v, math.MaxInt32)) }
	return ReconciledView{Listed: n(r.Listed), Differences: n(r.Differences), Failures: n(r.Failures), Purges: n(r.Purges), Reports: n(r.Reports)}
}

// ClientDetail is one client with the proofs of its purges.
type ClientDetail struct {
	Client ClientView    `json:"client"`
	Proofs []PurgeRecord `json:"proofs"`
}

// ConfirmDateBody confirms an offboarding date that is too near: the operator types the client's code.
type ConfirmDateBody struct {
	Confirm string `json:"confirm"`
}

// PurgeWithoutExportBody confirms a purge without an export: the operator types the client's code.
type PurgeWithoutExportBody struct {
	Confirm string `json:"confirm"`
}

type adminOperations struct {
	listOp       httpfw.Operation[httpfw.NoBody, ClientList]
	getOp        httpfw.Operation[httpfw.NoBody, ClientDetail]
	retryOp      httpfw.Operation[httpfw.NoBody, ClientView]
	confirmOp    httpfw.Operation[ConfirmDateBody, ClientView]
	reconcileOp  httpfw.Operation[httpfw.NoBody, ReconciledView]
	exportOp     httpfw.Operation[httpfw.NoBody, longrun.RunView]
	readExportOp httpfw.Operation[httpfw.NoBody, ExportView]
	purgeOp      httpfw.Operation[PurgeWithoutExportBody, ClientView]
}

var clientPath = httpfw.Path[string]("client")

const adminBase = "/api/admin/clients"

// declareAdmin declares the operators-only admin section of the registry.
func declareAdmin(adm *admin.Declared) *adminOperations {
	app := adm.Application()
	web := adm.Web()
	httpfw.NameType[ClientView](web, "AdminClient")
	httpfw.NameType[ClientList](web, "AdminClientList")
	httpfw.NameType[ClientDetail](web, "AdminClientDetail")
	httpfw.NameType[PurgeRecord](web, "AdminClientPurgeRecord")
	httpfw.NameType[HookCount](web, "AdminClientHookCount")
	httpfw.NameType[ReconciledView](web, "AdminClientsReconciled")
	httpfw.NameType[ConfirmDateBody](web, "AdminClientConfirmDateBody")
	httpfw.NameType[PurgeWithoutExportBody](web, "AdminClientPurgeWithoutExportBody")
	view, manage := permission(ViewPermission(app)), permission(ManagePermission(app))
	o := &adminOperations{}
	o.listOp = httpfw.Get[ClientList](adminBase).
		ID("listAdminClients").Summary("List the clients the application serves and their states").Tag("admin").
		Permission(view).OperatorsOnly().Build()
	o.getOp = httpfw.Get[ClientDetail](adminBase+"/{client}").
		ID("getAdminClient").Summary("Read one client's row and the proofs of its purges").Tag("admin").
		Path(clientPath).Permission(view).OperatorsOnly().
		Error(http.StatusNotFound, "CLIENT_NOT_FOUND", "the registry has no such client").Build()
	o.retryOp = httpfw.PostNoBody[ClientView](adminBase+"/{client}/retry").
		ID("retryAdminClientTransition").Summary("Start a failed transition of a client again").Tag("admin").
		Path(clientPath).Permission(manage).OperatorsOnly().
		Error(http.StatusNotFound, "CLIENT_NOT_FOUND", "the registry has no such client").
		Error(http.StatusConflict, "NOTHING_TO_RESTART", "no failed transition waits for an operator").Build()
	o.confirmOp = httpfw.Post[ConfirmDateBody, ClientView](adminBase+"/{client}/confirm-date",
		validate.Of(validate.FieldOf(func(b *ConfirmDateBody) *string { return &b.Confirm }, validate.MaxLength(100)))).
		ID("confirmAdminClientPurgeDate").Summary("Confirm an offboarding date nearer than the minimum wait").Tag("admin").
		Path(clientPath).Permission(manage).OperatorsOnly().
		Error(http.StatusNotFound, "CLIENT_NOT_FOUND", "the registry has no such client").
		Error(http.StatusUnprocessableEntity, "CONFIRMATION_MISMATCH", "the confirmation is not the client's code").
		Error(http.StatusConflict, "NOTHING_TO_CONFIRM", "no offboarding date waits for a confirmation").Build()
	o.reconcileOp = httpfw.PostNoBody[ReconciledView](adminBase + "/reconcile").
		ID("reconcileAdminClients").Summary("Compare the registry with the platform's listing now").Tag("admin").
		Permission(manage).OperatorsOnly().Build()
	o.exportOp = httpfw.PostNoBody[longrun.RunView](adminBase+"/{client}/export").
		ID("startAdminClientExport").Summary("Start an export of everything the application holds of a client").Tag("admin").
		Path(clientPath).Permission(manage).OperatorsOnly().Status(http.StatusAccepted).
		Error(http.StatusNotFound, "CLIENT_NOT_FOUND", "the registry has no such client").
		Error(http.StatusConflict, "CLIENT_NOT_EXPORTABLE", "the client's data cannot be exported in its state").Build()
	o.readExportOp = httpfw.Get[ExportView](adminBase+"/{client}/export").
		ID("getAdminClientExport").Summary("Read the latest export of a client: its state and its files").Tag("admin").
		Path(clientPath).Permission(manage).OperatorsOnly().
		Error(http.StatusNotFound, "NOT_FOUND", "the client has no export").Build()
	o.purgeOp = httpfw.Post[PurgeWithoutExportBody, ClientView](adminBase+"/{client}/purge-without-export",
		validate.Of(validate.FieldOf(func(b *PurgeWithoutExportBody) *string { return &b.Confirm }, validate.MaxLength(100)))).
		ID("purgeAdminClientWithoutExport").Summary("Let the purge of an offboarding start without its export").Tag("admin").
		Path(clientPath).Permission(manage).OperatorsOnly().
		Error(http.StatusNotFound, "CLIENT_NOT_FOUND", "the registry has no such client").
		Error(http.StatusUnprocessableEntity, "CONFIRMATION_MISMATCH", "the confirmation is not the client's code").
		Error(http.StatusConflict, "NOTHING_TO_FORCE", "the client is not offboarding without an export").Build()
	adm.Section(admin.NewSection(SectionID, "Clients", "/admin/clients", ViewPermission(app)).
		WithIcon("i-lucide-building-2").
		WithDescription("The clients the application serves, their states, failed transitions, exports and the proofs of purges.").
		Serving(o.listOp, o.getOp, o.retryOp, o.confirmOp, o.reconcileOp, o.exportOp, o.readExportOp, o.purgeOp).
		OperatorsOnly())
	return o
}

// operatorFor is the operator's Context moved to the client named in the path.
func operatorFor(cx fw.Context, in httpfw.Params) (fw.Context, fw.ClientID, error) {
	client, err := fw.ParseClientID(clientPath.Value(in))
	if err != nil || client == fw.PlatformClient {
		return fw.Context{}, fw.ClientID{}, httpfw.NotFound("There is no such client.")
	}
	return cx.ForClient(client), client, nil
}

func operatorName(cx fw.Context) string {
	if p, ok := cx.Principal(); ok {
		return p.String()
	}
	return "operator"
}

// view answers a client's row after an operator's action.
func (r *Registry) view(ctx context.Context, client fw.ClientID) (ClientView, error) {
	r.forget(client)
	c, found, err := r.State(ctx, client)
	if err != nil {
		return ClientView{}, err
	}
	if !found {
		return ClientView{}, httpfw.NotFound("There is no such client.")
	}
	return ViewOf(c), nil
}

func (r *Registry) bindAdmin(rt *httpfw.Routes, o *adminOperations) {
	rt.Bind(httpfw.Handle(o.listOp, func(ctx context.Context, _ fw.Context, _ httpfw.In[httpfw.NoBody]) (ClientList, error) {
		rows, err := readAll(ctx, r.db)
		if err != nil {
			return ClientList{}, err
		}
		out := ClientList{Items: make([]ClientView, 0, len(rows))}
		for _, c := range rows {
			out.Items = append(out.Items, ViewOf(c))
		}
		return out, nil
	}))
	rt.Bind(httpfw.Handle(o.getOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (ClientDetail, error) {
		_, client, err := operatorFor(cx, in.Params)
		if err != nil {
			return ClientDetail{}, err
		}
		v, err := r.view(ctx, client)
		if err != nil {
			return ClientDetail{}, err
		}
		proofs, err := r.Proofs(ctx, client)
		if err != nil {
			return ClientDetail{}, err
		}
		if proofs == nil {
			proofs = []PurgeRecord{}
		}
		return ClientDetail{Client: v, Proofs: proofs}, nil
	}))
	act := func(f func(ctx context.Context, cx fw.Context, client fw.ClientID) error) func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (ClientView, error) {
		return func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (ClientView, error) {
			_, client, err := operatorFor(cx, in.Params)
			if err != nil {
				return ClientView{}, err
			}
			if err := f(ctx, cx, client); err != nil {
				return ClientView{}, err
			}
			return r.view(ctx, client)
		}
	}
	rt.Bind(httpfw.Handle(o.retryOp, act(r.RetryTransition)))
	rt.Bind(httpfw.Handle(o.confirmOp, func(ctx context.Context, cx fw.Context, in httpfw.In[ConfirmDateBody]) (ClientView, error) {
		_, client, err := operatorFor(cx, in.Params)
		if err != nil {
			return ClientView{}, err
		}
		if in.Body.Confirm != client.String() {
			return ClientView{}, confirmationMismatch()
		}
		if err := r.ConfirmPurgeDate(ctx, cx, client); err != nil {
			return ClientView{}, err
		}
		return r.view(ctx, client)
	}))
	rt.Bind(httpfw.Handle(o.reconcileOp, func(ctx context.Context, _ fw.Context, _ httpfw.In[httpfw.NoBody]) (ReconciledView, error) {
		out, err := r.Reconcile(ctx)
		return reconciledView(out), err
	}))
	rt.Bind(httpfw.Handle(o.exportOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (longrun.RunView, error) {
		ocx, client, err := operatorFor(cx, in.Params)
		if err != nil {
			return longrun.RunView{}, err
		}
		committed, err := r.uc.startExport.Run(ctx, ocx, command{Client: client, Operator: operatorName(cx)})
		if err != nil {
			return longrun.RunView{}, err
		}
		r.forget(client)
		ev, _ := committed.Event()
		return r.runs.Accepted(ctx, ocx, in.ResponseHeader, ev.ExportRunID)
	}))
	rt.Bind(httpfw.Handle(o.readExportOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (ExportView, error) {
		ocx, _, err := operatorFor(cx, in.Params)
		if err != nil {
			return ExportView{}, err
		}
		view, found, err := r.LatestExport(ctx, ocx)
		if err != nil {
			return ExportView{}, err
		}
		if !found {
			return ExportView{}, httpfw.NotFound("There is no export.")
		}
		return view, nil
	}))
	rt.Bind(httpfw.Handle(o.purgeOp, func(ctx context.Context, cx fw.Context, in httpfw.In[PurgeWithoutExportBody]) (ClientView, error) {
		_, client, err := operatorFor(cx, in.Params)
		if err != nil {
			return ClientView{}, err
		}
		if in.Body.Confirm != client.String() {
			return ClientView{}, confirmationMismatch()
		}
		if err := r.PurgeWithoutExport(ctx, cx, client); err != nil {
			return ClientView{}, err
		}
		return r.view(ctx, client)
	}))
	rt.HandleContext("GET "+adminBase+"/{client}/export/files/{hook}/{name}", func(w http.ResponseWriter, req *http.Request, cx fw.Context) error {
		perm, err := r.managePermission()
		if err != nil {
			return err
		}
		if !cx.IsPlatformOperator() || !cx.HasPermission(perm) {
			return httpfw.Forbidden("FORBIDDEN", "this is for platform operators with "+perm.String())
		}
		client, err := fw.ParseClientID(req.PathValue("client"))
		if err != nil || client == fw.PlatformClient {
			return httpfw.NotFound("There is no such client.")
		}
		return r.redirectToFile(w, req, cx.ForClient(client), req.PathValue("hook"), req.PathValue("name"))
	})
}

func confirmationMismatch() error {
	return httpfw.NewError(http.StatusUnprocessableEntity, "CONFIRMATION_MISMATCH", "Type the client's code to confirm.")
}

// RetryTransition starts a client's failed transition again (an operator's act: cx is a platform
// operator holding [ManagePermission]).
func (r *Registry) RetryTransition(ctx context.Context, cx fw.Context, client fw.ClientID) error {
	_, err := r.uc.restart.Run(ctx, cx.ForClient(client), command{Client: client, Operator: operatorName(cx)})
	r.forget(client)
	return err
}

// ConfirmPurgeDate confirms an offboarding date nearer than client-lifecycle.min-wait (failure
// DATE_TOO_NEAR): the purge then starts client-lifecycle.purge-lead before the date, or at once
// when that has passed. An operator's act, like [Registry.RetryTransition].
func (r *Registry) ConfirmPurgeDate(ctx context.Context, cx fw.Context, client fw.ClientID) error {
	_, err := r.uc.confirmDate.Run(ctx, cx.ForClient(client), command{Client: client, Operator: operatorName(cx)})
	r.forget(client)
	return err
}

// PurgeWithoutExport lets the purge of an offboarding whose export has not succeeded start without
// it (failure EXPORT_NOT_DONE), and starts it when its instant has passed. An operator's act, like
// [Registry.RetryTransition]; the proof names the operator.
func (r *Registry) PurgeWithoutExport(ctx context.Context, cx fw.Context, client fw.ClientID) error {
	committed, err := r.uc.forcePurge.Run(ctx, cx.ForClient(client), command{Client: client, Operator: operatorName(cx)})
	r.forget(client)
	if err != nil {
		return err
	}
	ev, ok := committed.Event()
	if !ok {
		return nil
	}
	err = r.startPurge(ctx, base(), client, ev.OffboardingID, "operator", "")
	if errors.Is(err, errBusy) || isUnavailable(err) {
		return nil // the timer or the reconcile starts it
	}
	return err
}

// StartExport starts an export of everything the application holds of the client of cx (a holder
// of [ExportPermission], or a platform operator for the client) and returns the run's id.
func (r *Registry) StartExport(ctx context.Context, cx fw.Context) (string, error) {
	committed, err := r.uc.startExport.Run(ctx, cx, command{Client: cx.Client(), Operator: operatorName(cx)})
	r.forget(cx.Client())
	if err != nil {
		return "", err
	}
	ev, _ := committed.Event()
	return ev.ExportRunID, nil
}

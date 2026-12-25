package clientlifecycle

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/usecase"
)

type exportParams struct {
	// OffboardingID is the offboarding the export is for; "" for an export asked for at another time.
	OffboardingID string `json:"offboardingId,omitzero"`
}

type exportCheckpoint struct {
	// Done are the names of the hooks done, so that a new version with other hooks can take over in
	// the middle. Hook is how many they are, for a replica of a version that kept an index only.
	Done []string `json:"done,omitzero"`
	Hook int      `json:"hook"`
	// At is the hook that Inner belongs to.
	At    string         `json:"at,omitzero"`
	Inner jsontext.Value `json:"inner,omitzero"`
	Files []ExportFile   `json:"files,omitzero"`
}

// takeUp finds the hook to call, the first that is not done, and len(names) when all are.
func (cp *exportCheckpoint) takeUp(names []string) int {
	if len(cp.Done) == 0 {
		// written by a version that kept an index
		cp.Done = slices.Clone(names[:min(cp.Hook, len(names))])
	}
	i := firstNotIn(names, cp.Done)
	if i < len(names) && cp.At != names[i] {
		if cp.At != "" {
			cp.Inner = nil
		}
		cp.At = names[i]
	}
	return i
}

type exportResult struct {
	Manifest string `json:"manifest"`
	Files    int    `json:"files"`
	Bytes    int64  `json:"bytes"`
}

// ExportFile is one file of an export, as its manifest lists it.
type ExportFile struct {
	// Hook is the hook that wrote it, Name its name; Key its key in the export store.
	Hook        string `json:"hook"`
	Name        string `json:"name"`
	Key         string `json:"key"`
	ContentType string `json:"contentType,omitzero"`
	Bytes       int64  `json:"bytes"`
	SHA256      string `json:"sha256"`
}

// Manifest is the export's manifest.json: each file's key, size and SHA-256.
type Manifest struct {
	Client    string       `json:"client"`
	Run       string       `json:"run"`
	CreatedAt time.Time    `json:"createdAt"`
	Files     []ExportFile `json:"files"`
}

var exportFileName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)

// exportFiles writes the files of one step of an export hook.
type exportFiles struct {
	store   objectstore.Store
	client  fw.ClientID
	run     string
	hook    string
	written []ExportFile
}

// Write writes one file of the export: its content is read from content to the end and stored
// under clients/{client}/exports/{run}/{hook}/{name}. A step that is repeated writes the same key.
// name is [A-Za-z0-9][A-Za-z0-9._-]{0,99}; contentType a media type ("" for the store's default).
func (s *ExportStep[C]) Write(ctx context.Context, name, contentType string, content io.Reader) error {
	f := s.files
	if f == nil {
		return errors.New("clientlifecycle: this step is not an export step")
	}
	if !exportFileName.MatchString(name) || name == "manifest.json" {
		return fmt.Errorf("clientlifecycle: an export file's name must match [A-Za-z0-9][A-Za-z0-9._-]{0,99} and not be manifest.json")
	}
	key := "clients/" + f.client.String() + "/exports/" + f.run + "/" + f.hook + "/" + name
	h := sha256.New()
	counted := &countingReader{r: io.TeeReader(content, h)}
	if err := objectstore.Write(ctx, f.store, key, counted, objectstore.WriteOptions{ContentType: contentType}); err != nil {
		return err
	}
	file := ExportFile{Hook: f.hook, Name: name, Key: key, ContentType: contentType, Bytes: counted.n, SHA256: hex.EncodeToString(h.Sum(nil))}
	f.written = slices.DeleteFunc(f.written, func(e ExportFile) bool { return e.Key == key })
	f.written = append(f.written, file)
	return nil
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func mergeFiles(into, more []ExportFile) []ExportFile {
	for _, f := range more {
		into = slices.DeleteFunc(into, func(e ExportFile) bool { return e.Key == f.Key })
		into = append(into, f)
	}
	return into
}

// exportStep is the step function of the kind client-export: the export hooks in order, then the
// manifest.
func (r *Registry) exportStep(ctx context.Context, cx fw.Context, s *longrun.Step[exportParams, exportCheckpoint, exportResult]) (longrun.Outcome[exportCheckpoint, exportResult], error) {
	var none longrun.Outcome[exportCheckpoint, exportResult]
	store, err := r.stores.Get(r.exportStore)
	if err != nil {
		return none, err
	}
	row, _, found, err := readRow(ctx, s.Tx.Conn(), cx.Client(), false)
	if err != nil {
		return none, err
	}
	if !found {
		return s.Fail(usecase.MustErrorCode("CLIENT_NOT_FOUND"), "The client is not in the registry."), nil
	}
	if s.Params.OffboardingID != "" && row.OffboardingID != s.Params.OffboardingID {
		return r.abandonExport(ctx, cx, store, s)
	}
	cp := s.Checkpoint
	hooks := r.hooksAt(pointExport)
	names := make([]string, len(hooks))
	for i, h := range hooks {
		names[i] = h.name
	}
	at := cp.takeUp(names)
	progress := longrun.Progress{Done: int64(min(len(cp.Done), len(hooks))), Total: int64(len(hooks))}
	if at < len(hooks) {
		h := hooks[at]
		files := &exportFiles{store: store, client: cx.Client(), run: s.Run, hook: h.name}
		out, err := h.call(ctx, cx, hookInput{client: row, tx: s.Tx, checkpoint: cp.Inner, run: s.Run, number: s.Number, files: files})
		if err != nil {
			if fe, ok := errors.AsType[*fatalError](err); ok {
				return s.Fail(errorCode(fe.code), "The export could not be completed."), nil
			}
			return none, err
		}
		cp.Files = mergeFiles(cp.Files, files.written)
		switch out.kind {
		case outcomeContinue:
			cp.Inner = out.checkpoint
		case outcomeFail:
			return s.Fail(errorCode(out.code), out.message), nil
		case outcomeDone:
			cp.Done = append(cp.Done, h.name)
			cp.Hook, cp.At, cp.Inner = len(cp.Done), "", nil
		}
		return s.Continue(cp, progress), nil
	}
	files := cp.Files
	if files == nil {
		files = []ExportFile{}
	}
	manifest := Manifest{Client: cx.Client().String(), Run: s.Run, CreatedAt: r.clock.Now(), Files: files}
	b, err := json.Marshal(manifest, json.Deterministic(true))
	if err != nil {
		return none, err
	}
	key := manifestKey(cx.Client(), s.Run)
	if err := store.PutObject(ctx, key, objectstore.Object{Content: b, ContentType: "application/json"}); err != nil {
		return none, err
	}
	if s.Params.OffboardingID != "" {
		committed, err := r.uc.recordExport.RunJoined(ctx, cx, command{Client: cx.Client(), Offboarding: s.Params.OffboardingID, ExportRun: s.Run}, s.Tx)
		if err != nil {
			return none, err
		}
		if committed.Changed() {
			r.forget(cx.Client())
		} else if row, _, found, err = readRow(ctx, s.Tx.Conn(), cx.Client(), false); err != nil {
			return none, err
		} else if !found || row.OffboardingID != s.Params.OffboardingID {
			return r.abandonExport(ctx, cx, store, s)
		}
	}
	var total int64
	for _, f := range files {
		total += f.Bytes
	}
	return s.Done(exportResult{Manifest: key, Files: len(files), Bytes: total}), nil
}

// abandonExport ends the export of an offboarding that was cancelled meanwhile. The clean-up of the
// cancellation may have run already, so what this run wrote is deleted here.
func (r *Registry) abandonExport(ctx context.Context, cx fw.Context, store objectstore.Store, s *longrun.Step[exportParams, exportCheckpoint, exportResult]) (longrun.Outcome[exportCheckpoint, exportResult], error) {
	for after := ""; ; {
		_, next, err := deletePage(ctx, store, r.exportPrefix(cx.Client())+s.Run+"/", after)
		if err != nil {
			return longrun.Outcome[exportCheckpoint, exportResult]{}, err
		}
		if next == "" {
			return s.Fail(usecase.MustErrorCode("OFFBOARDING_CANCELLED"), "The offboarding that this export was for was cancelled."), nil
		}
		after = next
	}
}

func manifestKey(client fw.ClientID, run string) string {
	return "clients/" + client.String() + "/exports/" + run + "/manifest.json"
}

// ExportView is the latest export of a client: its run and, once it succeeded, its files.
type ExportView struct {
	Run   longrun.RunView `json:"run"`
	Files []ExportFile    `json:"files"`
}

// LatestExport answers the latest export of the client of cx; false when there is none.
func (r *Registry) LatestExport(ctx context.Context, cx fw.Context) (ExportView, bool, error) {
	c, found, err := r.State(ctx, cx.Client())
	if err != nil || !found || c.LatestExportRunID == "" {
		return ExportView{}, false, err
	}
	run, ok, err := r.runs.Read(ctx, cx, c.LatestExportRunID)
	if err != nil || !ok {
		return ExportView{}, false, err
	}
	view := ExportView{Run: viewOf(run), Files: []ExportFile{}}
	if run.State != longrun.Succeeded {
		return view, true, nil
	}
	m, err := r.manifest(ctx, cx.Client(), run.ID)
	if err != nil {
		return ExportView{}, false, err
	}
	view.Files = m.Files
	return view, true, nil
}

func viewOf(run longrun.Run) longrun.RunView {
	v := longrun.RunView{
		ID: run.ID, Kind: run.Kind, State: run.State, CreatedAt: run.CreatedAt, UpdatedAt: run.UpdatedAt,
		Steps: int32(min(run.Steps, 1<<30)), Progress: longrun.RunProgress{Done: run.Done, Total: run.Total},
	}
	if !run.StartedAt.IsZero() {
		v.StartedAt = &run.StartedAt
	}
	if !run.FinishedAt.IsZero() {
		v.FinishedAt = &run.FinishedAt
	}
	if run.ErrorCode != "" {
		v.Error = &longrun.RunError{Code: run.ErrorCode, Message: run.ErrorMessage}
	}
	return v
}

func (r *Registry) manifest(ctx context.Context, client fw.ClientID, run string) (Manifest, error) {
	store, err := r.stores.Get(r.exportStore)
	if err != nil {
		return Manifest{}, err
	}
	obj, found, err := store.GetObject(ctx, manifestKey(client, run))
	if err != nil {
		return Manifest{}, err
	}
	if !found {
		return Manifest{}, httpfw.NotFound("The export's files are gone.")
	}
	var m Manifest
	if err := json.Unmarshal(obj.Content, &m); err != nil {
		return Manifest{}, err
	}
	return m, nil
}

// redirectToFile answers a 302 to a signed URL of one file of the latest export of the client of
// cx. The key comes from the manifest of the stored run, never from the request: hook and name only
// choose among the manifest's files.
func (r *Registry) redirectToFile(w http.ResponseWriter, req *http.Request, cx fw.Context, hookName, name string) error {
	ctx := req.Context()
	c, found, err := r.State(ctx, cx.Client())
	if err != nil {
		return err
	}
	if !found || c.LatestExportRunID == "" {
		return httpfw.NotFound("There is no export.")
	}
	m, err := r.manifest(ctx, cx.Client(), c.LatestExportRunID)
	if err != nil {
		return err
	}
	i := slices.IndexFunc(m.Files, func(f ExportFile) bool { return f.Hook == hookName && f.Name == name })
	if i < 0 {
		return httpfw.NotFound("The export has no such file.")
	}
	f := m.Files[i]
	if !strings.HasPrefix(f.Key, r.exportPrefix(cx.Client())+c.LatestExportRunID+"/") {
		return httpfw.NotFound("The export has no such file.")
	}
	store, err := r.stores.Get(r.exportStore)
	if err != nil {
		return err
	}
	h := w.Header()
	h.Set("Cache-Control", "private, no-store")
	h.Set("Referrer-Policy", "no-referrer")
	signed, err := objectstore.ReadURL(ctx, store, f.Key, objectstore.ReadURLOptions{Expires: r.linkExpiry, DownloadAs: f.Name})
	if errors.Is(err, objectstore.ErrUnsupported) {
		// a store that cannot sign: the bytes through this process
		obj, found, err := store.GetObject(ctx, f.Key)
		if err != nil {
			return err
		}
		if !found {
			return httpfw.NotFound("The export's files are gone.")
		}
		h.Set("Content-Type", objectstore.ContentTypeOrDefault(obj.ContentType))
		h.Set("Content-Disposition", `attachment; filename="`+f.Name+`"`)
		h.Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, err = io.Copy(w, bytes.NewReader(obj.Content))
		return err
	}
	if err != nil {
		return err
	}
	httpfw.Redirect(w, signed.URL)
	return nil
}

// ---- the routes ------------------------------------------------------------------------------

type operations struct {
	start httpfw.Operation[httpfw.NoBody, longrun.RunView]
	read  httpfw.Operation[httpfw.NoBody, ExportView]
}

func newOperations(base string, perm fw.Permission) *operations {
	return &operations{
		start: httpfw.PostNoBody[longrun.RunView](base+"/client-export").
			ID("startClientExport").Summary("Export everything the application holds of the caller's client").Tag("client-export").
			Status(http.StatusAccepted).RequiresContext().Permission(perm).
			Error(422, "CLIENT_NOT_EXPORTABLE", "the client's data cannot be exported in its state").
			Error(409, "LONG_RUN_LIMIT", "too many exports are already in progress").Build(),
		read: httpfw.Get[ExportView](base+"/client-export").
			ID("getClientExport").Summary("Read the latest export of the caller's client: its state and its files").Tag("client-export").
			RequiresContext().Permission(perm).
			Error(404, "NOT_FOUND", "the client has no export").Build(),
	}
}

func (r *Registry) buildRoutes(ops *operations, adm *adminOperations) *httpfw.Routes {
	rt := httpfw.NewRoutes(ModuleID)
	if ops != nil {
		open := httpfw.OpenToHeldClients()
		rt.Bind(httpfw.Handle(ops.start, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (longrun.RunView, error) {
			committed, err := r.uc.startExport.Run(ctx, cx, command{Client: cx.Client()})
			if err != nil {
				return longrun.RunView{}, err
			}
			r.forget(cx.Client())
			ev, _ := committed.Event()
			return r.runs.Accepted(ctx, cx, in.ResponseHeader, ev.ExportRunID)
		}, open))
		rt.Bind(httpfw.Handle(ops.read, func(ctx context.Context, cx fw.Context, _ httpfw.In[httpfw.NoBody]) (ExportView, error) {
			view, found, err := r.LatestExport(ctx, cx)
			if err != nil {
				return ExportView{}, err
			}
			if !found {
				return ExportView{}, httpfw.NotFound("There is no export.")
			}
			return view, nil
		}, open))
		perm := r.exportPerm
		rt.HandleContext("GET "+r.base+"/client-export/files/{hook}/{name}", func(w http.ResponseWriter, req *http.Request, cx fw.Context) error {
			if !cx.HasPermission(perm) {
				return httpfw.Forbidden("FORBIDDEN", "this needs the permission "+perm.String())
			}
			return r.redirectToFile(w, req, cx, req.PathValue("hook"), req.PathValue("name"))
		}, open)
	}
	if adm != nil {
		r.bindAdmin(rt, adm)
	}
	return rt
}

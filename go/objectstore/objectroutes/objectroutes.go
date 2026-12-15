// Package objectroutes serves the signed URLs of the memory and folder object stores
// (object-stores contract section 13): two routes of the application that verify a URL's signature
// and then read or write the store. The s3 driver's URLs go to S3 and never come here.
//
//	stores, err := objectstore.Build(ctx, b, d, objectstore.WithStore("uploads", objectstore.Folder(dir)))
//	srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{api, objectroutes.New(stores)})
//
// The routes take no session and no bearer token: the signature is the only credential. Mounting
// them with only s3 stores is harmless: every request is refused.
package objectroutes

import (
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/objectstore"
)

// The codes of the routes' refusals.
const (
	// CodeInvalid answers a request that is not a URL this application signed.
	CodeInvalid = "SIGNED_URL_INVALID"
	// CodeExpired answers a URL this application signed that has expired.
	CodeExpired = "SIGNED_URL_EXPIRED"
)

// New returns the signed routes of the application's stores: GET and PUT
// {object-stores.signed-urls.path}/{store}. Pass the table to the server with the application's
// own. The PUT route's body limit is the largest stream limit among the memory and folder stores,
// not http.max-body-bytes.
func New(stores *objectstore.Stores) *httpfw.Routes {
	rt := httpfw.NewRoutes(objectstore.ModuleID)
	h := handler{stores: stores}
	base := stores.SignedPath()
	rt.Handle("GET "+base+"/{store}", h.read)
	rt.Handle("PUT "+base+"/{store}", h.write, httpfw.MaxBody(max(stores.MaxSignedBody(), 1)))
	return rt
}

type handler struct{ stores *objectstore.Stores }

// verify checks the request's signature and answers what it allows.
func (h handler) verify(r *http.Request) (objectstore.SignedRequest, error) {
	req, err := h.stores.VerifySignedRequest(r.Method, r.PathValue("store"), r.URL.RawQuery)
	switch {
	case err == nil:
		return req, nil
	case errors.Is(err, objectstore.ErrSignedURLExpired):
		return req, httpfw.Forbidden(CodeExpired, "the signed URL has expired; ask for a new one")
	}
	// The reason is not sent: it would tell a prober which part of a forged URL to change.
	return req, httpfw.Forbidden(CodeInvalid, "the URL is not a valid signed URL of this application")
}

// read is GET {path}/{store}: the value, as a download when the URL was signed with a name. The
// bytes were uploaded by someone and are served from the application's own origin, so the answer
// may not be sniffed, runs nothing and is not cached.
func (h handler) read(w http.ResponseWriter, r *http.Request) error {
	req, err := h.verify(r)
	if err != nil {
		return err
	}
	stream, found, err := objectstore.Open(r.Context(), req.Store, req.Key)
	if err != nil {
		return err
	}
	if !found {
		return httpfw.NotFound("there is no value under this key")
	}
	defer func() { _ = stream.Body.Close() }()
	head := w.Header()
	head.Set("Content-Type", stream.ContentType)
	head.Set("Content-Length", strconv.FormatInt(stream.Size, 10))
	head.Set("X-Content-Type-Options", "nosniff")
	head.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	head.Set("Cache-Control", "private, no-store")
	if req.DownloadAs != "" {
		head.Set("Content-Disposition", `attachment; filename="`+req.DownloadAs+`"`)
	}
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return nil
	}
	// The status is sent: a failure from here on can only end the response short, which the
	// client sees against Content-Length.
	_, _ = io.Copy(w, stream.Body)
	return nil
}

// write is PUT {path}/{store}: a whole value, or one part of a multipart upload. The body must be
// exactly the signed length and, for a whole value, carry the signed content type.
func (h handler) write(w http.ResponseWriter, r *http.Request) error {
	req, err := h.verify(r)
	if err != nil {
		return err
	}
	if req.Method != http.MethodPut {
		return httpfw.Forbidden(CodeInvalid, "the URL is not a valid signed URL of this application")
	}
	switch {
	case r.ContentLength < 0:
		return httpfw.NewError(http.StatusLengthRequired, "LENGTH_REQUIRED", "a signed write needs a Content-Length")
	case r.ContentLength != req.Size:
		return httpfw.Validation("the body must be exactly the " + strconv.FormatInt(req.Size, 10) + " bytes the URL was signed for")
	}
	body := http.MaxBytesReader(w, r.Body, req.Size)
	if req.IsPart {
		part, err := objectstore.WritePart(r.Context(), req.Store, req.Upload, req.Part, body, req.Size)
		if err != nil {
			return refusal(err)
		}
		w.Header().Set("ETag", part.ETag)
		w.WriteHeader(http.StatusOK)
		return nil
	}
	if got := strings.TrimSpace(r.Header.Get("Content-Type")); got != req.ContentType {
		return httpfw.Validation("the Content-Type must be exactly the one the URL was signed for: " + req.ContentType)
	}
	err = objectstore.Write(r.Context(), req.Store, req.Key, body, objectstore.WriteOptions{ContentType: req.ContentType, Size: req.Size})
	if err != nil {
		return refusal(err)
	}
	w.WriteHeader(http.StatusOK)
	return nil
}

// refusal answers a store's refusal of a signed write: an unknown upload is 404, a broken size
// rule 400, anything else the server's failure.
func refusal(err error) error {
	switch {
	case errors.Is(err, objectstore.ErrUploadNotFound):
		return httpfw.NotFound("there is no such unfinished upload")
	case errors.Is(err, objectstore.ErrInvalidArgument):
		return httpfw.Validation("the body does not match what the URL was signed for")
	}
	return err
}

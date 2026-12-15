package objectstoretest

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/objectstore"
)

// The cases of signed URLs, streaming, listing and multipart uploads (contract sections 12 to 16).
var capabilityCases = []struct {
	name string
	run  func(t *testing.T, s objectstore.Store, h Harness)
}{
	{"a read URL answers the value with its type, and a missing key with 404", readURL},
	{"a read URL signed with a download name answers an attachment", readURLDownload},
	{"a write URL stores exactly the type and the size it was signed for", writeURL},
	{"a signed URL cannot be turned into one for another key", urlForOneKey},
	{"a signed URL stops working when it expires", urlExpires},
	{"arguments of a signed URL that break a rule are refused", urlArguments},
	{"a stream written is the value read, whole or as a stream", streamRoundTrip},
	{"a stream of a stated size must yield exactly that", streamStatedSize},
	{"a stream over the stream limit is refused and nothing is stored", streamOverLimit},
	{"a stream longer than one part is stored whole", streamLong},
	{"a listing is in key order, by prefix, a page at a time", listing},
	{"a listing's arguments that break a rule are refused", listArguments},
	{"a multipart upload becomes the value at completion", multipart},
	{"a completion is held to the parts that were written", multipartRules},
	{"an aborted upload is gone, and aborting is idempotent", multipartAbort},
	{"an upload over the stream limit is refused at completion and aborted", multipartOverLimit},
}

// pattern returns n bytes that differ along their length, so that parts put together in the wrong
// order or cut short do not compare equal.
func pattern(n int, seed byte) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i*7+i/251) + seed
	}
	return b
}

// send sends a request to a signed URL with the headers it asks for and returns the status, the
// response headers and the body.
func send(t *testing.T, h Harness, method string, u objectstore.SignedURL, target string, body []byte, headers map[string]string) (int, http.Header, []byte) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, target, rd)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range u.Headers {
		req.Header.Set(k, v)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := h.Client.Do(req)
	if err != nil {
		t.Fatalf("%s to a signed URL: %v", method, err)
	}
	defer func() { _ = res.Body.Close() }()
	got, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("reading the answer: %v", err)
	}
	return res.StatusCode, res.Header, got
}

func ok(status int) bool { return status >= 200 && status < 300 }

func wantInvalid(t *testing.T, what string, err error) {
	t.Helper()
	if !errors.Is(err, objectstore.ErrInvalidArgument) {
		t.Errorf("%s: want ErrInvalidArgument, got %v", what, err)
	}
}

func readURL(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "report.pdf")
	if err := s.PutObject(ctx, k, objectstore.Object{Content: []byte("%PDF-1.7 report"), ContentType: "application/pdf"}); err != nil {
		t.Fatal(err)
	}
	u, err := objectstore.ReadURL(ctx, s, k, objectstore.ReadURLOptions{Expires: 5 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	if u.Method != http.MethodGet || !strings.HasPrefix(u.URL, "http") || u.ExpiresAt.IsZero() {
		t.Fatalf("signed URL: %s %q %v", u.Method, u.URL, u.ExpiresAt)
	}
	status, head, body := send(t, h, http.MethodGet, u, u.URL, nil, nil)
	if status != 200 || string(body) != "%PDF-1.7 report" || head.Get("Content-Type") != "application/pdf" {
		t.Errorf("GET: %d %q %q", status, head.Get("Content-Type"), body)
	}
	// the URL is for reading: it does not accept a write
	if status, _, _ := send(t, h, http.MethodPut, u, u.URL, []byte("x"), nil); ok(status) {
		t.Errorf("PUT to a read URL: %d", status)
	}
	wantObject(t, s, k, []byte("%PDF-1.7 report"), "application/pdf")
	// signing does not look for the value: the URL of a missing key answers 404
	missing, err := objectstore.ReadURL(ctx, s, key(t, "nothing"), objectstore.ReadURLOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if status, _, _ := send(t, h, http.MethodGet, missing, missing.URL, nil, nil); status != 404 {
		t.Errorf("GET of a missing key: %d", status)
	}
}

func readURLDownload(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "a1b2c3")
	mustPut(t, s, k, []byte("invoice"))
	u, err := objectstore.ReadURL(ctx, s, k, objectstore.ReadURLOptions{DownloadAs: "invoice-2026-11.pdf"})
	if err != nil {
		t.Fatal(err)
	}
	status, head, body := send(t, h, http.MethodGet, u, u.URL, nil, nil)
	if status != 200 || string(body) != "invoice" || head.Get("Content-Disposition") != `attachment; filename="invoice-2026-11.pdf"` {
		t.Errorf("GET: %d %q %q", status, head.Get("Content-Disposition"), body)
	}
}

func writeURL(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "photo.jpg")
	jpeg := pattern(2000, 3)
	u, err := objectstore.WriteURL(ctx, s, k, objectstore.WriteURLOptions{ContentType: "image/jpeg", Size: int64(len(jpeg)), Expires: 5 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	if u.Method != http.MethodPut || u.Headers["Content-Type"] != "image/jpeg" {
		t.Fatalf("signed URL: %s %v", u.Method, u.Headers)
	}
	// another length, another type and no type at all are refused, and nothing is stored
	if status, _, _ := send(t, h, http.MethodPut, u, u.URL, jpeg[:1999], nil); ok(status) {
		t.Errorf("a shorter body: %d", status)
	}
	if status, _, _ := send(t, h, http.MethodPut, u, u.URL, append(bytes.Clone(jpeg), 1), nil); ok(status) {
		t.Errorf("a longer body: %d", status)
	}
	if status, _, _ := send(t, h, http.MethodPut, u, u.URL, jpeg, map[string]string{"Content-Type": "text/html"}); ok(status) {
		t.Errorf("another content type: %d", status)
	}
	wantAbsent(t, s, k)
	// the URL is for writing: it does not answer a read
	if status, _, _ := send(t, h, http.MethodGet, u, u.URL, nil, nil); ok(status) {
		t.Errorf("GET of a write URL: %d", status)
	}
	if status, _, body := send(t, h, http.MethodPut, u, u.URL, jpeg, nil); !ok(status) {
		t.Fatalf("PUT: %d %s", status, body)
	}
	wantObject(t, s, k, jpeg, "image/jpeg")
	// a value written without a type is stored with the default one, which the client sends
	k2 := key(t, "blob")
	u2, err := objectstore.WriteURL(ctx, s, k2, objectstore.WriteURLOptions{Size: 3})
	if err != nil {
		t.Fatal(err)
	}
	if u2.Headers["Content-Type"] != objectstore.DefaultContentType {
		t.Errorf("headers: %v", u2.Headers)
	}
	if status, _, body := send(t, h, http.MethodPut, u2, u2.URL, []byte{1, 2, 3}, nil); !ok(status) {
		t.Fatalf("PUT: %d %s", status, body)
	}
	wantObject(t, s, k2, []byte{1, 2, 3}, objectstore.DefaultContentType)
}

// otherKey rewrites a signed URL to name another key, the way someone holding the URL could.
func otherKey(t *testing.T, signed, from, to string) string {
	t.Helper()
	out := strings.ReplaceAll(signed, url.QueryEscape(from), url.QueryEscape(to))
	out = strings.ReplaceAll(out, from, to)
	if out == signed {
		t.Fatalf("the key is not in the URL")
	}
	return out
}

func urlForOneKey(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	mine, theirs := key(t, "mine"), key(t, "theirs")
	mustPut(t, s, mine, []byte("mine"))
	mustPut(t, s, theirs, []byte("another client's bytes"))
	u, err := objectstore.ReadURL(ctx, s, mine, objectstore.ReadURLOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if status, _, body := send(t, h, http.MethodGet, u, otherKey(t, u.URL, mine, theirs), nil, nil); status != 403 || bytes.Contains(body, []byte("another client's bytes")) {
		t.Errorf("a read URL rewritten for another key: %d %q", status, body)
	}
	w, err := objectstore.WriteURL(ctx, s, mine, objectstore.WriteURLOptions{Size: 4, ContentType: "text/plain"})
	if err != nil {
		t.Fatal(err)
	}
	if status, _, _ := send(t, h, http.MethodPut, w, otherKey(t, w.URL, mine, theirs), []byte("evil"), nil); status != 403 {
		t.Errorf("a write URL rewritten for another key: %d", status)
	}
	if got := mustGet(t, s, theirs); string(got) != "another client's bytes" {
		t.Errorf("the other key was written: %q", got)
	}
}

func urlExpires(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "short-lived")
	mustPut(t, s, k, []byte("x"))
	u, err := objectstore.ReadURL(ctx, s, k, objectstore.ReadURLOptions{Expires: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	for range 75 { // fifteen seconds at most
		status, _, _ := send(t, h, http.MethodGet, u, u.URL, nil, nil)
		if status == 403 {
			return
		}
		if status != 200 {
			t.Fatalf("a URL signed for one second answers %d", status)
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("a URL signed for one second still answers")
}

func urlArguments(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "args")
	_, err := objectstore.ReadURL(ctx, s, "../x", objectstore.ReadURLOptions{})
	wantInvalid(t, "read URL of a bad key", err)
	_, err = objectstore.ReadURL(ctx, s, k, objectstore.ReadURLOptions{Expires: time.Millisecond})
	wantInvalid(t, "an expiry under a second", err)
	_, err = objectstore.ReadURL(ctx, s, k, objectstore.ReadURLOptions{Expires: objectstore.MaxURLExpiry + time.Second})
	wantInvalid(t, "an expiry over seven days", err)
	for _, name := range []string{"a b.pdf", "../x", "a/b", `q".pdf`, ".hidden", "é.pdf", strings.Repeat("a", objectstore.MaxDownloadNameLength+1)} {
		_, err = objectstore.ReadURL(ctx, s, k, objectstore.ReadURLOptions{DownloadAs: name})
		wantInvalid(t, fmt.Sprintf("download name %q", name), err)
	}
	_, err = objectstore.WriteURL(ctx, s, "a//b", objectstore.WriteURLOptions{Size: 1})
	wantInvalid(t, "write URL of a bad key", err)
	_, err = objectstore.WriteURL(ctx, s, k, objectstore.WriteURLOptions{})
	wantInvalid(t, "a write URL without a size", err)
	_, err = objectstore.WriteURL(ctx, s, k, objectstore.WriteURLOptions{Size: -1})
	wantInvalid(t, "a negative size", err)
	_, err = objectstore.WriteURL(ctx, s, k, objectstore.WriteURLOptions{Size: h.StreamLimit + 1})
	wantInvalid(t, "a size over the stream limit", err)
	_, err = objectstore.WriteURL(ctx, s, k, objectstore.WriteURLOptions{Size: 1, ContentType: "not a type"})
	wantInvalid(t, "a content type that is not one", err)
	_, err = objectstore.WriteURL(ctx, s, k, objectstore.WriteURLOptions{Size: 1, Expires: -time.Minute})
	wantInvalid(t, "a negative expiry", err)
	// the longest expiry is accepted
	if _, err := objectstore.ReadURL(ctx, s, k, objectstore.ReadURLOptions{Expires: objectstore.MaxURLExpiry}); err != nil {
		t.Errorf("seven days: %v", err)
	}
}

// wantStream opens a value and compares its bytes, size and content type.
func wantStream(t *testing.T, s objectstore.Store, k string, content []byte, contentType string) {
	t.Helper()
	st, found, err := objectstore.Open(t.Context(), s, k)
	if err != nil || !found {
		t.Fatalf("open %q: %v, %v", k, found, err)
	}
	defer func() { _ = st.Body.Close() }()
	got, err := io.ReadAll(st.Body)
	if err != nil {
		t.Fatalf("reading %q: %v", k, err)
	}
	if !bytes.Equal(got, content) || st.Size != int64(len(content)) || st.ContentType != contentType {
		t.Errorf("open %q: %d bytes (size %d) of %q, want %d bytes of %q", k, len(got), st.Size, st.ContentType, len(content), contentType)
	}
}

// slow yields its bytes a few at a time and cannot seek, like a network stream.
type slow struct{ r io.Reader }

func (s slow) Read(p []byte) (int, error) {
	if len(p) > 1000 {
		p = p[:1000]
	}
	return s.r.Read(p)
}

func streamRoundTrip(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "export.csv")
	csv := pattern(3000, 1)
	if err := objectstore.Write(ctx, s, k, slow{bytes.NewReader(csv)}, objectstore.WriteOptions{ContentType: "text/csv"}); err != nil {
		t.Fatal(err)
	}
	wantStream(t, s, k, csv, "text/csv")
	wantObject(t, s, k, csv, "text/csv")
	// a streamed write replaces the value and its type
	if err := objectstore.Write(ctx, s, k, strings.NewReader("short"), objectstore.WriteOptions{}); err != nil {
		t.Fatal(err)
	}
	wantStream(t, s, k, []byte("short"), objectstore.DefaultContentType)
	// a value put whole can be opened
	k2 := key(t, "whole")
	if err := s.PutObject(ctx, k2, objectstore.Object{Content: []byte{0, 1, 2}, ContentType: "image/png"}); err != nil {
		t.Fatal(err)
	}
	wantStream(t, s, k2, []byte{0, 1, 2}, "image/png")
	// an empty stream is a value
	k3 := key(t, "empty")
	if err := objectstore.Write(ctx, s, k3, strings.NewReader(""), objectstore.WriteOptions{}); err != nil {
		t.Fatal(err)
	}
	wantStream(t, s, k3, []byte{}, objectstore.DefaultContentType)
	// a missing key is absent, not an error
	if st, found, err := objectstore.Open(ctx, s, key(t, "nothing")); err != nil || found || st.Body != nil {
		t.Errorf("open of a missing key: %v %v", found, err)
	}
	_, _, err := objectstore.Open(ctx, s, "../x")
	wantInvalid(t, "open of a bad key", err)
	wantInvalid(t, "write to a bad key", objectstore.Write(ctx, s, "a/", strings.NewReader("x"), objectstore.WriteOptions{}))
	wantInvalid(t, "write with a bad type", objectstore.Write(ctx, s, k, strings.NewReader("x"), objectstore.WriteOptions{ContentType: "nope nope"}))
	wantInvalid(t, "write with a negative size", objectstore.Write(ctx, s, k, strings.NewReader("x"), objectstore.WriteOptions{Size: -1}))
	// streams to values larger than the whole-value limit can be opened but not read whole
	k4 := key(t, "large")
	big := pattern(h.Limit+1, 5)
	if err := objectstore.Write(ctx, s, k4, bytes.NewReader(big), objectstore.WriteOptions{}); err != nil {
		t.Fatal(err)
	}
	wantStream(t, s, k4, big, objectstore.DefaultContentType)
	if _, _, err := s.Get(ctx, k4); !errors.Is(err, objectstore.ErrStore) {
		t.Errorf("a whole read of a value over the limit: %v", err)
	}
}

func streamStatedSize(t *testing.T, s objectstore.Store, _ Harness) {
	ctx := t.Context()
	k := key(t, "sized")
	mustPut(t, s, k, []byte("before"))
	data := pattern(1000, 2)
	wantInvalid(t, "more than stated", objectstore.Write(ctx, s, k, slow{bytes.NewReader(data)}, objectstore.WriteOptions{Size: 999}))
	wantInvalid(t, "fewer than stated", objectstore.Write(ctx, s, k, slow{bytes.NewReader(data)}, objectstore.WriteOptions{Size: 1001}))
	if got := mustGet(t, s, k); string(got) != "before" {
		t.Errorf("a refused stream changed the value: %d bytes", len(got))
	}
	if err := objectstore.Write(ctx, s, k, slow{bytes.NewReader(data)}, objectstore.WriteOptions{Size: 1000}); err != nil {
		t.Fatal(err)
	}
	wantStream(t, s, k, data, objectstore.DefaultContentType)
}

func streamOverLimit(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "too-big")
	over := make([]byte, h.StreamLimit+1)
	wantInvalid(t, "a stream over the limit", objectstore.Write(ctx, s, k, bytes.NewReader(over), objectstore.WriteOptions{}))
	wantInvalid(t, "a stated size over the limit", objectstore.Write(ctx, s, k, bytes.NewReader(over), objectstore.WriteOptions{Size: h.StreamLimit + 1}))
	wantAbsent(t, s, k)
	if _, found, err := objectstore.Open(ctx, s, k); err != nil || found {
		t.Errorf("open after a refused stream: %v %v", found, err)
	}
}

func streamLong(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "long.bin")
	// exactly the limit, and longer than the 8 MiB the s3 driver sends in one part
	long := pattern(int(h.StreamLimit), 9)
	if err := objectstore.Write(ctx, s, k, slow{bytes.NewReader(long)}, objectstore.WriteOptions{ContentType: "application/x-tar"}); err != nil {
		t.Fatal(err)
	}
	wantStream(t, s, k, long, "application/x-tar")
}

func listing(t *testing.T, s objectstore.Store, _ Harness) {
	ctx := t.Context()
	base := key(t, "list")
	// in the order of the keys' bytes: '.' is before '/', which is before '0'
	want := []string{base + "/a", base + "/b.x", base + "/b/c", base + "/b/d/e", base + "/b0"}
	for i, k := range []string{want[3], want[0], want[4], want[2], want[1]} {
		if err := s.PutObject(ctx, k, objectstore.Object{Content: make([]byte, i+1), ContentType: "text/plain"}); err != nil {
			t.Fatal(err)
		}
	}
	mustPut(t, s, base+"-sibling", []byte{1})
	// an unfinished upload is not a value
	up, err := objectstore.StartUpload(ctx, s, base+"/unfinished", objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = objectstore.AbortUpload(ctx, s, up) }()

	keys := func(p objectstore.Page) []string {
		out := []string{}
		for _, e := range p.Entries {
			out = append(out, e.Key)
		}
		return out
	}
	all, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: base + "/"})
	if err != nil {
		t.Fatal(err)
	}
	if got := keys(all); !equal(got, want) || all.Next != "" {
		t.Fatalf("list: %v next %q, want %v", got, all.Next, want)
	}
	if all.Entries[0].Size != 2 || all.Entries[3].Size != 1 {
		t.Errorf("sizes: %+v", all.Entries)
	}
	// a page at a time
	var paged []string
	after, pages := "", 0
	for {
		page, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: base + "/", After: after, Limit: 2})
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Entries) > 2 {
			t.Fatalf("a page of %d", len(page.Entries))
		}
		paged = append(paged, keys(page)...)
		pages++
		if page.Next == "" {
			break
		}
		if pages > 5 {
			t.Fatal("the listing does not end")
		}
		after = page.Next
	}
	if !equal(paged, want) || pages != 3 {
		t.Errorf("paged: %v in %d pages", paged, pages)
	}
	// a prefix is a prefix of the text: without the '/' it takes the sibling too
	wide, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: base})
	if err != nil {
		t.Fatal(err)
	}
	if got := keys(wide); len(got) != 6 || got[0] != base+"-sibling" {
		t.Errorf("list without the slash: %v", got)
	}
	sub, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: base + "/b/"})
	if err != nil {
		t.Fatal(err)
	}
	if got := keys(sub); !equal(got, want[2:4]) {
		t.Errorf("list of b/: %v", got)
	}
	// After need not be a key that exists
	tail, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: base + "/", After: base + "/b/zzz"})
	if err != nil {
		t.Fatal(err)
	}
	if got := keys(tail); !equal(got, want[4:]) {
		t.Errorf("list after b/zzz: %v", got)
	}
	none, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: base + "/nothing/"})
	if err != nil || none.Entries == nil || len(none.Entries) != 0 || none.Next != "" {
		t.Errorf("an empty listing: %+v %v", none, err)
	}
	// a deleted value leaves the listing
	if err := s.Delete(ctx, want[0]); err != nil {
		t.Fatal(err)
	}
	less, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: base + "/"})
	if err != nil {
		t.Fatal(err)
	}
	if got := keys(less); !equal(got, want[1:]) {
		t.Errorf("list after a delete: %v", got)
	}
}

func equal(a, b []string) bool { return slices.Equal(a, b) }

// now is the time of the stores under test: the framework's drivers started without a clock of
// their own, and an S3 service, both follow the system clock.
func now() time.Time { return fw.SystemClock().Now() }

func listArguments(t *testing.T, s objectstore.Store, _ Harness) {
	ctx := t.Context()
	for _, prefix := range []string{"/", "a//", "../", "a/../", ".hidden/", "a b", "a//b"} {
		_, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: prefix})
		wantInvalid(t, fmt.Sprintf("prefix %q", prefix), err)
	}
	_, err := objectstore.List(ctx, s, objectstore.ListOptions{After: "a/"})
	wantInvalid(t, "an after that is not a key", err)
	_, err = objectstore.List(ctx, s, objectstore.ListOptions{Limit: -1})
	wantInvalid(t, "a negative limit", err)
	_, err = objectstore.List(ctx, s, objectstore.ListOptions{Limit: objectstore.MaxListLimit + 1})
	wantInvalid(t, "a limit over the most", err)
}

// putPart sends one part to a part URL and returns it with the tag of the answer.
func putPart(t *testing.T, s objectstore.Store, h Harness, up objectstore.Upload, number int, content []byte) objectstore.Part {
	t.Helper()
	u, err := objectstore.PartURL(t.Context(), s, up, number, objectstore.PartURLOptions{Size: int64(len(content))})
	if err != nil {
		t.Fatalf("part URL %d: %v", number, err)
	}
	if u.Method != http.MethodPut {
		t.Fatalf("part URL method: %s", u.Method)
	}
	status, head, body := send(t, h, http.MethodPut, u, u.URL, content, nil)
	if !ok(status) || head.Get("ETag") == "" {
		t.Fatalf("PUT of part %d: %d, ETag %q, %s", number, status, head.Get("ETag"), body)
	}
	return objectstore.Part{Number: number, ETag: head.Get("ETag")}
}

func multipart(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "video.mp4")
	mustPut(t, s, k, []byte("the earlier value"))
	one, two, three := pattern(int(objectstore.MinPartBytes), 1), pattern(int(objectstore.MinPartBytes)+17, 2), pattern(1234, 3)
	up, err := objectstore.StartUpload(ctx, s, k, objectstore.UploadOptions{ContentType: "video/mp4"})
	if err != nil {
		t.Fatal(err)
	}
	if up.Key != k || up.ID == "" {
		t.Fatalf("upload: %+v", up)
	}
	// parts in any order: by URL, and written by the application
	p3, err := objectstore.WritePart(ctx, s, up, 7, bytes.NewReader(three), int64(len(three)))
	if err != nil {
		t.Fatal(err)
	}
	p1 := putPart(t, s, h, up, 1, one)
	// a part URL takes exactly its size
	short, err := objectstore.PartURL(ctx, s, up, 2, objectstore.PartURLOptions{Size: int64(len(two))})
	if err != nil {
		t.Fatal(err)
	}
	if status, _, _ := send(t, h, http.MethodPut, short, short.URL, two[:100], nil); ok(status) {
		t.Errorf("a part of another length: %d", status)
	}
	// a part written again replaces the earlier one
	putPart(t, s, h, up, 2, pattern(len(two), 99))
	p2 := putPart(t, s, h, up, 2, two)
	// until completion the earlier value is the value
	wantObject(t, s, k, []byte("the earlier value"), objectstore.DefaultContentType)
	size, err := objectstore.CompleteUpload(ctx, s, up, []objectstore.Part{p1, p2, p3})
	if err != nil {
		t.Fatal(err)
	}
	whole := append(append(bytes.Clone(one), two...), three...)
	if size != int64(len(whole)) {
		t.Errorf("size %d, want %d", size, len(whole))
	}
	wantStream(t, s, k, whole, "video/mp4")
	// a completed upload is gone
	if _, err := objectstore.CompleteUpload(ctx, s, up, []objectstore.Part{p1, p2, p3}); !errors.Is(err, objectstore.ErrUploadNotFound) {
		t.Errorf("completing again: %v", err)
	}
	if _, err := objectstore.WritePart(ctx, s, up, 8, bytes.NewReader(three), int64(len(three))); !errors.Is(err, objectstore.ErrUploadNotFound) {
		t.Errorf("a part after completion: %v", err)
	}
}

func multipartRules(t *testing.T, s objectstore.Store, _ Harness) {
	ctx := t.Context()
	k := key(t, "rules.bin")
	up, err := objectstore.StartUpload(ctx, s, k, objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	small, full, last := pattern(100, 1), pattern(int(objectstore.MinPartBytes), 2), pattern(50, 3)
	write := func(n int, content []byte) objectstore.Part {
		p, err := objectstore.WritePart(ctx, s, up, n, bytes.NewReader(content), int64(len(content)))
		if err != nil {
			t.Fatalf("part %d: %v", n, err)
		}
		if p.Number != n || p.ETag == "" {
			t.Fatalf("part %d: %+v", n, p)
		}
		return p
	}
	p1, p2, p3 := write(1, small), write(2, full), write(3, last)
	complete := func(parts ...objectstore.Part) error {
		_, err := objectstore.CompleteUpload(ctx, s, up, parts)
		return err
	}
	wantInvalid(t, "no parts", complete())
	wantInvalid(t, "parts out of order", complete(p2, p1))
	wantInvalid(t, "a part twice", complete(p2, p2))
	wantInvalid(t, "a part number of zero", complete(objectstore.Part{Number: 0, ETag: "x"}))
	wantInvalid(t, "a part without a tag", complete(objectstore.Part{Number: 2}))
	wantInvalid(t, "a part that was never written", complete(p2, objectstore.Part{Number: 9, ETag: p3.ETag}))
	wantInvalid(t, "a tag of another part", complete(objectstore.Part{Number: 2, ETag: p3.ETag}, p3))
	wantInvalid(t, "a part under 5 MiB that is not the last", complete(p1, p2, p3))
	_, err = objectstore.WritePart(ctx, s, up, 0, bytes.NewReader(small), 100)
	wantInvalid(t, "part number 0", err)
	_, err = objectstore.WritePart(ctx, s, up, objectstore.MaxParts+1, bytes.NewReader(small), 100)
	wantInvalid(t, "part number 10001", err)
	_, err = objectstore.WritePart(ctx, s, up, 4, bytes.NewReader(small), 0)
	wantInvalid(t, "a part without a size", err)
	_, err = objectstore.WritePart(ctx, s, up, 4, bytes.NewReader(small), 99)
	wantInvalid(t, "a part longer than stated", err)
	_, err = objectstore.PartURL(ctx, s, up, 4, objectstore.PartURLOptions{})
	wantInvalid(t, "a part URL without a size", err)
	_, err = objectstore.StartUpload(ctx, s, "../x", objectstore.UploadOptions{})
	wantInvalid(t, "an upload to a bad key", err)
	_, err = objectstore.StartUpload(ctx, s, k, objectstore.UploadOptions{ContentType: "no type"})
	wantInvalid(t, "an upload with a bad type", err)
	wantAbsent(t, s, k)
	// every refusal left the upload open: the parts that fit complete it, tags with or without quotes
	p3.ETag = strings.Trim(p3.ETag, `"`)
	if err := complete(p2, p3); err != nil {
		t.Fatal(err)
	}
	wantStream(t, s, k, append(bytes.Clone(full), last...), objectstore.DefaultContentType)
}

func multipartAbort(t *testing.T, s objectstore.Store, _ Harness) {
	ctx := t.Context()
	k := key(t, "abandoned.bin")
	up, err := objectstore.StartUpload(ctx, s, k, objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	p, err := objectstore.WritePart(ctx, s, up, 1, strings.NewReader("part"), 4)
	if err != nil {
		t.Fatal(err)
	}
	if err := objectstore.AbortUpload(ctx, s, up); err != nil {
		t.Fatal(err)
	}
	if err := objectstore.AbortUpload(ctx, s, up); err != nil {
		t.Errorf("aborting again: %v", err)
	}
	if _, err := objectstore.CompleteUpload(ctx, s, up, []objectstore.Part{p}); !errors.Is(err, objectstore.ErrUploadNotFound) {
		t.Errorf("completing an aborted upload: %v", err)
	}
	if _, err := objectstore.WritePart(ctx, s, up, 2, strings.NewReader("part"), 4); !errors.Is(err, objectstore.ErrUploadNotFound) {
		t.Errorf("a part of an aborted upload: %v", err)
	}
	wantAbsent(t, s, k)
	wantInvalid(t, "aborting without an id", objectstore.AbortUpload(ctx, s, objectstore.Upload{Key: k}))
	wantInvalid(t, "an id with a line break", objectstore.AbortUpload(ctx, s, objectstore.Upload{Key: k, ID: "a\nb"}))
}

func multipartOverLimit(t *testing.T, s objectstore.Store, h Harness) {
	ctx := t.Context()
	k := key(t, "over.bin")
	up, err := objectstore.StartUpload(ctx, s, k, objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	// three parts, each allowed, 13 MiB together
	sizes := []int{int(objectstore.MinPartBytes), int(objectstore.MinPartBytes), 3 << 20}
	if int64(sizes[0]+sizes[1]+sizes[2]) <= h.StreamLimit {
		t.Fatal("the parts fit the limit")
	}
	parts := make([]objectstore.Part, 0, len(sizes))
	for i, n := range sizes {
		p, err := objectstore.WritePart(ctx, s, up, i+1, bytes.NewReader(make([]byte, n)), int64(n))
		if err != nil {
			t.Fatal(err)
		}
		parts = append(parts, p)
	}
	_, err = objectstore.CompleteUpload(ctx, s, up, parts)
	wantInvalid(t, "a total over the stream limit", err)
	wantAbsent(t, s, k)
	if _, err := objectstore.CompleteUpload(ctx, s, up, parts[:2]); !errors.Is(err, objectstore.ErrUploadNotFound) {
		t.Errorf("the refused upload was not aborted: %v", err)
	}
}

// abortBefore runs alone: it aborts every unfinished upload of the store.
func abortBefore(t *testing.T, s objectstore.Store, _ Harness) {
	ctx := t.Context()
	k := key(t, "left-behind.bin")
	up, err := objectstore.StartUpload(ctx, s, k, objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := objectstore.WritePart(ctx, s, up, 1, strings.NewReader("part"), 4); err != nil {
		t.Fatal(err)
	}
	if n, err := objectstore.AbortUploadsBefore(ctx, s, now().Add(-time.Hour)); err != nil || n != 0 {
		t.Fatalf("uploads started an hour ago: %d %v", n, err)
	}
	p, err := objectstore.WritePart(ctx, s, up, 1, strings.NewReader("part"), 4)
	if err != nil {
		t.Fatalf("the upload was aborted too early: %v", err)
	}
	if n, err := objectstore.AbortUploadsBefore(ctx, s, now().Add(time.Hour)); err != nil || n != 1 {
		t.Fatalf("uploads started before an hour from now: %d %v", n, err)
	}
	if _, err := objectstore.CompleteUpload(ctx, s, up, []objectstore.Part{p}); !errors.Is(err, objectstore.ErrUploadNotFound) {
		t.Errorf("completing a cleaned upload: %v", err)
	}
	wantAbsent(t, s, k)
	if n, err := objectstore.AbortUploadsBefore(ctx, s, now().Add(time.Hour)); err != nil || n != 0 {
		t.Errorf("again: %d %v", n, err)
	}
}

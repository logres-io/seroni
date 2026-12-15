package objectstore_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/objectstore"
)

// A signing key for tests: the bytes 0 to 31. Not a secret of anything.
const (
	testKeyBytes  = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
	testKey       = "k1:" + testKeyBytes
	otherKeyBytes = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8"
)

// movingClock is a clock a test sets.
type movingClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *movingClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *movingClock) add(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

// request sends a request to the signed routes and returns the status, the headers and the body.
func (s *served) request(t *testing.T, method, target string, body io.Reader, headers ...string) (int, http.Header, string) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, target, body)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	res, err := s.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, res.Header, string(b)
}

// TestSignedURLFormat checks a signed URL against the contract's section 13 with a signature
// computed here, independently of the package: the worked example another implementation can use.
func TestSignedURLFormat(t *testing.T) {
	t.Parallel()
	clock := &movingClock{now: time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)}
	s := serve(t, map[string]string{"OBJECT_STORES_SIGNED_URLS_KEY": testKey}, objectstore.Memory(), fw.WithClock(clock))
	ctx := t.Context()
	key, _ := base64.RawURLEncoding.DecodeString(testKeyBytes)
	sign := func(fields ...string) string {
		m := hmac.New(sha256.New, key)
		for _, f := range fields {
			m.Write([]byte(f + "\n"))
		}
		return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
	}
	const exp = "1796292900" // 2026-12-03T10:15:00Z

	read, err := objectstore.ReadURL(ctx, s.store, "clients/c1/invoices/2026-11.pdf", objectstore.ReadURLOptions{DownloadAs: "invoice.pdf"})
	if err != nil {
		t.Fatal(err)
	}
	want := s.url + "/object-stores/t?v=1&key=clients%2Fc1%2Finvoices%2F2026-11.pdf&exp=" + exp + "&dl=invoice.pdf&kid=k1&sig=" +
		sign("fw-object-url-v1", "GET", "t", "clients/c1/invoices/2026-11.pdf", exp, "", "", "invoice.pdf", "", "")
	if read.URL != want || read.Method != "GET" || !read.ExpiresAt.Equal(clock.Now().Add(15*time.Minute)) || len(read.Headers) != 0 {
		t.Errorf("read URL:\n got %s\nwant %s\n%s %v %v", read.URL, want, read.Method, read.ExpiresAt, read.Headers)
	}
	// The contract's worked example (section 13.2) is this URL, to the letter.
	const example = "/object-stores/t?v=1&key=clients%2Fc1%2Finvoices%2F2026-11.pdf&exp=1796292900&dl=invoice.pdf&kid=k1&sig=jLSUMPxG1JcVT3nCJeUr2hVzxi6H9_-QVRnMyugNSbg"
	if got := strings.TrimPrefix(read.URL, s.url); got != example {
		t.Errorf("the worked example of the contract:\n got %s\nwant %s", got, example)
	}

	write, err := objectstore.WriteURL(ctx, s.store, "uploads/a1.txt", objectstore.WriteURLOptions{ContentType: "text/plain; charset=utf-8", Size: 12})
	if err != nil {
		t.Fatal(err)
	}
	want = s.url + "/object-stores/t?v=1&key=uploads%2Fa1.txt&exp=" + exp + "&ct=text%2Fplain%3B+charset%3Dutf-8&len=12&kid=k1&sig=" +
		sign("fw-object-url-v1", "PUT", "t", "uploads/a1.txt", exp, "text/plain; charset=utf-8", "12", "", "", "")
	if write.URL != want || write.Method != "PUT" || write.Headers["Content-Type"] != "text/plain; charset=utf-8" {
		t.Errorf("write URL:\n got %s\nwant %s\n%s %v", write.URL, want, write.Method, write.Headers)
	}

	up, err := objectstore.StartUpload(ctx, s.store, "uploads/big.bin", objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	part, err := objectstore.PartURL(ctx, s.store, up, 3, objectstore.PartURLOptions{Size: 77, Expires: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	const later = "1796295600" // 2026-12-03T11:00:00Z
	want = s.url + "/object-stores/t?v=1&key=uploads%2Fbig.bin&exp=" + later + "&len=77&upload=" + up.ID + "&part=3&kid=k1&sig=" +
		sign("fw-object-url-v1", "PUT", "t", "uploads/big.bin", later, "", "77", "", up.ID, "3")
	if part.URL != want || part.Method != "PUT" || len(part.Headers) != 0 {
		t.Errorf("part URL:\n got %s\nwant %s", part.URL, want)
	}
}

func TestSignedRoutes(t *testing.T) {
	t.Parallel()
	clock := &movingClock{now: time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)}
	s := serve(t, map[string]string{"OBJECT_STORES_SIGNED_URLS_KEY": testKey},
		objectstore.Memory(objectstore.MaxStreamBytes(1000)), fw.WithClock(clock))
	ctx := t.Context()
	if err := s.store.PutObject(ctx, "docs/page.html", objectstore.Object{Content: []byte("<script>alert(1)</script>"), ContentType: "text/html"}); err != nil {
		t.Fatal(err)
	}
	read, err := objectstore.ReadURL(ctx, s.store, "docs/page.html", objectstore.ReadURLOptions{})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("a read answers the value with headers that keep stored bytes from running as the application", func(t *testing.T) {
		status, head, body := s.request(t, "GET", read.URL, nil)
		if status != 200 || body != "<script>alert(1)</script>" {
			t.Fatalf("%d %q", status, body)
		}
		for name, want := range map[string]string{
			"Content-Type": "text/html", "Content-Length": "25", "X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "private, no-store", "Content-Disposition": "",
		} {
			if got := head.Get(name); got != want {
				t.Errorf("%s: %q, want %q", name, got, want)
			}
		}
		status, head, body = s.request(t, "HEAD", read.URL, nil)
		if status != 200 || body != "" || head.Get("Content-Length") != "25" {
			t.Errorf("HEAD: %d %q %q", status, body, head.Get("Content-Length"))
		}
	})
	t.Run("a session cookie or a bearer token is not needed and changes nothing", func(t *testing.T) {
		if status, _, _ := s.request(t, "GET", read.URL, nil, "Cookie", "__Host-session=abc", "Authorization", "Bearer nope"); status != 200 {
			t.Errorf("%d", status)
		}
	})
	t.Run("a parameter the contract does not name is ignored", func(t *testing.T) {
		if status, _, _ := s.request(t, "GET", read.URL+"&utm_source=mail", nil); status != 200 {
			t.Errorf("%d", status)
		}
	})
	t.Run("a URL that was changed is refused without saying why", func(t *testing.T) {
		u, err := url.Parse(read.URL)
		if err != nil {
			t.Fatal(err)
		}
		with := func(change func(q url.Values)) string {
			q := u.Query()
			change(q)
			c := *u
			c.RawQuery = q.Encode()
			return c.String()
		}
		sig := u.Query().Get("sig")
		flipped := "A" + sig[1:]
		if sig[0] == 'A' {
			flipped = "B" + sig[1:]
		}
		cases := map[string]string{
			"another signature":        with(func(q url.Values) { q.Set("sig", flipped) }),
			"a signature cut short":    with(func(q url.Values) { q.Set("sig", sig[:20]) }),
			"a signature not base64":   with(func(q url.Values) { q.Set("sig", "!!!") }),
			"no signature":             with(func(q url.Values) { q.Del("sig") }),
			"no key id":                with(func(q url.Values) { q.Del("kid") }),
			"an unknown key id":        with(func(q url.Values) { q.Set("kid", "k9") }),
			"another version":          with(func(q url.Values) { q.Set("v", "2") }),
			"no version":               with(func(q url.Values) { q.Del("v") }),
			"a later expiry":           with(func(q url.Values) { q.Set("exp", "1999999999") }),
			"an expiry with a zero":    with(func(q url.Values) { q.Set("exp", "0"+q.Get("exp")) }),
			"another key":              with(func(q url.Values) { q.Set("key", "docs/other.html") }),
			"the key twice":            read.URL + "&key=docs%2Fother.html",
			"the signature twice":      read.URL + "&sig=" + sig,
			"a download name added":    with(func(q url.Values) { q.Set("dl", "x.html") }),
			"a content type added":     with(func(q url.Values) { q.Set("ct", "text/plain") }),
			"a length added":           with(func(q url.Values) { q.Set("len", "5") }),
			"an upload added":          with(func(q url.Values) { q.Set("upload", "abc"); q.Set("part", "1") }),
			"another store":            strings.Replace(read.URL, "/object-stores/t?", "/object-stores/u?", 1),
			"a malformed query string": read.URL + "&x=%zz",
		}
		for name, target := range cases {
			status, _, body := s.request(t, "GET", target, nil)
			if status != 403 || !strings.Contains(body, `"SIGNED_URL_INVALID"`) || strings.Contains(body, "signature does not") || strings.Contains(body, "kid") {
				t.Errorf("%s: %d %s", name, status, body)
			}
		}
		// a read URL is not a write URL
		if status, _, body := s.request(t, "PUT", read.URL, strings.NewReader("x")); status != 403 || !strings.Contains(body, "SIGNED_URL_INVALID") {
			t.Errorf("PUT to a read URL: %d %s", status, body)
		}
		if status, _, _ := s.request(t, "DELETE", read.URL, nil); status != 405 {
			t.Errorf("DELETE: %d", status)
		}
	})
	t.Run("a write is held to the signed length and type", func(t *testing.T) {
		w, err := objectstore.WriteURL(ctx, s.store, "up/a.txt", objectstore.WriteURLOptions{ContentType: "text/plain", Size: 5})
		if err != nil {
			t.Fatal(err)
		}
		if status, _, body := s.request(t, "PUT", w.URL, strings.NewReader("1234"), "Content-Type", "text/plain"); status != 400 || !strings.Contains(body, "VALIDATION") {
			t.Errorf("a shorter body: %d %s", status, body)
		}
		if status, _, body := s.request(t, "PUT", w.URL, strings.NewReader("12345"), "Content-Type", "text/html"); status != 400 || !strings.Contains(body, "VALIDATION") {
			t.Errorf("another type: %d %s", status, body)
		}
		// a body whose length is not announced (chunked) is refused before it is read
		if status, _, body := s.request(t, "PUT", w.URL, io.NopCloser(strings.NewReader("12345")), "Content-Type", "text/plain"); status != 411 || !strings.Contains(body, "LENGTH_REQUIRED") {
			t.Errorf("no Content-Length: %d %s", status, body)
		}
		// over the route's limit, which is the store's stream limit
		if status, _, body := s.request(t, "PUT", w.URL, bytes.NewReader(make([]byte, 1001)), "Content-Type", "text/plain"); status != 413 {
			t.Errorf("over the route's limit: %d %s", status, body)
		}
		if _, found, _ := s.store.Get(ctx, "up/a.txt"); found {
			t.Fatal("a refused write was stored")
		}
		if status, head, body := s.request(t, "PUT", w.URL, strings.NewReader("12345"), "Content-Type", " text/plain "); status != 200 || body != "" || head.Get("ETag") != "" {
			t.Errorf("PUT: %d %q", status, body)
		}
		if got, _, _ := s.store.GetObject(ctx, "up/a.txt"); string(got.Content) != "12345" || got.ContentType != "text/plain" {
			t.Errorf("stored: %q %q", got.Content, got.ContentType)
		}
		// the URL works again until it expires, replacing the value
		if status, _, _ := s.request(t, "PUT", w.URL, strings.NewReader("abcde"), "Content-Type", "text/plain"); status != 200 {
			t.Errorf("a second PUT: %d", status)
		}
	})
	t.Run("a part URL is for one part of one upload", func(t *testing.T) {
		up, err := objectstore.StartUpload(ctx, s.store, "up/parts.bin", objectstore.UploadOptions{})
		if err != nil {
			t.Fatal(err)
		}
		p, err := objectstore.PartURL(ctx, s.store, up, 1, objectstore.PartURLOptions{Size: 4})
		if err != nil {
			t.Fatal(err)
		}
		if status, _, body := s.request(t, "PUT", strings.Replace(p.URL, "&part=1&", "&part=2&", 1), strings.NewReader("part")); status != 403 {
			t.Errorf("another part number: %d %s", status, body)
		}
		status, head, _ := s.request(t, "PUT", p.URL, strings.NewReader("part"))
		if status != 200 || !strings.HasPrefix(head.Get("ETag"), `"`) {
			t.Fatalf("PUT of a part: %d %q", status, head.Get("ETag"))
		}
		if n, err := objectstore.CompleteUpload(ctx, s.store, up, []objectstore.Part{{Number: 1, ETag: head.Get("ETag")}}); err != nil || n != 4 {
			t.Fatalf("complete: %d %v", n, err)
		}
		// the upload is finished: its part URL now answers 404, and no new one is signed
		if status, _, body := s.request(t, "PUT", p.URL, strings.NewReader("part")); status != 404 {
			t.Errorf("a part of a finished upload: %d %s", status, body)
		}
		if _, err := objectstore.PartURL(ctx, s.store, up, 2, objectstore.PartURLOptions{Size: 4}); !errors.Is(err, objectstore.ErrUploadNotFound) {
			t.Errorf("a part URL of a finished upload: %v", err)
		}
	})
	t.Run("a URL that expired says so, and only for a URL this application signed", func(t *testing.T) {
		clock.add(15*time.Minute - time.Second)
		if status, _, _ := s.request(t, "GET", read.URL, nil); status != 200 {
			t.Fatalf("a second before expiry: %d", status)
		}
		clock.add(time.Second)
		status, _, body := s.request(t, "GET", read.URL, nil)
		if status != 403 || !strings.Contains(body, `"SIGNED_URL_EXPIRED"`) {
			t.Errorf("at expiry: %d %s", status, body)
		}
		forged := strings.Replace(read.URL, "&sig=", "&sig=AAAA", 1)
		if status, _, body := s.request(t, "GET", forged, nil); status != 403 || !strings.Contains(body, `"SIGNED_URL_INVALID"`) {
			t.Errorf("a forged expired URL: %d %s", status, body)
		}
	})
	if logs := s.logs.String(); strings.Contains(logs, "sig=") || strings.Contains(logs, testKeyBytes) {
		t.Errorf("a signature or the key reached the log:\n%s", logs)
	}
}

func TestSigningKeyRotation(t *testing.T) {
	t.Parallel()
	older := serve(t, map[string]string{"OBJECT_STORES_SIGNED_URLS_KEY": testKey}, objectstore.Memory())
	newer := serve(t, map[string]string{"OBJECT_STORES_SIGNED_URLS_KEY": "k2:" + otherKeyBytes + "," + testKey}, objectstore.Memory())
	ctx := t.Context()
	for _, s := range []*served{older, newer} {
		if err := s.store.Put(ctx, "a", []byte("x")); err != nil {
			t.Fatal(err)
		}
	}
	at := func(s *served, signed objectstore.SignedURL, from *served) string {
		return s.url + strings.TrimPrefix(signed.URL, from.url)
	}
	old, err := objectstore.ReadURL(ctx, older.store, "a", objectstore.ReadURLOptions{})
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := objectstore.ReadURL(ctx, newer.store, "a", objectstore.ReadURLOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(old.URL, "&kid=k1&") || !strings.Contains(fresh.URL, "&kid=k2&") {
		t.Fatalf("each signs with its first key: %s / %s", strings.TrimPrefix(old.URL, older.url), strings.TrimPrefix(fresh.URL, newer.url))
	}
	// the instance with the new key first still verifies URLs signed with the previous one
	if status, _, _ := newer.request(t, "GET", at(newer, old, older), nil); status != 200 {
		t.Errorf("the previous key on the newer instance: %d", status)
	}
	// an instance that does not have the new key yet refuses its URLs: deploy the pair everywhere
	// before signing with the new key
	if status, _, _ := older.request(t, "GET", at(older, fresh, newer), nil); status != 403 {
		t.Errorf("the new key on the older instance: %d", status)
	}
}

func TestSigningKeyOfTheProcess(t *testing.T) {
	t.Parallel()
	one := serve(t, nil, objectstore.Memory())
	two := serve(t, nil, objectstore.Memory())
	ctx := t.Context()
	if err := two.store.Put(ctx, "a", []byte("x")); err != nil {
		t.Fatal(err)
	}
	u, err := objectstore.ReadURL(ctx, one.store, "a", objectstore.ReadURLOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(u.URL, "&kid=process&") {
		t.Errorf("kid: %s", strings.TrimPrefix(u.URL, one.url))
	}
	if status, _, _ := two.request(t, "GET", two.url+strings.TrimPrefix(u.URL, one.url), nil); status != 403 {
		t.Errorf("another process verified a process key: %d", status)
	}
	if logs := one.logs.String(); !strings.Contains(logs, "object-stores.signed-urls.key is not set") {
		t.Errorf("the start-up line is missing:\n%s", logs)
	}
}

func TestSignedURLSettings(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	t.Run("without a public base URL the memory and folder stores cannot sign", func(t *testing.T) {
		t.Parallel()
		for name, f := range map[string]objectstore.StoreFactory{"memory": objectstore.Memory(), "folder": objectstore.Folder(t.TempDir())} {
			s := startOne(t, "test", f)
			_, err := objectstore.ReadURL(ctx, s, "a", objectstore.ReadURLOptions{})
			if !errors.Is(err, objectstore.ErrUnsupported) || !strings.Contains(err.Error(), "object-stores.signed-urls.public-base-url") {
				t.Errorf("%s read URL: %v", name, err)
			}
			if _, err := objectstore.WriteURL(ctx, s, "a", objectstore.WriteURLOptions{Size: 1}); !errors.Is(err, objectstore.ErrUnsupported) {
				t.Errorf("%s write URL: %v", name, err)
			}
			up, err := objectstore.StartUpload(ctx, s, "a", objectstore.UploadOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := objectstore.PartURL(ctx, s, up, 1, objectstore.PartURLOptions{Size: 1}); !errors.Is(err, objectstore.ErrUnsupported) {
				t.Errorf("%s part URL: %v", name, err)
			}
			// everything else works without it
			if err := objectstore.Write(ctx, s, "a", strings.NewReader("x"), objectstore.WriteOptions{}); err != nil {
				t.Errorf("%s write: %v", name, err)
			}
		}
	})
	t.Run("the public base URL defaults to auth.public-base-url", func(t *testing.T) {
		t.Parallel()
		app := fw.New("objectstore-test", fw.WithEnvironment(map[string]string{"APP_ENV": "test", "AUTH_PUBLIC_BASE_URL": "https://orders.example.test/"}),
			fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
		config.Declare(app.Module("auth"), config.String("auth.public-base-url", "Where the application is reached."))
		d := objectstore.Declare(app)
		var stores *objectstore.Stores
		r, err := app.Start(ctx, func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
			var err error
			stores, err = objectstore.Build(ctx, b, d, objectstore.WithStore("docs", objectstore.Memory()))
			return nil, err
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = r.Shutdown() })
		s, _ := stores.Default()
		u, err := objectstore.ReadURL(ctx, s, "a", objectstore.ReadURLOptions{})
		if err != nil || !strings.HasPrefix(u.URL, "https://orders.example.test/object-stores/docs?v=1&key=a&exp=") {
			t.Errorf("%v %v", u.URL, err)
		}
	})
	t.Run("settings that break a rule fail start-up, without showing the key", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			env  map[string]string
			want string
		}{
			{map[string]string{"OBJECT_STORES_SIGNED_URLS_KEY": "no-colon-" + testKeyBytes}, "object-stores.signed-urls.key"},
			{map[string]string{"OBJECT_STORES_SIGNED_URLS_KEY": "k1:c2hvcnQ"}, "32 to 64 bytes"},
			{map[string]string{"OBJECT_STORES_SIGNED_URLS_KEY": testKey + ",k1:" + otherKeyBytes}, "given twice"},
			{map[string]string{"OBJECT_STORES_SIGNED_URLS_KEY": testKey + ",k2:" + otherKeyBytes + ",k3:" + otherKeyBytes}, "at most two"},
			{map[string]string{"OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": "orders.example.test"}, "absolute URL"},
			{map[string]string{"OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": "https://orders.example.test/?x=1"}, "absolute URL"},
			{map[string]string{"APP_ENV": "production", "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": "http://orders.example.test"}, "must be https"},
			{map[string]string{"APP_ENV": "production", "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": "https://orders.example.test"}, "object-stores.signed-urls.key: required"},
			{map[string]string{"OBJECT_STORES_SIGNED_URLS_PATH": "files/"}, "object-stores.signed-urls.path"},
			{map[string]string{"OBJECT_STORES_SIGNED_URLS_PATH": "/files/{store}"}, "object-stores.signed-urls.path"},
			{map[string]string{"OBJECT_STORES_UPLOADS_MAX_AGE": "5m"}, "object-stores.uploads.max-age"},
			{map[string]string{"OBJECT_STORES_UPLOADS_CLEANUP_INTERVAL": "1s"}, "object-stores.uploads.cleanup-interval"},
		}
		for _, c := range cases {
			env := map[string]string{"APP_ENV": "test"}
			maps.Copy(env, c.env)
			app := fw.New("objectstore-test", fw.WithEnvironment(env), fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
			d := objectstore.Declare(app)
			r, err := app.Start(ctx, func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
				_, err := objectstore.Build(ctx, b, d, objectstore.WithStore("docs", objectstore.Memory()))
				return nil, err
			})
			if err == nil {
				_ = r.Shutdown()
				t.Errorf("%v: started", c.env)
				continue
			}
			if !strings.Contains(err.Error(), c.want) || strings.Contains(err.Error(), testKeyBytes) || strings.Contains(err.Error(), otherKeyBytes) {
				t.Errorf("%v: %v", c.env, err)
			}
		}
	})
	t.Run("outside local and test a store that signs starts with a key, and without a public base URL needs none", func(t *testing.T) {
		t.Parallel()
		for _, env := range []map[string]string{
			{"APP_ENV": "production", "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": "https://orders.example.test", "OBJECT_STORES_SIGNED_URLS_KEY": testKey},
			{"APP_ENV": "production"}, // nothing is signed without a public base URL, so there is no key to share
		} {
			app := fw.New("objectstore-test", fw.WithEnvironment(env), fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
			d := objectstore.Declare(app)
			r, err := app.Start(ctx, func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
				_, err := objectstore.Build(ctx, b, d, objectstore.WithStore("docs", objectstore.Memory()))
				return nil, err
			})
			if err != nil {
				t.Errorf("%d settings: %v", len(env), err)
				continue
			}
			_ = r.Shutdown()
		}
	})
	t.Run("the routes can be moved", func(t *testing.T) {
		t.Parallel()
		s := serve(t, map[string]string{"OBJECT_STORES_SIGNED_URLS_PATH": "/files/v1"}, objectstore.Memory())
		if err := s.store.Put(ctx, "a", []byte("x")); err != nil {
			t.Fatal(err)
		}
		u, err := objectstore.ReadURL(ctx, s.store, "a", objectstore.ReadURLOptions{})
		if err != nil || !strings.HasPrefix(u.URL, s.url+"/files/v1/t?") {
			t.Fatalf("%v %v", u.URL, err)
		}
		if status, _, body := s.request(t, "GET", u.URL, nil); status != 200 || body != "x" {
			t.Errorf("%d %q", status, body)
		}
	})
}

func TestSignedURLIsNotPrinted(t *testing.T) {
	t.Parallel()
	u := objectstore.SignedURL{Method: "GET", URL: "https://files.example.test/a?sig=SECRETSIG", ExpiresAt: time.Unix(1796292900, 0).UTC()}
	var log bytes.Buffer
	slog.New(slog.NewTextHandler(&log, nil)).Info("signed", slog.Any("url", u))
	printed := fmt.Sprint(u) + fmt.Sprintf("%v %+v %#v %s %q", u, u, u, u, u) + fmt.Sprint(&u) + log.String()
	if strings.Contains(printed, "SECRETSIG") || !strings.Contains(printed, "[signed url]") {
		t.Errorf("printed: %s", printed)
	}
	if !strings.Contains(log.String(), "url.method=GET") || !strings.Contains(log.String(), "url.expires_at=2026-12-03T10:15:00.000Z") {
		t.Errorf("log line: %s", log.String())
	}
}

// bare is a driver with the whole-value operations only, as one written before the capabilities.
type bare struct{ objectstore.Store }

func TestADriverWithoutACapabilitySaysSo(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	s := bare{startOne(t, "test", objectstore.Memory())}
	up := objectstore.Upload{Key: "a", ID: "x"}
	_, e1 := objectstore.ReadURL(ctx, s, "a", objectstore.ReadURLOptions{})
	_, e2 := objectstore.WriteURL(ctx, s, "a", objectstore.WriteURLOptions{Size: 1})
	_, _, e3 := objectstore.Open(ctx, s, "a")
	e4 := objectstore.Write(ctx, s, "a", strings.NewReader("x"), objectstore.WriteOptions{})
	_, e5 := objectstore.List(ctx, s, objectstore.ListOptions{})
	_, e6 := objectstore.StartUpload(ctx, s, "a", objectstore.UploadOptions{})
	_, e7 := objectstore.PartURL(ctx, s, up, 1, objectstore.PartURLOptions{Size: 1})
	_, e8 := objectstore.WritePart(ctx, s, up, 1, strings.NewReader("x"), 1)
	_, e9 := objectstore.CompleteUpload(ctx, s, up, []objectstore.Part{{Number: 1, ETag: "x"}})
	e10 := objectstore.AbortUpload(ctx, s, up)
	_, e11 := objectstore.AbortUploadsBefore(ctx, s, time.Unix(0, 0))
	for i, err := range []error{e1, e2, e3, e4, e5, e6, e7, e8, e9, e10, e11} {
		if !errors.Is(err, objectstore.ErrUnsupported) || !strings.Contains(err.Error(), "object store 't'") {
			t.Errorf("operation %d: %v", i+1, err)
		}
	}
	// the whole-value operations are untouched
	if err := s.Put(ctx, "a", []byte{1}); err != nil {
		t.Fatal(err)
	}
}

func TestAbandonedUploadsAreCleanedByTheLoop(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	ctx := t.Context()
	start := time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	first := serve(t, nil, objectstore.Folder(dir), fw.WithClock(&movingClock{now: start}))
	abandoned, err := objectstore.StartUpload(ctx, first.store, "a/abandoned.bin", objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := objectstore.WritePart(ctx, first.store, abandoned, 1, strings.NewReader("part"), 4); err != nil {
		t.Fatal(err)
	}
	// The same folder a day and a minute later, in an application started then: the loop's first
	// run is at start-up. An upload started 23 hours ago is kept.
	young := serve(t, nil, objectstore.Folder(dir), fw.WithClock(&movingClock{now: start.Add(time.Hour)}))
	kept, err := objectstore.StartUpload(ctx, young.store, "a/kept.bin", objectstore.UploadOptions{})
	if err != nil {
		t.Fatal(err)
	}
	later := serve(t, nil, objectstore.Folder(dir), fw.WithClock(&movingClock{now: start.Add(24*time.Hour + time.Minute)}))
	deadline := time.Now().Add(10 * time.Second)
	for {
		// writing a part again asks whether the upload is there without finishing it
		_, err := objectstore.WritePart(ctx, later.store, abandoned, 1, strings.NewReader("part"), 4)
		if errors.Is(err, objectstore.ErrUploadNotFound) {
			break
		}
		if time.Now().After(deadline) { // an error on the way is the clean-up at work
			t.Fatalf("the abandoned upload was not cleaned: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := objectstore.WritePart(ctx, later.store, kept, 1, strings.NewReader("part"), 4); err != nil {
		t.Errorf("an upload younger than the age was cleaned: %v", err)
	}
	for !strings.Contains(later.logs.String(), "aborted abandoned multipart uploads") { // written when the run ends
		if time.Now().After(deadline) {
			t.Fatalf("no log line:\n%s", later.logs.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

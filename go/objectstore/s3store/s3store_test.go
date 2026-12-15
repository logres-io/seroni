package s3store_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/s3"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/objectstore/objectstoretest"
	"seroni.logres.io/go/objectstore/s3store"
)

const limit = 4096

func TestMain(m *testing.M) {
	// The SDK's default chain finds these; the tests never reach a real AWS account.
	_ = os.Setenv("AWS_ACCESS_KEY_ID", "test")
	_ = os.Setenv("AWS_SECRET_ACCESS_KEY", "test")
	_ = os.Setenv("AWS_EC2_METADATA_DISABLED", "true")
	os.Exit(m.Run())
}

// fakeS3 is a small in-process S3 (path-style GET, PUT, DELETE and HEAD bucket, ListObjectsV2 and
// the multipart calls; see fakes3_test.go) so the driver is tested over a real HTTP wire with the
// real SDK. A request signed in its query string (a presigned URL) is verified with the SDK's own
// Signature Version 4 signer, so a URL whose method, key, content type or length was changed is
// refused as S3 refuses it.
type fakeS3 struct {
	bucket  string
	srv     *httptest.Server
	failing atomic.Int32 // requests still to answer with a 403 (the SDK does not retry it)

	mu      sync.Mutex
	objects map[string][]byte
	types   map[string]string // each object's Content-Type, as S3 keeps it
	uploads map[string]*fakeUpload
	nextID  int
}

func newFakeS3(t *testing.T, bucket string) *fakeS3 {
	t.Helper()
	f := &fakeS3{bucket: bucket, objects: map[string][]byte{}, types: map[string]string{}, uploads: map[string]*fakeUpload{}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.handle))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeS3) object(key string) ([]byte, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.objects[key]
	return v, ok
}

func (f *fakeS3) handle(w http.ResponseWriter, r *http.Request) {
	if f.failing.Load() > 0 && f.failing.Add(-1) >= 0 {
		xmlError(w, 403, "AccessDenied", "boom")
		return
	}
	path := r.URL.Path
	if path != "/"+f.bucket && !strings.HasPrefix(path, "/"+f.bucket+"/") {
		xmlError(w, 404, "NoSuchBucket", "no bucket")
		return
	}
	key := strings.TrimPrefix(strings.TrimPrefix(path, "/"+f.bucket), "/")
	q := r.URL.Query()
	if q.Has("X-Amz-Signature") {
		if code := verifyPresigned(r); code != "" {
			xmlError(w, 403, code, "the presigned request was refused")
			return
		}
	}
	if f.multipart(w, r, key, q) || f.list(w, r, key, q) {
		return
	}
	switch r.Method {
	case http.MethodHead:
		w.WriteHeader(200)
	case http.MethodPut:
		body, _ := io.ReadAll(r.Body)
		ct := r.Header.Get("Content-Type")
		if ct == "" {
			ct = "binary/octet-stream" // what S3 answers for an object stored without one
		}
		f.mu.Lock()
		f.objects[key] = body
		f.types[key] = ct
		f.mu.Unlock()
		w.Header().Set("ETag", `"fake"`)
		w.WriteHeader(200)
	case http.MethodGet:
		v, ok := f.object(key)
		if !ok {
			xmlError(w, 404, "NoSuchKey", "nope")
			return
		}
		f.mu.Lock()
		w.Header().Set("Content-Type", f.types[key])
		f.mu.Unlock()
		if d := q.Get("response-content-disposition"); d != "" {
			w.Header().Set("Content-Disposition", d)
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(v)))
		_, _ = w.Write(v)
	case http.MethodDelete:
		f.mu.Lock()
		delete(f.objects, key)
		delete(f.types, key)
		f.mu.Unlock()
		w.WriteHeader(204)
	default:
		w.WriteHeader(405)
	}
}

func xmlError(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_, _ = w.Write([]byte("<Error><Code>" + code + "</Code><Message>" + msg + "</Message></Error>"))
}

// build runs objectstore.Build inside a started application.
func build(t *testing.T, opts ...objectstore.BuildOption) (*objectstore.Stores, error) {
	t.Helper()
	app := fw.New("s3store-test", fw.WithEnvironment(map[string]string{}), fw.WithConfigDir(t.TempDir()),
		fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	d := objectstore.Declare(app)
	var out *objectstore.Stores
	r, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		out, err = objectstore.Build(ctx, b, d, opts...)
		return nil, err
	})
	if err == nil {
		t.Cleanup(func() { _ = r.Shutdown() })
	}
	return out, err
}

func one(t *testing.T, f objectstore.StoreFactory) objectstore.Store {
	t.Helper()
	all, err := build(t, objectstore.WithStore("s3", f))
	if err != nil {
		t.Fatal(err)
	}
	s, _ := all.Default()
	return s
}

func TestContractAgainstFakeS3(t *testing.T) {
	t.Parallel()
	fake := newFakeS3(t, "test-bucket")
	s := one(t, s3store.Bucket("test-bucket", s3store.Endpoint(fake.srv.URL), s3store.Region("us-east-1"),
		s3store.Prefix("p/q"), s3store.MaxBytes(limit), s3store.MaxStreamBytes(objectstoretest.RequiredStreamLimit)))
	objectstoretest.Run(t, objectstoretest.Harness{
		Limit: limit, StreamLimit: objectstoretest.RequiredStreamLimit, Client: fake.srv.Client(),
		New: func(*testing.T) objectstore.Store { return s },
	})
}

func TestFakeS3Specifics(t *testing.T) {
	t.Parallel()
	fake := newFakeS3(t, "test-bucket")
	s := one(t, s3store.Bucket("test-bucket", s3store.Endpoint(fake.srv.URL), s3store.Region("us-east-1"), s3store.Prefix("p/q")))
	ctx := t.Context()

	t.Run("values live under the prefix in the bucket", func(t *testing.T) {
		if err := s.Put(ctx, "hello/world.json", []byte{1, 2}); err != nil {
			t.Fatal(err)
		}
		if v, ok := fake.object("p/q/hello/world.json"); !ok || !bytes.Equal(v, []byte{1, 2}) {
			t.Errorf("object: %v %v", v, ok)
		}
	})
	t.Run("a server error is an ErrStore naming the key", func(t *testing.T) {
		fake.failing.Store(1000)
		defer fake.failing.Store(0)
		_, _, err := s.Get(ctx, "x")
		check(t, err, "cannot read 'x'")
		check(t, s.Put(ctx, "x", []byte{1}), "cannot write 'x'")
		check(t, s.Delete(ctx, "x"), "cannot delete 'x'")
	})
	t.Run("a missing bucket fails start-up naming the store and bucket", func(t *testing.T) {
		_, err := build(t, objectstore.WithStore("lost", s3store.Bucket("no-such-bucket", s3store.Endpoint(fake.srv.URL), s3store.Region("us-east-1"))))
		if err == nil || !strings.Contains(err.Error(), "object store 'lost'") || !strings.Contains(err.Error(), "no-such-bucket") {
			t.Errorf("%v", err)
		}
	})
	t.Run("verification at start-up can be turned off", func(t *testing.T) {
		all, err := build(t, objectstore.WithStore("quiet", s3store.Bucket("no-such-bucket", s3store.Endpoint(fake.srv.URL),
			s3store.Region("us-east-1"), s3store.VerifyAtStartup(false))))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := all.Get("quiet"); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("bad bucket names, prefixes and limits are refused when built", func(t *testing.T) {
		for _, bad := range []string{"", "UPPER", "a", "has space", "-lead", "trail-"} {
			if _, err := build(t, objectstore.WithStore("b", s3store.Bucket(bad, s3store.VerifyAtStartup(false)))); err == nil ||
				!strings.Contains(err.Error(), "object store 'b'") {
				t.Errorf("bucket %q: %v", bad, err)
			}
		}
		if _, err := build(t, objectstore.WithStore("b", s3store.Bucket("good-name", s3store.Prefix("../x")))); err == nil {
			t.Error("prefix ../x accepted")
		}
		if _, err := build(t, objectstore.WithStore("b", s3store.Bucket("good-name", s3store.MaxBytes(0)))); err == nil {
			t.Error("limit 0 accepted")
		}
	})
}

func TestFakeS3Capabilities(t *testing.T) {
	t.Parallel()
	fake := newFakeS3(t, "test-bucket")
	s := one(t, s3store.Bucket("test-bucket", s3store.Endpoint(fake.srv.URL), s3store.Region("us-east-1"), s3store.Prefix("p/q")))
	ctx := t.Context()

	t.Run("a write URL has the length and the type among its signed headers", func(t *testing.T) {
		u, err := objectstore.WriteURL(ctx, s, "a/b.jpg", objectstore.WriteURLOptions{ContentType: "image/jpeg", Size: 10, Expires: time.Hour})
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{
			fake.srv.URL + "/test-bucket/p/q/a/b.jpg?", "X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost", "X-Amz-Expires=3600", "X-Amz-Algorithm=AWS4-HMAC-SHA256",
		} {
			if !strings.Contains(u.URL, want) {
				t.Errorf("the URL lacks %s: %s", want, u.URL)
			}
		}
		if u.Method != "PUT" || u.Headers["Content-Type"] != "image/jpeg" {
			t.Errorf("%s %v", u.Method, u.Headers)
		}
		up, err := objectstore.StartUpload(ctx, s, "a/big.bin", objectstore.UploadOptions{})
		if err != nil {
			t.Fatal(err)
		}
		p, err := objectstore.PartURL(ctx, s, up, 3, objectstore.PartURLOptions{Size: 77})
		if err != nil || !strings.Contains(p.URL, "X-Amz-SignedHeaders=content-length%3Bhost") || !strings.Contains(p.URL, "partNumber=3") {
			t.Errorf("part URL: %v %v", p.URL, err)
		}
		if err := objectstore.AbortUpload(ctx, s, up); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("an object under the prefix whose name is not a key is left out of a listing", func(t *testing.T) {
		for _, k := range []string{"l/a", "l/c"} {
			if err := s.Put(ctx, k, []byte{1}); err != nil {
				t.Fatal(err)
			}
		}
		fake.mu.Lock()
		fake.objects["p/q/l/b with a space"] = []byte{1}
		fake.objects["p/q/l/b/"] = []byte{1}
		fake.mu.Unlock()
		var keys []string
		after := ""
		for range 10 {
			page, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: "l/", After: after, Limit: 1})
			if err != nil {
				t.Fatal(err)
			}
			for _, e := range page.Entries {
				keys = append(keys, e.Key)
			}
			if after = page.Next; after == "" {
				break
			}
		}
		if strings.Join(keys, " ") != "l/a l/c" {
			t.Errorf("listed: %v", keys)
		}
	})
	t.Run("a stream that fails after the first part leaves no upload behind", func(t *testing.T) {
		broken := io.MultiReader(bytes.NewReader(make([]byte, 9<<20)), failingReader{})
		err := objectstore.Write(ctx, s, "s/broken.bin", broken, objectstore.WriteOptions{})
		check(t, err, "cannot write 's/broken.bin'")
		fake.mu.Lock()
		left := len(fake.uploads)
		_, stored := fake.objects["p/q/s/broken.bin"]
		fake.mu.Unlock()
		if left != 0 || stored {
			t.Errorf("uploads left: %d, stored: %v", left, stored)
		}
	})
	t.Run("a server error is an ErrStore", func(t *testing.T) {
		fake.failing.Store(1000)
		defer fake.failing.Store(0)
		_, err := objectstore.List(ctx, s, objectstore.ListOptions{})
		check(t, err, "cannot list")
		_, _, err = objectstore.Open(ctx, s, "x")
		check(t, err, "cannot read 'x'")
		_, err = objectstore.StartUpload(ctx, s, "x", objectstore.UploadOptions{})
		check(t, err, "cannot start an upload to 'x'")
		_, err = objectstore.AbortUploadsBefore(ctx, s, time.Unix(0, 0))
		check(t, err, "cannot list the unfinished uploads")
	})
	t.Run("the clean-up loop can be told to leave a store to its lifecycle rule", func(t *testing.T) {
		on, _ := s.(objectstore.Multiparter)
		quiet := one(t, s3store.Bucket("test-bucket", s3store.Endpoint(fake.srv.URL), s3store.Region("us-east-1"), s3store.UploadCleanup(false)))
		off, _ := quiet.(objectstore.Multiparter)
		if on == nil || off == nil || !on.CleansUploads() || off.CleansUploads() {
			t.Errorf("clean-up: default and off")
		}
		if _, err := build(t, objectstore.WithStore("b", s3store.Bucket("good-name", s3store.MaxStreamBytes(0)))); err == nil {
			t.Error("stream limit 0 accepted")
		}
	})
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) { return 0, errors.New("the source broke") }

func check(t *testing.T, err error, want string) {
	t.Helper()
	if !errors.Is(err, objectstore.ErrStore) || !strings.Contains(err.Error(), want) {
		t.Errorf("want ErrStore containing %q, got %v", want, err)
	}
}

// TestContractAgainstS3Service runs the same suite against a real S3-compatible service, only
// when FW_S3_ENDPOINT is set (for example http://localhost:4566 for LocalStack). It makes a bucket
// of its own and removes everything it created. LocalStack must run with
// S3_SKIP_SIGNATURE_VALIDATION=0: by default it does not check a presigned URL's signature, and the
// cases that expect a changed URL, length or content type to be refused then fail.
func TestContractAgainstS3Service(t *testing.T) {
	endpoint, ok := os.LookupEnv("FW_S3_ENDPOINT") //nolint:forbidigo // opt-in switch of this test only
	if !ok || endpoint == "" {
		t.Skip("FW_S3_ENDPOINT is not set")
	}
	ctx := t.Context()
	cfg, err := config.LoadDefaultConfig(ctx, config.WithRegion("us-east-1"))
	if err != nil {
		t.Fatal(err)
	}
	admin := s3.NewFromConfig(cfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(endpoint)
		o.UsePathStyle = true
	})
	var rnd [6]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		t.Fatal(err)
	}
	bucket := "fw-objectstore-test-" + hex.EncodeToString(rnd[:])
	if _, err := admin.CreateBucket(ctx, &s3.CreateBucketInput{Bucket: aws.String(bucket)}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// The test context is cancelled by now; clean up with a context that is not.
		cctx := context.WithoutCancel(ctx)
		var token *string
		for {
			list, err := admin.ListObjectsV2(cctx, &s3.ListObjectsV2Input{Bucket: aws.String(bucket), ContinuationToken: token})
			if err != nil {
				t.Errorf("list: %v", err)
				break
			}
			for _, o := range list.Contents {
				if _, err := admin.DeleteObject(cctx, &s3.DeleteObjectInput{Bucket: aws.String(bucket), Key: o.Key}); err != nil {
					t.Errorf("delete %s: %v", aws.ToString(o.Key), err)
				}
			}
			if !aws.ToBool(list.IsTruncated) {
				break
			}
			token = list.NextContinuationToken
		}
		if _, err := admin.DeleteBucket(cctx, &s3.DeleteBucketInput{Bucket: aws.String(bucket)}); err != nil {
			t.Errorf("delete bucket: %v", err)
		}
	})
	s := one(t, s3store.Bucket(bucket, s3store.Endpoint(endpoint), s3store.Region("us-east-1"), s3store.Prefix("contract"),
		s3store.MaxBytes(limit), s3store.MaxStreamBytes(objectstoretest.RequiredStreamLimit)))
	objectstoretest.Run(t, objectstoretest.Harness{
		Limit: limit, StreamLimit: objectstoretest.RequiredStreamLimit, Client: &http.Client{Timeout: time.Minute},
		New: func(*testing.T) objectstore.Store { return s },
	})
}

package objectstore

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"seroni.logres.io/go/fw"
)

// memoryStore keeps values in this process only: for tests and throwaway use.
type memoryStore struct {
	name      string
	maxBytes  int
	maxStream int64
	clock     fw.Clock
	signer    *urlSigner // set once by Build, before the store is handed out

	mu      sync.RWMutex
	values  map[string]Object
	uploads map[string]*memoryUpload
}

// memoryUpload is an unfinished multipart upload.
type memoryUpload struct {
	key         string
	contentType string
	started     time.Time
	parts       map[int]memoryPart
}

type memoryPart struct {
	data []byte
	tag  string
}

func (m *memoryStore) Name() string { return m.name }

func (m *memoryStore) Put(ctx context.Context, key string, content []byte) error {
	return m.PutObject(ctx, key, Object{Content: content})
}

func (m *memoryStore) PutObject(_ context.Context, key string, o Object) error {
	if err := CheckKey(key); err != nil {
		return err
	}
	if err := CheckContentType(o.ContentType); err != nil {
		return err
	}
	if err := CheckSize(len(o.Content), m.maxBytes); err != nil {
		return err
	}
	c := slices.Clone(o.Content)
	if c == nil {
		c = []byte{}
	}
	m.mu.Lock()
	m.values[key] = Object{Content: c, ContentType: ContentTypeOrDefault(o.ContentType)}
	m.mu.Unlock()
	return nil
}

func (m *memoryStore) Get(ctx context.Context, key string) ([]byte, bool, error) {
	o, ok, err := m.GetObject(ctx, key)
	return o.Content, ok, err
}

func (m *memoryStore) GetObject(_ context.Context, key string) (Object, bool, error) {
	if err := CheckKey(key); err != nil {
		return Object{}, false, err
	}
	m.mu.RLock()
	v, ok := m.values[key]
	m.mu.RUnlock()
	if !ok {
		return Object{}, false, nil
	}
	if len(v.Content) > m.maxBytes { // written by a stream or an upload
		return Object{}, false, fmt.Errorf("%w: object store '%s': '%s' is %d bytes, over the limit of %d", ErrStore, m.name, key, len(v.Content), m.maxBytes)
	}
	c := slices.Clone(v.Content)
	if c == nil {
		c = []byte{}
	}
	return Object{Content: c, ContentType: v.ContentType}, true, nil
}

func (m *memoryStore) Delete(_ context.Context, key string) error {
	if err := CheckKey(key); err != nil {
		return err
	}
	m.mu.Lock()
	delete(m.values, key)
	m.mu.Unlock()
	return nil
}

func (m *memoryStore) bindSigner(g *urlSigner) { m.signer = g }

func (m *memoryStore) streamLimit() int64 { return m.maxStream }

// PresignRead signs a URL of the application's signed routes.
func (m *memoryStore) PresignRead(_ context.Context, key string, o ReadURLOptions) (SignedURL, error) {
	return m.signer.read(m.name, key, o)
}

// PresignWrite signs a URL of the application's signed routes.
func (m *memoryStore) PresignWrite(_ context.Context, key string, o WriteURLOptions) (SignedURL, error) {
	if err := CheckStreamSize(o.Size, m.maxStream); err != nil {
		return SignedURL{}, err
	}
	return m.signer.write(m.name, key, o)
}

func (m *memoryStore) OpenStream(ctx context.Context, key string) (Stream, bool, error) {
	if err := CheckKey(key); err != nil {
		return Stream{}, false, err
	}
	m.mu.RLock()
	v, ok := m.values[key]
	m.mu.RUnlock()
	if !ok {
		return Stream{}, false, nil
	}
	// stored slices are never changed in place, so the reader may share the bytes
	return Stream{Body: io.NopCloser(bytes.NewReader(v.Content)), Size: int64(len(v.Content)), ContentType: v.ContentType}, true, nil
}

// WriteStream reads the stream into memory, then swaps the value in.
func (m *memoryStore) WriteStream(_ context.Context, key string, r io.Reader, o WriteOptions) error {
	if err := CheckKey(key); err != nil {
		return err
	}
	if err := CheckContentType(o.ContentType); err != nil {
		return err
	}
	var buf bytes.Buffer
	if _, err := copyExact(&buf, r, o.Size, m.maxStream); err != nil {
		return m.failRead(key, err)
	}
	m.mu.Lock()
	m.values[key] = Object{Content: nonNil(buf.Bytes()), ContentType: ContentTypeOrDefault(o.ContentType)}
	m.mu.Unlock()
	return nil
}

// failRead classifies a failure of a streamed write: a broken rule as it is, a reader's failure as
// a store failure naming the key.
func (m *memoryStore) failRead(key string, err error) error {
	return streamFailure(m.name, key, err)
}

func nonNil(b []byte) []byte {
	if b == nil {
		return []byte{}
	}
	return b
}

func (m *memoryStore) ListPage(_ context.Context, o ListOptions) (Page, error) {
	m.mu.RLock()
	var entries []Entry
	for k, v := range m.values {
		if strings.HasPrefix(k, o.Prefix) && k > o.After {
			entries = append(entries, Entry{Key: k, Size: int64(len(v.Content))})
		}
	}
	m.mu.RUnlock()
	return pageOf(entries, o.Limit), nil
}

// pageOf sorts the entries by key and cuts them to one page.
func pageOf(entries []Entry, limit int) Page {
	sort.Slice(entries, func(i, j int) bool { return entries[i].Key < entries[j].Key })
	if len(entries) > limit {
		entries = entries[:limit]
		return Page{Entries: entries, Next: entries[limit-1].Key}
	}
	if entries == nil {
		entries = []Entry{}
	}
	return Page{Entries: entries}
}

func (m *memoryStore) StartUpload(_ context.Context, key string, o UploadOptions) (Upload, error) {
	if err := CheckKey(key); err != nil {
		return Upload{}, err
	}
	id, err := newUploadID()
	if err != nil {
		return Upload{}, streamFailure(m.name, key, err)
	}
	m.mu.Lock()
	m.uploads[id] = &memoryUpload{key: key, contentType: ContentTypeOrDefault(o.ContentType), started: m.clock.Now(), parts: map[int]memoryPart{}}
	m.mu.Unlock()
	return Upload{Key: key, ID: id}, nil
}

// upload returns the unfinished upload; the caller holds the lock.
func (m *memoryStore) upload(up Upload) (*memoryUpload, error) {
	u, ok := m.uploads[up.ID]
	if !ok || u.key != up.Key {
		return nil, noUpload(m.name, up)
	}
	return u, nil
}

func (m *memoryStore) PresignPart(_ context.Context, up Upload, part int, o PartURLOptions) (SignedURL, error) {
	if err := CheckStreamSize(o.Size, m.maxStream); err != nil {
		return SignedURL{}, err
	}
	m.mu.RLock()
	_, err := m.upload(up)
	m.mu.RUnlock()
	if err != nil {
		return SignedURL{}, err
	}
	return m.signer.part(m.name, up, part, o)
}

func (m *memoryStore) WritePart(_ context.Context, up Upload, part int, r io.Reader, size int64) (Part, error) {
	m.mu.RLock()
	_, err := m.upload(up)
	m.mu.RUnlock()
	if err != nil {
		return Part{}, err
	}
	var buf bytes.Buffer
	h := newPartHash()
	if _, err := copyExact(io.MultiWriter(&buf, h), r, size, m.maxStream); err != nil {
		return Part{}, streamFailure(m.name, up.Key, err)
	}
	tag := partTag(h)
	m.mu.Lock()
	defer m.mu.Unlock()
	u, err := m.upload(up) // it may have been aborted meanwhile
	if err != nil {
		return Part{}, err
	}
	u.parts[part] = memoryPart{data: buf.Bytes(), tag: tag}
	return Part{Number: part, ETag: tag}, nil
}

func (m *memoryStore) CompleteUpload(_ context.Context, up Upload, parts []Part) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	u, err := m.upload(up)
	if err != nil {
		return 0, err
	}
	total, err := CheckParts(parts, func(n int) (int64, string, bool) {
		p, ok := u.parts[n]
		return int64(len(p.data)), p.tag, ok
	})
	if err != nil {
		return 0, err
	}
	if err := CheckStreamSize(total, m.maxStream); err != nil {
		delete(m.uploads, up.ID) // nothing can make it smaller
		return 0, err
	}
	content := make([]byte, 0, total)
	for _, p := range parts {
		content = append(content, u.parts[p.Number].data...)
	}
	m.values[u.key] = Object{Content: content, ContentType: u.contentType}
	delete(m.uploads, up.ID)
	return total, nil
}

func (m *memoryStore) AbortUpload(_ context.Context, up Upload) error {
	m.mu.Lock()
	if u, ok := m.uploads[up.ID]; ok && u.key == up.Key {
		delete(m.uploads, up.ID)
	}
	m.mu.Unlock()
	return nil
}

func (m *memoryStore) AbortUploadsBefore(_ context.Context, before time.Time) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for id, u := range m.uploads {
		if u.started.Before(before) {
			delete(m.uploads, id)
			n++
		}
	}
	return n, nil
}

// CleansUploads is true: nothing else cleans a memory store.
func (m *memoryStore) CleansUploads() bool { return true }

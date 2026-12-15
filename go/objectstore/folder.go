package objectstore

import (
	"bytes"
	"context"
	crand "crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"seroni.logres.io/go/fw"
)

// folderStore keeps a value as a file under one folder, a key's '/' being folders. A put writes a
// hidden temporary file beside the target and renames it into place, so a reader sees the old
// value or the new one. A content type other than the default is kept beside the value, in the
// hidden file ".<name>.content-type", written the same way after the value. Keys cannot start a
// segment with a dot (see [CheckKey]), so temporary and type files never collide with a key. The folder is opened as an [os.Root], which refuses any path
// (a "..", an absolute path, a symbolic link) that leads outside it.
type folderStore struct {
	name      string
	root      *os.Root
	maxBytes  int
	maxStream int64
	clock     fw.Clock
	signer    *urlSigner // set once by Build, before the store is handed out
}

func (f *folderStore) Name() string { return f.name }

func (f *folderStore) fail(op, key string, err error) error {
	return fmt.Errorf("%w: object store '%s': cannot %s '%s': %w", ErrStore, f.name, op, key, err)
}

// typeFile is the hidden file beside a value that holds its content type.
func typeFile(key string) string {
	dir, name := path.Split(key)
	return dir + "." + name + ".content-type"
}

func (f *folderStore) Put(ctx context.Context, key string, content []byte) error {
	return f.PutObject(ctx, key, Object{Content: content})
}

// PutObject writes the value, then its type file (or removes it for the default type). A reader
// racing a put that changes the type may see the new bytes with the previous type for that moment:
// the folder driver is for local development and tests.
func (f *folderStore) PutObject(_ context.Context, key string, o Object) error {
	if err := CheckKey(key); err != nil {
		return err
	}
	if err := CheckContentType(o.ContentType); err != nil {
		return err
	}
	if err := CheckSize(len(o.Content), f.maxBytes); err != nil {
		return err
	}
	dir := path.Dir(key)
	if dir != "." {
		if err := f.root.MkdirAll(dir, 0o750); err != nil {
			return f.fail("write", key, err)
		}
	}
	if err := f.replace(key, o.Content); err != nil {
		return f.fail("write", key, err)
	}
	return f.writeType(key, o.ContentType)
}

// replace writes content to a hidden temporary file beside name and renames it into place.
func (f *folderStore) replace(name string, content []byte) error {
	_, err := f.replaceFrom(name, bytes.NewReader(content), 0, math.MaxInt64)
	return err
}

// replaceFrom writes what r yields (under the rules of copyExact) to a hidden temporary file beside
// name and renames it into place; on any failure nothing is left behind and name is untouched.
func (f *folderStore) replaceFrom(name string, r io.Reader, size, limit int64) (n int64, err error) {
	dir := path.Dir(name)
	var rnd [16]byte
	if _, err := crand.Read(rnd[:]); err != nil {
		return 0, err
	}
	tmp := path.Join(dir, ".tmp-"+hex.EncodeToString(rnd[:]))
	file, err := f.root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return 0, err
	}
	defer func() {
		if err != nil {
			_ = f.root.Remove(tmp) // hidden and harmless if this fails too
		}
	}()
	n, err = copyExact(file, r, size, limit)
	if cerr := file.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = f.root.Rename(tmp, name)
	}
	return n, err
}

func (f *folderStore) Get(ctx context.Context, key string) ([]byte, bool, error) {
	o, ok, err := f.GetObject(ctx, key)
	return o.Content, ok, err
}

func (f *folderStore) GetObject(_ context.Context, key string) (Object, bool, error) {
	if err := CheckKey(key); err != nil {
		return Object{}, false, err
	}
	data, ok, err := f.read(key)
	if err != nil || !ok {
		return Object{}, ok, err
	}
	ct, err := f.contentType(key)
	if err != nil {
		return Object{}, false, err
	}
	return Object{Content: data, ContentType: ct}, true, nil
}

// contentType reads a value's type file: the default when there is none.
func (f *folderStore) contentType(key string) (string, error) {
	file, err := f.root.Open(typeFile(key))
	if errors.Is(err, fs.ErrNotExist) {
		return DefaultContentType, nil
	}
	if err != nil {
		return "", f.fail("read the content type of", key, err)
	}
	defer func() { _ = file.Close() }()
	b, err := io.ReadAll(io.LimitReader(file, MaxContentTypeLength+1))
	if err != nil {
		return "", f.fail("read the content type of", key, err)
	}
	ct := string(b)
	if CheckContentType(ct) != nil || ct == "" {
		return "", fmt.Errorf("%w: object store '%s': the content type file of '%s' does not hold a content type", ErrStore, f.name, key)
	}
	return ct, nil
}

// read reads a value's bytes; false when there is none.
func (f *folderStore) read(key string) ([]byte, bool, error) {
	present, size, err := f.stat(key)
	if err != nil {
		return nil, false, f.fail("read", key, err)
	}
	if !present {
		return nil, false, nil
	}
	if size > int64(f.maxBytes) {
		return nil, false, fmt.Errorf("%w: object store '%s': '%s' is %d bytes, over the limit of %d", ErrStore, f.name, key, size, f.maxBytes)
	}
	file, err := f.root.Open(key)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, f.fail("read", key, err)
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, int64(f.maxBytes)+1))
	if err != nil {
		return nil, false, f.fail("read", key, err)
	}
	if len(data) > f.maxBytes {
		return nil, false, fmt.Errorf("%w: object store '%s': '%s' is over the limit of %d", ErrStore, f.name, key, f.maxBytes)
	}
	return data, true, nil
}

func (f *folderStore) Delete(_ context.Context, key string) error {
	if err := CheckKey(key); err != nil {
		return err
	}
	present, _, err := f.stat(key)
	if err != nil {
		return f.fail("delete", key, err)
	}
	if !present {
		return nil
	}
	if err := f.root.Remove(key); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return f.fail("delete", key, err)
	}
	if err := f.root.Remove(typeFile(key)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return f.fail("delete the content type of", key, err)
	}
	return nil
}

// stat says whether key is a regular file (a link, a folder or nothing is "absent") and its size.
// A path that leaves the folder through a link is an error, not absence.
func (f *folderStore) stat(key string) (present bool, size int64, err error) {
	info, err := f.root.Lstat(key)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return false, 0, nil // ENOTDIR: a part of the key is a value, not a folder
	}
	if err != nil {
		return false, 0, err
	}
	if !info.Mode().IsRegular() {
		return false, 0, nil
	}
	return true, info.Size(), nil
}

// Close releases the open folder.
func (f *folderStore) Close() error { return f.root.Close() }

// openFolder creates dir if missing and opens it, resolved to its real path.
func openFolder(name, dir string, o options, clock fw.Clock) (Store, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, fmt.Errorf("directory %s cannot be created: %w", dir, err)
	}
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, fmt.Errorf("directory %s cannot be resolved: %w", dir, err)
	}
	root, err := os.OpenRoot(resolved)
	if err != nil {
		return nil, fmt.Errorf("directory %s cannot be opened: %w", dir, err)
	}
	return &folderStore{name: name, root: root, maxBytes: o.maxBytes, maxStream: o.maxStream, clock: clock}, nil
}

func (f *folderStore) bindSigner(g *urlSigner) { f.signer = g }

func (f *folderStore) streamLimit() int64 { return f.maxStream }

// PresignRead signs a URL of the application's signed routes.
func (f *folderStore) PresignRead(_ context.Context, key string, o ReadURLOptions) (SignedURL, error) {
	return f.signer.read(f.name, key, o)
}

// PresignWrite signs a URL of the application's signed routes.
func (f *folderStore) PresignWrite(_ context.Context, key string, o WriteURLOptions) (SignedURL, error) {
	if err := CheckStreamSize(o.Size, f.maxStream); err != nil {
		return SignedURL{}, err
	}
	return f.signer.write(f.name, key, o)
}

// OpenStream opens the value's file. A put that replaces the value meanwhile does not disturb the
// reader: it reads the file it opened.
func (f *folderStore) OpenStream(_ context.Context, key string) (Stream, bool, error) {
	if err := CheckKey(key); err != nil {
		return Stream{}, false, err
	}
	present, _, err := f.stat(key)
	if err != nil {
		return Stream{}, false, f.fail("read", key, err)
	}
	if !present {
		return Stream{}, false, nil
	}
	file, err := f.root.Open(key)
	if errors.Is(err, fs.ErrNotExist) {
		return Stream{}, false, nil
	}
	if err != nil {
		return Stream{}, false, f.fail("read", key, err)
	}
	size, ct, err := f.describe(file, key)
	if err != nil {
		_ = file.Close()
		return Stream{}, false, err
	}
	return Stream{Body: file, Size: size, ContentType: ct}, true, nil
}

// describe returns the size and the content type of a value's open file.
func (f *folderStore) describe(file *os.File, key string) (int64, string, error) {
	info, err := file.Stat()
	if err != nil {
		return 0, "", f.fail("read", key, err)
	}
	if info == nil || !info.Mode().IsRegular() {
		return 0, "", f.fail("read", key, errors.New("not a regular file"))
	}
	ct, err := f.contentType(key)
	if err != nil {
		return 0, "", err
	}
	return info.Size(), ct, nil
}

// WriteStream writes the stream to the hidden temporary file and renames it into place, then
// writes the type file, as PutObject does.
func (f *folderStore) WriteStream(_ context.Context, key string, r io.Reader, o WriteOptions) error {
	if err := CheckKey(key); err != nil {
		return err
	}
	if err := CheckContentType(o.ContentType); err != nil {
		return err
	}
	if o.Size > 0 {
		if err := CheckStreamSize(o.Size, f.maxStream); err != nil {
			return err
		}
	}
	if dir := path.Dir(key); dir != "." {
		if err := f.root.MkdirAll(dir, 0o750); err != nil {
			return f.fail("write", key, err)
		}
	}
	if _, err := f.replaceFrom(key, r, o.Size, f.maxStream); err != nil {
		return streamFailure(f.name, key, err)
	}
	return f.writeType(key, o.ContentType)
}

// writeType writes a value's type file, or removes it for the default type.
func (f *folderStore) writeType(key, contentType string) error {
	ct := ContentTypeOrDefault(contentType)
	if ct == DefaultContentType {
		if err := f.root.Remove(typeFile(key)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return f.fail("write the content type of", key, err)
		}
		return nil
	}
	if err := f.replace(typeFile(key), []byte(ct)); err != nil {
		return f.fail("write the content type of", key, err)
	}
	return nil
}

// ListPage walks the folder, leaving out every hidden file and folder (temporary files, type
// files, unfinished uploads), and sorts what it found: the folder driver is for local development
// and tests.
func (f *folderStore) ListPage(_ context.Context, o ListOptions) (Page, error) {
	var entries []Entry
	err := fs.WalkDir(f.root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil // removed while walking
			}
			return err
		}
		if p == "." {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || !strings.HasPrefix(p, o.Prefix) || p <= o.After || CheckKey(p) != nil {
			return nil
		}
		info, err := d.Info()
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		entries = append(entries, Entry{Key: p, Size: info.Size()})
		return nil
	})
	if err != nil {
		return Page{}, fmt.Errorf("%w: object store '%s': cannot list: %w", ErrStore, f.name, err)
	}
	return pageOf(entries, o.Limit), nil
}

// uploadsDir is the hidden folder that holds unfinished multipart uploads, one folder per id: the
// file "meta" (the key, the content type and the start time, a line each) and, per part, the file
// "<number>" and its tag in "<number>.tag".
const uploadsDir = ".uploads"

func uploadDir(id string) string { return uploadsDir + "/" + id }

func partFile(id string, n int) string { return uploadDir(id) + "/" + strconv.Itoa(n) }

type folderUpload struct {
	key         string
	contentType string
	started     time.Time
}

// readUpload reads an upload's meta file; ok is false when there is no such upload.
func (f *folderStore) readUpload(id string) (u folderUpload, ok bool, err error) {
	if !isUploadID(id) {
		return folderUpload{}, false, nil
	}
	file, err := f.root.Open(uploadDir(id) + "/meta")
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return folderUpload{}, false, nil
	}
	if err != nil {
		return folderUpload{}, false, err
	}
	defer func() { _ = file.Close() }()
	b, err := io.ReadAll(io.LimitReader(file, 4096))
	if err != nil {
		return folderUpload{}, false, err
	}
	lines := strings.Split(string(b), "\n")
	if len(lines) < 3 {
		return folderUpload{}, false, errors.New("the upload's meta file is not complete")
	}
	secs, err := strconv.ParseInt(lines[2], 10, 64)
	if err != nil {
		return folderUpload{}, false, errors.New("the upload's meta file holds no start time")
	}
	return folderUpload{key: lines[0], contentType: lines[1], started: time.Unix(secs, 0)}, true, nil
}

// upload returns the unfinished upload up names, or the upload-not-found error.
func (f *folderStore) upload(up Upload) (folderUpload, error) {
	u, ok, err := f.readUpload(up.ID)
	if err != nil {
		return folderUpload{}, f.fail("read the upload of", up.Key, err)
	}
	if !ok || u.key != up.Key {
		return folderUpload{}, noUpload(f.name, up)
	}
	return u, nil
}

func (f *folderStore) StartUpload(_ context.Context, key string, o UploadOptions) (Upload, error) {
	if err := CheckKey(key); err != nil {
		return Upload{}, err
	}
	id, err := newUploadID()
	if err != nil {
		return Upload{}, f.fail("start an upload to", key, err)
	}
	if err := f.root.MkdirAll(uploadDir(id), 0o750); err != nil {
		return Upload{}, f.fail("start an upload to", key, err)
	}
	meta := key + "\n" + ContentTypeOrDefault(o.ContentType) + "\n" + strconv.FormatInt(f.clock.Now().Unix(), 10) + "\n"
	if err := f.replace(uploadDir(id)+"/meta", []byte(meta)); err != nil {
		return Upload{}, f.fail("start an upload to", key, err)
	}
	return Upload{Key: key, ID: id}, nil
}

func (f *folderStore) PresignPart(_ context.Context, up Upload, part int, o PartURLOptions) (SignedURL, error) {
	if err := CheckStreamSize(o.Size, f.maxStream); err != nil {
		return SignedURL{}, err
	}
	if _, err := f.upload(up); err != nil {
		return SignedURL{}, err
	}
	return f.signer.part(f.name, up, part, o)
}

func (f *folderStore) WritePart(_ context.Context, up Upload, part int, r io.Reader, size int64) (Part, error) {
	if _, err := f.upload(up); err != nil {
		return Part{}, err
	}
	h := newPartHash()
	name := partFile(up.ID, part)
	if _, err := f.replaceFrom(name, io.TeeReader(r, h), size, f.maxStream); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return Part{}, noUpload(f.name, up) // aborted meanwhile
		}
		return Part{}, streamFailure(f.name, up.Key, err)
	}
	tag := partTag(h)
	if err := f.replace(name+".tag", []byte(tag)); err != nil {
		return Part{}, f.fail("write a part of", up.Key, err)
	}
	return Part{Number: part, ETag: tag}, nil
}

// storedPart returns the size and tag of a part that was written.
func (f *folderStore) storedPart(id string, n int) (int64, string, bool) {
	info, err := f.root.Lstat(partFile(id, n))
	if err != nil || !info.Mode().IsRegular() {
		return 0, "", false
	}
	file, err := f.root.Open(partFile(id, n) + ".tag")
	if err != nil {
		return 0, "", false
	}
	defer func() { _ = file.Close() }()
	tag, err := io.ReadAll(io.LimitReader(file, 128))
	if err != nil {
		return 0, "", false
	}
	return info.Size(), string(tag), true
}

func (f *folderStore) CompleteUpload(_ context.Context, up Upload, parts []Part) (int64, error) {
	u, err := f.upload(up)
	if err != nil {
		return 0, err
	}
	total, err := CheckParts(parts, func(n int) (int64, string, bool) { return f.storedPart(up.ID, n) })
	if err != nil {
		return 0, err
	}
	if err := CheckStreamSize(total, f.maxStream); err != nil {
		_ = f.removeUpload(up.ID) // nothing can make it smaller
		return 0, err
	}
	readers := make([]io.Reader, 0, len(parts))
	defer func() {
		for _, r := range readers {
			if c, ok := r.(io.Closer); ok {
				_ = c.Close()
			}
		}
	}()
	for _, p := range parts {
		file, err := f.root.Open(partFile(up.ID, p.Number))
		if errors.Is(err, fs.ErrNotExist) {
			return 0, noUpload(f.name, up) // aborted meanwhile
		}
		if err != nil {
			return 0, f.fail("complete the upload of", up.Key, err)
		}
		readers = append(readers, file)
	}
	if dir := path.Dir(u.key); dir != "." {
		if err := f.root.MkdirAll(dir, 0o750); err != nil {
			return 0, f.fail("write", u.key, err)
		}
	}
	if _, err := f.replaceFrom(u.key, io.MultiReader(readers...), total, f.maxStream); err != nil {
		return 0, streamFailure(f.name, u.key, err)
	}
	if err := f.writeType(u.key, u.contentType); err != nil {
		return 0, err
	}
	if err := f.removeUpload(up.ID); err != nil {
		return 0, f.fail("clear the upload of", up.Key, err)
	}
	return total, nil
}

func (f *folderStore) AbortUpload(_ context.Context, up Upload) error {
	u, ok, err := f.readUpload(up.ID)
	if err != nil {
		return f.fail("abort the upload of", up.Key, err)
	}
	if !ok || u.key != up.Key {
		return nil
	}
	if err := f.removeUpload(up.ID); err != nil {
		return f.fail("abort the upload of", up.Key, err)
	}
	return nil
}

// removeUpload removes an upload's folder. The meta file goes first, so that from then on the
// upload does not exist for a part that arrives; a part that was already being written may put its
// file back while the folder is emptied, so the removal is tried again, and a folder that is left
// without its meta file is taken by a later AbortUploadsBefore.
func (f *folderStore) removeUpload(id string) error {
	if err := f.root.Remove(uploadDir(id) + "/meta"); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	var err error
	for range 3 {
		if err = f.root.RemoveAll(uploadDir(id)); err == nil {
			return nil
		}
	}
	return err
}

func (f *folderStore) AbortUploadsBefore(_ context.Context, before time.Time) (int, error) {
	dir, err := f.root.Open(uploadsDir)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("%w: object store '%s': cannot list the uploads: %w", ErrStore, f.name, err)
	}
	entries, err := dir.ReadDir(-1)
	_ = dir.Close()
	if err != nil {
		return 0, fmt.Errorf("%w: object store '%s': cannot list the uploads: %w", ErrStore, f.name, err)
	}
	n := 0
	for _, e := range entries {
		if !isUploadID(e.Name()) {
			continue
		}
		u, ok, err := f.readUpload(e.Name())
		switch {
		case err != nil:
			continue
		case !ok:
			// No meta file: an upload being started, or what an abort left behind when a part
			// arrived during it. The folder's own time tells them apart.
			if info, err := e.Info(); err != nil || !info.ModTime().Before(before) {
				continue
			}
			_ = f.removeUpload(e.Name())
			continue
		case !u.started.Before(before):
			continue
		}
		if err := f.removeUpload(e.Name()); err != nil {
			return n, fmt.Errorf("%w: object store '%s': cannot abort an upload: %w", ErrStore, f.name, err)
		}
		n++
	}
	return n, nil
}

// CleansUploads is true: nothing else cleans a folder.
func (f *folderStore) CleansUploads() bool { return true }

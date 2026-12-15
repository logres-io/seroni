package s3store

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"

	"seroni.logres.io/go/objectstore"
)

// The capabilities beside the whole-value operations (object-stores contract sections 12 to 16).
// Signed URLs are made by the SDK's presigner over the store's own client (Signature Version 4 in
// the query string): the same credentials, region, endpoint and addressing as every other call.

// streamPartBytes is the part size of a streamed write: 8 MiB, held in memory one at a time.
const streamPartBytes int64 = 8 << 20

func (s *store) failStore(what string, err error) error {
	return fmt.Errorf("%w: object store '%s': cannot %s: %w", objectstore.ErrStore, s.name, what, err)
}

// isCode recognises an S3 error by its code.
func isCode(err error, code string) bool {
	var api smithy.APIError
	return errors.As(err, &api) && api.ErrorCode() == code
}

// PresignRead signs a GetObject. The download name becomes response-content-disposition.
func (s *store) PresignRead(ctx context.Context, key string, o objectstore.ReadURLOptions) (objectstore.SignedURL, error) {
	if err := objectstore.CheckKey(key); err != nil {
		return objectstore.SignedURL{}, err
	}
	in := &s3.GetObjectInput{Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + key)}
	if o.DownloadAs != "" {
		in.ResponseContentDisposition = aws.String(`attachment; filename="` + o.DownloadAs + `"`)
	}
	req, err := s.presign.PresignGetObject(ctx, in, s3.WithPresignExpires(o.Expires))
	if err != nil {
		return objectstore.SignedURL{}, s.fail("sign a URL for", key, err)
	}
	return objectstore.SignedURL{Method: req.Method, URL: req.URL, Headers: map[string]string{}, ExpiresAt: s.clock.Now().Add(o.Expires)}, nil
}

// PresignWrite signs a PutObject with content-type and content-length among the signed headers, so
// S3 refuses a request whose type or length differs.
func (s *store) PresignWrite(ctx context.Context, key string, o objectstore.WriteURLOptions) (objectstore.SignedURL, error) {
	if err := objectstore.CheckKey(key); err != nil {
		return objectstore.SignedURL{}, err
	}
	if err := objectstore.CheckStreamSize(o.Size, s.maxStream); err != nil {
		return objectstore.SignedURL{}, err
	}
	ct := objectstore.ContentTypeOrDefault(o.ContentType)
	req, err := s.presign.PresignPutObject(ctx, &s3.PutObjectInput{
		Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + key), ContentType: aws.String(ct), ContentLength: aws.Int64(o.Size),
	}, s3.WithPresignExpires(o.Expires))
	if err != nil {
		return objectstore.SignedURL{}, s.fail("sign a URL for", key, err)
	}
	if err := signedLength(req.SignedHeader); err != nil {
		return objectstore.SignedURL{}, s.fail("sign a URL for", key, err)
	}
	return objectstore.SignedURL{
		Method: req.Method, URL: req.URL, Headers: map[string]string{"Content-Type": ct}, ExpiresAt: s.clock.Now().Add(o.Expires),
	}, nil
}

// signedLength makes sure the SDK put the length among the signed headers: the size bound of a
// write URL rests on it, so a URL without it is never handed out.
func signedLength(h map[string][]string) error {
	for name := range h {
		if strings.EqualFold(name, "Content-Length") {
			return nil
		}
	}
	return errors.New("the SDK did not sign the content length")
}

// OpenStream returns the object's body as S3 sends it.
func (s *store) OpenStream(ctx context.Context, key string) (objectstore.Stream, bool, error) {
	if err := objectstore.CheckKey(key); err != nil {
		return objectstore.Stream{}, false, err
	}
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + key)})
	if err != nil {
		if isNoSuchKey(err) {
			return objectstore.Stream{}, false, nil
		}
		return objectstore.Stream{}, false, s.fail("read", key, err)
	}
	size := int64(-1) // S3 always says; a compatible service that does not leaves it unknown
	if out.ContentLength != nil {
		size = *out.ContentLength
	}
	return objectstore.Stream{Body: out.Body, Size: size, ContentType: objectstore.ContentTypeOrDefault(aws.ToString(out.ContentType))}, true, nil
}

// partSize is the part size of a streamed write: 8 MiB, or more when the stream limit needs more
// than the 10,000 parts S3 allows.
func (s *store) partSize() int64 {
	return max(streamPartBytes, (s.maxStream+objectstore.MaxParts-1)/objectstore.MaxParts)
}

// WriteStream reads r a part at a time. A stream that ends within the first part is one PutObject;
// a longer one is a multipart upload this driver starts, completes and, on any failure, aborts. The
// stream need not be seekable or of known length, and at most one part is in memory.
func (s *store) WriteStream(ctx context.Context, key string, r io.Reader, o objectstore.WriteOptions) (err error) {
	if err := objectstore.CheckKey(key); err != nil {
		return err
	}
	if err := objectstore.CheckContentType(o.ContentType); err != nil {
		return err
	}
	limit := s.maxStream
	if o.Size > 0 {
		if err := objectstore.CheckStreamSize(o.Size, limit); err != nil {
			return err
		}
		limit = o.Size
	}
	// One byte more than allowed may be read, to see that the stream has more.
	take := limit
	if take < math.MaxInt64 {
		take++
	}
	src := &io.LimitedReader{R: r, N: take}
	check := func(total int64, ended bool) error {
		switch {
		case total > limit && o.Size > 0:
			return fmt.Errorf("%w: the content is longer than the %d bytes stated", objectstore.ErrInvalidArgument, o.Size)
		case total > limit:
			return objectstore.CheckStreamSize(total, limit)
		case ended && o.Size > 0 && total < o.Size:
			return fmt.Errorf("%w: the content is %d bytes, not the %d stated", objectstore.ErrInvalidArgument, total, o.Size)
		}
		return nil
	}
	size := s.partSize()
	first, ended, err := readPart(src, size)
	if err != nil {
		return s.fail("write", key, err)
	}
	total := int64(len(first))
	if err := check(total, ended); err != nil {
		return err
	}
	ct := objectstore.ContentTypeOrDefault(o.ContentType)
	if ended {
		_, err := s.client.PutObject(ctx, &s3.PutObjectInput{
			Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + key), Body: bytes.NewReader(first), ContentType: aws.String(ct),
		})
		if err != nil {
			return s.fail("write", key, err)
		}
		return nil
	}
	up, err := s.StartUpload(ctx, key, objectstore.UploadOptions{ContentType: ct})
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			// The caller's context may be the reason; abort with one that is not cancelled.
			_ = s.AbortUpload(context.WithoutCancel(ctx), up)
		}
	}()
	var parts []types.CompletedPart
	buf := first
	for n := int32(1); ; n++ {
		out, err := s.client.UploadPart(ctx, &s3.UploadPartInput{
			Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + key), UploadId: aws.String(up.ID),
			PartNumber: aws.Int32(n), Body: bytes.NewReader(buf),
		})
		if err != nil {
			return s.fail("write", key, err)
		}
		parts = append(parts, types.CompletedPart{PartNumber: aws.Int32(n), ETag: out.ETag})
		if ended {
			break
		}
		if buf, ended, err = readPart(src, size); err != nil {
			return s.fail("write", key, err)
		}
		total += int64(len(buf))
		if err := check(total, ended); err != nil {
			return err
		}
		if len(buf) == 0 {
			break // the stream ended exactly at a part's end
		}
	}
	_, err = s.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + key), UploadId: aws.String(up.ID),
		MultipartUpload: &types.CompletedMultipartUpload{Parts: parts},
	})
	if err != nil {
		return s.fail("write", key, err)
	}
	return nil
}

// readPart reads up to size bytes; ended says the reader has no more.
func readPart(r io.Reader, size int64) (part []byte, ended bool, err error) {
	var buf bytes.Buffer
	n, err := io.Copy(&buf, io.LimitReader(r, size))
	if err != nil {
		return nil, false, err
	}
	return buf.Bytes(), n < size, nil
}

// ListPage is ListObjectsV2 with StartAfter. An object under the prefix whose name is not a key
// (written by something else) is skipped; the call reads on until it has an entry or the listing
// ends, so a page is empty only at the end.
func (s *store) ListPage(ctx context.Context, o objectstore.ListOptions) (objectstore.Page, error) {
	page := objectstore.Page{Entries: []objectstore.Entry{}}
	after := o.After
	for {
		in := &s3.ListObjectsV2Input{
			Bucket: aws.String(s.bucket), Prefix: aws.String(s.prefix + o.Prefix), MaxKeys: aws.Int32(int32(o.Limit)), //nolint:gosec // 1 to 1000
		}
		if after != "" {
			in.StartAfter = aws.String(s.prefix + after)
		}
		out, err := s.client.ListObjectsV2(ctx, in)
		if err != nil {
			return objectstore.Page{}, s.failStore("list", err)
		}
		for _, obj := range out.Contents {
			after = strings.TrimPrefix(aws.ToString(obj.Key), s.prefix)
			if objectstore.CheckKey(after) != nil {
				continue
			}
			page.Entries = append(page.Entries, objectstore.Entry{Key: after, Size: aws.ToInt64(obj.Size)})
		}
		more := aws.ToBool(out.IsTruncated) && len(out.Contents) > 0
		if len(page.Entries) > 0 || !more {
			if more {
				page.Next = page.Entries[len(page.Entries)-1].Key
			}
			return page, nil
		}
	}
}

func (s *store) StartUpload(ctx context.Context, key string, o objectstore.UploadOptions) (objectstore.Upload, error) {
	if err := objectstore.CheckKey(key); err != nil {
		return objectstore.Upload{}, err
	}
	out, err := s.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
		Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + key), ContentType: aws.String(objectstore.ContentTypeOrDefault(o.ContentType)),
	})
	if err != nil {
		return objectstore.Upload{}, s.fail("start an upload to", key, err)
	}
	if aws.ToString(out.UploadId) == "" {
		return objectstore.Upload{}, s.fail("start an upload to", key, errors.New("S3 answered without an upload id"))
	}
	return objectstore.Upload{Key: key, ID: aws.ToString(out.UploadId)}, nil
}

func (s *store) noUpload(up objectstore.Upload) error {
	return fmt.Errorf("%w: object store '%s' has no unfinished upload with that id for '%s'", objectstore.ErrUploadNotFound, s.name, up.Key)
}

// PresignPart signs an UploadPart with content-length among the signed headers. S3 answers 404
// NoSuchUpload to the PUT when the upload does not exist; signing does not ask S3.
func (s *store) PresignPart(ctx context.Context, up objectstore.Upload, part int, o objectstore.PartURLOptions) (objectstore.SignedURL, error) {
	if err := objectstore.CheckKey(up.Key); err != nil {
		return objectstore.SignedURL{}, err
	}
	if err := objectstore.CheckStreamSize(o.Size, s.maxStream); err != nil {
		return objectstore.SignedURL{}, err
	}
	req, err := s.presign.PresignUploadPart(ctx, &s3.UploadPartInput{
		Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + up.Key), UploadId: aws.String(up.ID),
		PartNumber: aws.Int32(int32(part)), ContentLength: aws.Int64(o.Size), //nolint:gosec // 1 to 10000
	}, s3.WithPresignExpires(o.Expires))
	if err != nil {
		return objectstore.SignedURL{}, s.fail("sign a URL for a part of", up.Key, err)
	}
	if err := signedLength(req.SignedHeader); err != nil {
		return objectstore.SignedURL{}, s.fail("sign a URL for a part of", up.Key, err)
	}
	return objectstore.SignedURL{Method: req.Method, URL: req.URL, Headers: map[string]string{}, ExpiresAt: s.clock.Now().Add(o.Expires)}, nil
}

// WritePart sends the part. A reader that cannot seek is read into memory first: the SDK signs
// and, on a retry, resends the body.
func (s *store) WritePart(ctx context.Context, up objectstore.Upload, part int, r io.Reader, size int64) (objectstore.Part, error) {
	if err := objectstore.CheckKey(up.Key); err != nil {
		return objectstore.Part{}, err
	}
	if err := objectstore.CheckStreamSize(size, s.maxStream); err != nil {
		return objectstore.Part{}, err
	}
	body, seeks := r.(io.ReadSeeker)
	if seeks {
		n, err := remaining(body)
		if err != nil {
			return objectstore.Part{}, s.fail("write a part of", up.Key, err)
		}
		if n != size {
			return objectstore.Part{}, fmt.Errorf("%w: the part is %d bytes, not the %d stated", objectstore.ErrInvalidArgument, n, size)
		}
	} else {
		var buf bytes.Buffer
		n, err := io.Copy(&buf, io.LimitReader(r, size+1))
		if err != nil {
			return objectstore.Part{}, s.fail("write a part of", up.Key, err)
		}
		if n != size {
			return objectstore.Part{}, fmt.Errorf("%w: the part is not the %d bytes stated", objectstore.ErrInvalidArgument, size)
		}
		body = bytes.NewReader(buf.Bytes())
	}
	out, err := s.client.UploadPart(ctx, &s3.UploadPartInput{
		Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + up.Key), UploadId: aws.String(up.ID),
		PartNumber: aws.Int32(int32(part)), Body: body, ContentLength: aws.Int64(size), //nolint:gosec // 1 to 10000
	})
	if err != nil {
		if isCode(err, "NoSuchUpload") {
			return objectstore.Part{}, s.noUpload(up)
		}
		return objectstore.Part{}, s.fail("write a part of", up.Key, err)
	}
	return objectstore.Part{Number: part, ETag: aws.ToString(out.ETag)}, nil
}

// CompleteUpload lists the stored parts to check the tags and add up the sizes (S3 has no other way
// to bound an upload by its total), then completes.
func (s *store) CompleteUpload(ctx context.Context, up objectstore.Upload, parts []objectstore.Part) (int64, error) {
	if err := objectstore.CheckKey(up.Key); err != nil {
		return 0, err
	}
	type storedPart struct {
		size int64
		tag  string
	}
	stored := map[int]storedPart{}
	var marker *string
	for {
		out, err := s.client.ListParts(ctx, &s3.ListPartsInput{
			Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + up.Key), UploadId: aws.String(up.ID), PartNumberMarker: marker,
		})
		if err != nil {
			if isCode(err, "NoSuchUpload") {
				return 0, s.noUpload(up)
			}
			return 0, s.fail("complete the upload of", up.Key, err)
		}
		for _, p := range out.Parts {
			stored[int(aws.ToInt32(p.PartNumber))] = storedPart{size: aws.ToInt64(p.Size), tag: aws.ToString(p.ETag)}
		}
		if !aws.ToBool(out.IsTruncated) || len(out.Parts) == 0 {
			break
		}
		marker = out.NextPartNumberMarker
	}
	total, err := objectstore.CheckParts(parts, func(n int) (int64, string, bool) {
		p, ok := stored[n]
		return p.size, p.tag, ok
	})
	if err != nil {
		return 0, err
	}
	if err := objectstore.CheckStreamSize(total, s.maxStream); err != nil {
		_ = s.AbortUpload(ctx, up) // nothing can make it smaller
		return 0, err
	}
	done := make([]types.CompletedPart, len(parts))
	for i, p := range parts {
		done[i] = types.CompletedPart{PartNumber: aws.Int32(int32(p.Number)), ETag: aws.String(stored[p.Number].tag)} //nolint:gosec // 1 to 10000
	}
	_, err = s.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + up.Key), UploadId: aws.String(up.ID),
		MultipartUpload: &types.CompletedMultipartUpload{Parts: done},
	})
	switch {
	case err == nil:
		return total, nil
	case isCode(err, "NoSuchUpload"):
		return 0, s.noUpload(up)
	case isCode(err, "EntityTooSmall"), isCode(err, "InvalidPart"), isCode(err, "InvalidPartOrder"):
		return 0, fmt.Errorf("%w: S3 refused the parts of the upload of '%s': %w", objectstore.ErrInvalidArgument, up.Key, err)
	}
	return 0, s.fail("complete the upload of", up.Key, err)
}

func (s *store) AbortUpload(ctx context.Context, up objectstore.Upload) error {
	if err := objectstore.CheckKey(up.Key); err != nil {
		return err
	}
	_, err := s.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{
		Bucket: aws.String(s.bucket), Key: aws.String(s.prefix + up.Key), UploadId: aws.String(up.ID),
	})
	if err != nil && !isCode(err, "NoSuchUpload") {
		return s.fail("abort the upload of", up.Key, err)
	}
	return nil
}

// AbortUploadsBefore lists the unfinished uploads under the store's prefix and aborts the old ones.
// It needs s3:ListBucketMultipartUploads on the bucket.
func (s *store) AbortUploadsBefore(ctx context.Context, before time.Time) (int, error) {
	n := 0
	var keyMarker, idMarker *string
	for {
		in := &s3.ListMultipartUploadsInput{Bucket: aws.String(s.bucket), KeyMarker: keyMarker, UploadIdMarker: idMarker}
		if s.prefix != "" {
			in.Prefix = aws.String(s.prefix)
		}
		out, err := s.client.ListMultipartUploads(ctx, in)
		if err != nil {
			return n, s.failStore("list the unfinished uploads", err)
		}
		for _, u := range out.Uploads {
			if u.Initiated == nil || !u.Initiated.Before(before) {
				continue
			}
			_, err := s.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{Bucket: aws.String(s.bucket), Key: u.Key, UploadId: u.UploadId})
			if err != nil && !isCode(err, "NoSuchUpload") {
				return n, s.failStore("abort an unfinished upload", err)
			}
			n++
		}
		if !aws.ToBool(out.IsTruncated) || len(out.Uploads) == 0 {
			return n, nil
		}
		keyMarker, idMarker = out.NextKeyMarker, out.NextUploadIdMarker
	}
}

// CleansUploads reports the [UploadCleanup] option.
func (s *store) CleansUploads() bool { return s.cleanup }

// remaining returns how many bytes a seeker has left, leaving it where it was.
func remaining(r io.Seeker) (int64, error) {
	at, err := r.Seek(0, io.SeekCurrent)
	if err != nil {
		return 0, err
	}
	end, err := r.Seek(0, io.SeekEnd)
	if err != nil {
		return 0, err
	}
	_, err = r.Seek(at, io.SeekStart)
	return end - at, err
}

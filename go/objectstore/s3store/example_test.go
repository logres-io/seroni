package s3store_test

import (
	"context"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/objectstore/s3store"
)

// Bucket is the S3 store: credentials and region come from the AWS SDK's default chains. Prefix
// keeps this store to one "folder" of the bucket.
func ExampleBucket() {
	var d *objectstore.Declared
	build := func(ctx context.Context, b *fw.Boot) (*objectstore.Stores, error) {
		return objectstore.Build(ctx, b, d,
			objectstore.WithStore("archive", s3store.Bucket("acme-archive",
				s3store.Prefix("ingest/sets"),
				s3store.Region("eu-west-1"),
				s3store.MaxBytes(32<<20),
				s3store.MaxStreamBytes(2<<30))))
	}
	_ = build
}

// Endpoint points the store at an S3-compatible service for local development, where the role
// lacks s3:ListBucket (VerifyAtStartup) or the bucket cleans abandoned uploads itself
// (UploadCleanup).
func ExampleEndpoint() {
	_ = objectstore.WithStore("archive", s3store.Bucket("acme-archive",
		s3store.Endpoint("http://localhost:4566"),
		s3store.VerifyAtStartup(false),
		s3store.UploadCleanup(false)))
}

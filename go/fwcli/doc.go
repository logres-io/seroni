// Package fwcli is the Seroni framework's command seroni (docs/contracts/application-template.md):
//
//	seroni new <directory> [--lang go|java|rust|ts|blood] --module <path>|--group <groupId> --app <code> --title <name>
//	       --aggregate <singular> --plural <plural> [--subdomain <segment>] [--port <n>]
//	seroni skills install | update [--dir <repository>]
//	seroni version
//
// seroni new writes a Go (default), Java 25, Rust, TypeScript or Blood service the way the framework says
// a service should look: one aggregate, its use cases, checked SQL, the admin area (not in TypeScript),
// typed JSON operations, OpenAPI, tests and CI, with AGENTS.md and the framework's skills. Each
// template (_template/go-service, java-service, rust-service and ts-service) is a service that
// compiles as it stands, with literal tokens (sample-app, sample-item, SampleItem, ...) that seroni
// replaces in one pass; there is no template language. The Blood one (_template/blood-service) is for
// the experimental port in blood/: it has no pages, no admin area and no checked SQL. seroni
// writes nothing outside the directory, needs no network and no database, and runs no git command.
//
// The module needs only the standard library, so it never enters an application's module graph.
// It embeds the template and the skills of the commit it was built from (the skills are copied from
// the repository's skills/ folder by go/internal/conformance/shared-files.txt).
package fwcli

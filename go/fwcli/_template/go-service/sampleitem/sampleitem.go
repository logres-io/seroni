// Package sampleitem is the sample item aggregate of Sample Title: the aggregate, its events and
// commands, the use cases that change it, the repository over the checked queries, the receiver of
// its review timer, the JSON operations, the server-rendered pages, its admin section and what the
// platform is told about it. A second aggregate is a second package beside this one, declared and
// built in package app.
package sampleitem

import (
	"embed"
	"io/fs"
	"slices"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/id"
	"seroni.logres.io/go/usecase"
)

// ModuleID is the module's id: the name of its migration set.
const ModuleID = "sample-items"

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's migration set.
func Migrations() fs.FS {
	sub, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		panic(err) // embedded above
	}
	return sub
}

// Declare declares the module and its migrations.
func Declare(app *fw.App) { app.Module(ModuleID).Migrations(Migrations()) }

// Kind gives a sample item's id its prefix: sampleitem_ and a TSID.
type Kind struct{}

// Prefix returns "sampleitem".
func (Kind) Prefix() string {
	return "sampleitem"
}

// ID is a sample item's id.
type ID = id.ID[Kind]

// Status is where a sample item is in its life: open, then closed.
type Status string

// The statuses.
const (
	StatusOpen   Status = "OPEN"
	StatusClosed Status = "CLOSED"
)

// EnumValues implements openapi.EnumValuer: the document lists the statuses.
func (Status) EnumValues() []string { return []string{string(StatusOpen), string(StatusClosed)} }

// Valid reports whether s is one of the statuses.
func (s Status) Valid() bool { return slices.Contains(s.EnumValues(), string(s)) }

// SampleItem is the aggregate, a value: a change returns a new one. Its client and version are not
// fields: they belong to the stored row, and usecase.Fresh and usecase.Loaded carry them.
type SampleItem struct {
	ID        ID
	Title     string
	Status    Status
	Flagged   bool
	OpenedAt  time.Time
	ChangedAt time.Time
}

// NewSampleItem is a sample item opened now.
func NewSampleItem(itemID ID, title string, now time.Time) SampleItem {
	return SampleItem{ID: itemID, Title: title, Status: StatusOpen, OpenedAt: now, ChangedAt: now}
}

// AuditEntity names the sample item in the audit row.
func (s SampleItem) AuditEntity() usecase.Entity {
	return usecase.Entity{Type: "SampleItem", ID: s.ID.String()}
}

// Close returns the sample item closed at the time.
func (s SampleItem) Close(at time.Time) SampleItem {
	s.Status, s.ChangedAt = StatusClosed, at
	return s
}

// Flag returns the sample item marked for attention at the time.
func (s SampleItem) Flag(at time.Time) SampleItem {
	s.Flagged, s.ChangedAt = true, at
	return s
}

// ParseID reads a sample item's id; false for text that is not one.
func ParseID(raw string) (ID, bool) {
	itemID, err := id.Parse[Kind](raw)
	return itemID, err == nil
}

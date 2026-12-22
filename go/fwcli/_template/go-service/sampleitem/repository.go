package sampleitem

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"

	"example.com/sample/service/sampleitem/internal/dbq"
)

// Repository stores sample items with the generated queries of sampleitem/sql/sample_items.sql. Find filters
// by client; Update and Delete match the id, the client and the version, so a concurrent change
// is found stale instead of overwritten.
type Repository struct{}

var _ Store = Repository{}

// Find reads a sample item of the client; false when there is none.
func (Repository) Find(ctx context.Context, db database.Conn, client fw.ClientID, itemID ID) (usecase.Loaded[SampleItem], bool, error) {
	row, err := dbq.New(db).FindSampleItem(ctx, dbq.FindSampleItemParams{ID: itemID.String(), ClientID: client.String()})
	if errors.Is(err, pgx.ErrNoRows) {
		return usecase.Loaded[SampleItem]{}, false, nil
	}
	if err != nil {
		return usecase.Loaded[SampleItem]{}, false, fmt.Errorf("sample item %s: %w", itemID, err)
	}
	item, err := fromRow(row.ID, row.Title, row.Status, row.Flagged, row.OpenedAt, row.ChangedAt)
	if err != nil {
		return usecase.Loaded[SampleItem]{}, false, err
	}
	return usecase.LoadedFrom(client, row.Version, item), true, nil
}

// Insert stores a new sample item at version 1.
func (Repository) Insert(ctx context.Context, tx *database.Tx, client fw.ClientID, s SampleItem) error {
	return dbq.New(tx.Conn()).InsertSampleItem(ctx, dbq.InsertSampleItemParams{
		ID: s.ID.String(), ClientID: client.String(), Title: s.Title, Status: string(s.Status),
		Flagged: s.Flagged, OpenedAt: s.OpenedAt, ChangedAt: s.ChangedAt,
	})
}

// Update writes the sample item at v.Next where it is still at v.Expected; 0 rows means stale.
func (Repository) Update(ctx context.Context, tx *database.Tx, client fw.ClientID, s SampleItem, v usecase.VersionCheck) (int64, error) {
	return dbq.New(tx.Conn()).UpdateSampleItem(ctx, dbq.UpdateSampleItemParams{
		NewVersion: v.Next, Title: s.Title, Status: string(s.Status), Flagged: s.Flagged, ChangedAt: s.ChangedAt,
		ID: s.ID.String(), ClientID: client.String(), Version: v.Expected,
	})
}

// Delete deletes the sample item where it is still at v.Expected.
func (Repository) Delete(ctx context.Context, tx *database.Tx, client fw.ClientID, s SampleItem, v usecase.VersionCheck) (int64, error) {
	return dbq.New(tx.Conn()).DeleteSampleItem(ctx, dbq.DeleteSampleItemParams{ID: s.ID.String(), ClientID: client.String(), Version: v.Expected})
}

// Listed is a sample item with its version, as a list shows it.
type Listed struct {
	Item    SampleItem
	Version int64
}

// List reads a page of the client's sample items, newest first: status "" is every status, after
// is the last id of the page before ("" for the first page). It reads one row more than it returns,
// to tell whether there is a next page.
func List(ctx context.Context, db *database.DB, client fw.ClientID, status Status, after string, size int) ([]Listed, bool, error) {
	rows, err := dbq.New(db.Pool()).ListSampleItems(ctx, dbq.ListSampleItemsParams{
		ClientID: client.String(), Status: string(status), After: after, RowLimit: int32(size + 1), //nolint:gosec // size is clamped by the callers
	})
	if err != nil {
		return nil, false, err
	}
	items := make([]Listed, 0, len(rows))
	for _, r := range rows {
		item, err := fromRow(r.ID, r.Title, r.Status, r.Flagged, r.OpenedAt, r.ChangedAt)
		if err != nil {
			return nil, false, err
		}
		items = append(items, Listed{Item: item, Version: r.Version})
	}
	if len(items) > size {
		return items[:size], true, nil
	}
	return items, false, nil
}

// Count is how many of the client's sample items have one status, and how many of those are
// flagged.
type Count struct {
	Status  Status
	Total   int64
	Flagged int64
}

// Counts are the client's sample items counted by status, every status listed.
func Counts(ctx context.Context, db *database.DB, client fw.ClientID) ([]Count, error) {
	rows, err := dbq.New(db.Pool()).CountSampleItems(ctx, client.String())
	if err != nil {
		return nil, err
	}
	out := make([]Count, 0, len(Status("").EnumValues()))
	for _, s := range Status("").EnumValues() {
		c := Count{Status: Status(s)}
		for _, r := range rows {
			if r.Status == s {
				c.Total, c.Flagged = r.Total, r.Flagged
			}
		}
		out = append(out, c)
	}
	return out, nil
}

func fromRow(rawID, title, status string, flagged bool, openedAt, changedAt time.Time) (SampleItem, error) {
	itemID, ok := ParseID(rawID)
	if !ok {
		return SampleItem{}, fmt.Errorf("stored sample item id %q is malformed", rawID)
	}
	s := Status(status)
	if !s.Valid() {
		return SampleItem{}, fmt.Errorf("sample item %s: unknown stored status %q", rawID, status)
	}
	return SampleItem{ID: itemID, Title: title, Status: s, Flagged: flagged, OpenedAt: openedAt, ChangedAt: changedAt}, nil
}

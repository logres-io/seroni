package partitions_test

import (
	"context"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/partitions"
)

// Declare belongs in main; it adds the migration set of the module's two small tables.
func ExampleDeclare() {
	app := fw.New("telemetry")
	d := partitions.Declare(app)
	_ = d
}

// Build declares in code which tables are partitioned and how long they are kept. Call it after
// database.Migrate; it creates the first partitions, adds a critical health check per table and
// registers the loop that keeps partitions ahead and removes old ones.
func ExampleBuild() {
	var (
		d      *partitions.Declared
		dbs    *database.Databases
		stores *objectstore.Stores
		lk     *locks.Locks
	)
	build := func(ctx context.Context, b *fw.Boot) (*partitions.Partitions, error) {
		return partitions.Build(ctx, b, d, dbs,
			partitions.WithTable(partitions.Table{
				Name: "readings", By: partitions.ByID("rdg"),
				Interval: partitions.Month, Ahead: 3,
				Retention: partitions.DropAfter(90 * 24 * time.Hour),
			}),
			partitions.WithTable(partitions.Table{
				Name: "audit_log", By: partitions.ByColumn("occurred_at"),
				Interval: partitions.Week, Ahead: 4,
				Retention: partitions.ArchiveThenDropAfter(365*24*time.Hour, "archive"),
			}),
			partitions.WithTable(partitions.Table{
				Name: "service_days", By: partitions.ByDateColumn("day"),
				Interval: partitions.Year, Ahead: 1,
				Retention: partitions.KeepForever(),
			}),
			partitions.WithObjectStores(stores),
			partitions.WithLocks(lk),
			partitions.Every(30*time.Minute),
			partitions.ArchiveSegmentBytes(8<<20))
	}
	_ = build
}

// A ByID table keeps "id" as its primary key. A query for a time window uses IDRange, so that
// the planner prunes to the partitions that overlap it.
func ExampleIDRange() {
	from := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	lo, hi := partitions.IDRange("rdg", from, from.AddDate(0, 1, 0))
	fmt.Println(lo < hi, lo[:4], hi[:4])
	fmt.Println(partitions.IDBound("rdg", from) == lo)
	// The query: SELECT ... FROM readings WHERE id >= $1 AND id < $2
	// Output:
	// true rdg_ rdg_
	// true
}

// PartitionName and the Interval say where a partition starts and how it is named.
func ExamplePartitionName() {
	t := time.Date(2026, 11, 18, 10, 30, 0, 0, time.UTC)
	start := partitions.Month.Start(t)
	fmt.Println(partitions.PartitionName("readings", start), partitions.Month.Next(start).Format("2006-01-02"))
	fmt.Println(partitions.Week.Start(t).Format("2006-01-02"), partitions.Day.Code(), partitions.Year.Code())
	// Output:
	// readings_p20261101 2026-12-01
	// 2026-11-16 DAY YEAR
}

// Key says what a table is partitioned on; Bound is the SQL literal of a partition bound.
func ExampleKey() {
	at := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	byTime := partitions.ByColumn("occurred_at")
	byDay := partitions.ByDateColumn("day")
	byID := partitions.ByIDColumn("reading_id", "rdg")
	fmt.Println(byTime.Bound(at), byTime.Column(), byTime.Kind(), byTime.ColumnType())
	fmt.Println(byDay.Bound(at), byDay.ColumnType())
	fmt.Println(byID.IsID(), byID.Prefix(), byID.Column())
	// Output:
	// 2026-11-01 00:00:00+00 occurred_at COLUMN TIMESTAMPTZ
	// 2026-11-01 DATE
	// true rdg reading_id
}

// Retention says what becomes of a partition once its whole range is older than a duration.
func ExampleDropAfter() {
	fmt.Println(partitions.DropAfter(90 * 24 * time.Hour))
	fmt.Println(partitions.ArchiveThenDropAfter(365*24*time.Hour, "archive"))
	fmt.Println(partitions.KeepForever())
}

// ArchiveKey is where an archived partition's first object is stored in the object store.
func ExampleArchiveKey() {
	fmt.Println(partitions.ArchiveKey("public", "audit_log", "audit_log_p20260105"))
	fmt.Println(partitions.LockKey("public", "audit_log") != 0)
	// Output:
	// partitions/public.audit_log/audit_log_p20260105.ndjson.gz
	// true
}

// Ensure creates the partitions an import or a backfill needs outside the window the loop keeps;
// the result says how many are already past retention.
func ExamplePartitions_Ensure() {
	backfill := func(ctx context.Context, ps *partitions.Partitions) error {
		res, err := ps.Ensure(ctx, "readings",
			time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), time.Date(2026, 3, 31, 0, 0, 0, 0, time.UTC))
		if err != nil {
			return err
		}
		if res.AlreadyDue > 0 {
			return fmt.Errorf("%d of those partitions would be removed at the next pass", res.AlreadyDue)
		}
		return nil
	}
	_ = backfill
}

// An operator's views and actions: Status reads the catalog (never counts rows), RunPass runs a
// pass now, EnsureAs is Ensure that names the operator. Pass is what the loop calls.
func ExamplePartitions_Status() {
	inspect := func(ctx context.Context, ps *partitions.Partitions, operator fw.Context) error {
		statuses, err := ps.Status(ctx)
		if err != nil {
			return err
		}
		for _, s := range statuses {
			fmt.Println(s.Name, s.Healthy, s.Bytes, len(s.Partitions), s.Retention.Kind)
		}
		_, _, _ = ps.TableStatus(ctx, "readings")
		_ = ps.Tables()
		results, err := ps.RunPass(ctx, operator, "readings")
		for _, r := range results {
			fmt.Println(r.Table, r.Created, r.Dropped, r.Archived, r.Passed())
		}
		if errors.Is(err, partitions.ErrPassRunning) {
			return nil // another pass is on; try later
		}
		_, _ = ps.EnsureAs(ctx, operator, "readings", time.Now(), time.Now().AddDate(0, 6, 0))
		_ = ps.Pass(ctx)
		return err
	}
	_ = inspect
}

// Archives pages through the partitions written to the object store, newest first.
func ExamplePartitions_Archives() {
	list := func(ctx context.Context, ps *partitions.Partitions) error {
		after := ""
		for {
			page, err := ps.Archives(ctx, "audit_log", after, 50)
			if err != nil || len(page) == 0 {
				return err
			}
			for _, a := range page {
				fmt.Println(a.Partition, a.Rows, a.Bytes, a.Key)
			}
			after = page[len(page)-1].Partition
		}
	}
	_ = list
	_ = partitions.Migrations()
}

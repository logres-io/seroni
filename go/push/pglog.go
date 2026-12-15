package push

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
)

// The notification channels of A1.
const (
	channelOutbox = "fw_push_outbox" // a push was written (the relay listens)
	channelLog    = "fw_push_log"    // the relay logged pushes; the payload is the highest id
	channelEnd    = "fw_push_end"    // end the streams of a holder; the payload is its JSON
)

// logTable is the A1 log's table, and the name it is registered under with the partition manager
// ([LogTable]).
const logTable = "fw_push_log"

// PostgresLog is the A1 log driver (push contract section 4 and amendment 18): the table
// fw_push_log on the default database instance, partitioned by day on logged_at, and the one row
// of fw_push_log_head, which holds the highest id ever logged (last_id) and the highest id
// retention has removed (trimmed_id). The relay takes its ids from last_id inside its transaction,
// with an UPDATE whose row lock makes a second relay wait for the first, so the ids are unique,
// without gaps and in commit order, and never start again. Retention moves trimmed_id, which hides
// the rows at or below it from every read; the partition manager drops the partitions later.
// Followers are woken by pg_notify('fw_push_log', <highest id>).
//
// A row is written to the partition of the day it is logged in, so the table must be registered
// with the partition manager ([LogTable], [LogPartitions]); [Declared.Build] refuses to start the
// postgres driver without it.
type PostgresLog struct {
	db *database.DB
}

// NewPostgresLog returns the A1 driver on db, the database the push migrations ran on. The
// partitions of fw_push_log must exist for the instants given to Append: the partition manager
// creates them for a table registered as [LogTable].
func NewPostgresLog(db *database.DB) *PostgresLog { return &PostgresLog{db: db} }

var _ Log = (*PostgresLog)(nil)

// The statements of the A1 log, as the push contract's amendment 18 gives them to every port.
const (
	// takeIDsSQL moves last_id on by $1 and returns it: the batch's ids are the $1 ids that end at
	// it. The row lock is held until the relay's transaction ends, so a second relay waits here and
	// then continues from the first one's last id. GREATEST with max(id) keeps the counter from
	// falling behind the table (a relay of the previous version, which writes max(id) + 1 without
	// the counter, during a rolling deploy).
	takeIDsSQL = `UPDATE fw_push_log_head
SET last_id = GREATEST(last_id, (SELECT coalesce(max(id), 0) FROM fw_push_log)) + $1
RETURNING last_id`

	appendSQL = `INSERT INTO fw_push_log (id, topic, type, client, data, logged_at)
SELECT r.id, r.topic, r.type, r.client, r.data, $6
FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[]) AS r(id, topic, type, client, data)`

	// a row at or below trimmed_id was removed by retention: no read returns it
	readAfterSQL = `SELECT id, topic, type, coalesce(client, ''), data, logged_at FROM fw_push_log
WHERE id > GREATEST($1::bigint, (SELECT trimmed_id FROM fw_push_log_head)) ORDER BY id LIMIT $2`

	newestSQL = `SELECT id, topic, type, client, data, logged_at FROM (
SELECT id, topic, type, coalesce(client, '') AS client, data, logged_at FROM fw_push_log
WHERE id > (SELECT trimmed_id FROM fw_push_log_head) ORDER BY id DESC LIMIT $1
) newest ORDER BY id`

	latestSQL = `SELECT last_id FROM fw_push_log_head`

	// the ids have no gaps, so everything below the oldest row kept is gone; with no row at all
	// (every partition dropped, or the table just migrated) everything up to last_id is
	trimmedSQL = `SELECT GREATEST(trimmed_id, coalesce((SELECT min(id) FROM fw_push_log) - 1, last_id))
FROM fw_push_log_head`

	// pruneSQL moves trimmed_id, never back and never to the newest row, and returns how far it
	// moved. It removes every row of the UTC days before the day $1 falls in, whatever its id (so
	// whatever a partition drop takes is already removed), and within that day the rows above the
	// edge in id order, up to the first one logged at or after $1: a row with a young stamp stops
	// the run, and the older rows above it stay until it has aged. The head row is locked first,
	// so trimmed_id is read as committed and the difference is exact when instances prune at once.
	// The newest row is the newest of the statement's snapshot, not last_id: the locked last_id may
	// count rows a relay committed after the snapshot, which the other subqueries cannot see, and
	// the edge would pass them. The cost is an index probe per partition and the rows that became
	// old since the last prune.
	pruneSQL = `WITH head AS (SELECT trimmed_id FROM fw_push_log_head FOR UPDATE),
     newest AS (SELECT coalesce(max(id), 0) AS id FROM fw_push_log)
UPDATE fw_push_log_head h
SET trimmed_id = GREATEST(head.trimmed_id, LEAST(newest.id - 1, GREATEST(
    coalesce((SELECT max(l.id) FROM fw_push_log l
              WHERE l.logged_at < date_trunc('day', $1::timestamptz, 'UTC')), 0),
    coalesce((SELECT min(l.id) FROM fw_push_log l
              WHERE l.id > head.trimmed_id AND l.logged_at >= $1), newest.id) - 1)))
FROM head, newest
RETURNING h.trimmed_id - head.trimmed_id`
)

// Append implements Log: inside the relay's transaction, the next len(rows) ids of fw_push_log_head
// in the rows' order.
func (l *PostgresLog) Append(ctx context.Context, tx pgx.Tx, rows []OutboxRow, at time.Time) error {
	if len(rows) == 0 {
		return nil
	}
	var last int64
	if err := tx.QueryRow(ctx, takeIDsSQL, int64(len(rows))).Scan(&last); err != nil {
		return fmt.Errorf("push: take the log's next ids from fw_push_log_head: %w", err)
	}
	first := last - int64(len(rows)) + 1
	ids := make([]int64, len(rows))
	topics := make([]string, len(rows))
	types := make([]string, len(rows))
	clients := make([]*string, len(rows))
	data := make([]string, len(rows))
	for i, r := range rows {
		ids[i] = first + int64(i)
		topics[i], types[i], data[i] = r.Topic, r.Type, r.Data
		if r.Client != "" {
			c := r.Client
			clients[i] = &c
		}
	}
	if _, err := tx.Exec(ctx, appendSQL, ids, topics, types, clients, data, at); err != nil {
		return fmt.Errorf("push: append to the log: %w", err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_notify($1, $2)`, channelLog, strconv.FormatInt(last, 10)); err != nil {
		return fmt.Errorf("push: notify the log's followers: %w", err)
	}
	return nil
}

// ReadAfter implements Log: by the primary key, never a row retention has removed.
func (l *PostgresLog) ReadAfter(ctx context.Context, after int64, limit int) ([]Entry, error) {
	return l.read(ctx, readAfterSQL, after, limit)
}

// Newest implements Log: the newest rows by the primary key, returned oldest first, never a row
// retention has removed.
func (l *PostgresLog) Newest(ctx context.Context, limit int) ([]Entry, error) {
	return l.read(ctx, newestSQL, limit)
}

func (l *PostgresLog) read(ctx context.Context, sql string, args ...any) ([]Entry, error) {
	rows, err := l.db.Pool().Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("push: read the log: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Entry, error) {
		var e Entry
		err := row.Scan(&e.ID, &e.Topic, &e.Type, &e.Client, &e.Data, &e.LoggedAt)
		return e, err
	})
	if err != nil {
		return nil, fmt.Errorf("push: read the log: %w", err)
	}
	return out, nil
}

// Latest implements Log: last_id, which stays when the rows are gone.
func (l *PostgresLog) Latest(ctx context.Context) (int64, error) {
	var id int64
	if err := l.db.Pool().QueryRow(ctx, latestSQL).Scan(&id); err != nil {
		return 0, fmt.Errorf("push: read the log's last id: %w", err)
	}
	return id, nil
}

// Trimmed implements Log: the higher of trimmed_id (removed by retention) and the id below the
// oldest row the table still holds (removed with a partition); with an empty table, last_id.
func (l *PostgresLog) Trimmed(ctx context.Context) (int64, error) {
	var id int64
	if err := l.db.Pool().QueryRow(ctx, trimmedSQL).Scan(&id); err != nil {
		return 0, fmt.Errorf("push: read the log's first id: %w", err)
	}
	return id, nil
}

// Prune implements Log. It deletes nothing: it moves trimmed_id, which hides the rows from every
// read as a delete did, and the partition manager drops their partition once its day ended 24 hours
// ago. The newest row stays visible. The count is how far trimmed_id moved (the ids have no gaps).
// Where stamps are out of id order inside the day of before (relays whose clocks differ), a row
// older than before stays readable until every row below it is older too.
func (l *PostgresLog) Prune(ctx context.Context, before time.Time) (int64, error) {
	var moved int64
	if err := l.db.Pool().QueryRow(ctx, pruneSQL, before).Scan(&moved); err != nil {
		return 0, fmt.Errorf("push: prune the log: %w", err)
	}
	return moved, nil
}

// Follow implements Log: LISTEN on fw_push_log and fw_push_end, on a connection of its own.
func (l *PostgresLog) Follow(ctx context.Context, f Follower) error {
	return listen(ctx, l.db, []string{channelLog, channelEnd}, func(channel, payload string) {
		switch channel {
		case channelLog:
			f.Grown()
		case channelEnd:
			var h Holder
			if json.Unmarshal([]byte(payload), &h) == nil && !h.IsZero() {
				f.End(h)
			}
		}
	}, f.Grown)
}

// End implements Log: pg_notify('fw_push_end', <the holder as JSON>), in its own transaction.
func (l *PostgresLog) End(ctx context.Context, h Holder) error {
	payload, err := json.Marshal(h)
	if err != nil {
		return err
	}
	if _, err := l.db.Pool().Exec(ctx, `SELECT pg_notify($1, $2)`, channelEnd, string(payload)); err != nil {
		return fmt.Errorf("push: notify the end of streams: %w", err)
	}
	return nil
}

// Ping implements Log.
func (l *PostgresLog) Ping(ctx context.Context) error { return l.db.Ping(ctx) }

// listen holds a connection of its own (taken out of the pool) listening on channels, calls
// listening once the LISTENs are in place and note for every notification, until ctx ends (nil) or
// the connection fails (the error).
func listen(ctx context.Context, db *database.DB, channels []string, note func(channel, payload string), listening func()) error {
	pooled, err := db.Pool().Acquire(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return fmt.Errorf("push: take a connection to listen: %w", err)
	}
	conn := pooled.Hijack()
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()
	for _, ch := range channels {
		if _, err := conn.Exec(ctx, "LISTEN "+pgx.Identifier{ch}.Sanitize()); err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("push: listen on %s: %w", ch, err)
		}
	}
	listening()
	for {
		n, err := conn.WaitForNotification(ctx)
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, context.Canceled) {
				return nil
			}
			return fmt.Errorf("push: wait for a notification: %w", err)
		}
		note(n.Channel, n.Payload)
	}
}

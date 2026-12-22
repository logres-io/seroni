-- The sample items' queries, checked against the migrated schema by `go run ./tools/fwsql check`.
-- Every query names the client: a query that forgets it leaks another client's rows.

-- name: FindSampleItem :one
SELECT id, version, title, status, flagged, opened_at, changed_at
FROM sample_items
WHERE id = $1 AND client_id = $2;

-- name: InsertSampleItem :exec
INSERT INTO sample_items (id, client_id, version, title, status, flagged, opened_at, changed_at)
VALUES ($1, $2, 1, $3, $4, $5, $6, $7);

-- name: UpdateSampleItem :execrows
UPDATE sample_items
SET version = sqlc.arg(new_version), title = sqlc.arg(title), status = sqlc.arg(status),
    flagged = sqlc.arg(flagged), changed_at = sqlc.arg(changed_at)
WHERE id = sqlc.arg(id) AND client_id = sqlc.arg(client_id) AND version = sqlc.arg(version);

-- name: DeleteSampleItem :execrows
DELETE FROM sample_items
WHERE id = $1 AND client_id = $2 AND version = $3;

-- name: ListSampleItems :many
-- A page of the client's sample items, newest first: after is the last id of the page before
-- ('' for the first page), status '' is every status.
SELECT id, version, title, status, flagged, opened_at, changed_at
FROM sample_items
WHERE client_id = sqlc.arg(client_id)
  AND (sqlc.arg(status)::text = '' OR status = sqlc.arg(status)::text)
  AND (sqlc.arg(after)::text = '' OR id < sqlc.arg(after)::text)
ORDER BY id DESC
LIMIT sqlc.arg(row_limit);

-- name: CountSampleItems :many
-- The client's sample items by status, and how many of each are flagged.
SELECT status, count(*) AS total, count(*) FILTER (WHERE flagged) AS flagged
FROM sample_items
WHERE client_id = $1
GROUP BY status
ORDER BY status;

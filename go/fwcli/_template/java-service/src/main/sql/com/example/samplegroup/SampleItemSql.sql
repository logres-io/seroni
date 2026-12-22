-- Checked SQL for sample items, verified against the migrated schema during `./mvnw verify`.
-- Regenerate after changing it: ./mvnw -Pgenerate-sql -DskipTests package

-- name: findById :one
-- One sample item row, for its client only.
-- param: id com.example.samplegroup.SampleItemId
-- param: client_id io.logres.seroni.context.ClientId
-- column: status enum com.example.samplegroup.SampleItemStatus
SELECT version, title, status, created_at, updated_at
  FROM sample_items
 WHERE id = :id AND client_id = :client_id;

-- name: listPage :many
-- One page of a client's sample items, newest first (id descending). The status filter and the
-- cursor are optional (null means any); the cursor is the id of the last item of the previous page.
-- param: client_id io.logres.seroni.context.ClientId
-- param: status ? enum com.example.samplegroup.SampleItemStatus
-- param: after ?
-- column: id com.example.samplegroup.SampleItemId
-- column: status enum com.example.samplegroup.SampleItemStatus
SELECT id, version, title, status, created_at, updated_at
  FROM sample_items
 WHERE client_id = :client_id
   AND (:status::text IS NULL OR status = :status::text)
   AND (:after::text IS NULL OR id < :after::text)
 ORDER BY id DESC
 LIMIT :page_size;

-- name: countByStatus :many
-- How many sample items a client has in each status it has any in.
-- param: client_id io.logres.seroni.context.ClientId
-- column: status enum com.example.samplegroup.SampleItemStatus
-- column: total !
SELECT status, count(*) AS total
  FROM sample_items
 WHERE client_id = :client_id
 GROUP BY status;

-- name: insertRow :exec
-- param: id com.example.samplegroup.SampleItemId
-- param: client_id io.logres.seroni.context.ClientId
-- param: status enum com.example.samplegroup.SampleItemStatus
INSERT INTO sample_items (id, client_id, version, title, status, created_at, updated_at)
VALUES (:id, :client_id, 1, :title, :status, :created_at, :updated_at);

-- name: updateRow :exec
-- Optimistic-locking update: the row count says whether the version still matched.
-- param: id com.example.samplegroup.SampleItemId
-- param: client_id io.logres.seroni.context.ClientId
-- param: status enum com.example.samplegroup.SampleItemStatus
UPDATE sample_items
   SET version = :new_version, title = :title, status = :status, updated_at = :updated_at
 WHERE id = :id AND client_id = :client_id AND version = :version;

-- name: deleteRow :exec
-- param: id com.example.samplegroup.SampleItemId
-- param: client_id io.logres.seroni.context.ClientId
DELETE FROM sample_items
 WHERE id = :id AND client_id = :client_id AND version = :version;

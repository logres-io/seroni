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

-- name: listByClient :many
-- All sample items of a client, newest first (id descending).
-- param: client_id io.logres.seroni.context.ClientId
-- column: id com.example.samplegroup.SampleItemId
-- column: status enum com.example.samplegroup.SampleItemStatus
SELECT id, version, title, status, created_at, updated_at
  FROM sample_items
 WHERE client_id = :client_id
 ORDER BY id DESC;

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

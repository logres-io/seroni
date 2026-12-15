import type { Migration, MigrationSet } from "@seroni/db";

/**
 * Exact shared migration SQL for locks-database (conformance/migrations/locks-database.json).
 */
export const LOCKS_V0001_SQL = `CREATE SEQUENCE fw_lock_fence;
CREATE TABLE fw_lock (
    lock_key      text        PRIMARY KEY,
    owner_token   text,
    fencing_token bigint      NOT NULL,
    expires_at    timestamptz NOT NULL
);
`;

export const LOCKS_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "create lock table",
    sql: LOCKS_V0001_SQL,
  },
];

export const LOCKS_MIGRATION_SET: MigrationSet = {
  module: "locks-database",
  migrations: LOCKS_MIGRATIONS,
};

/** Exact shared SQL bytes from conformance/sql/locks/acquire.sql */
export const SQL_LOCK_ACQUIRE =
  "INSERT INTO fw_lock (lock_key, owner_token, fencing_token, expires_at)\n" +
  "VALUES (?, ?, nextval('fw_lock_fence'), clock_timestamp() + ? * interval '1 millisecond')\n" +
  "ON CONFLICT (lock_key) DO UPDATE\n" +
  "   SET owner_token = EXCLUDED.owner_token,\n" +
  "       fencing_token = EXCLUDED.fencing_token,\n" +
  "       expires_at = EXCLUDED.expires_at\n" +
  " WHERE fw_lock.expires_at <= clock_timestamp()\n" +
  "RETURNING fencing_token";

/** Exact shared SQL bytes from conformance/sql/locks/refresh.sql */
export const SQL_LOCK_REFRESH =
  "UPDATE fw_lock SET expires_at = clock_timestamp() + ? * interval '1 millisecond'\n" +
  " WHERE lock_key = ? AND owner_token = ? AND fencing_token = ? AND expires_at > clock_timestamp()";

/** Exact shared SQL bytes from conformance/sql/locks/release.sql */
export const SQL_LOCK_RELEASE =
  "UPDATE fw_lock SET owner_token = NULL, expires_at = clock_timestamp()\n" +
  " WHERE lock_key = ? AND owner_token = ? AND fencing_token = ? AND expires_at > clock_timestamp()";

/** Exact shared Lua bytes from conformance/lua/locks/acquire.lua */
export const LUA_LOCK_ACQUIRE =
  "if redis.call('EXISTS', KEYS[1]) == 1 then return nil end\n" +
  "local fence = redis.call('INCR', KEYS[2])\n" +
  "redis.call('SET', KEYS[1], ARGV[1] .. ':' .. fence, 'PX', ARGV[2])\n" +
  "return fence";

/** Exact shared Lua bytes from conformance/lua/locks/refresh.lua */
export const LUA_LOCK_REFRESH =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then\n" +
  "  redis.call('PEXPIRE', KEYS[1], ARGV[2])\n" +
  "  return 1\n" +
  "end\n" +
  "return 0";

/** Exact shared Lua bytes from conformance/lua/locks/release.lua */
export const LUA_LOCK_RELEASE =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then\n" +
  "  redis.call('DEL', KEYS[1])\n" +
  "  return 1\n" +
  "end\n" +
  "return 0";

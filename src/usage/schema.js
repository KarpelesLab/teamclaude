export const SCHEMA_VERSION = 3;

// Group keys precede ts in usage_group so the 5h aggregate reads one index
// range per group instead of building a temporary B-tree. usage_ts is what the
// retention delete ranges over, and the plan the aggregate falls back to on a
// database with no statistics.
const V1 = `
CREATE TABLE IF NOT EXISTS dim (
  id    INTEGER PRIMARY KEY,
  kind  TEXT NOT NULL,
  label TEXT NOT NULL,
  UNIQUE (kind, label)
);

CREATE TABLE IF NOT EXISTS usage (
  ts          INTEGER NOT NULL,
  caller_id   INTEGER NOT NULL,
  model_id    INTEGER NOT NULL,
  account_id  INTEGER NOT NULL,
  tokens      INTEGER NOT NULL,
  input       INTEGER NOT NULL,
  cache_read  INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output      INTEGER NOT NULL,
  status      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS usage_group ON usage (caller_id, model_id, account_id, ts, tokens);
CREATE INDEX IF NOT EXISTS usage_ts ON usage (ts);

CREATE TABLE IF NOT EXISTS usage_hourly (
  caller_id   INTEGER NOT NULL,
  model_id    INTEGER NOT NULL,
  account_id  INTEGER NOT NULL,
  hour        INTEGER NOT NULL,
  req         INTEGER NOT NULL,
  tokens      INTEGER NOT NULL,
  input       INTEGER NOT NULL,
  cache_read  INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output      INTEGER NOT NULL,
  refusals    INTEGER NOT NULL,
  PRIMARY KEY (caller_id, model_id, account_id, hour)
) WITHOUT ROWID;
`;

// What a request cost against a weekly key limit, and whether it was refused
// for being over one. ADD COLUMN with a default rewrites no rows. `capped` is
// its own column because an upstream 403 lands in `status` too. Rows written
// before this carry cost 0, so the week of the upgrade is under-counted.
const V2 = `
ALTER TABLE usage ADD COLUMN cost_micro INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage ADD COLUMN capped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_hourly ADD COLUMN capped INTEGER NOT NULL DEFAULT 0;
`;

// The Claude Code session a request belonged to and the upstream's id for the
// response the client received (proxy.usageHistorySessions). Nullable with no
// default, so adding them rewrites no rows, and every row written before this
// or with the setting off reads NULL. Raw rows only: the hourly rollup stays
// keyed by caller, model and account.
const V3 = `
ALTER TABLE usage ADD COLUMN session_id TEXT;
ALTER TABLE usage ADD COLUMN request_id TEXT;
`;

// Index i takes a database at user_version i to i+1. Append only: an entry that
// has ever shipped has already run against a file somebody still has.
/** @type {((db: import('node:sqlite').DatabaseSync) => void)[]} */
const MIGRATIONS = [
  (db) => db.exec(V1),
  (db) => db.exec(V2),
  (db) => db.exec(V3),
];

export class SchemaTooNewError extends Error {
  /** @param {number} found */
  constructor(found) {
    super(`usage schema version ${found} is newer than ${SCHEMA_VERSION}`);
    this.name = 'SchemaTooNewError';
    this.found = found;
  }
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function schemaVersion(db) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) || 0;
}

/**
 * Bring an open database up to SCHEMA_VERSION, returning the version now on
 * disk. A file written by a newer build is left untouched and reported, because
 * writing rows in a shape this build cannot describe is worse than not
 * recording — a rollback to an older release is an ordinary event.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function applySchema(db) {
  const from = schemaVersion(db);
  if (from > SCHEMA_VERSION) throw new SchemaTooNewError(from);
  if (from === SCHEMA_VERSION) return from;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let v = from; v < SCHEMA_VERSION; v++) MIGRATIONS[v](db);
    // user_version is part of the header and rolls back with the transaction,
    // so a half-applied migration cannot claim to be complete.
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* the failure already ended the transaction */ }
    throw err;
  }
  return SCHEMA_VERSION;
}

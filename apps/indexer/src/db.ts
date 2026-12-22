import { DatabaseSync } from "node:sqlite";

/**
 * Every block the indexer has seen stays in `blocks`; `canonical` says whether it is on the
 * node's current chain. A reorg flips blocks to 0, so an orphaned block or transaction can
 * still be looked up and shown as such.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS blocks (
  hash TEXT PRIMARY KEY,
  height INTEGER NOT NULL,
  parent_hash TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  gas INTEGER NOT NULL,
  base_price TEXT NOT NULL,
  reward_address TEXT NOT NULL,
  tx_list_commitment TEXT NOT NULL,
  tx_count INTEGER NOT NULL,
  burned TEXT NOT NULL,
  priority_fees TEXT,
  canonical INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS blocks_height ON blocks(height, canonical);
CREATE INDEX IF NOT EXISTS blocks_reward ON blocks(reward_address, canonical);

CREATE TABLE IF NOT EXISTS txs (
  hash TEXT NOT NULL,
  block_hash TEXT NOT NULL REFERENCES blocks(hash),
  position INTEGER NOT NULL,
  sender TEXT NOT NULL,
  version INTEGER NOT NULL,
  nonce INTEGER NOT NULL,
  price TEXT NOT NULL,
  priority TEXT NOT NULL,
  action TEXT NOT NULL,
  effect TEXT,
  release_time INTEGER,
  total_amount TEXT NOT NULL,
  gas INTEGER,
  min_gas INTEGER NOT NULL,
  fee_burned TEXT,
  fee_priority TEXT,
  height INTEGER,
  -- Decoded alert tag and earliest lowering time. Persistent alerts do not expire.
  alert_level INTEGER,
  alert_expires_at INTEGER,
  -- 32 bytes the sender chose, as 0x hex; NULL for none.
  metadata TEXT,
  PRIMARY KEY (hash, block_hash)
);

CREATE TABLE IF NOT EXISTS transfers (
  tx_hash TEXT NOT NULL,
  block_hash TEXT NOT NULL,
  idx INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  amount TEXT NOT NULL,
  height INTEGER,
  PRIMARY KEY (tx_hash, block_hash, idx)
);

-- What each block's release phase did with the delayed transfers it examined.
CREATE TABLE IF NOT EXISTS releases (
  block_hash TEXT NOT NULL REFERENCES blocks(hash),
  idx INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  sender TEXT,
  outcome TEXT NOT NULL,
  release_time INTEGER,
  PRIMARY KEY (block_hash, idx)
);
CREATE INDEX IF NOT EXISTS releases_tx ON releases(tx_hash);

-- The blocks that gave an address its first record on their branch: whether a recipient was already
-- known is one lookup here, however many transfers it has received or has waiting.
CREATE TABLE IF NOT EXISTS records (
  address TEXT NOT NULL,
  block_hash TEXT NOT NULL REFERENCES blocks(hash),
  PRIMARY KEY (address, block_hash)
) WITHOUT ROWID;

-- The blocks where a sender first paid a recipient on their branch, at once or by a release: whether it had
-- already paid them is one lookup here, however many transfers it has made.
CREATE TABLE IF NOT EXISTS paid (
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  block_hash TEXT NOT NULL REFERENCES blocks(hash),
  PRIMARY KEY (sender, recipient, block_hash)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS accounts (
  address TEXT PRIMARY KEY,
  exists_ INTEGER NOT NULL,
  balance TEXT NOT NULL,
  nonce INTEGER NOT NULL,
  pool_tx TEXT,
  at_height INTEGER NOT NULL,
  at_hash TEXT NOT NULL
);

-- The watchtowers each account names, or will once its pending change is in force, when it was last read.
CREATE TABLE IF NOT EXISTS watched (
  account TEXT NOT NULL,
  watchtower TEXT NOT NULL,
  PRIMARY KEY (account, watchtower)
);
CREATE INDEX IF NOT EXISTS watched_by ON watched(watchtower);

CREATE TABLE IF NOT EXISTS reorgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seen_at INTEGER NOT NULL,
  fork_height INTEGER NOT NULL,
  old_tip TEXT NOT NULL,
  new_tip TEXT NOT NULL,
  dropped INTEGER NOT NULL,
  added INTEGER NOT NULL,
  dropped_hashes TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS txs_sender_height ON txs(sender, height, position);
CREATE INDEX IF NOT EXISTS txs_change ON txs(sender, height, position) WHERE action = 'change_definition';
CREATE INDEX IF NOT EXISTS txs_alert ON txs(sender, alert_expires_at) WHERE alert_expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS txs_delayed ON txs(height, position) WHERE effect = 'delayed';
CREATE INDEX IF NOT EXISTS transfers_recipient_height ON transfers(recipient, height);
-- Where the node said a delayed transfer stood, each time the indexer asked, at which tip. Blocks no longer
-- publish schedules, so this is the only stored source of deadlines: an alert pushing one back shows as a later
-- row with a later release_time. A row counts only while its tip and its inclusion block are canonical.
-- Added after the 817082f port: CREATE IF NOT EXISTS fills it in on an existing index.
CREATE TABLE IF NOT EXISTS schedules (
  tx_hash TEXT NOT NULL,
  block_hash TEXT NOT NULL,
  tip_hash TEXT NOT NULL,
  tip_height INTEGER NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  release_time INTEGER NOT NULL,
  PRIMARY KEY (tx_hash, tip_hash)
) WITHOUT ROWID;
-- Each new block reads its own rows back: without these, that costs the whole index.
CREATE INDEX IF NOT EXISTS txs_block ON txs(block_hash);
CREATE INDEX IF NOT EXISTS transfers_block ON transfers(block_hash);
`;

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  // The index can always be rebuilt from the node, so an older layout is not migrated.
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  const column = (name: string) => db.prepare("SELECT 1 FROM pragma_table_info('txs') WHERE name = ?").get(name);
  if (tables.includes("txs") && (!tables.includes("paid") || column("definition") || !column("metadata"))) {
    db.close();
    throw new Error(`${path} was written by an older version: remove it to index the chain again`);
  }
  db.exec(SCHEMA);
  return db;
}

/** Runs `fn` in one transaction: a sync step lands whole or not at all. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

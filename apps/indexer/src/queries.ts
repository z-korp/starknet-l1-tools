import type { DatabaseSync } from "node:sqlite";
import { isHash } from "@zkorp/spq-client";

const BLOCK_COLS = `hash, height, parent_hash, timestamp, gas, base_price, reward_address, tx_list_commitment, tx_count,
  burned, priority_fees, canonical`;

/**
 * Where the delayed transfer of `t` stands on the canonical chain; NULL for a transaction that has none. Any
 * config change cancels the transfers its account has waiting, though their blocks drop them only once due.
 */
const DELAYED = `CASE WHEN t.effect = 'delayed' THEN COALESCE(
    (SELECT r.outcome FROM releases r JOIN blocks rb ON rb.hash = r.block_hash
     WHERE r.tx_hash = t.hash AND rb.canonical = 1 AND r.outcome <> 'rescheduled'),
    (SELECT 'dropped' FROM txs c JOIN blocks cb ON cb.hash = c.block_hash
     WHERE c.sender = t.sender AND c.action = 'change_definition' AND (c.height, c.position) > (t.height, t.position) AND cb.canonical = 1 LIMIT 1),
    'waiting') END AS delayed`;

export function status(db: DatabaseSync) {
  const head = db.prepare("SELECT hash, height FROM blocks WHERE canonical = 1 ORDER BY height DESC LIMIT 1").get() ?? null;
  const counts = db
    .prepare(
      `SELECT (SELECT MIN(height) FROM blocks) AS indexed_from,
        (SELECT COUNT(*) FROM blocks WHERE canonical = 0) AS orphaned_blocks,
        (SELECT COUNT(*) FROM reorgs) AS reorgs`,
    )
    .get();
  return { head, ...counts };
}

export function latestBlocks(db: DatabaseSync, limit: number, before?: number) {
  return db
    .prepare(`SELECT ${BLOCK_COLS} FROM blocks WHERE canonical = 1 AND height < ? ORDER BY height DESC LIMIT ?`)
    .all(before ?? Number.MAX_SAFE_INTEGER, limit);
}

/** A block by hash (canonical or not) or by height on the canonical chain, with its transactions. */
export function block(db: DatabaseSync, id: string) {
  const row = /^\d+$/.test(id)
    ? db.prepare(`SELECT ${BLOCK_COLS} FROM blocks WHERE canonical = 1 AND height = ?`).get(Number(id))
    : db.prepare(`SELECT ${BLOCK_COLS} FROM blocks WHERE hash = ?`).get(id);
  if (!row) return null;
  const txs = db
    .prepare(
      `SELECT t.hash, t.position, t.sender, t.nonce, t.action, t.total_amount, t.gas, t.fee_burned, t.fee_priority,
        (SELECT COUNT(*) FROM transfers x WHERE x.tx_hash = t.hash AND x.block_hash = t.block_hash) AS transfer_count
       FROM txs t WHERE t.block_hash = ? ORDER BY t.position`,
    )
    .all(row.hash as string);
  const siblings = db
    .prepare("SELECT hash, canonical FROM blocks WHERE height = ? AND hash != ?")
    .all(row.height as number, row.hash as string);
  return { ...row, transactions: txs, siblings };
}

/** Every block that held the transaction: one canonical at most, and any orphaned ones. */
export function transaction(db: DatabaseSync, hash: string) {
  const rows = db
    .prepare(
      `SELECT t.*, b.height, b.timestamp, b.base_price, b.canonical, ${DELAYED}
       FROM txs t JOIN blocks b ON b.hash = t.block_hash WHERE t.hash = ? ORDER BY b.canonical DESC, b.height DESC`,
    )
    .all(hash);
  if (!rows.length) return null;
  const transfers = db
    .prepare("SELECT idx, recipient, amount FROM transfers WHERE tx_hash = ? AND block_hash = ? ORDER BY idx")
    .all(hash, rows[0].block_hash as string);
  return { ...rows[0], transfers, alerts: alertsHolding(db, rows[0]), inclusions: rows.map((r) => ({ block_hash: r.block_hash, height: r.height, canonical: r.canonical })) };
}

/**
 * The alerts that moved the delayed transfer `t`, or will when it comes due: those of the watchtowers its
 * sender names that end after its own release time and were raised by the last time a block moved it to: the
 * alerts active when it came due. A moved transfer waits the step from its own request, so it can come due again a
 * little before the alert ends. One raised before the transfer already counts in that release time.
 */
function alertsHolding(db: DatabaseSync, t: Record<string, any>) {
  if (t.effect !== "delayed" || !t.canonical) return [];
  const moved = db
    .prepare("SELECT MAX(r.release_time) AS at FROM releases r JOIN blocks b ON b.hash = r.block_hash WHERE r.tx_hash = ? AND b.canonical = 1")
    .get(t.hash)!.at as number | null;
  const waiting = t.delayed === "waiting";
  const until = waiting ? Number.MAX_SAFE_INTEGER : (moved ?? t.release_time);
  // Settled without being moved: only an alert raised with its request can have counted, ending at its release time.
  const lastEnd = waiting || moved !== null ? Number.MAX_SAFE_INTEGER : t.release_time;
  return db
    .prepare(
      `SELECT a.hash, a.sender AS watchtower, a.alert_level AS level, a.alert_expires_at AS expires_at
       FROM watched w JOIN txs a ON a.sender = w.watchtower JOIN blocks b ON b.hash = a.block_hash
       WHERE w.account = ?1 AND b.canonical = 1 AND a.alert_expires_at BETWEEN ?2 AND ?5 AND b.timestamp <= ?3
         AND (a.alert_expires_at > ?2 OR a.height <= ?4)
       ORDER BY a.height DESC LIMIT 10`,
    )
    .all(t.sender, t.release_time, until, t.height, lastEnd);
}

/** The recipients of delayed transaction `hash` that its sender had not paid by its block; null until it is indexed. */
export function newRecipients(db: DatabaseSync, hash: string): string[] | null {
  const t = db
    .prepare("SELECT t.block_hash, t.sender, t.height FROM txs t JOIN blocks b ON b.hash = t.block_hash WHERE t.hash = ? AND b.canonical = 1")
    .get(hash);
  if (!t) return null;
  // A transfer still waiting, or canceled, has paid nobody: it is not in `paid`.
  return db
    .prepare(
      `SELECT DISTINCT x.recipient FROM transfers x WHERE x.tx_hash = ?1 AND x.block_hash = ?2 AND NOT EXISTS (
         SELECT 1 FROM paid p JOIN blocks b ON b.hash = p.block_hash
         WHERE p.sender = ?3 AND p.recipient = x.recipient AND b.canonical = 1 AND b.height <= ?4)`,
    )
    .all(hash, t.block_hash, t.sender, t.height)
    .map((r) => r.recipient as string);
}

/**
 * An account's last stored state and its history on the canonical chain, newest first. Each side
 * walks its (address, height) index from the cursor down and stops after one page, so the cost is
 * bounded by the page, not by the account's history.
 */
export function account(db: DatabaseSync, address: string, limit: number, beforeHeight?: number) {
  const state = db.prepare("SELECT * FROM accounts WHERE address = ?").get(address) ?? null;
  const before = beforeHeight ?? Number.MAX_SAFE_INTEGER;
  const sent = db
    .prepare(
      `SELECT t.hash, t.height, b.timestamp, t.position, 'sent' AS direction, t.sender AS counterparty,
         t.action, t.alert_level, t.alert_expires_at, ${DELAYED}, t.total_amount AS amount, t.fee_burned, t.fee_priority,
         (SELECT COUNT(*) FROM transfers x WHERE x.tx_hash = t.hash AND x.block_hash = t.block_hash) AS transfer_count
       FROM txs t JOIN blocks b ON b.hash = t.block_hash
       WHERE t.sender = ?1 AND t.height < ?2 AND b.canonical = 1
       ORDER BY t.height DESC, t.position DESC LIMIT ?3`,
    )
    .all(address, before, limit);
  // A transaction has at most 16 transfers: limit x 16 rows always hold `limit` transactions.
  const rows = db
    .prepare(
      `SELECT x.tx_hash, x.block_hash, x.height, x.amount FROM transfers x JOIN blocks b ON b.hash = x.block_hash
       WHERE x.recipient = ?1 AND x.height < ?2 AND b.canonical = 1
       ORDER BY x.height DESC LIMIT ?3`,
    )
    .all(address, before, limit * 16) as { tx_hash: string; block_hash: string; height: number; amount: string }[];
  const groups = new Map<string, { tx_hash: string; block_hash: string; height: number; amounts: string[] }>();
  for (const r of rows) {
    const key = r.tx_hash + r.block_hash;
    if (!groups.has(key)) groups.set(key, { ...r, amounts: [] });
    groups.get(key)!.amounts.push(r.amount);
  }
  const txOf = db.prepare(
    `SELECT t.sender, t.position, b.timestamp, ${DELAYED} FROM txs t JOIN blocks b ON b.hash = t.block_hash WHERE t.hash = ? AND t.block_hash = ?`,
  );
  const received = [...groups.values()].flatMap((g) => {
    const t = txOf.get(g.tx_hash, g.block_hash) as { sender: string; position: number; timestamp: number; delayed: string | null };
    if (t.sender === address) return []; // listed as sent
    return [{
      hash: g.tx_hash, height: g.height, timestamp: t.timestamp, position: t.position, direction: "received",
      action: "transfers", delayed: t.delayed, counterparty: t.sender, amount: String(g.amounts.reduce((s, a) => s + BigInt(a), 0n)), // u128: not in SQLite
      fee_burned: null, fee_priority: null, transfer_count: g.amounts.length,
    }];
  });
  const history = [...sent, ...received]
    .sort((a, b) => (b.height as number) - (a.height as number) || (b.position as number) - (a.position as number))
    .slice(0, limit);
  const rewards = db
    .prepare("SELECT COUNT(*) AS blocks, MAX(height) AS last_height FROM blocks WHERE canonical = 1 AND reward_address = ?")
    .get(address);
  // As last read: the explorer checks each one's config on the node.
  const named_by = db.prepare("SELECT account FROM watched WHERE watchtower = ? ORDER BY rowid DESC LIMIT 50").all(address).map((r) => r.account);
  return { address, state, history, rewards, named_by };
}

export function reorgs(db: DatabaseSync, limit: number) {
  return db.prepare("SELECT * FROM reorgs ORDER BY id DESC LIMIT ?").all(limit);
}

/** What `q` names in the index: a height, a block hash, a transaction hash or an address. */
export function search(db: DatabaseSync, q: string): { kind: "block" | "tx" | "account"; id: string } | null {
  q = q.trim().toLowerCase();
  if (/^\d+$/.test(q)) return { kind: "block", id: q };
  if (!q.startsWith("0x")) q = "0x" + q;
  if (!isHash(q)) return null;
  if (db.prepare("SELECT 1 FROM blocks WHERE hash = ?").get(q)) return { kind: "block", id: q };
  if (db.prepare("SELECT 1 FROM txs WHERE hash = ?").get(q)) return { kind: "tx", id: q };
  // Anything else 32 bytes long may be an address the index has not seen move yet.
  return { kind: "account", id: q };
}

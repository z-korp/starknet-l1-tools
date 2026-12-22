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
  const history = rows[0].effect === "delayed" && rows[0].canonical ? delayedHistory(db, hash) : null;
  return { ...rows[0], transfers, alerts: alertsHolding(db, rows[0]), first_due: history?.first_due ?? null, due: history?.due ?? null, reason: history?.reason ?? null, events: history?.events ?? [], inclusions: rows.map((r) => ({ block_hash: r.block_hash, height: r.height, canonical: r.canonical })) };
}

/** Current watcher links and historical raises are context, not proof of causation. */
function alertsHolding(db: DatabaseSync, t: Record<string, any>) {
  if (t.effect !== "delayed" || !t.canonical) return [];
  return db.prepare(`SELECT a.hash, a.sender AS watchtower, a.alert_level AS level, a.alert_expires_at AS expires_at
    FROM watched w JOIN txs a ON a.sender = w.watchtower JOIN blocks b ON b.hash = a.block_hash
    WHERE w.account = ? AND b.canonical = 1 AND a.alert_level > 0
      AND a.height <= COALESCE((SELECT MIN(rb.height) FROM releases r JOIN blocks rb ON rb.hash = r.block_hash
        WHERE r.tx_hash = ? AND rb.canonical = 1), 9223372036854775807)
    ORDER BY a.height DESC, a.position DESC LIMIT 10`).all(t.sender, t.hash);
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

/** The node's answers about delayed transaction `t` at canonical tips, for its canonical inclusion. */
const SCHEDULES = `FROM schedules s JOIN blocks sb ON sb.hash = s.tip_hash
  WHERE s.tx_hash = t.hash AND s.block_hash = t.block_hash AND sb.canonical = 1`;

/** A delayed transfer's row: what it moves, where it stands, and the first and last deadlines the node gave. */
const DELAYED_ROW = `SELECT t.hash, t.block_hash, t.height, t.position, b.timestamp, t.sender, t.total_amount AS amount,
    (SELECT x.recipient FROM transfers x WHERE x.tx_hash = t.hash AND x.block_hash = t.block_hash AND x.idx = 0) AS recipient,
    (SELECT COUNT(*) FROM transfers x WHERE x.tx_hash = t.hash AND x.block_hash = t.block_hash) AS transfer_count,
    ${DELAYED},
    (SELECT s.release_time ${SCHEDULES} ORDER BY s.tip_height LIMIT 1) AS first_due,
    (SELECT s.release_time ${SCHEDULES} ORDER BY s.tip_height DESC LIMIT 1) AS due,
    (SELECT s.reason ${SCHEDULES} AND s.reason IS NOT NULL ORDER BY s.tip_height DESC LIMIT 1) AS reason,
    (SELECT rb.height FROM releases r JOIN blocks rb ON rb.hash = r.block_hash
     WHERE r.tx_hash = t.hash AND rb.canonical = 1 AND r.outcome <> 'rescheduled') AS settled_height
  FROM txs t JOIN blocks b ON b.hash = t.block_hash
  WHERE t.effect = 'delayed' AND b.canonical = 1`;

export const DELAYED_STATES = ["waiting", "released", "dropped"] as const;

/**
 * The delayed transfers of the whole canonical chain, one page. Waiting ones come by nearest deadline (those the
 * node has not given one for last), cursor `due:hash`; the others, or all of them, newest first, cursor `height:position`.
 * `next` is the cursor of the following page, null on the last one.
 * With `sender`, only that account's transfers, each with its history.
 */
export function delayedTransfers(db: DatabaseSync, state: (typeof DELAYED_STATES)[number] | undefined, limit: number, after?: string, sender?: string) {
  // shortcut: a state is derived per row, so a filter reads every delayed transfer; store it on sync if that grows past ~1e5.
  const waiting = state === "waiting";
  const [k1, k2] = after?.split(":") ?? [];
  const sql = `WITH d AS (${DELAYED_ROW}${sender ? " AND t.sender = ?5" : ""}) SELECT * FROM d WHERE (?1 IS NULL OR delayed = ?1) AND ${
    waiting
      ? "(?2 IS NULL OR (COALESCE(due, 9007199254740991), hash) > (?2, ?3)) ORDER BY COALESCE(due, 9007199254740991), hash"
      : "(?2 IS NULL OR (height, position) < (?2, ?3)) ORDER BY height DESC, position DESC"
  } LIMIT ?4`;
  const params = [state ?? null, k1 === undefined ? null : Number(k1), waiting ? (k2 ?? null) : Number(k2 ?? 0), limit, ...(sender ? [sender] : [])];
  const rows = db.prepare(sql).all(...params) as Record<string, any>[];
  const last = rows.at(-1);
  const next = rows.length < limit || !last ? null : waiting ? `${last.due ?? 9007199254740991}:${last.hash}` : `${last.height}:${last.position}`;
  // One account's page also carries each transfer's history (its feed): at most `limit` of them.
  return { transfers: rows.map((r): Record<string, any> => ({ ...r, pushed: r.first_due !== null && r.due > r.first_due, ...(sender && { events: delayedHistory(db, r.hash)?.events ?? [] }) })), next };
}

/**
 * What the index saw of delayed transaction `hash` on the canonical chain, in order: its inclusion, each deadline the
 * node gave (a later one is a reschedule), the config change that cancels it, and the block that settled it. Null for
 * a transaction that is not a canonical delayed transfer.
 */
export function delayedHistory(db: DatabaseSync, hash: string): Record<string, any> | null {
  const t = db.prepare(`${DELAYED_ROW} AND t.hash = ?`).get(hash) as Record<string, any> | undefined;
  if (!t) return null;
  const events: { kind: string; height: number; block_hash: string; timestamp: number; release_time?: number; tx?: string; outcome?: string; reason?: string | null }[] = [
    { kind: "included", height: t.height, block_hash: t.block_hash, timestamp: t.timestamp },
  ];
  // Only the answers where the deadline changed: the first one seen, then each move.
  let last: number | null = null;
  for (const s of db.prepare(`SELECT s.release_time, s.tip_height AS height, s.tip_hash AS block_hash, sb.timestamp
      FROM schedules s JOIN blocks sb ON sb.hash = s.tip_hash
      WHERE s.tx_hash = ? AND s.block_hash = ? AND sb.canonical = 1 ORDER BY s.tip_height`).all(hash, t.block_hash) as any[]) {
    if (s.release_time === last) continue;
    events.push({ kind: last === null ? "deadline" : s.release_time > last ? "pushed" : "moved", ...s });
    last = s.release_time;
  }
  const change = db.prepare(`SELECT c.hash, c.height, c.block_hash, cb.timestamp FROM txs c JOIN blocks cb ON cb.hash = c.block_hash
      WHERE c.sender = ? AND c.action = 'change_definition' AND (c.height, c.position) > (?, ?) AND cb.canonical = 1
      ORDER BY c.height, c.position LIMIT 1`).get(t.sender, t.height, t.position) as any;
  const settled = db.prepare(`SELECT r.outcome, rb.height, rb.hash AS block_hash, rb.timestamp FROM releases r JOIN blocks rb ON rb.hash = r.block_hash
      WHERE r.tx_hash = ? AND rb.canonical = 1 AND r.outcome <> 'rescheduled'`).get(hash) as any;
  // A change after the transfer was settled cancels nothing.
  if (change && (!settled || change.height <= settled.height)) events.push({ kind: "canceling_change", tx: change.hash, height: change.height, block_hash: change.block_hash, timestamp: change.timestamp });
  if (settled) events.push({ kind: "settled", outcome: settled.outcome, reason: t.reason, height: settled.height, block_hash: settled.block_hash, timestamp: settled.timestamp });
  events.sort((a, b) => a.height - b.height); // stable: at one height, the order above
  return { ...t, pushed: t.first_due !== null && t.due > t.first_due, events };
}

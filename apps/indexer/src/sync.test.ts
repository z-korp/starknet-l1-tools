import { test } from "node:test";
import assert from "node:assert/strict";
import type { Block, Call, Hex, TxBody } from "@zkorp/spq-client";
import { GAS, RpcError, txGas } from "@zkorp/spq-client";
import { openDb } from "./db.ts";
import { syncOnce, type Node } from "./sync.ts";
import * as q from "./queries.ts";

const h = (tag: string): Hex => `0x${Buffer.from(tag).toString("hex").padEnd(64, "0")}` as Hex;
const ALICE = h("alice");
const BOB = h("bob");

function tx(tag: string, sender: Hex, to: Hex, amount: string): TxBody {
  return {
    hash: h(tag), version: 1, sender, nonce: 1, price: "10", priority: "3", action: "transfers", transfers: [{ recipient: to, amount }],
    effect: "paid", release_time: null, metadata: null,
  };
}
/** The same transfer from an account with a delay: queued, to be released by a later block. */
const delayed = (tag: string, sender: Hex, to: Hex, amount: string): TxBody => ({ ...tx(tag, sender, to, amount), effect: "delayed", release_time: 1_700_000_180 });
const gasOf = (t: TxBody) =>
  txGas({ action: t.action, transfers: t.transfers.length, signatures: 1, delayed: t.effect === "delayed", metadata: t.metadata !== null });

/** A chain of blocks over `parent`, one per entry of `txsPerBlock`, tagged so branches differ. */
function chain(branch: string, parent: Block | null, txsPerBlock: TxBody[][]): Block[] {
  const out: Block[] = [];
  let prev = parent;
  for (const txs of txsPerBlock) {
    const height = prev ? prev.height + 1 : 0;
    const block: Block = {
      hash: h(`${branch}${height}`),
      height,
      parent_hash: prev?.hash ?? h("none"),
      timestamp: 1_700_000_000 + height,
      gas: txs.reduce((s, t) => s + gasOf(t), 0),
      base_price: "4",
      reward_address: h("miner"),
      tx_list_commitment: h("c"),
      release_commitment: h("r"),
      tx_hashes: txs.map((t) => t.hash),
      signer_counts: txs.map(() => 1),
      transactions: txs,
      releases: [],
    };
    out.push(block);
    prev = block;
  }
  return out;
}

/** A node whose current chain is whatever `blocks` holds. */
type Schedule = Partial<{ state: string; reason: string | null; release_time: number }>;
function fakeNode(state: { blocks: Block[]; schedules?: Record<Hex, Schedule> }): Node {
  return {
    async tip() {
      const top = state.blocks.at(-1)!;
      return { hash: top.hash, height: top.height, timestamp: top.timestamp, next_base_price: "4" };
    },
    async batch(calls: Call[]) {
      return calls.map((c) => {
        if (c.method === "spq_getBlock") return state.blocks[(c.params as { block_id: number }).block_id] ?? null;
        if (c.method === "spq_getTransactionStatus") {
          const { hash } = c.params as { hash: Hex };
          const top = state.blocks.at(-1)!;
          const tip = { hash: top.hash, height: top.height };
          const block = state.blocks.find((b) => b.tx_hashes.includes(hash));
          const body = block?.transactions?.find((t) => t.hash === hash);
          if (!block || !body) return { tip, status: "unknown" };
          const delayed = body.effect !== "delayed" ? null : { state: "waiting", reason: null, release_time: 1_700_000_180, block_hash: null, ...state.schedules?.[hash] };
          return { tip, status: "included", block_hash: block.hash, height: block.height, position: 0, depth: 1, delayed };
        }
        if (c.method === "spq_getAccount") {
          const { address } = c.params as { address: Hex };
          const top = state.blocks.at(-1)!;
          return { tip: { hash: top.hash, height: top.height }, address, exists: true, balance: "0", nonce: 0, config: { in_force: { watchers: [] }, pending_change: null }, pool_tx: null, alert: null };
        }
        throw new Error(`unexpected ${c.method}`);
      });
    },
  } as Node;
}

test("a reorg moves the old branch off the canonical chain and records it", async () => {
  const db = openDb(":memory:");
  const common = chain("a", null, [[], [], []]); // heights 0..2
  const branchA = chain("a", common[2], [[tx("t1", ALICE, BOB, "5")], [tx("t2", BOB, ALICE, "1")]]); // 3..4
  const state = { blocks: [...common, ...branchA] };
  const node = fakeNode(state);

  let r = await syncOnce(db, node);
  assert.deepEqual([r.added, r.dropped], [5, 0]);
  assert.equal(q.account(db, BOB, 50).history.length, 2);

  // A heavier branch forks off at height 2 and is one block longer; t1 moves to its height 4.
  const branchB = chain("b", common[2], [[], [tx("t1", ALICE, BOB, "5")], []]); // 3..5
  state.blocks = [...common, ...branchB];
  r = await syncOnce(db, node);
  assert.deepEqual([r.added, r.dropped], [3, 2]);

  const [reorg] = q.reorgs(db, 10) as any[];
  assert.equal(reorg.fork_height, 2);
  assert.equal(reorg.old_tip, branchA[1].hash);
  assert.equal(reorg.new_tip, branchB[2].hash);
  assert.deepEqual(JSON.parse(reorg.dropped_hashes), branchA.map((b) => b.hash));

  // The orphaned blocks stay readable but are no longer canonical.
  assert.equal((q.block(db, branchA[0].hash) as any).canonical, 0);
  assert.equal((q.block(db, "3") as any).hash, branchB[0].hash);
  // t2 only lived on branch A; t1 is now in branch B's block 4, its branch-A copy orphaned.
  const t1 = q.transaction(db, h("t1")) as any;
  assert.equal(t1.block_hash, branchB[1].hash);
  assert.deepEqual(t1.inclusions.map((i: any) => i.canonical), [1, 0]);
  assert.equal((q.transaction(db, h("t2")) as any).canonical, 0);
  // The account history only counts the canonical chain.
  assert.deepEqual((q.account(db, BOB, 50).history as any[]).map((x) => [x.hash, x.height]), [[h("t1"), 4]]);
  assert.equal(q.latestBlocks(db, 10)[0].hash, branchB[2].hash);

  // Back to branch A, extended: its blocks become canonical again without being re-inserted.
  const branchA2 = [...branchA, ...chain("a", branchA[1], [[], []])];
  state.blocks = [...common, ...branchA2];
  r = await syncOnce(db, node);
  assert.deepEqual([r.added, r.dropped], [4, 3]);
  assert.equal((q.transaction(db, h("t2")) as any).canonical, 1);
  assert.equal(q.reorgs(db, 10).length, 2);
});

test("a step that finds the chain unchanged does nothing; fees are split exactly", async () => {
  const db = openDb(":memory:");
  const blocks = chain("a", null, [[], [tx("t1", ALICE, BOB, "5")]]);
  const node = fakeNode({ blocks });
  await syncOnce(db, node);
  assert.deepEqual(await syncOnce(db, node), { added: 0, dropped: 0, tip: { hash: blocks[1].hash, height: 1 } });
  const t1 = q.transaction(db, h("t1")) as any;
  // gas 53128, base 4 burned; priority min(3, 10-4) = 3 to the producer.
  assert.equal(t1.gas, 53_000);
  assert.equal(t1.fee_burned, String(53_000 * 4));
  assert.equal(t1.fee_priority, String(53_000 * 3));
});

test("a transaction's version and metadata are kept, and its metadata is charged as body bytes", async () => {
  const db = openDb(":memory:");
  const metadata = `0x${"ab".repeat(32)}` as Hex;
  const blocks = chain("a", null, [[{ ...tx("t1", ALICE, BOB, "5"), metadata }]]);
  await syncOnce(db, fakeNode({ blocks }));
  const t1 = q.transaction(db, h("t1")) as any;
  assert.deepEqual([t1.version, t1.metadata, t1.gas], [1, metadata, 53_000 + 32 * 16]);
});

test("a record created in a block is charged to the one transaction that can have created it", async () => {
  const db = openDb(":memory:");
  const CAROL = h("carol");
  const blocks = chain("a", null, [[tx("t1", ALICE, BOB, "5")], [tx("t2", ALICE, BOB, "1"), tx("t3", BOB, CAROL, "1")]]);
  blocks[1].gas += 20_000; // CAROL's record
  await syncOnce(db, fakeNode({ blocks }));
  assert.equal((q.transaction(db, h("t2")) as any).gas, 53_000);
  assert.equal((q.transaction(db, h("t3")) as any).gas, 73_000);
});

test("a delayed transfer is waiting until a canonical block releases or drops it", async () => {
  const db = openDb(":memory:");
  const base = chain("a", null, [[], [delayed("d1", ALICE, BOB, "5"), delayed("d2", ALICE, BOB, "6")]]);
  const state = { blocks: base };
  const read: Hex[] = [];
  const fake = fakeNode(state);
  const node = { ...fake, batch: (calls: Call[]) => {
    for (const c of calls) if (c.method === "spq_getAccount") read.push((c.params as { address: Hex }).address);
    return fake.batch(calls);
  } } as Node;
  await syncOnce(db, node);
  const stateOf = (tag: string) => (q.transaction(db, h(tag)) as any).delayed;
  assert.deepEqual([stateOf("d1"), stateOf("d2")], ["waiting", "waiting"]);
  assert.equal((q.transaction(db, h("d1")) as any).gas, 73_000); // the queue's row

  read.length = 0;
  const next = chain("a", base[1], [[], []]);
  next[0].releases = [{ hash: h("d1"), sender: ALICE, outcome: "rescheduled", reason: null, release_time: 1_700_000_600 }];
  next[1].releases = [
    { hash: h("d1"), outcome: "released", reason: null, release_time: null },
    { hash: h("d2"), sender: ALICE, outcome: "dropped", reason: "canceled", release_time: null },
  ];
  state.blocks = [...base, ...next];
  await syncOnce(db, node);
  assert.deepEqual([stateOf("d1"), stateOf("d2")], ["released", "dropped"]);
  // The release moved both balances: they are read again although no transaction names them.
  assert.ok(read.includes(ALICE) && read.includes(BOB));
  assert.deepEqual((q.account(db, BOB, 50).history as any[]).map((x) => x.delayed).sort(), ["dropped", "released"]);

  // A reorg takes the releasing block out: the transfers wait again.
  state.blocks = [...base, ...chain("b", base[1], [[], [], []])];
  await syncOnce(db, node);
  assert.deepEqual([stateOf("d1"), stateOf("d2")], ["waiting", "waiting"]);
});

test("a config change cancels what its account has waiting, before the block that drops it", async () => {
  const db = openDb(":memory:");
  const change: TxBody = { ...tx("c1", ALICE, BOB, "0"), action: "change_definition", transfers: [], effect: null };
  const blocks = chain("a", null, [[], [delayed("d1", ALICE, BOB, "5"), delayed("d2", BOB, ALICE, "5")], [change, delayed("d3", ALICE, BOB, "5")]]);
  await syncOnce(db, fakeNode({ blocks }));
  assert.deepEqual(["d1", "d2", "d3"].map((t) => (q.transaction(db, h(t)) as any).delayed), ["dropped", "waiting", "waiting"]);
});

test("a config change's gas is the rest of its block when nothing else is unknown", async () => {
  const db = openDb(":memory:");
  const change: TxBody = { ...tx("c1", ALICE, BOB, "0"), action: "change_definition", transfers: [], effect: null };
  const blocks = chain("a", null, [[tx("t1", ALICE, BOB, "5")], [change, tx("t2", BOB, ALICE, "1")], [{ ...change, hash: h("c2") }, tx("t3", BOB, h("carol"), "1")]]);
  blocks[1].gas += 9_000; // what the change writes
  blocks[2].gas += 9_000 + GAS.recordCreate;
  await syncOnce(db, fakeNode({ blocks: blocks.slice(0, 2) }));
  await syncOnce(db, fakeNode({ blocks }));
  const gas = (tag: string) => (q.transaction(db, h(tag)) as any).gas;
  assert.equal(gas("t2"), 53_000);
  assert.equal(gas("c1"), gasOf(change) + 9_000);
  assert.deepEqual([gas("c2"), gas("t3")], [null, null]); // the change's bytes or a record: never guessed
});

/** The same node with the real one's bound on an answer: above `maxBytes`, the batch is refused as a whole. */
function boundedNode(state: { blocks: Block[]; schedules?: Record<Hex, Schedule> }, maxBytes: number) {
  const fake = fakeNode(state);
  const asked: number[] = [];
  const node = { ...fake, batch: async (calls: Call[]) => {
    if (calls[0].method === "spq_getBlock") asked.push(calls.length);
    const answers = await fake.batch(calls);
    if (JSON.stringify(answers).length > maxBytes) throw new RpcError(-32011, "The batch response was too large");
    return answers;
  } } as Node;
  return { node, asked };
}
const heavy = (n: number) => chain("a", null, Array.from({ length: n }, (_, i) =>
  i === 0 ? [] : Array.from({ length: 60 }, (_, k) => tx(`x${i}.${k}`, ALICE, BOB, "1"))));

test("blocks too large for one answer are read in smaller requests", async () => {
  const db = openDb(":memory:");
  const blocks = heavy(50);
  const one = JSON.stringify([blocks[1]]).length;
  const { node, asked } = boundedNode({ blocks }, 3.5 * one); // three at a time, no more
  assert.equal((await syncOnce(db, node)).added, 50);
  assert.equal((q.status(db) as any).head.height, 49);
  assert.ok(asked.length < 60, `${asked.length} requests`);
  // A block no request can return is an error, not an endless loop.
  await assert.rejects(syncOnce(openDb(":memory:"), boundedNode({ blocks }, one / 2).node), /too large/);
});

test("one new block is read alone, and a long backlog in bounded steps", async () => {
  const db = openDb(":memory:");
  const blocks = heavy(121);
  const state = { blocks };
  const { node, asked } = boundedNode(state, Infinity);
  assert.deepEqual([(await syncOnce(db, node)).added, (await syncOnce(db, node)).added, (await syncOnce(db, node)).added], [50, 50, 21]);
  asked.length = 0;
  state.blocks = [...blocks, ...chain("a", blocks[120], [[]])];
  assert.equal((await syncOnce(db, node)).added, 1);
  assert.deepEqual(asked, [1]);
  assert.equal(q.reorgs(db, 10).length, 0);
});

test("a recipient's record follows the branch that created it", async () => {
  const db = openDb(":memory:");
  const CAROL = h("carol");
  // Its record comes from a release, on branch a only; nothing is known of CAROL from the node's accounts.
  const base = chain("a", null, [[], [delayed("d1", ALICE, CAROL, "5")]]);
  base[1].gas += GAS.recordCreate;
  const a = chain("a", base[1], [[], [tx("t1", ALICE, CAROL, "1"), tx("t2", ALICE, h("dave"), "1")]]);
  a[0].releases = [{ hash: h("d1"), sender: ALICE, outcome: "released", reason: null, release_time: null }];
  a[1].gas += GAS.recordCreate; // DAVE's
  const state = { blocks: [...base, ...a] };
  const fake = fakeNode(state);
  const node = { ...fake, batch: async (calls: Call[]) => calls[0].method === "spq_getAccount" ? calls.map(() => null) : fake.batch(calls) } as Node;
  await syncOnce(db, node);
  const gas = (tag: string) => (q.transaction(db, h(tag)) as any).gas;
  assert.deepEqual([gas("t1"), gas("t2")], [53_000, 73_000]);
  const b = chain("b", base[1], [[], [tx("t3", ALICE, CAROL, "1"), tx("t4", ALICE, BOB, "1")], []]);
  b[1].gas += 2 * GAS.recordCreate;
  state.blocks = [...base, ...b];
  await syncOnce(db, node);
  assert.deepEqual([gas("t3"), gas("t4")], [73_000, 73_000]);
});

test("whom a sender has paid follows the branch, whether paid at once or released", async () => {
  const db = openDb(":memory:");
  const CAROL = h("carol"), DAVE = h("dave");
  const base = chain("a", null, [[], [delayed("d1", ALICE, CAROL, "5")]]);
  const ask = (tag: string) => delayed(tag, ALICE, CAROL, "1");
  // Branch a: d1 is released, DAVE is paid at once. BOB's payment to CAROL is not ALICE's.
  const a = chain("a", base[1], [[ask("q1"), tx("t1", BOB, CAROL, "1")], [tx("t2", ALICE, DAVE, "1")], [ask("q2"), delayed("q3", ALICE, DAVE, "1"), delayed("q4", DAVE, ALICE, "1")]]);
  a[1].releases = [{ hash: h("d1"), sender: ALICE, outcome: "released", reason: null, release_time: null }];
  const state = { blocks: [...base, ...a] };
  const node = fakeNode(state);
  await syncOnce(db, node);
  const fresh = (tag: string) => q.newRecipients(db, h(tag));
  assert.deepEqual([fresh("q1"), fresh("q2"), fresh("q3"), fresh("q4")], [[CAROL], [], [], [ALICE]]);
  // Branch b: neither payment was made when q5 and q6 are asked; DAVE is paid later.
  state.blocks = [...base, ...chain("b", base[1], [[], [ask("q5"), delayed("q6", ALICE, DAVE, "1")], [tx("t3", ALICE, DAVE, "1")], [delayed("q7", ALICE, DAVE, "1")]])];
  await syncOnce(db, node);
  assert.deepEqual([fresh("q5"), fresh("q6"), fresh("q7"), fresh("q2")], [[CAROL], [DAVE], [], null]);
  // Back to branch a, one block longer: what it paid counts again.
  state.blocks = [...base, ...a, ...chain("a", a[2], [[], [ask("q8")]])];
  await syncOnce(db, node);
  assert.deepEqual([fresh("q2"), fresh("q3"), fresh("q8")], [[], [], []]);
});

test("watcher history includes raises before final release without attributing a reschedule", async () => {
  const db = openDb(":memory:");
  const towers = [h("first"), h("second"), h("third")];
  const alert = (index: number): TxBody => ({
    ...tx("alert" + index, towers[index], BOB, "0"), nonce: 0, level: 3, action: "alert", transfers: [], effect: null,
  });
  const request = { ...delayed("d", ALICE, BOB, "5"), release_time: null };
  const blocks = chain("a", null, [[], [request], [alert(0)], [], [alert(1)], [], [alert(2)]]);
  // The node reports only the final outcome. The second raise came after the first deadline.
  blocks[3].timestamp = blocks[1].timestamp + 600;
  blocks[4].timestamp = blocks[3].timestamp + 30;
  blocks[5].timestamp = blocks[1].timestamp + 7200;
  blocks[5].releases = [{ hash: request.hash, outcome: "released", reason: null, release_time: null }];
  blocks[6].timestamp = blocks[5].timestamp + 1;
  const fake = fakeNode({ blocks });
  const node = { ...fake, batch: async (calls: Call[]) => (await fake.batch(calls)).map((a, i) => {
    const address = (calls[i].params as { address?: Hex }).address;
    return address === ALICE ? { ...(a as object), config: { in_force: { watchers: towers }, pending_change: null } } : a;
  }) } as Node;
  await syncOnce(db, node);
  const result = q.transaction(db, request.hash)!;
  assert.deepEqual(result.alerts.map(a => a.hash), [h("alert1"), h("alert0")]);
  db.close();
});

test("a watchtower's alert: its level, the accounts that name it, the transfers it holds", async () => {
  const db = openDb(":memory:");
  const TOWER = h("tower");
  const alertTx = (tag: string, nonce: number): TxBody => ({ ...tx(tag, TOWER, BOB, "0"), nonce, level: 3 + nonce, action: "alert", transfers: [], effect: null });
  const T = 1_700_000_180; // the release time of every delayed() transfer
  const base = chain("a", null, [[], [tx("p1", ALICE, BOB, "1"), delayed("d1", ALICE, BOB, "5"), delayed("d2", ALICE, h("carol"), "5")], [alertTx("al1", 0)]]);
  const state = { blocks: base };
  const fake = fakeNode(state);
  let tower = { nonce: 1, alert: { level: 1, raised_at: 1_700_000_002, expires_at: T + 120 } };
  const config = (watchtowers: Hex[], pending?: Hex[]) => ({ in_force: { watchers: watchtowers }, pending_change: pending ? { proposed_config: { watchers: pending } } : null });
  let alice = config([TOWER]);
  const node = { ...fake, batch: async (calls: Call[]) => (await fake.batch(calls)).map((a, i) => {
    const address = (calls[i].params as { address?: Hex }).address;
    return address === TOWER ? { ...(a as object), ...tower } : address === ALICE ? { ...(a as object), config: alice } : a;
  }) } as Node;
  await syncOnce(db, node);
  const held = (tag: string) => (q.transaction(db, h(tag)) as any).alerts.map((a: any) => [a.hash, a.level, a.expires_at]);
  assert.deepEqual(q.account(db, TOWER, 50).named_by, [ALICE]);
  assert.deepEqual((q.account(db, TOWER, 50).history as any[]).map((x) => [x.alert_level, x.alert_expires_at]), [[3, 1_700_007_202]]);
  assert.deepEqual([held("d1"), held("p1")], [[[h("al1"), 3, 1_700_007_202]], []]); // known before any block moves it

  // Only a payment made counts: BOB was paid by p1, CAROL has a transfer waiting.
  assert.deepEqual(q.newRecipients(db, h("d1")), []);
  assert.deepEqual(q.newRecipients(db, h("d2")), [h("carol")]);
  assert.equal(q.newRecipients(db, h("nope")), null);

  // d1 is moved, to the alert's step from its request, a little before the alert ends; then paid. d2 is canceled
  // before its time. A later alert held neither.
  const more = chain("a", base[2], [[], [], [alertTx("al2", 1)]]);
  more[0].releases = [
    { hash: h("d1"), sender: ALICE, outcome: "rescheduled", reason: null, release_time: T + 117 },
    { hash: h("d2"), sender: ALICE, outcome: "dropped", reason: "canceled", release_time: null },
  ];
  more[1].releases = [{ hash: h("d1"), sender: ALICE, outcome: "released", reason: null, release_time: null }];
  tower = { nonce: 2, alert: { level: 2, raised_at: T + 200, expires_at: T + 800 } };
  more[2].timestamp = T + 200;
  state.blocks = [...base, ...more.slice(0, 2)];
  alice = config([TOWER]);
  await syncOnce(db, node);
  state.blocks = [...base, ...more];
  await syncOnce(db, node);
  assert.deepEqual([held("d1"), held("d2")], [[[h("al1"), 3, 1_700_007_202]], [[h("al1"), 3, 1_700_007_202]]]);
  assert.deepEqual((q.account(db, TOWER, 50).history as any[]).map((x) => x.alert_level), [4, 3]);

  // An alert that is not its account's last transaction still has a decoded level.
  state.blocks = [...base, ...more, ...chain("a", more[2], [[alertTx("al3", 2), tx("t9", TOWER, BOB, "1"), tx("t8", ALICE, BOB, "1")]])];
  tower = { ...tower, nonce: 4 };
  alice = config([], [h("other")]);
  await syncOnce(db, node);
  assert.deepEqual((q.account(db, TOWER, 50).history as any[]).map((x) => x.alert_level), [null, 5, 4, 3]);
  assert.deepEqual([q.account(db, TOWER, 50).named_by, q.account(db, h("other"), 50).named_by], [[], [ALICE]]);
});

const T = 1_700_000_000; // block h of chain() has timestamp T + h
const hashes = (page: { transfers: any[] }) => page.transfers.map((t) => t.hash);

test("the network's delayed transfers: waiting by nearest deadline, the rest newest first, by state and page", async () => {
  const db = openDb(":memory:");
  const d = (tag: string, sender = ALICE) => delayed(tag, sender, BOB, "5");
  const base = chain("a", null, [[], [d("d1"), d("d2"), d("d3")], [d("d4"), d("d5", BOB)]]);
  // d5 keeps the node's default deadline, T + 180.
  const state = { blocks: base, schedules: { [h("d1")]: { release_time: T + 150 }, [h("d2")]: { release_time: T + 3 }, [h("d3")]: { release_time: T + 100 }, [h("d4")]: { release_time: T + 2 } } as Record<Hex, Schedule> };
  await syncOnce(db, fakeNode(state));
  assert.deepEqual(hashes(q.delayedTransfers(db, "waiting", 10)), ["d4", "d2", "d3", "d1", "d5"].map(h));
  const first = q.delayedTransfers(db, "waiting", 2);
  assert.deepEqual(hashes(first), [h("d4"), h("d2")]);
  const second = q.delayedTransfers(db, "waiting", 2, first.next!);
  assert.deepEqual(hashes(second), [h("d3"), h("d1")]);
  const third = q.delayedTransfers(db, "waiting", 2, second.next!);
  assert.deepEqual([hashes(third), third.next], [[h("d5")], null]);

  // Block 3 reaches d4 and d2: the index asks the node again, as their deadlines have passed.
  state.schedules[h("d4")] = { state: "released", release_time: T + 2 };
  state.schedules[h("d2")] = { state: "dropped", reason: "insufficient_funds", release_time: T + 3 };
  const next = chain("a", base[2], [[]]);
  next[0].releases = [{ hash: h("d4"), outcome: "released", reason: null, release_time: null }, { hash: h("d2"), outcome: "dropped", reason: null, release_time: null }];
  state.blocks = [...base, ...next];
  await syncOnce(db, fakeNode(state));
  assert.deepEqual(hashes(q.delayedTransfers(db, "released", 10)), [h("d4")]);
  const [dropped] = q.delayedTransfers(db, "dropped", 10).transfers;
  assert.deepEqual([dropped.hash, dropped.reason, dropped.settled_height], [h("d2"), "insufficient_funds", 3]);
  assert.deepEqual(hashes(q.delayedTransfers(db, "waiting", 10)), ["d3", "d1", "d5"].map(h));
  const all = q.delayedTransfers(db, undefined, 3);
  assert.deepEqual(hashes(all), ["d5", "d4", "d3"].map(h));
  assert.deepEqual(hashes(q.delayedTransfers(db, undefined, 3, all.next!)), ["d2", "d1"].map(h));
  const row = all.transfers[0];
  assert.deepEqual([row.sender, row.recipient, row.amount, row.height, row.due, row.pushed], [BOB, BOB, "5", 2, T + 180, false]);
});

test("a delayed transfer's history: deadline pushed back, canceled by a config change, and both undone by a reorg", async () => {
  const db = openDb(":memory:");
  const change: TxBody = { ...tx("c1", BOB, ALICE, "0"), action: "change_definition", transfers: [], effect: null };
  const base = chain("a", null, [[], [delayed("d1", ALICE, BOB, "5"), delayed("d2", BOB, ALICE, "5")]]);
  const state = { blocks: base, schedules: { [h("d1")]: { release_time: T + 2 }, [h("d2")]: { release_time: T + 100 } } as Record<Hex, Schedule> };
  await syncOnce(db, fakeNode(state));

  // Block 2 reaches d1's deadline and, under an alert, reschedules it: blocks do not say so, the status does.
  state.schedules[h("d1")] = { release_time: T + 50 };
  const a = chain("a", base[1], [[], [change, delayed("d3", ALICE, BOB, "1")]]);
  state.blocks = [...base, ...a];
  await syncOnce(db, fakeNode(state));
  const kinds = (tag: string) => q.delayedHistory(db, h(tag))!.events.map((e: any) => [e.kind, e.height, e.release_time ?? e.tx ?? e.outcome]);
  // Seen at the tip the index asked at: both blocks came in one step.
  assert.deepEqual(kinds("d1"), [["included", 1, undefined], ["deadline", 1, T + 2], ["pushed", 3, T + 50]]);
  assert.equal(q.delayedHistory(db, h("d1"))!.pushed, true);
  assert.deepEqual(q.delayedTransfers(db, "waiting", 10).transfers.map((t) => [t.hash, t.pushed]), [[h("d1"), true], [h("d3"), false]]);
  assert.deepEqual(kinds("d2"), [["included", 1, undefined], ["deadline", 1, T + 100], ["canceling_change", 3, h("c1")]]);
  assert.deepEqual(hashes(q.delayedTransfers(db, "dropped", 10)), [h("d2")]);
  assert.deepEqual((q.transaction(db, h("d1")) as any).events.map((e: any) => e.kind), ["included", "deadline", "pushed"]);
  assert.deepEqual(q.delayedTransfers(db, undefined, 10, undefined, ALICE).transfers.map((t) => t.hash), [h("d3"), h("d1")]);

  // A heavier branch released d1 at its first deadline and holds neither the change nor d3.
  state.schedules[h("d1")] = { state: "released", release_time: T + 2 };
  const b = chain("b", base[1], [[], [], []]);
  b[0].releases = [{ hash: h("d1"), outcome: "released", reason: null, release_time: null }];
  state.blocks = [...base, ...b];
  await syncOnce(db, fakeNode(state));
  assert.deepEqual(kinds("d1"), [["included", 1, undefined], ["deadline", 1, T + 2], ["settled", 2, "released"]]);
  assert.equal(q.delayedHistory(db, h("d1"))!.pushed, false);
  assert.deepEqual(kinds("d2"), [["included", 1, undefined], ["deadline", 1, T + 100]]);
  assert.deepEqual(hashes(q.delayedTransfers(db, undefined, 10)), [h("d2"), h("d1")]);
  assert.equal(q.delayedHistory(db, h("d3")), null);
  // One account's transfers carry their history: what its feed is built from.
  const alice = q.delayedTransfers(db, undefined, 10, undefined, ALICE).transfers;
  assert.deepEqual(alice.map((t) => [t.hash, t.events.map((e: any) => e.kind)]), [[h("d1"), ["included", "deadline", "settled"]]]);
});

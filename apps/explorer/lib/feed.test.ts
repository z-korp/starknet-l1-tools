import { test } from "node:test";
import assert from "node:assert/strict";
import { accountFeed, feedResponse, MAX_ENTRIES } from "./feed.ts";

const h = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const ALICE = h(0xa);
const event = (kind: string, height: number, extra: object = {}) => ({ kind, height, block_hash: h(0xb000 + height), timestamp: 1_700_000_000 + height, ...extra });
const transfer = (n: number, events: object[], extra: object = {}) => ({ hash: h(n), sender: ALICE, recipient: h(0xc), amount: "1500", transfer_count: 1, reason: null, events, ...extra });
const ids = (feed: string) => [...feed.matchAll(/<entry>\s*<id>([^<]*)<\/id>/g)].map((m) => m[1]);

/** Well-formed: every tag closed in order, every & an entity, one root. No XML parser ships with Node. */
function wellFormed(doc: string) {
  const body = doc.replace(/^<\?xml[^?]*\?>\s*/, "");
  assert.doesNotMatch(body, /&(?!(#\d+|amp|lt|gt|quot|apos);)/, "bare &");
  const stack: string[] = [];
  let roots = 0;
  for (const [tag, close, name, , self] of body.matchAll(/<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/g)) {
    if (close) assert.equal(stack.pop(), name, `${tag} closes the wrong element`);
    else if (!self) { if (!stack.length) roots++; stack.push(name); }
  }
  assert.deepEqual([stack, roots], [[], 1]);
  assert.doesNotMatch(body.replace(/<[^>]*>/g, ""), /[<>]/, "stray angle bracket");
}

const history = [
  transfer(1, [event("included", 5), event("deadline", 5, { release_time: 1_700_000_600 }), event("pushed", 9, { release_time: 1_700_021_600 }), event("canceling_change", 12, { tx: h(9) })]),
  transfer(2, [event("included", 6), event("deadline", 6, { release_time: 1_700_000_660 }), event("settled", 70, { outcome: "released" })], { transfer_count: 3 }),
];

test("an account's feed: one entry per event, newest first, with amount, recipient, deadline and link", () => {
  const feed = accountFeed(ALICE, "https://explorer.test", history, 0);
  wellFormed(feed);
  assert.match(feed, /<feed xmlns="http:\/\/www.w3.org\/2005\/Atom">/);
  assert.match(feed, /devnet/);
  assert.deepEqual(ids(feed), [
    `urn:spq-l1:${h(2)}:settled:${h(0xb000 + 70)}`,
    `urn:spq-l1:${h(1)}:canceling_change:${h(0xb000 + 12)}`,
    `urn:spq-l1:${h(1)}:pushed:${h(0xb000 + 9)}`,
    `urn:spq-l1:${h(2)}:included:${h(0xb000 + 6)}`,
    `urn:spq-l1:${h(1)}:included:${h(0xb000 + 5)}`,
  ]);
  assert.match(feed, /<title>Waiting: 1,500 to 0x000000…00000c, deadline 2023-11-14 22:23:20 UTC<\/title>/);
  assert.match(feed, /<title>Deadline pushed back: 1,500 to 0x000000…00000c, now 2023-11-15 04:13:20 UTC<\/title>/);
  assert.match(feed, /<title>Released: 1,500 to 0x000000…00000c and 2 more was paid<\/title>/);
  assert.ok(feed.includes(`<link rel="alternate" type="text/html" href="https://explorer.test/tx/${h(1)}"/>`));
  assert.match(feed, /<updated>2023-11-14T22:14:30.000Z<\/updated>\n  <entry>/); // the feed's: its newest entry's
});

test("ids stay the same from one read to the next; a reorg's new block makes a new entry", () => {
  const before = ids(accountFeed(ALICE, "https://a.test", history, 0));
  assert.deepEqual(ids(accountFeed(ALICE, "https://b.test", history, 99)), before);
  // The release moves to another block at height 70: the old entry is gone, a new one comes.
  const reorged = [history[0], { ...history[1], events: [...history[1].events.slice(0, 2), { ...history[1].events[2], block_hash: h(0xbeef) }] }];
  const after = ids(accountFeed(ALICE, "https://a.test", reorged, 0));
  assert.deepEqual(after.filter((id) => !before.includes(id)), [`urn:spq-l1:${h(2)}:settled:${h(0xbeef)}`]);
  assert.equal(after.length, before.length);
});

test("text from the index and the request is escaped", () => {
  const feed = accountFeed(ALICE, `https://x.test/"><script>&`, [transfer(3, [event("settled", 4, { outcome: "dropped" })], { reason: "a<b>&\"c'" })], 0);
  wellFormed(feed);
  assert.ok(!feed.includes("<script>") && feed.includes("&#38;&#34;c&#39;"));
});

test("an account without delayed transfers has a valid, empty feed; a long history is capped", () => {
  const empty = accountFeed(ALICE, "https://x.test", [], 1_700_000_000);
  wellFormed(empty);
  assert.deepEqual([ids(empty), /<updated>2023-11-14T22:13:20.000Z<\/updated>/.test(empty)], [[], true]);
  const many = Array.from({ length: 40 }, (_, i) => transfer(i + 1, [event("included", i), event("settled", i + 100, { outcome: "released" })]));
  assert.equal(ids(accountFeed(ALICE, "https://x.test", many, 0)).length, MAX_ENTRIES);
});

test("a deadline read after the inclusion keeps the entry's id and moves its updated, and the feed's", () => {
  const unread = transfer(4, [event("included", 5)]);
  const read = transfer(4, [event("included", 5), event("deadline", 8, { release_time: 1_700_000_600 })]);
  const [a, b] = [accountFeed(ALICE, "https://x.test", [unread], 0), accountFeed(ALICE, "https://x.test", [read], 0)];
  assert.deepEqual(ids(a), ids(b));
  assert.match(a, /deadline not read yet/);
  const updated = (feed: string) => [...feed.matchAll(/<updated>([^<]*)<\/updated>/g)].map((m) => m[1]);
  assert.deepEqual(updated(a), ["2023-11-14T22:13:25.000Z", "2023-11-14T22:13:25.000Z"]);
  assert.deepEqual(updated(b), ["2023-11-14T22:13:28.000Z", "2023-11-14T22:13:28.000Z"]);
});

test("an indexer that cannot answer gives 503, not cached; an account without transfers an empty feed", async () => {
  for (const read of [async () => { throw new Error("fetch failed"); }, async () => null]) {
    const r = await feedResponse(ALICE, "https://x.test", read);
    assert.deepEqual([r.status, r.headers.get("cache-control"), r.headers.get("retry-after")], [503, "no-store", "30"]);
  }
  let asked = "";
  const r = await feedResponse(ALICE, "https://x.test", async (path) => ((asked = path), { transfers: [] }));
  assert.deepEqual([r.status, r.headers.get("cache-control"), r.headers.get("content-type"), asked], [200, "public, max-age=60", "application/atom+xml; charset=utf-8", `delayed?sender=${ALICE}&limit=20`]);
  assert.deepEqual(ids(await r.text()), []);
});

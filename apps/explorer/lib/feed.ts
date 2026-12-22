import { amount, short, utc } from "./format.ts";

/** The most entries a feed holds: newest first. */
export const MAX_ENTRIES = 50;

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const iso = (ts: number) => new Date(ts * 1000).toISOString();

/** What one event of a transfer says, or null for one that makes no entry. */
function describe(e: any, t: any): string | null {
  const to = `${t.recipient ? short(t.recipient) : "?"}${t.transfer_count > 1 ? ` and ${t.transfer_count - 1} more` : ""}`;
  const what = `${amount(t.amount)} to ${to}`;
  switch (e.kind) {
    case "included": {
      const due = t.events.find((d: any) => d.kind === "deadline")?.release_time;
      return `Waiting: ${what}, deadline ${due ? utc(due) : "not read yet"}`;
    }
    case "pushed": return `Deadline pushed back: ${what}, now ${utc(e.release_time)}`;
    case "moved": return `Deadline moved: ${what}, now ${utc(e.release_time)}`;
    case "canceling_change": return `Canceled by a config change: ${what}`;
    case "settled": return e.outcome === "released" ? `Released: ${what} was paid` : `Dropped${t.reason ? ` (${t.reason.replace("_", " ")})` : ""}: ${what}, nothing was paid`;
    default: return null; // "deadline": part of the "included" entry
  }
}

/**
 * An Atom feed (RFC 4287) of the delayed transfers `address` sent, one entry per event the indexer saw on the
 * canonical chain. An entry's id names the transaction, the event and its block: the same on every read, and new
 * when a reorg puts the event in another block.
 */
export function accountFeed(address: string, origin: string, transfers: any[], now = Math.floor(Date.now() / 1000)): string {
  const entries = transfers
    .flatMap((t) => t.events.flatMap((e: any) => {
      const title = describe(e, t);
      return title === null ? [] : [{ id: `urn:spq-l1:${t.hash}:${e.kind}:${e.block_hash}`, title, t, e }];
    }))
    .sort((a, b) => b.e.timestamp - a.e.timestamp || b.e.height - a.e.height)
    .slice(0, MAX_ENTRIES);
  const self = `${origin}/account/${address}/feed`;
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:spq-l1:account:${xml(address)}:delayed</id>
  <title>Delayed transfers from ${xml(short(address))} (Starknet L1 devnet)</title>
  <subtitle>A devnet: its coins have no value. Deadlines are those the zKorp indexer read from the node. A feed reader polls at its own pace, so this feed may tell of a transfer late, after its deadline.</subtitle>
  <link rel="self" type="application/atom+xml" href="${xml(self)}"/>
  <link rel="alternate" type="text/html" href="${xml(`${origin}/account/${address}`)}"/>
  <author><name>zKorp Starknet L1 Explorer</name></author>
  <updated>${iso(entries[0]?.e.timestamp ?? now)}</updated>
${entries.map(({ id, title, t, e }) => `  <entry>
    <id>${xml(id)}</id>
    <title>${xml(title)}</title>
    <link rel="alternate" type="text/html" href="${xml(`${origin}/tx/${t.hash}`)}"/>
    <updated>${iso(e.timestamp)}</updated>
    <content type="text">${xml(`${title}. Transaction ${t.hash}, block ${e.height}.`)}</content>
  </entry>
`).join("")}</feed>
`;
}

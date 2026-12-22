import type { Metadata } from "next";
import Link from "next/link";
import { schemeNames } from "@zkorp/spq-client";
import { node, indexer, maybe } from "@/lib/data";
import { amount, ago } from "@/lib/format";
import "./globals.css";

export const metadata: Metadata = {
  title: "zKorp Starknet L1 Explorer",
  description: "Block explorer for Starknet L1 devnets.",
};
export const dynamic = "force-dynamic";

/** Network, scheme and heights, read from the node at each page load. */
async function NetworkBanner() {
  const [net, tip, status] = await Promise.all([maybe(node.network()), maybe(node.tip()), maybe(indexer("status"))]);
  if (!net || !tip) {
    return (
      <div className="network">
        <span className="pill bad">node unreachable</span>
      </div>
    );
  }
  return (
    <div className="network">
      <span>network <b>{net.network_id}</b></span>
      <span>{net.schemes.length > 1 ? "schemes" : "scheme"} <b>{schemeNames(net).join(", ")}</b></span>
      <span>height <b>{tip.height}</b> <span title="tip timestamp">({ago(tip.timestamp)})</span></span>
      {/* The API does not expose the proven height (only the node's Prometheus metric spq_proven_height). */}
      <span title="Not in the JSON-RPC API: only the node's spq_proven_height metric has it">proven <b>n/a</b></span>
      <span>next base price <b>{amount(tip.next_base_price)}</b></span>
      <span title="An average: blocks are mined, so the time between two blocks varies, more so with a single miner">
        block interval <b>{net.block_interval_secs} s</b> (average)
      </span>
      <span>
        indexer{" "}
        {status?.head ? (
          <b>{status.head.height}</b>
        ) : (
          <span className="pill bad">down</span>
        )}
        {status?.reorgs ? <> · <Link href="/reorgs">{status.reorgs} reorg(s) seen</Link></> : null}
      </span>
    </div>
  );
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top">
          <div className="bar">
            <Link href="/" className="brand">zKorp · Starknet L1 Explorer</Link>
            <nav><Link href="/delayed">Delayed transfers</Link></nav>
            <form action="/search">
              <input type="search" name="q" placeholder="Block height or hash, transaction hash, address" aria-label="Search" />
              <button type="submit">Search</button>
            </form>
          </div>
          <NetworkBanner />
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}

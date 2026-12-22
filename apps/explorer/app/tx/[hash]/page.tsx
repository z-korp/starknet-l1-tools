import { notFound } from "next/navigation";
import { isHash, type Hex } from "@zkorp/spq-client";
import { indexer, maybe, node } from "@/lib/data";
import { amount, utc } from "@/lib/format";
import { AddrLink, BlockLink, Canonical, DelayedPill, Fee, NotExposed, TxLink } from "../../ui";

function StatusPill({ s }: { s: any }) {
  if (!s) return <span className="pill muted">node unreachable</span>;
  if (s.status === "included") return <span className="pill ok">included · depth {s.depth}</span>;
  return <span className="pill muted">not included on the current chain</span>;
}

const ACTIONS: Record<string, string> = { transfers: "transfer", change_definition: "account config change", alert: "watchtower alert" };

/** Whether the transfer was paid in its block, or where it stands if it was queued: the node's answer, else the index's. */
function Execution({ t, s }: { t: any; s: any }) {
  if (t.action !== "transfers") return <>{ACTIONS[t.action]}: no transfer</>;
  if (t.effect === "paid") return <>paid in its block</>;
  const d = s?.delayed;
  if (!d) return <>delayed <DelayedPill state={t.delayed} /></>;
  return (
    <>
      delayed <DelayedPill state={d.state} />{" "}
      {d.state === "waiting" && <>release from {utc(d.release_time)}</>}
      {d.state === "dropped" && <>{d.reason === "canceled" ? "canceled by a config change" : "insufficient funds"}, nothing was paid</>}
      {d.block_hash && <> · in block <BlockLink hash={d.block_hash} /></>}
    </>
  );
}

/** One step of a delayed transfer as the indexer saw it on the canonical chain. */
function Step({ e, t }: { e: any; t: any }) {
  switch (e.kind) {
    case "included": return <>included, the transfer queued</>;
    case "deadline": return <>deadline {utc(e.release_time)} <span className="note">(first given by the node at this block)</span></>;
    case "pushed": return <>deadline pushed back to {utc(e.release_time)} by a watchtower alert <span className="note">(seen at this block)</span></>;
    case "moved": return <>deadline moved to {utc(e.release_time)} <span className="note">(seen at this block)</span></>;
    case "canceling_change": return <>config change <TxLink hash={e.tx} /> by the sender cancels it</>;
    case "settled": return <>{e.outcome === "released" ? "released: the recipients were paid" : `dropped${t.reason ? ` (${t.reason.replace("_", " ")})` : ""}: nothing was paid`}</>;
    default: return <>{e.kind}</>;
  }
}

export default async function TxPage({ params }: { params: Promise<{ hash: string }> }) {
  const hash = (await params).hash.toLowerCase();
  if (!isHash(hash)) notFound();
  const [t, status] = await Promise.all([indexer<any>(`tx/${hash}`), maybe(node.transactionStatus(hash as Hex))]);
  if (!t && (!status || status.status === "unknown")) notFound();
  return (
    <>
      <section className="card">
        <h1>Transaction</h1>
        <dl className="kv">
          <dt>Hash</dt><dd className="mono">{hash}</dd>
          <dt>Status (node)</dt><dd><StatusPill s={status} /></dd>
          {t && (
            <>
              <dt>Block</dt><dd><BlockLink hash={t.block_hash} height={t.height} /> <Canonical canonical={t.canonical} /> · position {t.position}</dd>
              <dt>Time</dt><dd>{utc(t.timestamp)}</dd>
              <dt>From</dt><dd><AddrLink address={t.sender} /></dd>
              <dt>Action</dt><dd>{ACTIONS[t.action]}</dd>
              <dt>Version</dt><dd>{t.version}</dd>
              <dt>Nonce</dt><dd>{t.nonce}</dd>
              {t.metadata && <><dt>Metadata</dt><dd className="mono">{t.metadata} <span className="note">(chosen by the sender, read by no rule)</span></dd></>}
              <dt>Amount sent</dt><dd>{amount(t.total_amount)}</dd>
              <dt>Max price / priority</dt><dd>{amount(t.price)} / {amount(t.priority)} per gas</dd>
              <dt>Base price in block</dt><dd>{amount(t.base_price)} per gas</dd>
              <dt>Gas</dt><dd>{t.gas === null ? <>n/a <span className="note">(at least {amount(String(t.min_gas))})</span></> : amount(String(t.gas))}</dd>
              <dt>Fee burned</dt><dd><Fee value={t.fee_burned} /></dd>
              <dt>Priority fee (producer)</dt><dd><Fee value={t.fee_priority} /></dd>
              <dt>Execution</dt><dd><Execution t={t} s={status} /></dd>
              {t.alerts.length > 0 && (
                <>
                  <dt>Watcher history</dt>
                  <dd>
                    {t.alerts.map((a: any) => (
                      <div key={a.hash}>alert level {a.level} of watchtower <AddrLink address={a.watchtower} />, may lower from {utc(a.expires_at)} · <TxLink hash={a.hash} /></div>
                    ))}
                  </dd>
                </>
              )}
              {t.alert_level === 0 && <><dt>Alert</dt><dd>cleared</dd></>}
              {t.alert_level > 0 && <><dt>Alert</dt><dd>level {t.alert_level}, may lower from {utc(t.alert_expires_at)}</dd></>}
              <dt>Signature</dt><dd><NotExposed what="signature" /></dd>
            </>
          )}
        </dl>
        {t && t.inclusions.length > 1 && (
          <p>
            Seen in {t.inclusions.length} blocks across reorgs:{" "}
            {t.inclusions.map((i: any) => (
              <span key={i.block_hash}><BlockLink hash={i.block_hash} height={i.height} /> <Canonical canonical={i.canonical} />{" "}</span>
            ))}
          </p>
        )}
      </section>
      {t && t.events.length > 0 && (
        <section className="card">
          <h2>Delayed transfer history</h2>
          <p className="note">What the indexer saw on the canonical chain. Deadlines are the node&apos;s answers when the indexer asked, so a move shows at the block where it was first seen.</p>
          <table>
            <thead><tr><th className="num">Block</th><th>Time</th><th>Event</th></tr></thead>
            <tbody>
              {t.events.map((e: any, i: number) => (
                <tr key={i}><td className="num"><BlockLink hash={e.block_hash} height={e.height} /></td><td>{utc(e.timestamp)}</td><td><Step e={e} t={t} /></td></tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {t && t.transfers.length > 0 && (
        <section className="card">
          <h2>Transfers</h2>
          <table>
            <thead><tr><th>#</th><th>To</th><th className="num">Amount</th></tr></thead>
            <tbody>
              {t.transfers.map((x: any) => (
                <tr key={x.idx}><td>{x.idx}</td><td><AddrLink address={x.recipient} /></td><td className="num">{amount(x.amount)}</td></tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}

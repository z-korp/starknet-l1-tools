import Link from "next/link";
import { indexer } from "@/lib/data";
import { amount, left, utc } from "@/lib/format";
import { AddrLink, BlockLink, DelayedPill, TxLink } from "../ui";

const TABS = { waiting: "Waiting", released: "Released", dropped: "Dropped", all: "All" } as const;

/** Deadline as the node last gave it to the indexer; none for a transfer it has not asked about yet. */
function Deadline({ t }: { t: any }) {
  if (t.due === null) return <span className="note" title="The indexer has not read this transfer's schedule from the node yet">n/a</span>;
  return <>{utc(t.due)}</>;
}

export default async function DelayedTransfers({ searchParams }: { searchParams: Promise<{ state?: string; after?: string }> }) {
  const sp = await searchParams;
  const tab = (sp.state && sp.state in TABS ? sp.state : "waiting") as keyof typeof TABS;
  const after = sp.after?.match(/^\d{1,16}:(0x[0-9a-f]{64}|\d{1,6})$/)?.[0];
  const query = `limit=50${tab === "all" ? "" : `&state=${tab}`}${after ? `&after=${after}` : ""}`;
  const page = await indexer<{ transfers: any[]; next: string | null }>(`delayed?${query}`);
  const rows = page?.transfers ?? [];
  return (
    <section className="card">
      <h1>Delayed transfers</h1>
      <p className="note">
        Every delayed transfer on the canonical chain the indexer follows. Waiting ones come by nearest deadline, the
        others newest first. Deadlines are what the node answered when the indexer asked; a later answer with a later
        deadline means a watchtower alert pushed it back.
      </p>
      <nav className="tabs">
        {Object.entries(TABS).map(([k, label]) => (
          <Link key={k} href={`/delayed?state=${k}`} className={k === tab ? "on" : undefined}>{label}</Link>
        ))}
      </nav>
      {!rows.length ? (
        <p className="note">{page ? "None." : "Indexer unreachable."}</p>
      ) : (
        <table>
          <thead>
            <tr><th>Transaction</th><th className="num">Amount</th><th>From</th><th>To</th><th className="num">Included</th><th>Deadline</th><th>Left</th><th>State</th><th>Alert</th></tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.hash}>
                <td><TxLink hash={t.hash} /></td>
                <td className="num">{amount(t.amount)}</td>
                <td><AddrLink address={t.sender} /></td>
                <td>{t.recipient && <AddrLink address={t.recipient} />}{t.transfer_count > 1 && <span className="note"> +{t.transfer_count - 1}</span>}</td>
                <td className="num"><BlockLink hash={t.block_hash} height={t.height} /></td>
                <td><Deadline t={t} /></td>
                <td>{t.delayed === "waiting" && t.due !== null ? left(t.due) : "—"}</td>
                <td><DelayedPill state={t.delayed} />{t.reason && <span className="note"> {t.reason.replace("_", " ")}</span>}</td>
                <td>{t.pushed ? <span className="pill warn" title={`First deadline seen: ${utc(t.first_due)}`}>pushed back</span> : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {page?.next && <p><Link href={`/delayed?state=${tab}&after=${page.next}`}>Next →</Link></p>}
    </section>
  );
}

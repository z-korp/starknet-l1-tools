import Link from "next/link";
import { notFound } from "next/navigation";
import { indexer, maybe, node } from "@/lib/data";
import { amount, utc, ago } from "@/lib/format";
import { AddrLink, BlockLink, Canonical, Fee, NotExposed, TxLink } from "../../ui";

export default async function BlockPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const b = await indexer<any>(`block/${encodeURIComponent(id)}`);
  if (!b) notFound();
  const live = await maybe(node.call("spq_getBlock", { block_id: b.hash, raw: true }));
  return (
    <>
      <section className="card">
        <h1>Block {b.height} <Canonical canonical={b.canonical} /></h1>
        <dl className="kv">
          <dt>Hash</dt><dd className="mono">{b.hash}</dd>
          <dt>Parent</dt><dd>{b.height > 0 ? <BlockLink hash={b.parent_hash} /> : "— (genesis)"}</dd>
          <dt>Next</dt><dd>{b.canonical ? <Link href={`/block/${b.height + 1}`}>{b.height + 1}</Link> : "—"}</dd>
          <dt>Timestamp</dt><dd>{utc(b.timestamp)} ({ago(b.timestamp)})</dd>
          <dt>Transactions</dt><dd>{b.tx_count}</dd>
          <dt>Gas</dt><dd>{amount(String(b.gas))}</dd>
          <dt>Base price</dt><dd>{amount(b.base_price)} per gas</dd>
          <dt>Fees burned</dt><dd>{amount(b.burned)} <span className="note">(gas × base price)</span></dd>
          <dt>Priority fees</dt><dd><Fee value={b.priority_fees} /> <span className="note">(to the producer, with the block reward)</span></dd>
          <dt>Producer (reward address)</dt><dd><AddrLink address={b.reward_address} /></dd>
          <dt>Tx list commitment</dt><dd className="mono">{b.tx_list_commitment}</dd>
          <dt>Difficulty target</dt><dd className="mono">{live?.difficulty_target ?? "unavailable"}</dd>
          <dt>Bitcoin AuxPoW seal</dt><dd>{live?.raw_aux_pow
            ? <details><summary>Raw proof</summary><code style={{ overflowWrap: "anywhere" }}>{live.raw_aux_pow}</code></details>
            : b.height ? "unavailable" : "genesis"}</dd>
          <dt>Proof coverage</dt><dd><NotExposed what="proven height" /></dd>
        </dl>
        {b.siblings.length > 0 && (
          <p>
            Other blocks seen at this height:{" "}
            {b.siblings.map((s: any) => (
              <span key={s.hash}><BlockLink hash={s.hash} /> <Canonical canonical={s.canonical} />{" "}</span>
            ))}
          </p>
        )}
      </section>
      <section className="card">
        <h2>Transactions</h2>
        {b.transactions.length > 0 && b.transactions.length < b.tx_count && <p className="note">Some transaction bodies were unavailable.</p>}
        {b.transactions.length === 0 ? (
          <p className="note">{b.tx_count ? "The node did not hold the bodies of this block's transactions." : "No transactions."}</p>
        ) : (
          <table>
            <thead>
              <tr><th>#</th><th>Hash</th><th>From</th><th className="num">Nonce</th><th className="num">Transfers</th><th className="num">Amount</th><th className="num">Gas</th><th className="num">Burned</th><th className="num">Priority fee</th></tr>
            </thead>
            <tbody>
              {b.transactions.map((t: any) => (
                <tr key={t.hash}>
                  <td>{t.position}</td>
                  <td><TxLink hash={t.hash} /></td>
                  <td><AddrLink address={t.sender} /></td>
                  <td className="num">{t.nonce}</td>
                  <td className="num">{t.action === "transfers" ? t.transfer_count : t.action === "alert" ? "alert" : "config"}</td>
                  <td className="num">{amount(t.total_amount)}</td>
                  <td className="num">{t.gas === null ? "n/a" : amount(String(t.gas))}</td>
                  <td className="num"><Fee value={t.fee_burned} /></td>
                  <td className="num"><Fee value={t.fee_priority} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

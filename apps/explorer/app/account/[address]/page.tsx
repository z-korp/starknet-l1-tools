import Link from "next/link";
import { notFound } from "next/navigation";
import { isHash, type Account, type Definition, type Hex } from "@zkorp/spq-client";
import { indexer, maybe, node } from "@/lib/data";
import { amount, ago, duration, utc } from "@/lib/format";
import { AddrLink, DelayedPill, Fee, TxLink } from "../../ui";

function Config({ config }: { config: Account["config"] }) {
  if (!config) return <p className="note">None yet: an account declares its config in its first transaction.</p>;
  const c: Definition = config.in_force;
  const p = config.pending_change;
  return (
    <dl className="kv">
      <dt>Keys</dt><dd>{c.threshold} of {c.key_hashes.length}</dd>
      <dt>Transfer delay</dt><dd>{duration(c.transfer_delay_seconds)}</dd>
      <dt>Owner&apos;s change delay</dt><dd>{duration(c.owner_delay_seconds)}</dd>
      <dt>Recovery delay</dt><dd>{c.recovery_delay_seconds === null ? "recovery off" : duration(c.recovery_delay_seconds)}</dd>
      <dt>Guardian</dt><dd>{c.guardian ? <AddrLink address={c.guardian} /> : "none"}</dd>
      <dt>Watchtowers</dt><dd>{c.watchtowers.length ? c.watchtowers.map((w) => <div key={w}><AddrLink address={w} /></div>) : "none"}</dd>
      {p && !p.due && (
        <>
          <dt>Pending change</dt>
          <dd>
            {Object.keys(p.change).map((k) => k.replace(/_seconds$/, "").replaceAll("_", " ")).join(", ") || "nothing but the cancel count"}, signed by {p.signer_set}, in force from {utc(Math.max(p.own_due_time, p.held_until ?? 0))}
            {p.held_until !== null && <> <span className="pill warn">held by an alert</span></>} · transfers refused until then
          </dd>
        </>
      )}
    </dl>
  );
}

/** The account's own alert (only a watchtower raises one), and those of the watchtowers it names. */
function Alerts({ own, watchtowers, now }: { own: Account["alert"]; watchtowers: Account[]; now: number }) {
  const active = [
    ...(own ? [{ who: "This account", alert: own }] : []),
    ...watchtowers.flatMap((w) => (w.alert ? [{ who: <AddrLink address={w.address} />, alert: w.alert }] : [])),
  ].filter((a) => now < a.alert.expires_at);
  if (!active.length) return <p className="note">No active alert{watchtowers.length ? " from this account's watchtowers" : ""}.</p>;
  return (
    <>
      {active.map((a, i) => (
        <p key={i}>{a.who} <span className="pill bad">alert level {a.alert.level}</span> since {utc(a.alert.raised_at)}, until {utc(a.alert.expires_at)}</p>
      ))}
    </>
  );
}

/** The accounts among `listed` whose config in force names `watchtower`, read from the node. */
async function namedBy(watchtower: Hex, listed: Hex[]): Promise<Hex[]> {
  const accounts = await node.batch(listed.map((address) => ({ method: "spq_getAccount", params: { address } })));
  return listed.filter((_, i) => (accounts[i] as Account).config?.in_force.watchtowers.includes(watchtower));
}

export default async function AccountPage({
  params,
  searchParams,
}: {
  params: Promise<{ address: string }>;
  searchParams: Promise<{ before?: string }>;
}) {
  const address = (await params).address.toLowerCase();
  // A malformed cursor is ignored rather than passed on (the indexer would refuse it).
  const before = (await searchParams).before?.match(/^\d{1,12}$/)?.[0];
  if (!isHash(address)) notFound();
  const [live, idx] = await Promise.all([
    maybe(node.account(address as Hex)),
    indexer<any>(`account/${address}?limit=50${before ? `&before=${before}` : ""}`),
  ]);
  // An alert is its watchtower's own record: the accounts that name it wait on it.
  const [tip, watchtowers] = await Promise.all([
    live && maybe(node.tip()),
    live?.config ? maybe(Promise.all(live.config.in_force.watchtowers.map((w) => node.account(w)))) : [],
  ]);
  const clients = idx?.named_by.length ? await maybe(namedBy(address, idx.named_by)) : [];
  const history: any[] = idx?.history ?? [];
  const last = history.at(-1);
  return (
    <>
      <section className="card">
        <h1>Account</h1>
        <dl className="kv">
          <dt>Address</dt><dd className="mono">{address}</dd>
          {live ? (
            <>
              <dt>Balance</dt><dd><b>{amount(live.balance)}</b> <span className="note">at height {live.tip.height}, read from the node</span></dd>
              <dt>Nonce</dt><dd>{live.nonce}</dd>
              <dt>Record</dt><dd>{live.exists ? "exists" : <span className="pill muted">no record (never received anything)</span>}</dd>
              <dt>Pending</dt><dd>{live.pool_tx ? <TxLink hash={live.pool_tx} /> : "nothing in the pool"}</dd>
            </>
          ) : (
            <><dt>Balance</dt><dd><span className="pill bad">node unreachable</span></dd></>
          )}
          {idx?.rewards?.blocks > 0 && (
            <><dt>Blocks produced</dt><dd>{idx.rewards.blocks} (last at <Link href={`/block/${idx.rewards.last_height}`}>{idx.rewards.last_height}</Link>)</dd></>
          )}
        </dl>
      </section>
      <div className="grid2">
        <section className="card">
          <h2>Account config</h2>
          {live ? <Config config={live.config} /> : <p className="note">Node unreachable.</p>}
        </section>
        <section className="card">
          <h2>Watchtower alerts</h2>
          {live && tip && watchtowers ? <Alerts own={live.alert} watchtowers={watchtowers} now={tip.timestamp} /> : <p className="note">Node unreachable.</p>}
        </section>
      </div>
      {idx?.named_by.length > 0 && clients?.length !== 0 && (
        <section className="card">
          <h2>Accounts that name this watchtower</h2>
          {clients?.map((a) => <div key={a}><AddrLink address={a} /></div>) ?? <p className="note">Node unreachable.</p>}
          <p className="note">An alert has no target: it holds the transfers of every one of them.{idx.named_by.length === 50 && " Only the latest are listed."}</p>
        </section>
      )}
      <section className="card">
        <h2>History</h2>
        {history.length === 0 ? (
          <p className="note">No transaction indexed for this address.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Block</th><th>Age</th><th>Transaction</th><th></th><th>Counterparty</th><th className="num">Amount</th><th className="num">Fee paid</th></tr>
            </thead>
            <tbody>
              {history.map((h) => (
                <tr key={`${h.hash}-${h.direction}`}>
                  <td><Link href={`/block/${h.height}`}>{h.height}</Link></td>
                  <td>{ago(h.timestamp)}</td>
                  <td><TxLink hash={h.hash} /></td>
                  <td>
                    {h.direction === "sent" ? <span className="pill warn">out</span> : <span className="pill ok">in</span>}
                    {h.delayed && <> <DelayedPill state={h.delayed} /></>}
                  </td>
                  <td>{h.action === "alert" ? <>alert{h.alert_level && <> level {h.alert_level}, until {utc(h.alert_expires_at)}</>}</> : h.action === "change_definition" ? "config change" : h.direction === "sent" ? `${h.transfer_count} recipient(s)` : <AddrLink address={h.counterparty} />}</td>
                  <td className="num">{h.amount !== "0" && (h.direction === "sent" ? "−" : "+")}{amount(h.amount)}</td>
                  <td className="num">{h.direction === "sent" ? <Fee value={h.fee_burned === null ? null : String(BigInt(h.fee_burned) + BigInt(h.fee_priority))} /> : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {history.length === 50 && last && <p><Link href={`/account/${address}?before=${last.height}`}>Older →</Link></p>}
        {idx?.rewards?.blocks > 0 && <p className="note">Block rewards and priority fees received as producer are not listed as transactions.</p>}
      </section>
    </>
  );
}


import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DELAYS, isHash, type Account, type Definition, type Hex } from "@zkorp/spq-client";
import { indexer, maybe, node } from "@/lib/data";
import { amount, ago, duration, utc } from "@/lib/format";
import { AddrLink, DelayedPill, Fee, TxLink } from "../../ui";

function Config({ config }: { config: Account["config"] }) {
  const c: Definition = config.in_force;
  const p = config.pending_change;
  return (
    <dl className="kv">
      {([["Transfer", c.transfer_triplets], ["Config change", c.change_config_triplets]] as const).map(([name, rows]) =>
        rows.map((row, i) => <div key={name + i}>
          <dt>{name} #{i}</dt><dd>{row.owner_threshold} of {c.keys?.length ?? 1}{row.guardian_required && " + guardian"} &middot; {duration(DELAYS[row.delay])}</dd>
        </div>))}
      <dt>Guardian</dt><dd>{c.guardian ? <AddrLink address={c.guardian} /> : "none"}</dd>
      <dt>Watchtowers</dt><dd>{c.watchers.length ? c.watchers.map(w => <div key={w}><AddrLink address={w} /></div>) : "none"}</dd>
      {p && <><dt>Pending change</dt><dd>Row {p.triplet_index}, expected at {utc(p.expected_activation_at)}. Transfers blocked until activation.</dd></>}
    </dl>
  );
}

/** The account's own alert (only a watchtower raises one), and those of the watchtowers it names. */
function Alerts({ own, watchtowers }: { own: Account["alert"]; watchtowers: Account[] }) {
  const active = [
    ...(own ? [{ who: "This account", alert: own }] : []),
    ...watchtowers.flatMap((w) => (w.alert ? [{ who: <AddrLink address={w.address} />, alert: w.alert }] : [])),
  ];
  if (!active.length) return <p className="note">No active alert{watchtowers.length ? " from this account's watchtowers" : ""}.</p>;
  return (
    <>
      {active.map((a, i) => (
        <p key={i}>{a.who} <span className="pill bad">alert level {a.alert.level}</span> since {utc(a.alert.raised_at)}, may lower from {utc(a.alert.lowering_allowed_at)}</p>
      ))}
    </>
  );
}

/** The accounts among `listed` whose config in force names `watchtower`, read from the node. */
async function namedBy(watchtower: Hex, listed: Hex[]): Promise<Hex[]> {
  const accounts = await node.batch(listed.map((address) => ({ method: "spq_getAccount", params: { address } })));
  // A failed read is an RpcError: no config.
  return listed.filter((_, i) => (accounts[i] as Partial<Account>).config?.in_force.watchers.includes(watchtower));
}

/** Feed readers find the account's Atom feed from the page itself. */
export async function generateMetadata({ params }: { params: Promise<{ address: string }> }): Promise<Metadata> {
  const address = (await params).address.toLowerCase();
  return isHash(address) ? { alternates: { types: { "application/atom+xml": [{ url: `/account/${address}/feed`, title: "Delayed transfers (Atom)" }] } } } : {};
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
  const watchtowers = live?.config ? await maybe(Promise.all(live.config.in_force.watchers.map(w => node.account(w, live.tip.hash)))) : [];
  const clients = idx?.named_by.length ? await maybe(namedBy(address, idx.named_by)) : [];
  const history: any[] = idx?.history ?? [];
  const last = history.at(-1);
  return (
    <>
      <section className="card">
        <h1>Account</h1>
        <p className="note"><a href={`/account/${address}/feed`}>Atom feed</a> of the delayed transfers this account sends: any feed reader can follow it, no sign-up. It tells nothing in time by itself: a reader polls at its own pace.</p>
        <dl className="kv">
          <dt>Address</dt><dd className="mono">{address}</dd>
          {live ? (
            <>
              <dt>Balance</dt><dd><b>{amount(live.balance)}</b> <span className="note">at height {live.tip.height}, read from the node</span></dd>
              <dt>Nonce</dt><dd>{live.nonce}</dd>
              <dt>Record</dt><dd>{live.exists ? "exists" : <span className="pill muted">no record (never received anything)</span>}</dd>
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
          {live && watchtowers ? <Alerts own={live.alert} watchtowers={watchtowers} /> : <p className="note">Node unreachable.</p>}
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
                  <td>{h.action === "alert" ? <>alert{h.alert_level === 0 && " cleared"}{h.alert_level > 0 && <> level {h.alert_level}, may lower from {utc(h.alert_expires_at)}</>}</> : h.action === "change_definition" ? "config change" : h.direction === "sent" ? `${h.transfer_count} recipient(s)` : <AddrLink address={h.counterparty} />}</td>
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


import Link from "next/link";
import { short, amount, ago } from "@/lib/format";

export function BlockLink({ hash, height }: { hash: string; height?: number }) {
  return (
    <Link href={`/block/${hash}`} className="mono">
      {height ?? short(hash)}
    </Link>
  );
}

export function TxLink({ hash }: { hash: string }) {
  return <Link href={`/tx/${hash}`} className="mono">{short(hash)}</Link>;
}

export function AddrLink({ address }: { address: string }) {
  return <Link href={`/account/${address}`} className="mono">{short(address)}</Link>;
}

export function Canonical({ canonical }: { canonical: number }) {
  return canonical ? <span className="pill ok">canonical</span> : <span className="pill bad">orphaned (reorg)</span>;
}

/** A fee the indexer could not split per transaction is shown as unknown, never guessed. */
export function Fee({ value }: { value: string | null }) {
  return value === null ? <span className="note" title="The API gives only the block's gas; this transaction's share could not be derived">n/a</span> : <>{amount(value)}</>;
}

/** What the indexer knows of a delayed transfer: waiting, released or dropped. */
export function DelayedPill({ state }: { state: string }) {
  return <span className={`pill ${{ released: "ok", dropped: "bad" }[state] ?? "warn"}`}>{state}</span>;
}

export function ReorgTable({ reorgs }: { reorgs: any[] }) {
  if (!reorgs.length) return <p className="note">None since the indexer started.</p>;
  return (
    <table>
      <thead>
        <tr><th>Seen</th><th className="num">Fork height</th><th className="num">Dropped</th><th className="num">Added</th><th>Old tip</th><th>New tip</th><th>Orphaned blocks</th></tr>
      </thead>
      <tbody>
        {reorgs.map((r) => (
          <tr key={r.id}>
            <td>{ago(r.seen_at)}</td>
            <td className="num">{r.fork_height}</td>
            <td className="num">{r.dropped}</td>
            <td className="num">{r.added}</td>
            <td><BlockLink hash={r.old_tip} /></td>
            <td><BlockLink hash={r.new_tip} /></td>
            <td>{(JSON.parse(r.dropped_hashes) as string[]).map((h) => <div key={h}><BlockLink hash={h} /></div>)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function NotExposed({ what }: { what: string }) {
  return <span className="pill muted" title="Not returned by the node's JSON-RPC API">{what}: not exposed by the API</span>;
}

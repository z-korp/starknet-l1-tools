import { redirect } from "next/navigation";
import type { Hex } from "@zkorp/spq-client";
import { indexer, maybe, node } from "@/lib/data";

export default async function Search({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const q = (await searchParams).q ?? "";
  const hit = q.trim() ? await indexer<{ kind: string; id: string } | null>(`search?q=${encodeURIComponent(q)}`) : null;
  if (hit?.kind === "account") {
    // The node can be ahead of the index.
    const status = await maybe(node.transactionStatus(hit.id as Hex));
    if (status && status.status !== "unknown") redirect(`/tx/${hit.id}`);
  }
  if (hit) redirect(`/${hit.kind}/${hit.id}`);
  return (
    <section className="card">
      <h1>Nothing found</h1>
      <p className="note">
        Search takes a block height, or 0x and 64 hex digits: a block hash, a transaction hash or an account address.
      </p>
    </section>
  );
}

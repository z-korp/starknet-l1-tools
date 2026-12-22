import { isHash } from "@zkorp/spq-client";
import { indexer } from "@/lib/data";
import { accountFeed } from "@/lib/feed";

/** The account's delayed transfers as an Atom feed: GET /account/:address/feed. */
export async function GET(request: Request, { params }: { params: Promise<{ address: string }> }) {
  const address = (await params).address.toLowerCase();
  if (!isHash(address)) return new Response("Not an address.\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  // The latest 20 transfers, each with its few events: the feed keeps the newest MAX_ENTRIES of those.
  const page = await indexer<{ transfers: any[] }>(`delayed?sender=${address}&limit=20`);
  // Links are absolute: Host only (a CDN keys its cache on it), never a forwarded host a client could set.
  const url = new URL(request.url);
  const proto = request.headers.get("x-forwarded-proto") === "https" ? "https" : url.protocol.slice(0, -1);
  const host = request.headers.get("host")?.match(/^[a-z0-9.-]+(:\d{1,5})?$/i)?.[0] ?? url.host;
  return new Response(accountFeed(address, `${proto}://${host}`, page?.transfers ?? []), {
    headers: { "content-type": "application/atom+xml; charset=utf-8", "cache-control": "public, max-age=60" },
  });
}

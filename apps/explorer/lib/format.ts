/** Base units with digits grouped by threes. Amounts are u128 decimal strings: never Number(). */
export function amount(a: string | bigint | null | undefined): string {
  if (a === null || a === undefined) return "—";
  return String(a).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function short(hash: string, n = 6): string {
  return hash.length > 2 + 2 * n ? `${hash.slice(0, 2 + n)}…${hash.slice(-n)}` : hash;
}

/** "12 s ago", "3 min ago": relative to `now`, both in seconds since the epoch. */
export function ago(ts: number, now = Math.floor(Date.now() / 1000)): string {
  const d = Math.max(0, now - ts);
  if (d < 60) return `${d} s ago`;
  if (d < 3600) return `${Math.floor(d / 60)} min ago`;
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
  return `${Math.floor(d / 86400)} d ago`;
}

/** A delay in its largest whole unit: "3 min", "2 d"; "none" for 0. */
export function duration(secs: number): string {
  if (secs === 0) return "none";
  const [n, unit] = ([[86400, "d"], [3600, "h"], [60, "min"], [1, "s"]] as const).find(([n]) => secs % n === 0)!;
  return `${secs / n} ${unit}`;
}

export function utc(ts: number): string {
  return new Date(ts * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
}

/** Time left until `ts`: "in 3 min", or "due" once it has passed. */
export function left(ts: number, now = Math.floor(Date.now() / 1000)): string {
  return ts <= now ? "due" : `in ${ago(now, ts).replace(" ago", "")}`;
}

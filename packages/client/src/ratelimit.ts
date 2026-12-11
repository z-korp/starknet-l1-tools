/** Per-client rate limiting shared by the gateway and the explorer. */

/** Token buckets keyed by client; idle entries are dropped so memory stays bounded. */
export class Buckets {
  private map = new Map<string, { tokens: number; at: number }>();
  private capacity: number;
  private perMs: number;
  private now: () => number;
  private maxKeys: number;
  constructor(capacity: number, perMs: number, now: () => number = Date.now, maxKeys = 100_000) {
    this.capacity = capacity;
    this.perMs = perMs;
    this.now = now;
    this.maxKeys = maxKeys;
  }
  take(key: string, n = 1): boolean {
    const t = this.now();
    let b = this.map.get(key);
    if (!b) {
      if (this.map.size >= this.maxKeys) this.sweep(t);
      if (this.map.size >= this.maxKeys) return false; // shed load rather than grow without bound
      b = { tokens: this.capacity, at: t };
      this.map.set(key, b);
    }
    b.tokens = Math.min(this.capacity, b.tokens + (t - b.at) * this.perMs);
    b.at = t;
    if (b.tokens < n) return false;
    b.tokens -= n;
    return true;
  }
  /** Milliseconds until `key` holds `n` tokens again (0 if it already does). */
  waitMs(key: string, n = 1): number {
    const b = this.map.get(key);
    if (!b) return 0;
    const tokens = Math.min(this.capacity, b.tokens + (this.now() - b.at) * this.perMs);
    return tokens >= n ? 0 : Math.ceil((n - tokens) / this.perMs);
  }
  private sweep(t: number) {
    for (const [k, b] of this.map) if (b.tokens + (t - b.at) * this.perMs >= this.capacity) this.map.delete(k);
  }
}

/**
 * The rate-limit key of a client IP: the address itself for IPv4, its /64 for IPv6 (a single
 * client usually holds a whole /64, so keying on the full address would give it billions of buckets).
 */
export function clientKey(ip: string): string {
  ip = ip.trim().toLowerCase();
  const v4 = ip.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) return v4[1];
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(":") + "::/64";
}

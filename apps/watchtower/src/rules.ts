import type { Alert, Transfer } from "@zkorp/spq-client";

export interface Limits {
  /** A transaction that sends at least this share of the balance is large. */
  largePct: number;
  /** Below this share of the balance, a first payment to someone is not worth delaying every client. */
  newRecipientPct: number;
  /** This many transactions of one account within `burstSecs` are a burst. */
  burstCount: number;
  burstSecs: number;
}

/** What the rules know of one delayed transaction of an account that names the watchtower. */
export interface Facts {
  transfers: Transfer[];
  /** The sender's balance now: the transfer is not paid yet. */
  balance: string;
  /** The recipients the sender had never paid. */
  newRecipients: string[];
  /** The sender's delayed transactions in the last `burstSecs`, this one included. */
  recent: number;
}

export interface Finding {
  rule: "large-amount" | "new-recipient" | "burst";
  /** The alert level the rule asks for. */
  level: number;
  why: string;
}

const sum = (transfers: Transfer[]) => transfers.reduce((s, t) => s + BigInt(t.amount), 0n);
/** Amounts are u128: compared as integers, and rounded only to be printed. */
const reaches = (amount: bigint, pct: number, balance: bigint) => amount * 100n >= balance * BigInt(pct);
const share = (amount: bigint, balance: bigint) => (balance ? `${(amount * 100n) / balance}% of the balance` : "more than the balance");

/** Every rule that fires on a transaction; none for an ordinary one. */
export function examine(f: Facts, limits: Limits): Finding[] {
  const balance = BigInt(f.balance);
  const total = sum(f.transfers);
  const toNew = sum(f.transfers.filter((t) => f.newRecipients.includes(t.recipient)));
  const found: Finding[] = [];
  if (reaches(total, limits.largePct, balance)) {
    found.push({ rule: "large-amount", level: 4, why: `sends ${share(total, balance)} (limit ${limits.largePct}%)` });
  }
  if (toNew > 0n && reaches(toNew, limits.newRecipientPct, balance)) {
    found.push({ rule: "new-recipient", level: 3, why: `sends ${share(toNew, balance)} to an address this account never paid (limit ${limits.newRecipientPct}%)` });
  }
  if (f.recent >= limits.burstCount) {
    found.push({ rule: "burst", level: 3, why: `${f.recent} transactions in ${limits.burstSecs} s (limit ${limits.burstCount})` });
  }
  return found;
}

/** Persistent levels never expire. Never lower or clear one automatically. */
export function levelToRaise(active: Alert | null, requestedAt: number, level: number, releaseTime: number, delays: number[]): number {
  if (level < 3 || level > 9 || (active && active.level >= level)) return 0;
  return releaseTime >= requestedAt + delays[level - 1] ? 0 : level;
}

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
    found.push({ rule: "large-amount", level: 2, why: `sends ${share(total, balance)} (limit ${limits.largePct}%)` });
  }
  if (toNew > 0n && reaches(toNew, limits.newRecipientPct, balance)) {
    found.push({ rule: "new-recipient", level: 1, why: `sends ${share(toNew, balance)} to an address this account never paid (limit ${limits.newRecipientPct}%)` });
  }
  if (f.recent >= limits.burstCount) {
    found.push({ rule: "burst", level: 1, why: `${f.recent} transactions in ${limits.burstSecs} s (limit ${limits.burstCount})` });
  }
  return found;
}

/**
 * The level to raise for a transfer requested at `requestedAt` on which a rule asks for `level`, or 0 when there
 * is nothing to raise. `active` is the watchtower's alert, null once it has expired: it only rises, and a higher
 * level still counts from when it was first raised, so it always ends a little before the time asked for. Half of
 * that time is enough not to climb further: each level holds every client longer. `delays` are the network's, level 1 first.
 */
export function levelToRaise(active: Alert | null, requestedAt: number, level: number, releaseTime: number, delays: number[]): number {
  if (releaseTime >= requestedAt + delays[level - 1]) return 0; // it waits that long by itself
  if (!active) return level;
  const until = requestedAt + delays[level - 1] / 2;
  if (active.level >= level && active.expires_at >= until) return 0;
  const enough = delays.findIndex((d, i) => i + 1 >= level && active.raised_at + d >= until) + 1 || delays.length;
  return enough > active.level ? enough : 0;
}

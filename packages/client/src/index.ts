/**
 * Typed client for the Starknet L1 node API: JSON-RPC 2.0 at `POST /v0`, params by name.
 * Normalizes decimal counters, block entries and inclusion results at the RPC boundary.
 */

export type Hex = `0x${string}`;
/** A u128 amount or price, in base units, as a decimal string. */
export type Decimal = string;

export interface TipRef {
  hash: Hex;
  height: number;
}

/** The transaction version this client reads and its signer writes (`spq_getNetwork.tx_versions`). */
export const TX_VERSION = 1;

/** Signature schemes by wire ID (`spq_getNetwork.schemes`), named as the signer names them (ledger_core `SignatureScheme`). */
export const SCHEME_NAMES: Readonly<Record<number, string>> = {
  1: "SLH-DSA-SHA2-128s",
  2: "SLH-BLAKE2s-128s",
  3: "SLH-BLAKE2s-128f",
  4: "SLH-DSA-SHA2-128f",
};

/** Why this client cannot work with the node of `net`, or null when it can. */
export function unsupported(net: Pick<NetworkInfo, "schemes" | "tx_versions">): string | null {
  if (!net.tx_versions?.includes(TX_VERSION)) return `the node takes transaction versions [${net.tx_versions}], not ${TX_VERSION}`;
  const ids = net.schemes;
  if (!Array.isArray(ids) || !ids.length) return "the node must provide at least one signature scheme";
  let previous = 0;
  for (const id of ids) {
    if (!Number.isInteger(id) || !Object.hasOwn(SCHEME_NAMES, id)) return "the node names an unknown signature scheme";
    if (id <= previous) return "the node must list signature schemes in strictly increasing order";
    previous = id;
  }
  return null;
}

/** The names of the network's schemes, in its order: what the signer takes. */
export const schemeNames = (net: Pick<NetworkInfo, "schemes">) => net.schemes.map((id) => SCHEME_NAMES[id]);

/** What the rules of delays, alerts and config changes read. Times in seconds. */
export interface DelayParams {
  max_config_change_tip: Decimal;
  max_alert_tip: Decimal;
  block_release_gas_limit: number;
}

export interface NetworkInfo {
  api_version: string;
  network_id: number;
  genesis_hash: Hex;
  /** The wire IDs of the signature schemes the network accepts, increasing, at least one (SCHEME_NAMES). */
  schemes: number[];
  /** The transaction versions the node accepts, increasing. */
  tx_versions: number[];
  block_interval_secs: number;
  max_future_timestamp_secs: number;
  /** Of all the schemes together, which take them in turn (wallet-core `fundedKey`). */
  funded_accounts: number;
  node_commit: string | null;
  delay_params: DelayParams;
}

export interface Tip {
  hash: Hex;
  height: number;
  timestamp: number;
  next_base_price: Decimal;
}

/** An account's config: who signs, how long its actions wait, and who can make them wait longer. */
export interface Triplet { guardian_required: boolean; owner_threshold: number; delay: number }
export interface Definition {
  keys: { slots: { scheme_type: number; public_key: Hex }[] }[] | null;
  transfer_triplets: Triplet[];
  change_config_triplets: Triplet[];
  guardian: Hex | null;
  watchers: Hex[];
  threshold_as_guardian: number | null;
  threshold_as_watcher: number | null;
}
export interface AccountConfig {
  in_force: Definition;
  pending_change: {
    triplet_index: number;
    proposed_config: Definition;
    requested_at: number;
    own_due_time: number;
    expected_activation_at: number;
  } | null;
}

// ledger_core delay.rs, indexed by tag.
export const DELAYS = [0, 600, 1800, 7200, 21600, 86400, 172800, 345600, 604800, 1209600, 2419200, 4838400];

/** Persistent until changed or cleared. */
export interface Alert {
  level: number;
  raised_at: number;
  lowering_allowed_at: number;
}

export interface Account {
  tip: TipRef;
  address: Hex;
  exists: boolean;
  balance: Decimal;
  nonce: number;
  /** Never absent: an account that changed nothing, or was never seen, has the one key whose hash is its address. */
  config: AccountConfig;
  alert: Alert | null;
}

/** Where a delayed transfer stands at the tip. */
export interface Delayed {
  state: "waiting" | "released" | "dropped";
  reason: "canceled" | "insufficient_funds" | null;
  release_time: number;
  block_hash: Hex | null;
}

export type TxStatus =
  | { tip: TipRef; status: "unknown" }
  | { tip: TipRef; status: "included"; block_hash: Hex; height: number; position: number; depth: number; delayed: Delayed | null };

export interface SubmitResult {
  hash: Hex;
  status: "pool" | "waiting" | "included";
}

export interface Transfer {
  recipient: Hex;
  amount: Decimal;
}

export interface TxBody {
  /** Original index even when some bodies are unavailable. */
  position?: number;
  hash: Hex;
  /** The version its signed body encodes. */
  version: number;
  sender: Hex;
  nonce: number;
  price: Decimal;
  priority: Decimal;
  level?: number;
  triplet_index?: number;
  proposed_config?: Definition;
  action: "transfers" | "change_definition" | "alert";
  transfers: Transfer[];
  /** What the block did with a transfer; `null` for another action or off the current chain. */
  effect: "paid" | "delayed" | null;
  release_time: number | null;
  /** 32 bytes its sender chose, which no rule reads; `null` for none. */
  metadata: Hex | null;
}

/** What a block's release phase did with one delayed transfer. */
export interface Release {
  hash: Hex;
  sender?: Hex;
  outcome: "released" | "rescheduled" | "dropped";
  reason: "canceled" | "insufficient_funds" | null;
  release_time: number | null;
}

export interface Block {
  hash: Hex;
  height: number;
  parent_hash: Hex;
  timestamp: number;
  gas: number;
  base_price: Decimal;
  reward_address: Hex;
  tx_list_commitment: Hex;
  release_commitment: Hex;
  difficulty_target?: Hex;
  raw_aux_pow?: string | null;
  raw_header?: string;
  raw_bodies?: (string | null)[] | null;
  tx_entries?: { tx_hash: Hex; signer_keys_hash?: Hex; sender_signers?: { scheme_type: number; public_key: Hex }[]; guardian_signers?: { scheme_type: number; public_key: Hex }[] }[];
  tx_hashes: Hex[];
  signer_counts: number[];
  /** Available bodies in inclusion order. Compare length with tx_hashes for completeness. */
  transactions?: TxBody[] | null;
  /** Present when asked with `releases: true`; `null` for a block off the current chain. */
  releases?: Release[] | null;
}

export type BlockId = Hex | number | "latest";

/** The node's error codes (docs/DEVNET.md), plus JSON-RPC's own. */
export const ERROR_NAMES: Readonly<Record<number, string>> = {
  1: "MALFORMED_TRANSACTION",
  2: "INVALID_SIGNATURE",
  3: "DUPLICATE_SIGNER",
  4: "INVALID_SIGNATURE_ORDER",
  5: "SIGNATURE_COUNT_MISMATCH",
  6: "UNAUTHORIZED_KEY",
  7: "WRONG_SIGNATURE_SCHEME",
  8: "ROLE_DISABLED",
  9: "INVALID_TRIPLET_INDEX",
  10: "NONCE_EXPIRED",
  11: "NONCE_AHEAD",
  12: "BALANCE_NOT_COVERED",
  13: "PRIORITY_ABOVE_CAP",
  14: "ARITHMETIC_OVERFLOW",
  15: "EMPTY_TRANSFER_LIST",
  16: "ZERO_TRANSFER_AMOUNT",
  17: "TRANSFER_BLOCKED",
  18: "INVALID_ACCOUNT_CONFIG",
  19: "CHANGE_DELAY_LONGER_THAN_PENDING",
  20: "CHANGE_REPLACEMENT_TOO_EARLY",
  21: "INVALID_ALERT_LEVEL",
  22: "ALERT_LEVEL_UNCHANGED",
  23: "ALERT_LOWERING_TOO_EARLY",
  24: "POOL_FULL",
  25: "WAITING_FULL",
  26: "MARGIN_NOT_MET",
  27: "REPLACEMENT_NOT_ALLOWED",
  28: "TIP_MOVED",
  29: "SELF_TRANSFER",
  30: "DUPLICATE_RECIPIENT",
  31: "INVALID_RECIPIENT_ORDER",
  [-32700]: "PARSE_ERROR",
  [-32600]: "INVALID_REQUEST",
  [-32601]: "METHOD_NOT_FOUND",
  [-32602]: "INVALID_PARAMS",
  [-32603]: "INTERNAL_ERROR",
  // The gateway's, not the node's: an HTTP 429 (deploy/README.md).
  [-32005]: "RATE_LIMITED",
};

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  /** Seconds to wait, from a Retry-After header, when the server gave one. */
  readonly retryAfterSecs?: number;
  constructor(code: number, message: string, data?: unknown, retryAfterSecs?: number) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
    this.retryAfterSecs = retryAfterSecs;
  }
  /** The error's name, such as `TIP_MOVED`, or undefined for a code the client does not know. */
  get codeName(): string | undefined {
    return ERROR_NAMES[this.code];
  }
}

export interface Methods {
  spq_getNetwork: { params: undefined; result: NetworkInfo };
  spq_getTip: { params: undefined; result: Tip };
  spq_getAccount: { params: { address: Hex; at?: Hex }; result: Account };
  spq_getBlock: { params: { block_id: BlockId; bodies?: boolean; releases?: boolean; raw?: boolean }; result: Block | null };
  spq_getTransactionStatus: { params: { hash: Hex; at?: Hex }; result: TxStatus };
  spq_submitTransaction: { params: { transaction: Hex }; result: SubmitResult };
}
export type Method = keyof Methods;
export type Call<M extends Method = Method> = { method: M; params?: Methods[M]["params"] };

/** The node refused to answer because the response, a call's or the whole batch's, is above its limit (4 MiB). */
export const isTooLarge = (e: unknown): e is RpcError => e instanceof RpcError && (e.code === -32008 || e.code === -32011);

/** The node's limit on calls in one batch. */
export const MAX_BATCH = 50;

function counter(value: unknown): number {
  const n = Number(value);
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(n)) {
    throw new RangeError("Invalid or unsafe RPC counter: " + value);
  }
  return n;
}

// 817082f calls final outcomes accepted/rejected. Newer nodes use released/dropped.
function releaseOutcome(outcome: unknown): "released" | "dropped" {
  switch (outcome) {
    case "accepted":
    case "released": return "released";
    case "rejected":
    case "dropped": return "dropped";
    default: throw new RangeError("Unknown release outcome: " + outcome);
  }
}

function normalize(method: string, value: any, bodies: boolean) {
  if (value == null) return value;
  const tip = (ref = value.tip) => ({ ...ref, height: counter(ref.height) });
  switch (method) {
    case "spq_getNetwork":
      return { ...value, network_id: counter(value.network_id), funded_accounts: counter(value.funded_accounts ?? "0"),
        block_interval_secs: counter(value.block_interval_secs), max_future_timestamp_secs: counter(value.max_future_timestamp_secs),
        delay_params: { ...value.delay_params, block_release_gas_limit: counter(value.delay_params.block_release_gas_limit) } };
    case "spq_getTip":
      return { ...value, height: counter(value.height), timestamp: counter(value.timestamp) };
    case "spq_getAccount": {
      const p = value.config.pending_change;
      const a = value.alert;
      return { ...value, tip: tip(), nonce: counter(value.nonce),
        config: { ...value.config, pending_change: p && { ...p, requested_at: counter(p.requested_at),
          own_due_time: counter(p.own_due_time), expected_activation_at: counter(p.expected_activation_at) } },
        alert: a && { level: a.level, raised_at: counter(a.level_set_at), lowering_allowed_at: counter(a.level_set_at) + DELAYS[a.level] } };
    }
    case "spq_getTransactionStatus": {
      const i = value.inclusion, d = value.delayed;
      const at = tip(value.head ?? value.tip);
      if (!i) return { tip: at, status: "unknown" };
      return { tip: at, status: "included", block_hash: i.hash, height: counter(i.height), position: i.position,
        depth: counter(i.depth), delayed: d && { state: d.outcome === null ? "waiting" : releaseOutcome(d.outcome),
          release_time: counter(d.release_at ?? d.release_time), reason: d.reason, block_hash: d.release_block?.hash ?? null } };
    }
    case "spq_getBlock": {
      const { tx_entries: entries, ...header } = value;
      return { ...header, tx_entries: entries, height: counter(value.height), timestamp: counter(value.timestamp), gas: counter(value.gas_used),
        tx_hashes: entries.map((e: any) => e.tx_hash),
        signer_counts: bodies ? entries.map((e: any) => e.sender_signers.length + e.guardian_signers.length) : [],
        transactions: !bodies ? undefined : entries.flatMap(({ tx_hash, body, effect }: any, position: number) => !body ? [] : [{
          ...body, position, hash: tx_hash, nonce: counter(body.nonce), transfers: body.transfers ?? [],
          action: body.action === "transfer" ? "transfers" : body.action === "change_config" ? "change_definition" : body.action,
          effect: effect ?? null, release_time: null,
        }]),
        releases: value.releases?.map((r: any) => ({ hash: r.tx_hash, outcome: releaseOutcome(r.outcome), reason: null, release_time: null })) ?? value.releases };
    }
    default: return value;
  }
}

export class SpqClient {
  private nextId = 1;
  readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(url: string, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}) {
    this.url = url;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async call<M extends Method>(method: M, params?: Methods[M]["params"]): Promise<Methods[M]["result"]> {
    const [outcome] = await this.batch([{ method, params } as Call<M>]);
    if (outcome instanceof RpcError) throw outcome;
    return outcome as Methods[M]["result"];
  }

  /**
   * Sends `calls` in batches of at most MAX_BATCH and returns, in order, each result or its
   * RpcError. A transport failure throws, and so does a batch the node refuses as a whole.
   */
  async batch(calls: Call[]): Promise<unknown[]> {
    const out: unknown[] = [];
    for (let i = 0; i < calls.length; i += MAX_BATCH) {
      out.push(...(await this.oneBatch(calls.slice(i, i + MAX_BATCH))));
    }
    return out;
  }

  private async oneBatch(calls: Call[]): Promise<unknown[]> {
    if (calls.length === 0) return [];
    const requests = calls.map((c) => ({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: c.method,
      ...(c.params === undefined ? {} : { params: "block_id" in c.params ? { ...c.params, block_id: String(c.params.block_id) } : c.params }),
    }));
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requests),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      // A proxy in front of the node (deploy/gateway) refuses with an HTTP status and a JSON-RPC error.
      const body = (await response.json().catch(() => null)) as { error?: { code?: unknown; message?: unknown } } | null;
      const retry = Number(response.headers.get("retry-after") ?? NaN);
      const code = typeof body?.error?.code === "number" ? body.error.code : response.status === 429 ? -32005 : -32603;
      const message = typeof body?.error?.message === "string" ? body.error.message : `HTTP ${response.status} from ${this.url}`;
      throw new RpcError(code, message, undefined, Number.isFinite(retry) && retry >= 0 ? retry : undefined);
    }
    const answer: unknown = await response.json();
    const refused = (answer as { id?: unknown; error?: { code: number; message: string; data?: unknown } } | null) ?? {};
    if (!Array.isArray(answer) && refused.error && refused.id == null) {
      throw new RpcError(refused.error.code, refused.error.message, refused.error.data);
    }
    const items = (Array.isArray(answer) ? answer : [answer]) as Array<Record<string, any>>;
    const byId = new Map(items.filter((i) => i && i.id != null).map((i) => [i.id, i]));
    return requests.map((r) => {
      const item = byId.get(r.id);
      if (!item) return new RpcError(-32603, `no answer to ${r.method}`);
      if (item.error) return new RpcError(item.error.code, item.error.message, item.error.data);
      return normalize(r.method, item.result, !!(r.params && "bodies" in r.params && r.params.bodies));
    });
  }

  network() {
    return this.call("spq_getNetwork");
  }
  tip() {
    return this.call("spq_getTip");
  }
  account(address: Hex, at?: Hex) {
    return this.call("spq_getAccount", at ? { address, at } : { address });
  }
  block(block_id: BlockId, bodies = false) {
    return this.call("spq_getBlock", { block_id, bodies });
  }
  transactionStatus(hash: Hex, at?: Hex) {
    return this.call("spq_getTransactionStatus", at ? { hash, at } : { hash });
  }
  submitTransaction(transaction: Hex) {
    return this.call("spq_submitTransaction", { transaction });
  }
}

const HASH = /^0x[0-9a-f]{64}$/;
/** The pool is private. Rotate candidates and let submission decide admission. */
export async function idleAccount(client: SpqClient, addresses: Hex[]): Promise<{ address: Hex; nonce: number } | undefined> {
  if (!addresses.length) return undefined;
  const address = addresses[Math.floor(Math.random() * addresses.length)];
  const { nonce } = await client.account(address);
  return { address, nonce };
}

export function isHash(s: string): s is Hex {
  return HASH.test(s);
}

// Gas schedule of the running node (ledger_core/src/gas.rs). Provisional upstream: kept here
// only to price a transaction the API does not price. shortcut: copied constants, replace by an
// API field once the node returns per-transaction gas.
export const GAS = {
  signature: 50_000,
  balanceChange: 500,
  bodyByte: 16,
  recordCreate: 20_000,
  delayedRow: 20_000,
  /** The body without its action's payload, and with the byte that says it has no metadata. */
  minBodyBytes: 75,
  metadataBytes: 32,
  transferBytes: 48,
} as const;

export interface GasInputs {
  action: TxBody["action"];
  transfers: number;
  /** Total number of sender and guardian signers. */
  signatures: number;
  policy?: Definition;
  delayed: boolean;
  /** Whether it carries metadata. */
  metadata?: boolean;
}

/** AccountPolicy::encoded_size. Proposed policies always supply their logical keys. */
function policyBytes(p: Definition): number {
  if (!p.keys) throw new Error("Missing proposal keys");
  return 7 + p.keys.length + 33 * p.keys.reduce((n, k) => n + k.slots.length, 0)
    + 3 * (p.transfer_triplets.length + p.change_config_triplets.length)
    + 32 * (Number(!!p.guardian) + p.watchers.length)
    + Number(p.threshold_as_guardian !== null) + Number(p.threshold_as_watcher !== null);
}

/** Gas for the decoded action, or a lower bound if the policy is unavailable. */
export function txGas(tx: GasInputs, createdRecords = 0): number {
  const size = tx.action === "change_definition" && tx.policy ? policyBytes(tx.policy) : 0;
  const payloadBytes = { transfers: 2 + tx.transfers * GAS.transferBytes, change_definition: 1 + size, alert: 1 }[tx.action];
  return (
    tx.signatures * GAS.signature + size * 64 +
    (1 + tx.transfers) * GAS.balanceChange +
    (GAS.minBodyBytes + payloadBytes + (tx.metadata ? GAS.metadataBytes : 0)) * GAS.bodyByte +
    (tx.delayed ? GAS.delayedRow : 0) +
    createdRecords * GAS.recordCreate
  );
}

/** Fee split of `gas` units in a block at `basePrice` (ledger_core fee.rs): burned and to the producer. */
export function feeSplit(gas: number, price: Decimal, priority: Decimal, basePrice: Decimal) {
  const base = BigInt(basePrice);
  const above = BigInt(price) - base;
  const prio = above < 0n ? 0n : above < BigInt(priority) ? above : BigInt(priority);
  return { burned: base * BigInt(gas), priority: prio * BigInt(gas) };
}

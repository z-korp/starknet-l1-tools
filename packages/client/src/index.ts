/**
 * Typed client for the Starknet L1 node API: JSON-RPC 2.0 at `POST /v0`, params by name.
 * Shapes follow the node's wire format as-is (snake_case, amounts as decimal strings, hashes as
 * 0x + 64 hex), see docs/rpc-notes.md for real answers.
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
  min_transfer_delay_seconds: number;
  max_transfer_delay_seconds: number;
  max_owner_delay_seconds: number;
  max_recovery_delay_seconds: number;
  /** The delay of each alert level, level 1 first. */
  alert_delays_seconds: number[];
  /** The whitelist: the only accounts a config may name as watchtowers. */
  watchtowers: Hex[];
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
export interface Definition {
  key_hashes: Hex[];
  threshold: number;
  transfer_delay_seconds: number;
  owner_delay_seconds: number;
  /** `null` when the guardian alone changes nothing. */
  recovery_delay_seconds: number | null;
  watchtowers: Hex[];
  guardian: Hex | null;
}

export interface PendingChange {
  /** The fields the change sets, and no other. */
  change: Partial<Definition>;
  signer_set: "owner" | "both" | "guardian";
  requested_at: number;
  own_due_time: number;
  /** Until when watchtower alerts hold it, or `null`. */
  held_until: number | null;
  due: boolean;
}

export interface AccountConfig {
  timestamp: number;
  stored: Definition;
  in_force: Definition;
  cancel_count: number;
  pending_change: PendingChange | null;
  transfers_blocked: boolean;
}

/** An account's last alert: active in a block stamped before `expires_at`. */
export interface Alert {
  level: number;
  raised_at: number;
  expires_at: number;
}

export interface Account {
  tip: TipRef;
  address: Hex;
  exists: boolean;
  balance: Decimal;
  nonce: number;
  /** Never absent: an account that changed nothing, or was never seen, has the one key whose hash is its address. */
  config: AccountConfig;
  pool_tx: Hex | null;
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
  | { tip: TipRef; status: "unknown" | "waiting" }
  | { tip: TipRef; status: "pool"; price_below_base: boolean }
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
  hash: Hex;
  /** The version its signed body encodes. */
  version: number;
  sender: Hex;
  nonce: number;
  price: Decimal;
  priority: Decimal;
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
  sender: Hex;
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
  tx_hashes: Hex[];
  /** The hashes of the keys that signed each transaction, in the order of `tx_hashes`. */
  tx_key_hashes: { owner: Hex | null; guardian: Hex | null }[];
  /** Present when asked with `bodies: true`; `null` if the node does not hold every body. */
  transactions?: TxBody[] | null;
  /** Present when asked with `releases: true`; `null` for a block off the current chain. */
  releases?: Release[] | null;
}

export type BlockId = Hex | number | "latest";

/** The node's error codes (docs/DEVNET.md), plus JSON-RPC's own. */
export const ERROR_NAMES: Readonly<Record<number, string>> = {
  1: "MALFORMED_TRANSACTION",
  2: "INVALID_SIGNATURE",
  3: "NEVER_INCLUDABLE",
  4: "NONCE_EXPIRED",
  5: "NONCE_AHEAD",
  7: "BALANCE_NOT_COVERED",
  8: "POOL_FULL",
  9: "MARGIN_NOT_MET",
  10: "WAITING_FULL",
  11: "RULE_NOT_MET",
  20: "TIP_MOVED",
  21: "BROKEN_STATE",
  31: "TRANSFER_BLOCKED",
  32: "CHANGE_WEAKER_THAN_PENDING",
  33: "CHANGE_INSIDE_SPACING",
  34: "SIGNER_SET_NOT_ALLOWED",
  35: "PRIORITY_ABOVE_CAP",
  36: "WATCHTOWER_NOT_ON_WHITELIST",
  37: "CONFIG_NAMES_ITSELF",
  38: "ALERT_LEVEL_NAMES_NO_STEP",
  39: "ALERT_NOT_ABOVE_ACTIVE",
  41: "RECOVERY_OFF",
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
  spq_getBlock: { params: { block_id: BlockId; bodies?: boolean; releases?: boolean }; result: Block | null };
  spq_getTransactionStatus: { params: { hash: Hex; at?: Hex }; result: TxStatus };
  spq_submitTransaction: { params: { transaction: Hex }; result: SubmitResult };
}
export type Method = keyof Methods;
export type Call<M extends Method = Method> = { method: M; params?: Methods[M]["params"] };

/** The node refused to answer because the response, a call's or the whole batch's, is above its limit (4 MiB). */
export const isTooLarge = (e: unknown): e is RpcError => e instanceof RpcError && (e.code === -32008 || e.code === -32011);

/** The node's limit on calls in one batch. */
export const MAX_BATCH = 50;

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
      ...(c.params === undefined ? {} : { params: c.params }),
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
      return item.result;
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
/** Whether `s` is a hash or an address as the node writes them: 0x and 64 lowercase hex digits. */
/**
 * The first of `addresses` with no transaction in the pool, and its nonce, read in one batch; or
 * undefined if every one is busy. The node holds one transaction per account until a block includes
 * it: a second one from a busy account is refused (MARGIN_NOT_MET at the same nonce, NONCE_AHEAD
 * at the next), so payers that serve many people, such as the devnet faucet, rotate over several.
 */
export async function idleAccount(client: SpqClient, addresses: Hex[]): Promise<{ address: Hex; nonce: number } | undefined> {
  const accounts = await client.batch(addresses.map((address) => ({ method: "spq_getAccount" as const, params: { address } })));
  const i = accounts.findIndex((a) => !(a instanceof RpcError) && !(a as Account).pool_tx);
  return i < 0 ? undefined : { address: addresses[i], nonce: (accounts[i] as Account).nonce };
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
  minBodyBytes: 84,
  metadataBytes: 32,
  transferBytes: 48,
} as const;

export interface GasInputs {
  action: TxBody["action"];
  transfers: number;
  /** One, or two when the guardian signs too. */
  signatures: number;
  delayed: boolean;
  /** Whether it carries metadata. */
  metadata?: boolean;
}

/**
 * Gas of a transaction that creates (or, delayed, pays for) `createdRecords` account records
 * (ledger_core `action_gas`). For `change_definition` it is a lower bound: the API does not give
 * the change, whose bytes and resulting definition are charged too.
 */
export function txGas(tx: GasInputs, createdRecords = 0): number {
  const payloadBytes = { transfers: 1 + tx.transfers * GAS.transferBytes, change_definition: 7, alert: 1 }[tx.action];
  return (
    tx.signatures * GAS.signature +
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

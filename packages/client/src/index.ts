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

export interface NetworkInfo {
  api_version: string;
  network_id: number;
  genesis_hash: Hex;
  scheme: string;
  tx_format: string;
  block_interval_secs: number;
  max_future_timestamp_secs: number;
  funded_accounts: number;
  node_commit: string | null;
}

export interface Tip {
  hash: Hex;
  height: number;
  timestamp: number;
  next_base_price: Decimal;
}

export interface Account {
  tip: TipRef;
  address: Hex;
  exists: boolean;
  balance: Decimal;
  nonce: number;
  pool_tx: Hex | null;
}

export type TxStatus =
  | { tip: TipRef; status: "unknown" | "waiting" }
  | { tip: TipRef; status: "pool"; price_below_base: boolean }
  | { tip: TipRef; status: "included"; block_hash: Hex; height: number; position: number; depth: number };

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
  sender: Hex;
  nonce: number;
  price: Decimal;
  priority: Decimal;
  transfers: Transfer[];
  definition: Hex | null;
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
  tx_hashes: Hex[];
  /** Present when asked with `bodies: true`; `null` if the node does not hold every body. */
  transactions?: TxBody[] | null;
}

export type BlockId = Hex | number | "latest";

/** The node's error codes (docs/DEVNET.md), plus JSON-RPC's own. */
export const ERROR_NAMES: Readonly<Record<number, string>> = {
  1: "MALFORMED_TRANSACTION",
  2: "INVALID_SIGNATURE",
  3: "NEVER_INCLUDABLE",
  4: "NONCE_EXPIRED",
  5: "NONCE_AHEAD",
  6: "GAS_ABOVE_MAX",
  7: "BALANCE_NOT_COVERED",
  8: "POOL_FULL",
  9: "MARGIN_NOT_MET",
  10: "WAITING_FULL",
  20: "TIP_MOVED",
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
  spq_getBlock: { params: { block_id: BlockId; bodies?: boolean }; result: Block | null };
  spq_getTransactionStatus: { params: { hash: Hex; at?: Hex }; result: TxStatus };
  spq_submitTransaction: { params: { transaction: Hex }; result: SubmitResult };
}
export type Method = keyof Methods;
export type Call<M extends Method = Method> = { method: M; params?: Methods[M]["params"] };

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
   * RpcError. A transport failure throws.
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
  definitionByte: 64,
  minBodyBytes: 80,
  transferBytes: 48,
} as const;

/** Gas of `tx` if it creates `createdRecords` account records (ledger_core `tx_gas`). */
export function txGas(tx: Pick<TxBody, "transfers" | "definition">, createdRecords = 0): number {
  const defBytes = tx.definition ? (tx.definition.length - 2) / 2 : 0;
  const bodyBytes = GAS.minBodyBytes + tx.transfers.length * GAS.transferBytes + defBytes;
  return (
    GAS.signature +
    (1 + tx.transfers.length) * GAS.balanceChange +
    bodyBytes * GAS.bodyByte +
    createdRecords * GAS.recordCreate +
    defBytes * GAS.definitionByte
  );
}

/** Fee split of `gas` units in a block at `basePrice` (ledger_core fee.rs): burned and to the producer. */
export function feeSplit(gas: number, price: Decimal, priority: Decimal, basePrice: Decimal) {
  const base = BigInt(basePrice);
  const above = BigInt(price) - base;
  const prio = above < 0n ? 0n : above < BigInt(priority) ? above : BigInt(priority);
  return { burned: base * BigInt(gas), priority: prio * BigInt(gas) };
}

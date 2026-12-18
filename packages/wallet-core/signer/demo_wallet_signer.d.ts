/* tslint:disable */
/* eslint-disable */

/**
 * A devnet account's signing key with the account it signs for, held in the browser's memory.
 * This type gives JavaScript the address and the public key and not the signing key, but
 * JavaScript made the key from a seed it holds (or from a funded account's public seed), so
 * the key is no secret from the page. The signer worker keeps every key it loads until the
 * worker ends, so it never calls `free()`; a caller that drops a key early frees it with
 * `free()`.
 */
export class WalletKey {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * The action `request_json` asks for, signed by this key as the owner of its own account
     * and by `guardian`'s as its guardian: what the signer set `both` carries. A request of
     * another set is signed as [`Self::sign_action`] signs it, without `guardian`.
     */
    coSignAction(request_json: string, guardian: WalletKey): string;
    /**
     * The account of the key that `seed_hex` (`0x` and the scheme's seed length in hex, drawn
     * at random by the browser) gives under the scheme named `scheme_name`: an account made
     * in the wallet, a single-key account derived from its key.
     */
    static fromSeed(scheme_name: string, seed_hex: string): WalletKey;
    /**
     * Funded account `index` of the devnet with network id `network` and signature
     * schemes in the order reported by the node. Its initial policy depends on
     * `block_interval_secs`, `min_transfer_delay_secs` and `max_transfer_delay_secs`.
     *
     * # Errors
     *
     * An empty scheme list, unknown schemes, scheme tags that do not strictly
     * increase, inverted delay bounds or a maximum delay of more than 365 days.
     */
    static funded(network: bigint, index: number, scheme_names: string[], block_interval_secs: bigint, min_transfer_delay_secs: bigint, max_transfer_delay_secs: bigint): WalletKey;
    /**
     * The cost of the action `request_json` (an `ActionRequest`) asks for, in the state
     * `context_json` (a `PreviewContext`) describes: an `ActionPreview` as JSON. Amounts are
     * decimal strings.
     */
    previewAction(request_json: string, context_json: string): string;
    /**
     * Owner-signed setup for a fresh guarded account, in the changeDefinition wire format.
     */
    setupChange(): string;
    /**
     * The action `request_json` (an `ActionRequest`) asks for, signed by this key alone: a
     * `SignedAction` as JSON. The key signs as the owner of its own account for the signer
     * set `owner`, and as the guardian of the request's `sender` for `guardian`, a recovery.
     * The set `both` needs the guardian's key too ([`Self::co_sign_action`]).
     */
    signAction(request_json: string): string;
    /**
     * The account's address, `0x` and 64 hex digits.
     */
    readonly address: string;
    /**
     * The requested guardian, `0x` hex, which co-signs its transfers; `undefined` for none.
     */
    readonly guardian: string | undefined;
    /**
     * The public key, `0x` hex.
     */
    readonly publicKey: string;
    /**
     * The signature scheme, as its standard names it.
     */
    readonly scheme: string;
}

/**
 * The most gas one block may use (`ledger_core::BLOCK_GAS_LIMIT`): what the chain panel
 * measures a block's fill against, since the API does not report it.
 */
export function blockGasLimit(): bigint;

/**
 * The transaction `raw_hex` encodes, as a `TransactionView` in JSON.
 */
export function decodeTransaction(raw_hex: string): string;

/**
 * How many bytes a seed of the scheme named `scheme_name` has: what the browser draws for a
 * new account.
 */
export function seedLength(scheme_name: string): number;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_walletkey_free: (a: number, b: number) => void;
    readonly blockGasLimit: () => bigint;
    readonly decodeTransaction: (a: number, b: number) => [number, number, number, number];
    readonly seedLength: (a: number, b: number) => [number, number, number];
    readonly walletkey_address: (a: number) => [number, number];
    readonly walletkey_coSignAction: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly walletkey_fromSeed: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly walletkey_funded: (a: bigint, b: number, c: number, d: number, e: bigint, f: bigint, g: bigint) => [number, number, number];
    readonly walletkey_guardian: (a: number) => [number, number];
    readonly walletkey_previewAction: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly walletkey_publicKey: (a: number) => [number, number];
    readonly walletkey_scheme: (a: number) => [number, number];
    readonly walletkey_setupChange: (a: number) => [number, number, number, number];
    readonly walletkey_signAction: (a: number, b: number, c: number) => [number, number, number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

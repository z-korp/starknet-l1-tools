> Historical notes for the previous node. See [the 817082f port](upstream-817082f.md) for the current formats.

# Starknet L1 node API: real answers

Captured on 2026-12-18 from a local devnet built from `starkware-libs/starknet-l1` at commit
`ab3dfac` (`devnet/Dockerfile`, `docker run -p 9545:9545 -e TX_SIMULATOR_ACCOUNTS=234 spq-devnet-local 3`), after
the watchtower's demonstration (`npm run e2e:watchtower`), API on `http://127.0.0.1:9545/v0`. Transactions were signed
with the upstream demo-wallet signer (`devtools/demo-wallet/signer`, built to WebAssembly). Earlier answers, of the
previous formats (`tx_format: "action_v1"`, commit `394f72f`, `"action"`, commit `e3c2130`, and `"transfer"`, commit
`3de81e7`), are in this file's history.

## What we learned

- **Transport.** JSON-RPC 2.0, `POST /v0`, params by name, batches up to 50 calls. Every answer is HTTP 200,
  errors included; the error is in the body. `GET /health` gives `{"status":"ok","tip_height":81,"peers":4}`.
- **Formats.** Hashes and addresses: `0x` + 64 lowercase hex. Amounts and prices: decimal strings (u128).
  Heights, timestamps (Unix seconds), nonces, versions and gas: JSON numbers.
- **`spq_getNetwork`** gives `api_version` (still `0.1.0`: it does not change with the transaction format, so
  **check `tx_versions`**, the transaction versions the node accepts, now `[1]`), `network_id`, `genesis_hash`,
  `block_interval_secs`, `funded_accounts`, and `delay_params`: the bounds of the delays, the alert steps, the
  watchtower whitelist and the priority caps. `node_commit` is `null` unless the build was given `SPQ_NODE_COMMIT`.
  Nothing about difficulty, block reward or gas limits. `tx_format`, `scheme` and `time_grid_seconds` are gone.
- **`schemes`** lists the signature schemes the network accepts by their wire ID, increasing: 1 SLH-DSA-SHA2-128s,
  2 SLH-BLAKE2s-128s, 3 SLH-BLAKE2s-128f, 4 SLH-DSA-SHA2-128f (`ledger_core` `SignatureScheme::tag`). The funded
  accounts of a network with several take them in turn: account `i` has the scheme at `i mod k`. This devnet has one.
- **`spq_getTip`** gives the tip and `next_base_price`. No total work, no difficulty, no proven height.
- **`spq_getBlock`** takes `block_id` = hash, height on the current chain, or `"latest"`. `bodies: true` adds the
  decoded bodies, each with its `version`, its `metadata` (32 bytes the sender chose, or `null`), its `action`
  (`transfers`, `change_definition`, `alert`) and, for a transfer, its `effect` (`paid`, or `delayed` with a
  `release_time`). `releases: true` adds what the block did with the delayed transfers that were due: `released`,
  `rescheduled` or `dropped`. `raw: true` adds the canonical bytes of the header (`raw_header`, with the difficulty
  target) and of each body (`raw_bodies`). A block's `gas` does not count the releases. An unknown hash answers
  `result: null`, not an error. **Not returned:** the Bitcoin-format AuxPoW seal, the per-transaction gas and fee,
  the block reward, the signatures, whether the block is covered by a proof, and **what a `change_definition`
  changes or an `alert`'s level** (only the action's name; both are in its raw body).
- **`spq_getAccount`** gives `exists`, `balance`, `nonce`, `pool_tx`, the `tip` it read at, the account's `config`
  (never absent: an account that changed nothing, or was never seen, has one key, the one whose hash is its address, and
  no delay) and its last `alert`. `config.in_force` is what
  applies now: a change that is due is in force before it is written to `config.stored`. `at` (a block hash) pins
  the read to that tip, and fails with `TIP_MOVED` (code 20) if the tip moved: there is **no historical read**,
  and no list of an account's waiting transfers.
- **`spq_getTransactionStatus`** gives `unknown` / `pool` (+`price_below_base`) / `waiting` / `included`
  (+`block_hash`, `height`, `position`, `depth`, 1 = in the tip, and `delayed`: where its delayed transfer stands).
  It knows only the current chain and the pool: a transaction dropped by a reorg goes back to `unknown` unless the
  node re-pools it.
- **`spq_submitTransaction`** takes the canonical encoding as hex and answers `{hash, status}`: 8,023 bytes for one
  transfer, an account's first transaction included. The encoding starts with the body, whose first byte is its
  version: there is no kind byte any more. Re-submitting the same bytes is idempotent (same answer). Malformed bytes
  give code 1 with a decoder `reason`.
- **Addresses** are the hash of the public key with its scheme. The address stays when the account's config changes.
- **Alerts act when a transfer is due.** When a watchtower raises one, the `release_time` of the transfers already
  queued does not move. The block that would have released such a transfer reschedules it to its request time plus
  the alert's step, a few seconds before the alert's end when the alert came after the request. A transfer requested
  during the alert gets its request time plus the step at once, even from an account with no delay. Deadlines are
  exact seconds: nothing is rounded to a grid any more.
- **Gas checks out.** One transfer to an existing record costs 53,128 (50,000 signature + 500 + 500 per transfer +
  133 bytes × 16), plus 32 × 16 with metadata, 20,000 per new record and 20,000 if it is delayed. In the capture, 5
  blocks matched their `gas` exactly, none contradicted it, and 68 held a config change, which cannot be checked. The indexer relies on that
  to split fees per transaction (`packages/client` `txGas`, `feeSplit`); the gas of a config change cannot be
  computed from the decoded block.
- **Unknown method** is `-32601 Method not found`; bad params are `-32602 Invalid params` with a readable
  `data` string. There is no history, no search, no subscription: hence `apps/indexer`.
- **Block reward and priority fees** go to `reward_address`, chosen by the miner. The devnet's miners pay the
  addresses `0x…01`, `0x…02`, `0x…03` (producer numbers), not key hashes.

## Captured requests and answers

Long lists are cut with `…`.

### spq_getNetwork

```json
// request
{"jsonrpc":"2.0","id":1,"method":"spq_getNetwork"}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "api_version": "0.1.0",
    "network_id": 1,
    "genesis_hash": "0xb7ef3561cd8fd4e74b8469edfe95c1d090149e9866e9d454f21f84ebe608da93",
    "schemes": [
      2
    ],
    "tx_versions": [
      1
    ],
    "block_interval_secs": 10,
    "max_future_timestamp_secs": 60,
    "funded_accounts": 256,
    "node_commit": null,
    "delay_params": {
      "min_transfer_delay_seconds": 180,
      "max_transfer_delay_seconds": 172800,
      "max_owner_delay_seconds": 31536000,
      "max_recovery_delay_seconds": 31536000,
      "alert_delays_seconds": [
        300,
        600,
        1200
      ],
      "watchtowers": [
        "0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1",
        "0xbfc46a55d74668a2ac93821f3286804a74353d84b2c8f3a66a8ae9193fbb4027",
        "0xc2d4c0b0ab67375548b3d6f18dfbc82e38109340770109a90e7cdf0d1e4d8641"
      ],
      "max_config_change_tip": "1000",
      "max_alert_tip": "1000",
      "block_release_gas_limit": 30000000
    }
  }
}
```

### spq_getTip

```json
// request
{"jsonrpc":"2.0","id":2,"method":"spq_getTip"}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
    "height": 81,
    "timestamp": 1797586756,
    "next_base_price": "1"
  }
}
```

### spq_getBlock (bodies, each with its `version` and `metadata`)

```json
// request
{"jsonrpc":"2.0","id":3,"method":"spq_getBlock","params":{"block_id":18,"bodies":true}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "hash": "0xe6779e1bb5c2f6be833e50413ff2fc98acea0a135462d805c565282c76aa3fc5",
    "height": 18,
    "parent_hash": "0x652b39af1174d6836cae436996e3d73c183db27daa0bce30525fec1c2d3c03b1",
    "timestamp": 1797586311,
    "gas": 185988,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "tx_list_commitment": "0x05e535a0bea07dd45d528b5fee634af179c455d0153ae29def5de7051bbe965a",
    "release_commitment": "0x53e0f026b68817cf0d19153f014b4a6edfdce94e53f863691a2e095bd0b31c9d",
    "tx_hashes": [
      "0x11ea1efee16c67c545aaad39d174dd599151da02c54f83ee2eed415f9a46406f",
      "0x2ba103dc322cce7ef7708a4e1ad66f56d52e96a8892f6a2af2211451c9288a75",
      "… (1 more)"
    ],
    "tx_key_hashes": [
      {
        "owner": "0x69fb0f843e5c4a3f68a46ddad1f8f7b4d2a070fb013783ec8805697a32e7e182",
        "guardian": null
      },
      {
        "owner": "0xd4a102d6202618c4b535bd65594b00bb97d6691a3627b11cc13d419d0142495c",
        "guardian": null
      },
      "… (1 more)"
    ],
    "transactions": [
      {
        "hash": "0x11ea1efee16c67c545aaad39d174dd599151da02c54f83ee2eed415f9a46406f",
        "version": 1,
        "sender": "0x69fb0f843e5c4a3f68a46ddad1f8f7b4d2a070fb013783ec8805697a32e7e182",
        "nonce": 0,
        "price": "14",
        "priority": "12",
        "action": "change_definition",
        "transfers": [],
        "effect": null,
        "release_time": null,
        "metadata": null
      },
      {
        "hash": "0x2ba103dc322cce7ef7708a4e1ad66f56d52e96a8892f6a2af2211451c9288a75",
        "version": 1,
        "sender": "0xd4a102d6202618c4b535bd65594b00bb97d6691a3627b11cc13d419d0142495c",
        "nonce": 0,
        "price": "11",
        "priority": "9",
        "action": "transfers",
        "transfers": [
          {
            "recipient": "0x9281eae4f2bd937b1c3d53e8252965e16b60be7414f606ceec35cea988467b97",
            "amount": "69"
          }
        ],
        "effect": "paid",
        "release_time": null,
        "metadata": null
      },
      "… (1 more)"
    ]
  }
}
```

### spq_getBlock (by height, bodies: transfers paid at once and delayed)

```json
// request
{"jsonrpc":"2.0","id":4,"method":"spq_getBlock","params":{"block_id":81,"bodies":true}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 4,
  "result": {
    "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
    "height": 81,
    "parent_hash": "0x0003deee2f6dcfe2e5a4029366b6ccfec899f206e09deddaf623c95c7d9916d4",
    "timestamp": 1797586756,
    "gas": 996840,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000002",
    "tx_list_commitment": "0x271d87ade3aafa333b9f840b2b641344017e184150025708ff4d7a3908f1509a",
    "release_commitment": "0x53e0f026b68817cf0d19153f014b4a6edfdce94e53f863691a2e095bd0b31c9d",
    "tx_hashes": [
      "0xda7267731303aae029de605f9a8cd5bebb1a3bc34b3719a4fd8f5286cffae704",
      "0x4f6cde37d821c2bee25914daf374591bab333b809335a8d5f1835e581101cd63",
      "… (10 more)"
    ],
    "tx_key_hashes": [
      {
        "owner": "0x70433e1d44c6a3f3b2fc32c7faef69d8f4725e69bf6893f6621380c6f1590ccf",
        "guardian": null
      },
      {
        "owner": "0x146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b",
        "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
      },
      "… (10 more)"
    ],
    "transactions": [
      {
        "hash": "0xda7267731303aae029de605f9a8cd5bebb1a3bc34b3719a4fd8f5286cffae704",
        "version": 1,
        "sender": "0x70433e1d44c6a3f3b2fc32c7faef69d8f4725e69bf6893f6621380c6f1590ccf",
        "nonce": 1,
        "price": "22",
        "priority": "20",
        "action": "transfers",
        "transfers": [
          {
            "recipient": "0xf542a1de643256ea4577bbf12d8e6bc47b0aa13e570e0f930e7e286157c94132",
            "amount": "35"
          }
        ],
        "effect": "paid",
        "release_time": null,
        "metadata": null
      },
      {
        "hash": "0x4f6cde37d821c2bee25914daf374591bab333b809335a8d5f1835e581101cd63",
        "version": 1,
        "sender": "0x146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b",
        "nonce": 1,
        "price": "21",
        "priority": "19",
        "action": "transfers",
        "transfers": [
          {
            "recipient": "0xa9fe245ed00fe5573bca05028540c22a6564b664e7bbfb86c5a0c2964545344b",
            "amount": "29"
          }
        ],
        "effect": "delayed",
        "release_time": 1797586936,
        "metadata": null
      },
      "… (10 more)"
    ]
  }
}
```

### spq_getBlock (releases)

```json
// request
{"jsonrpc":"2.0","id":5,"method":"spq_getBlock","params":{"block_id":79,"releases":true}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 5,
  "result": {
    "hash": "0xa79561ac9e2e866ec4b8b83349357298278c98c147a00af328da19b138174c7a",
    "height": 79,
    "parent_hash": "0x94e2587ef7a2e559e9ba92cac488575639a47104e09f134d3898d12ea8b178e2",
    "timestamp": 1797586729,
    "gas": 352512,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000003",
    "tx_list_commitment": "0xf8dcf3d010af3c65d11cbf36c6dd6f8ec44eeb451c24573f8d8d4513f9ea49dc",
    "release_commitment": "0xbfb1c60e03ed259a73b9b0eb39e313a80e85743797172b51a64c270b995aa619",
    "tx_hashes": [
      "0x9ddabc15b85163291a7c0640723cf07243b437e85b3593ecc1015e42bbc12422",
      "0xeae324acb8ea2e9fda66567d1f3e551f82b9797979a7514189e63d72c91a2095",
      "… (2 more)"
    ],
    "tx_key_hashes": [
      {
        "owner": "0x7a92e249286082c7bf53168e4b277d7a92d26b087e5a77f4bc3400b260078d54",
        "guardian": null
      },
      {
        "owner": "0x5c9a5f3202121709746b31d3375836807a8bfe6dab3ac510a1c19ca889590949",
        "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
      },
      "… (2 more)"
    ],
    "releases": [
      {
        "hash": "0x9255becb2980b032b7b145450a77b19bb912951aebdd1945aafe81e95eb6f977",
        "sender": "0xaba996617836f79fa506805c04f9035725f1484b4584f798139f7e6248f8ddac",
        "outcome": "rescheduled",
        "reason": null,
        "release_time": 1797587145
      }
    ]
  }
}
```

### spq_getBlock (genesis)

```json
// request
{"jsonrpc":"2.0","id":6,"method":"spq_getBlock","params":{"block_id":0}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 6,
  "result": {
    "hash": "0xb7ef3561cd8fd4e74b8469edfe95c1d090149e9866e9d454f21f84ebe608da93",
    "height": 0,
    "parent_hash": "0x0000000000000000000000000000000000000000000000000000000000000000",
    "timestamp": 1762000000,
    "gas": 0,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "tx_list_commitment": "0xf76375b14682bbfd332570cb5fc6038d1443e34e4d0ad901bce97097c58073fc",
    "release_commitment": "0x53e0f026b68817cf0d19153f014b4a6edfdce94e53f863691a2e095bd0b31c9d",
    "tx_hashes": [],
    "tx_key_hashes": []
  }
}
```

### spq_getBlock (unknown hash)

```json
// request
{"jsonrpc":"2.0","id":7,"method":"spq_getBlock","params":{"block_id":"0xabababababababababababababababababababababababababababababababab"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 7,
  "result": null
}
```

### spq_getAccount (funded sender with a guardian and a delay)

```json
// request
{"jsonrpc":"2.0","id":8,"method":"spq_getAccount","params":{"address":"0x146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 8,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "address": "0x146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b",
    "exists": true,
    "balance": "999999996353237",
    "nonce": 2,
    "config": {
      "timestamp": 1797586756,
      "stored": {
        "key_hashes": [
          "0x146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "in_force": {
        "key_hashes": [
          "0x146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 180,
        "owner_delay_seconds": 180,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
      },
      "cancel_count": 1,
      "pending_change": {
        "change": {
          "key_hashes": [
            "0x146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b"
          ],
          "threshold": 1,
          "transfer_delay_seconds": 180,
          "owner_delay_seconds": 180,
          "recovery_delay_seconds": null,
          "watchtowers": [],
          "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
        },
        "signer_set": "owner",
        "requested_at": 1797586285,
        "own_due_time": 1797586285,
        "held_until": null,
        "due": true
      },
      "transfers_blocked": false
    },
    "pool_tx": null,
    "alert": null
  }
}
```

### spq_getAccount (names a watchtower)

```json
// request
{"jsonrpc":"2.0","id":9,"method":"spq_getAccount","params":{"address":"0xaba996617836f79fa506805c04f9035725f1484b4584f798139f7e6248f8ddac"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 9,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "address": "0xaba996617836f79fa506805c04f9035725f1484b4584f798139f7e6248f8ddac",
    "exists": true,
    "balance": "989394704",
    "nonce": 4,
    "config": {
      "timestamp": 1797586756,
      "stored": {
        "key_hashes": [
          "0xaba996617836f79fa506805c04f9035725f1484b4584f798139f7e6248f8ddac"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 180,
        "owner_delay_seconds": 180,
        "recovery_delay_seconds": null,
        "watchtowers": [
          "0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1"
        ],
        "guardian": null
      },
      "in_force": {
        "key_hashes": [
          "0xaba996617836f79fa506805c04f9035725f1484b4584f798139f7e6248f8ddac"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 180,
        "owner_delay_seconds": 180,
        "recovery_delay_seconds": null,
        "watchtowers": [
          "0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1"
        ],
        "guardian": null
      },
      "cancel_count": 2,
      "pending_change": {
        "change": {},
        "signer_set": "owner",
        "requested_at": 1797586756,
        "own_due_time": 1797586936,
        "held_until": 1797587155,
        "due": false
      },
      "transfers_blocked": true
    },
    "pool_tx": null,
    "alert": null
  }
}
```

### spq_getAccount (a watchtower, after its alert)

```json
// request
{"jsonrpc":"2.0","id":10,"method":"spq_getAccount","params":{"address":"0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 10,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "address": "0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1",
    "exists": true,
    "balance": "999999999896280",
    "nonce": 1,
    "config": {
      "timestamp": 1797586756,
      "stored": {
        "key_hashes": [
          "0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "in_force": {
        "key_hashes": [
          "0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "cancel_count": 0,
      "pending_change": null,
      "transfers_blocked": false
    },
    "pool_tx": null,
    "alert": {
      "level": 2,
      "raised_at": 1797586555,
      "expires_at": 1797587155
    }
  }
}
```

### spq_getAccount (block producer reward address)

```json
// request
{"jsonrpc":"2.0","id":11,"method":"spq_getAccount","params":{"address":"0x0000000000000000000000000000000000000000000000000000000000000001"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 11,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "address": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "exists": true,
    "balance": "60874784",
    "nonce": 0,
    "config": {
      "timestamp": 1797586756,
      "stored": {
        "key_hashes": [
          "0x0000000000000000000000000000000000000000000000000000000000000001"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "in_force": {
        "key_hashes": [
          "0x0000000000000000000000000000000000000000000000000000000000000001"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "cancel_count": 0,
      "pending_change": null,
      "transfers_blocked": false
    },
    "pool_tx": null,
    "alert": null
  }
}
```

### spq_getAccount (never seen)

```json
// request
{"jsonrpc":"2.0","id":12,"method":"spq_getAccount","params":{"address":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 12,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "address": "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
    "exists": false,
    "balance": "0",
    "nonce": 0,
    "config": {
      "timestamp": 1797586756,
      "stored": {
        "key_hashes": [
          "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "in_force": {
        "key_hashes": [
          "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "cancel_count": 0,
      "pending_change": null,
      "transfers_blocked": false
    },
    "pool_tx": null,
    "alert": null
  }
}
```

### spq_getAccount (at an old tip: TIP_MOVED)

```json
// request
{"jsonrpc":"2.0","id":13,"method":"spq_getAccount","params":{"address":"0xaba996617836f79fa506805c04f9035725f1484b4584f798139f7e6248f8ddac","at":"0x45e8e3e5ec9b89c2348b4bd480b02a1acce9a4164f3b9e86be8424c6d65db4e5"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 13,
  "error": {
    "code": 20,
    "message": "TIP_MOVED",
    "data": {
      "tip": {
        "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
        "height": 81
      }
    }
  }
}
```

### spq_getTransactionStatus (included, its transfer moved by an alert, then canceled by a config change)

```json
// request
{"jsonrpc":"2.0","id":14,"method":"spq_getTransactionStatus","params":{"hash":"0x9255becb2980b032b7b145450a77b19bb912951aebdd1945aafe81e95eb6f977"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 14,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "status": "included",
    "block_hash": "0x62b0185cf5ce312e8402c89b983ebaf71bcb0b73ace840c743e915630643425b",
    "height": 56,
    "position": 1,
    "depth": 26,
    "delayed": {
      "state": "dropped",
      "reason": "canceled",
      "release_time": 1797587145,
      "block_hash": null
    }
  }
}
```

### spq_getTransactionStatus (unknown)

```json
// request
{"jsonrpc":"2.0","id":15,"method":"spq_getTransactionStatus","params":{"hash":"0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 15,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "status": "unknown"
  }
}
```

### spq_submitTransaction (garbage bytes)

```json
// request
{"jsonrpc":"2.0","id":16,"method":"spq_submitTransaction","params":{"transaction":"0xdeadbeef"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 16,
  "error": {
    "code": 1,
    "message": "MALFORMED_TRANSACTION",
    "data": {
      "reason": "unknown TransactionVersion tag 222"
    }
  }
}
```

### spq_getBlock (bad params)

```json
// request
{"jsonrpc":"2.0","id":17,"method":"spq_getBlock","params":{"block_id":"zz"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 17,
  "error": {
    "code": -32602,
    "message": "Invalid params",
    "data": "block_id: hex must start with 0x at line 1 column 17"
  }
}
```

### unknown method

```json
// request
{"jsonrpc":"2.0","id":18,"method":"spq_getHistory","params":{"address":"0xaba996617836f79fa506805c04f9035725f1484b4584f798139f7e6248f8ddac"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 18,
  "error": {
    "code": -32601,
    "message": "Method not found"
  }
}
```

### batch of two

```json
// request
[{"jsonrpc":"2.0","id":19,"method":"spq_getTip"},{"jsonrpc":"2.0","id":20,"method":"spq_getBlock","params":{"block_id":1}}]
// HTTP 200
[
  {
    "jsonrpc": "2.0",
    "id": 19,
    "result": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81,
      "timestamp": 1797586756,
      "next_base_price": "1"
    }
  },
  {
    "jsonrpc": "2.0",
    "id": 20,
    "result": {
      "hash": "0x45e8e3e5ec9b89c2348b4bd480b02a1acce9a4164f3b9e86be8424c6d65db4e5",
      "height": 1,
      "parent_hash": "0xb7ef3561cd8fd4e74b8469edfe95c1d090149e9866e9d454f21f84ebe608da93",
      "timestamp": 1797586182,
      "gas": 0,
      "base_price": "1",
      "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000002",
      "tx_list_commitment": "0xf76375b14682bbfd332570cb5fc6038d1443e34e4d0ad901bce97097c58073fc",
      "release_commitment": "0x53e0f026b68817cf0d19153f014b4a6edfdce94e53f863691a2e095bd0b31c9d",
      "tx_hashes": [],
      "tx_key_hashes": []
    }
  }
]
```

### spq_submitTransaction (signed transfer, accepted)

```json
// request (8,023-byte transaction, an account's first, cut)
{"jsonrpc":"2.0","id":21,"method":"spq_submitTransaction","params":{"transaction":"0x010100000000000000bdee02da49106d511ac668f8ee9691a8536fc8d26eb12884cbc8ef3a4c3f94…"}}
// HTTP 200, same answer when the same bytes are sent again
{
  "jsonrpc": "2.0",
  "id": 21,
  "result": {
    "hash": "0x2282078866f03b6fed3f0a1937daece768384c62d7eb28f6631f7cc8709aa42c",
    "status": "pool"
  }
}
```

### spq_getTransactionStatus (in the pool)

```json
// request
{"jsonrpc":"2.0","id":22,"method":"spq_getTransactionStatus","params":{"hash":"0x2282078866f03b6fed3f0a1937daece768384c62d7eb28f6631f7cc8709aa42c"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 22,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "status": "pool",
    "price_below_base": false
  }
}
```

### spq_getAccount (with pool_tx)

```json
// request
{"jsonrpc":"2.0","id":23,"method":"spq_getAccount","params":{"address":"0xbdee02da49106d511ac668f8ee9691a8536fc8d26eb12884cbc8ef3a4c3f94f4"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 23,
  "result": {
    "tip": {
      "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
      "height": 81
    },
    "address": "0xbdee02da49106d511ac668f8ee9691a8536fc8d26eb12884cbc8ef3a4c3f94f4",
    "exists": true,
    "balance": "1000000000000000",
    "nonce": 0,
    "config": {
      "timestamp": 1797586756,
      "stored": {
        "key_hashes": [
          "0xbdee02da49106d511ac668f8ee9691a8536fc8d26eb12884cbc8ef3a4c3f94f4"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "in_force": {
        "key_hashes": [
          "0xbdee02da49106d511ac668f8ee9691a8536fc8d26eb12884cbc8ef3a4c3f94f4"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 0,
        "owner_delay_seconds": 0,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": null
      },
      "cancel_count": 0,
      "pending_change": null,
      "transfers_blocked": false
    },
    "pool_tx": "0x2282078866f03b6fed3f0a1937daece768384c62d7eb28f6631f7cc8709aa42c",
    "alert": null
  }
}
```

### spq_getBlock (raw: canonical bytes of the header and the bodies)

```json
// request
{"jsonrpc":"2.0","id":24,"method":"spq_getBlock","params":{"block_id":"0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738","raw":true}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 24,
  "result": {
    "hash": "0xdd1ca65afc052fe7f959b24b8b6f61926fe1d1436fd114f7a190be0a9e576738",
    "height": 81,
    "parent_hash": "0x0003deee2f6dcfe2e5a4029366b6ccfec899f206e09deddaf623c95c7d9916d4",
    "timestamp": 1797586756,
    "gas": 996840,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000002",
    "tx_list_commitment": "0x271d87ade3aafa333b9f840b2b641344017e184150025708ff4d7a3908f1509a",
    "release_commitment": "0x53e0f026b68817cf0d19153f014b4a6edfdce94e53f863691a2e095bd0b31c9d",
    "tx_hashes": [
      "0xda7267731303aae029de605f9a8cd5bebb1a3bc34b3719a4fd8f5286cffae704",
      "0x4f6cde37d821c2bee25914daf374591bab333b809335a8d5f1835e581101cd63",
      "… (10 more)"
    ],
    "tx_key_hashes": [
      {
        "owner": "0x70433e1d44c6a3f3b2fc32c7faef69d8f4725e69bf6893f6621380c6f1590ccf",
        "guardian": null
      },
      {
        "owner": "0x146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b",
        "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
      },
      "… (10 more)"
    ],
    "raw_header": "0x0003deee2f6dcfe2e5a4029366b6ccfec899f206e09deddaf623c95c7d9916d4271d87ade3aafa333b9f840b2b641344017e184150025708ff4d7a3908f1509a53e0f026b68817cf0d19153f014b4a6edfdce94e53f863691a2e095bd0b31c9de8350f00000000000100000000000000000000000000000000000000000000000000000000000000000000000000000244ff246b00000000e9541e1d",
    "raw_bodies": [
      "0x01010000000000000070433e1d44c6a3f3b2fc32c7faef69d8f4725e69bf6893f6621380c6f1590ccf01000000000000001600000000000000000000000000000014000000000000000000000000000000000001f542a1de643256ea4577bbf12d8e6bc47b0aa13e570e0f930e7e286157c941322300000000000000000000000000000000",
      "0x010100000000000000146638d4fabc16d015b56c65bc7bde6a588b0f3b512778732364a43d1bc2342b01000000000000001500000000000000000000000000000013000000000000000000000000000000010001a9fe245ed00fe5573bca05028540c22a6564b664e7bbfb86c5a0c2964545344b1d00000000000000000000000000000000",
      "… (10 more)"
    ]
  }
}
```


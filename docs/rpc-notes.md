# Starknet L1 node API: real answers

Captured on 2026-12-17 from a local devnet built from `starkware-libs/starknet-l1` at commit
`394f72f` (`devnet/Dockerfile`, `docker run -p 9545:9545 -e TX_SIMULATOR_ACCOUNTS=234 spq-devnet-local 3`), after
the watchtower's demonstration (`npm run e2e:watchtower`), API on `http://127.0.0.1:9545/v0`. Transactions were signed
with the upstream demo-wallet signer (`devtools/demo-wallet/signer`, built to WebAssembly). Earlier answers, of the
previous formats (`tx_format: "action"`, commit `e3c2130`, and `"transfer"`, commit `3de81e7`), are in this file's
history.

## What we learned

- **Transport.** JSON-RPC 2.0, `POST /v0`, params by name, batches up to 50 calls. Every answer is HTTP 200,
  errors included; the error is in the body. `GET /health` gives `{"status":"ok","tip_height":196,"peers":4}`.
- **Formats.** Hashes and addresses: `0x` + 64 lowercase hex. Amounts and prices: decimal strings (u128).
  Heights, timestamps (Unix seconds), nonces and gas: JSON numbers.
- **`spq_getNetwork`** gives `api_version` (still `0.1.0`: it did not change with the transaction format, so
  **check `tx_format`**, now `"action_v1"`), `network_id`, `genesis_hash`, `block_interval_secs`,
  `funded_accounts`, and `delay_params`: the bounds of the delays, the alert steps, the watchtower whitelist and
  the priority caps. `node_commit` is `null` unless the build was given `SPQ_NODE_COMMIT`. Nothing about
  difficulty, block reward or gas limits.
- **`schemes`** lists the signature schemes the network accepts, in tag order; `scheme` is the first. The funded
  accounts of a network with several take them in turn: account `i` has scheme `i mod k`. This devnet has one.
- **`spq_getTip`** gives the tip and `next_base_price`. No total work, no difficulty, no proven height.
- **`spq_getBlock`** takes `block_id` = hash, height on the current chain, or `"latest"`. `bodies: true` adds the
  decoded bodies, each with its `action` (`transfers`, `change_definition`, `alert`) and, for a transfer, its
  `effect` (`paid`, or `delayed` with a `release_time`). `releases: true` adds what the block did with the delayed
  transfers that were due: `released`, `rescheduled` or `dropped`. A block's `gas` does not count those releases.
  An unknown hash answers `result: null`, not an error. **Not returned:** the Bitcoin-format AuxPoW seal,
  target/work, the per-transaction gas and fee, the block reward, the signatures, whether the block is covered by a
  proof, and **what a `change_definition` changes or an `alert`'s level** (only the action's name).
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
- **`spq_submitTransaction`** takes the canonical encoding as hex and answers `{hash, status}`: 8,026 bytes for one
  transfer, an account's first transaction included: nothing is declared any more. Re-submitting the same bytes
  is idempotent (same answer). Malformed bytes give code 1 with a decoder `reason`.
- **Addresses** are the hash of the public key with its scheme, no longer of a declaration: the same seed gives
  another address than before. The address stays when the account's config changes.
- **Alerts act when a transfer is due.** When a watchtower raises one, the `release_time` of the transfers already
  queued does not move. The block that would have released such a transfer reschedules it to the alert's end. A
  transfer requested during the alert gets the alert's end at once, even from an account with no delay.
- **Gas checks out.** One transfer to an existing record costs 53,160 (50,000 signature + 500 + 500 per transfer +
  135 bytes × 16), plus 20,000 per new record and 20,000 if it is delayed. In every
  block where all of it could be computed, the sum was the block's `gas`. The indexer relies on that to split fees
  per transaction (`packages/client` `txGas`, `feeSplit`); the gas of a config change cannot be computed from the
  API.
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
      "SLH-BLAKE2s-128s"
    ],
    "scheme": "SLH-BLAKE2s-128s",
    "tx_format": "action_v1",
    "block_interval_secs": 10,
    "max_future_timestamp_secs": 60,
    "funded_accounts": 256,
    "node_commit": null,
    "delay_params": {
      "min_transfer_delay_seconds": 180,
      "max_transfer_delay_seconds": 172800,
      "max_owner_delay_seconds": 31536000,
      "max_recovery_delay_seconds": 31536000,
      "time_grid_seconds": 60,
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
    "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
    "height": 86,
    "timestamp": 1797501674,
    "next_base_price": "1"
  }
}
```

### spq_getBlock (by height, bodies: transfers paid at once and delayed)

```json
// request
{"jsonrpc":"2.0","id":3,"method":"spq_getBlock","params":{"block_id":84,"bodies":true}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "hash": "0x7ad20286257e61a7fce73d4ad1fd1e8ffcb9519116f96ce02d9706a059cf7684",
    "height": 84,
    "parent_hash": "0xf99069430e6c14d57d6957d0f345535ba87f12e22ccecb4e6c155602ee817f40",
    "timestamp": 1797501667,
    "gas": 352640,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "tx_list_commitment": "0xada4142b4c83eea0020df308acdb08c4b912e25b2100e504f8a8187ee324aca4",
    "release_commitment": "0x3775421d698384d01bcf07fd129b6a92cb21d38d895c5f51f3bd2ce3d2129866",
    "tx_hashes": [
      "0x98972381cb1fcef97beda6ba2fbff4d44de6f606cb8babd23e9fd3adc8a8c5eb",
      "0x1d0473deae191fbf304ee2ddb0550295cc826351caa0bc5fb5ca2924e60ff1bf",
      "… (2 more)"
    ],
    "tx_key_hashes": [
      {
        "owner": "0x9911d1c43ed0070417d99cfb7c5724ebb0e87cc97b43907e701f135d4837641a",
        "guardian": null
      },
      {
        "owner": "0x89c79dea1848781284e052251e71702bf83deb73d3971a5cf3b42ca7eb3e0852",
        "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
      },
      "… (2 more)"
    ],
    "transactions": [
      {
        "hash": "0x98972381cb1fcef97beda6ba2fbff4d44de6f606cb8babd23e9fd3adc8a8c5eb",
        "sender": "0x9911d1c43ed0070417d99cfb7c5724ebb0e87cc97b43907e701f135d4837641a",
        "nonce": 1,
        "price": "21",
        "priority": "19",
        "action": "transfers",
        "transfers": [
          {
            "recipient": "0x5151c2ddbe7725623a4f22b6b0fce3d9cbc1f939358dd240e240df45251b5e5c",
            "amount": "61"
          }
        ],
        "effect": "paid",
        "release_time": null
      },
      {
        "hash": "0x1d0473deae191fbf304ee2ddb0550295cc826351caa0bc5fb5ca2924e60ff1bf",
        "sender": "0x89c79dea1848781284e052251e71702bf83deb73d3971a5cf3b42ca7eb3e0852",
        "nonce": 1,
        "price": "12",
        "priority": "10",
        "action": "transfers",
        "transfers": [
          {
            "recipient": "0x31b3bdb2407b7b890142aca3bbc783aea1d9e9c082e5c31f50a55bb4c6241267",
            "amount": "94"
          }
        ],
        "effect": "delayed",
        "release_time": 1797501900
      },
      "… (2 more)"
    ]
  }
}
```

### spq_getBlock (releases)

```json
// request
{"jsonrpc":"2.0","id":4,"method":"spq_getBlock","params":{"block_id":84,"releases":true}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 4,
  "result": {
    "hash": "0x7ad20286257e61a7fce73d4ad1fd1e8ffcb9519116f96ce02d9706a059cf7684",
    "height": 84,
    "parent_hash": "0xf99069430e6c14d57d6957d0f345535ba87f12e22ccecb4e6c155602ee817f40",
    "timestamp": 1797501667,
    "gas": 352640,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "tx_list_commitment": "0xada4142b4c83eea0020df308acdb08c4b912e25b2100e504f8a8187ee324aca4",
    "release_commitment": "0x3775421d698384d01bcf07fd129b6a92cb21d38d895c5f51f3bd2ce3d2129866",
    "tx_hashes": [
      "0x98972381cb1fcef97beda6ba2fbff4d44de6f606cb8babd23e9fd3adc8a8c5eb",
      "0x1d0473deae191fbf304ee2ddb0550295cc826351caa0bc5fb5ca2924e60ff1bf",
      "… (2 more)"
    ],
    "tx_key_hashes": [
      {
        "owner": "0x9911d1c43ed0070417d99cfb7c5724ebb0e87cc97b43907e701f135d4837641a",
        "guardian": null
      },
      {
        "owner": "0x89c79dea1848781284e052251e71702bf83deb73d3971a5cf3b42ca7eb3e0852",
        "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
      },
      "… (2 more)"
    ],
    "releases": [
      {
        "hash": "0x1fe74416dcf38e365648c1540362ab8ccb661a824d7cb6b7256d2c5b5afa7a41",
        "sender": "0x67d98554df9b153c6a6475349e0ad7a3831fd8066543b1ab8a001477fa2e8952",
        "outcome": "rescheduled",
        "reason": null,
        "release_time": 1797502080
      }
    ]
  }
}
```

### spq_getBlock (genesis)

```json
// request
{"jsonrpc":"2.0","id":5,"method":"spq_getBlock","params":{"block_id":0}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 5,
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
{"jsonrpc":"2.0","id":6,"method":"spq_getBlock","params":{"block_id":"0xabababababababababababababababababababababababababababababababab"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 6,
  "result": null
}
```

### spq_getAccount (funded sender with a guardian and a delay)

```json
// request
{"jsonrpc":"2.0","id":7,"method":"spq_getAccount","params":{"address":"0x89c79dea1848781284e052251e71702bf83deb73d3971a5cf3b42ca7eb3e0852"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 7,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "address": "0x89c79dea1848781284e052251e71702bf83deb73d3971a5cf3b42ca7eb3e0852",
    "exists": true,
    "balance": "999999998171608",
    "nonce": 2,
    "config": {
      "timestamp": 1797501674,
      "stored": {
        "key_hashes": [
          "0x89c79dea1848781284e052251e71702bf83deb73d3971a5cf3b42ca7eb3e0852"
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
          "0x89c79dea1848781284e052251e71702bf83deb73d3971a5cf3b42ca7eb3e0852"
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
            "0x89c79dea1848781284e052251e71702bf83deb73d3971a5cf3b42ca7eb3e0852"
          ],
          "threshold": 1,
          "transfer_delay_seconds": 180,
          "owner_delay_seconds": 180,
          "recovery_delay_seconds": null,
          "watchtowers": [],
          "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
        },
        "signer_set": "owner",
        "requested_at": 1797501178,
        "own_due_time": 1797501178,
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
{"jsonrpc":"2.0","id":8,"method":"spq_getAccount","params":{"address":"0x67d98554df9b153c6a6475349e0ad7a3831fd8066543b1ab8a001477fa2e8952"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 8,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "address": "0x67d98554df9b153c6a6475349e0ad7a3831fd8066543b1ab8a001477fa2e8952",
    "exists": true,
    "balance": "989394640",
    "nonce": 4,
    "config": {
      "timestamp": 1797501674,
      "stored": {
        "key_hashes": [
          "0x67d98554df9b153c6a6475349e0ad7a3831fd8066543b1ab8a001477fa2e8952"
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
          "0x67d98554df9b153c6a6475349e0ad7a3831fd8066543b1ab8a001477fa2e8952"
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
        "requested_at": 1797501674,
        "own_due_time": 1797501900,
        "held_until": 1797502080,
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
{"jsonrpc":"2.0","id":9,"method":"spq_getAccount","params":{"address":"0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 9,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "address": "0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1",
    "exists": true,
    "balance": "999999999896312",
    "nonce": 1,
    "config": {
      "timestamp": 1797501674,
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
      "raised_at": 1797501466,
      "expires_at": 1797502080
    }
  }
}
```

### spq_getAccount (block producer reward address)

```json
// request
{"jsonrpc":"2.0","id":10,"method":"spq_getAccount","params":{"address":"0x0000000000000000000000000000000000000000000000000000000000000001"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 10,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "address": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "exists": true,
    "balance": "112866316",
    "nonce": 0,
    "config": {
      "timestamp": 1797501674,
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
{"jsonrpc":"2.0","id":11,"method":"spq_getAccount","params":{"address":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 11,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "address": "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
    "exists": false,
    "balance": "0",
    "nonce": 0,
    "config": {
      "timestamp": 1797501674,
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
{"jsonrpc":"2.0","id":12,"method":"spq_getAccount","params":{"address":"0x67d98554df9b153c6a6475349e0ad7a3831fd8066543b1ab8a001477fa2e8952","at":"0xf6a0ff66edc3a39c4b79e5efd2b114b329262b1d26c527f56b0dec76987010f6"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 12,
  "error": {
    "code": 20,
    "message": "TIP_MOVED",
    "data": {
      "tip": {
        "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
        "height": 86
      }
    }
  }
}
```

### spq_getTransactionStatus (included, its transfer moved by an alert, then canceled by a config change)

```json
// request
{"jsonrpc":"2.0","id":13,"method":"spq_getTransactionStatus","params":{"hash":"0x1fe74416dcf38e365648c1540362ab8ccb661a824d7cb6b7256d2c5b5afa7a41"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 13,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "status": "included",
    "block_hash": "0xc0e3eeec2ab41864a371a4aaac1400de03a5e7721bfaaac309fbdfbe561896be",
    "height": 57,
    "position": 6,
    "depth": 30,
    "delayed": {
      "state": "dropped",
      "reason": "canceled",
      "release_time": 1797502080,
      "block_hash": null
    }
  }
}
```

### spq_getTransactionStatus (unknown)

```json
// request
{"jsonrpc":"2.0","id":14,"method":"spq_getTransactionStatus","params":{"hash":"0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 14,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "status": "unknown"
  }
}
```

### spq_submitTransaction (garbage bytes)

```json
// request
{"jsonrpc":"2.0","id":15,"method":"spq_submitTransaction","params":{"transaction":"0xdeadbeef"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 15,
  "error": {
    "code": 1,
    "message": "MALFORMED_TRANSACTION",
    "data": {
      "reason": "unknown Transaction tag 222"
    }
  }
}
```

### spq_getBlock (bad params)

```json
// request
{"jsonrpc":"2.0","id":16,"method":"spq_getBlock","params":{"block_id":"zz"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 16,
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
{"jsonrpc":"2.0","id":17,"method":"spq_getHistory","params":{"address":"0x67d98554df9b153c6a6475349e0ad7a3831fd8066543b1ab8a001477fa2e8952"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 17,
  "error": {
    "code": -32601,
    "message": "Method not found"
  }
}
```

### batch of two

```json
// request
[{"jsonrpc":"2.0","id":18,"method":"spq_getTip"},{"jsonrpc":"2.0","id":19,"method":"spq_getBlock","params":{"block_id":1}}]
// HTTP 200
[
  {
    "jsonrpc": "2.0",
    "id": 18,
    "result": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86,
      "timestamp": 1797501674,
      "next_base_price": "1"
    }
  },
  {
    "jsonrpc": "2.0",
    "id": 19,
    "result": {
      "hash": "0xf6a0ff66edc3a39c4b79e5efd2b114b329262b1d26c527f56b0dec76987010f6",
      "height": 1,
      "parent_hash": "0xb7ef3561cd8fd4e74b8469edfe95c1d090149e9866e9d454f21f84ebe608da93",
      "timestamp": 1797501024,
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
// request (8,026-byte transaction, an account's first, cut)
{"jsonrpc":"2.0","id":20,"method":"spq_submitTransaction","params":{"transaction":"0x00010100000000000000bdee02da49106d511ac668f8ee9691a8536fc8d26eb12884cbc8ef3a4c3f…"}}
// HTTP 200, same answer when the same bytes are sent again
{
  "jsonrpc": "2.0",
  "id": 20,
  "result": {
    "hash": "0x4cbaa3173c7d7dc0059b1f26bc87aa583ef6f22b413f687a130de9027b08ffdb",
    "status": "pool"
  }
}
```

### spq_getTransactionStatus (in the pool)

```json
// request
{"jsonrpc":"2.0","id":21,"method":"spq_getTransactionStatus","params":{"hash":"0x4cbaa3173c7d7dc0059b1f26bc87aa583ef6f22b413f687a130de9027b08ffdb"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 21,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "status": "pool",
    "price_below_base": false
  }
}
```

### spq_getAccount (with pool_tx)

```json
// request
{"jsonrpc":"2.0","id":22,"method":"spq_getAccount","params":{"address":"0xbdee02da49106d511ac668f8ee9691a8536fc8d26eb12884cbc8ef3a4c3f94f4"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 22,
  "result": {
    "tip": {
      "hash": "0x7aee9fce14830f48c8e9211ed4cec901032752bdee21a8a340da01552919ffe1",
      "height": 86
    },
    "address": "0xbdee02da49106d511ac668f8ee9691a8536fc8d26eb12884cbc8ef3a4c3f94f4",
    "exists": true,
    "balance": "1000000000000000",
    "nonce": 0,
    "config": {
      "timestamp": 1797501674,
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
    "pool_tx": "0x4cbaa3173c7d7dc0059b1f26bc87aa583ef6f22b413f687a130de9027b08ffdb",
    "alert": null
  }
}
```

# Starknet L1 node API: real answers

Captured on 2026-12-15 from a local devnet built from `starkware-libs/starknet-l1` at commit
`e3c2130` (`devnet/Dockerfile`, `docker run -p 9545:9545 -e MINERS=2 -e BLOCK_INTERVAL_SECS=5
-e WALLET_ACCOUNTS=234 spq-devnet-local 3`), API on `http://127.0.0.1:9545/v0`. Transactions were signed with the
upstream demo-wallet signer (`devtools/demo-wallet/signer`, built to WebAssembly). Earlier answers, of the
previous format (`tx_format: "transfer"`, commit `3de81e7`), are in this file's history.

## What we learned

- **Transport.** JSON-RPC 2.0, `POST /v0`, params by name, batches up to 50 calls. Every answer is HTTP 200,
  errors included; the error is in the body. `GET /health` gives `{"status":"ok","tip_height":196,"peers":4}`.
- **Formats.** Hashes and addresses: `0x` + 64 lowercase hex. Amounts and prices: decimal strings (u128).
  Heights, timestamps (Unix seconds), nonces and gas: JSON numbers.
- **`spq_getNetwork`** gives `api_version` (still `0.1.0`: it did not change with the transaction format, so
  **check `tx_format`**, now `"action"`), `network_id`, `genesis_hash`, the scheme, `block_interval_secs`,
  `funded_accounts`, and `delay_params`: the bounds of the delays, the alert steps, the watchtower whitelist and
  the priority caps. `node_commit` is `null` unless the build was given `SPQ_NODE_COMMIT`. Nothing about
  difficulty, block reward or gas limits.
- **`spq_getTip`** gives the tip and `next_base_price`. No total work, no difficulty, no proven height.
- **`spq_getBlock`** takes `block_id` = hash, height on the current chain, or `"latest"`. `bodies: true` adds the
  decoded bodies, each with its `action` (`transfers`, `change_definition`, `alert`) and, for a transfer, its
  `effect` (`paid`, or `delayed` with a `release_time`). `releases: true` adds what the block did with the delayed
  transfers that were due: `released`, `rescheduled` or `dropped`. A block's `gas` does not count those releases.
  An unknown hash answers `result: null`, not an error. **Not returned:** the Bitcoin-format AuxPoW seal,
  target/work, the per-transaction gas and fee, the block reward, the signatures, whether the block is covered by a
  proof, and **what a `change_definition` changes or an `alert`'s level** (only the action's name).
- **`spq_getAccount`** gives `exists`, `balance`, `nonce`, `pool_tx`, the `tip` it read at, the account's `config`
  (`null` until its first transaction declares its definition) and its last `alert`. `config.in_force` is what
  applies now: a change that is due is in force before it is written to `config.stored`. `at` (a block hash) pins
  the read to that tip, and fails with `TIP_MOVED` (code 20) if the tip moved: there is **no historical read**,
  and no list of an account's waiting transfers.
- **`spq_getTransactionStatus`** gives `unknown` / `pool` (+`price_below_base`) / `waiting` / `included`
  (+`block_hash`, `height`, `position`, `depth`, 1 = in the tip, and `delayed`: where its delayed transfer stands).
  It knows only the current chain and the pool: a transaction dropped by a reorg goes back to `unknown` unless the
  node re-pools it.
- **`spq_submitTransaction`** takes the canonical encoding as hex and answers `{hash, status}`: 8,027 bytes for one
  transfer, 8,118 for an account's first transaction, which declares its definition. Re-submitting the same bytes
  is idempotent (same answer). Malformed bytes give code 1 with a decoder `reason`.
- **Addresses** are the hash of an account's declaration (its definition and a salt), no longer of its public key:
  the same seed gives another address than before.
- **Alerts act when a transfer is due.** When a watchtower raises one, the `release_time` of the transfers already
  queued does not move. The block that would have released such a transfer reschedules it to the alert's end. A
  transfer requested during the alert gets the alert's end at once, even from an account with no delay.
- **Gas checks out.** One transfer to an existing record costs 53,176 (50,000 signature + 500 + 500 per transfer +
  136 bytes × 16), plus 20,000 per new record, 20,000 if it is delayed, and 5,232 for a first transaction. In every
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
    "genesis_hash": "0xa24ca7b462b510446a04f48214979d76b090f1367590d2c558aa7400a58c64e5",
    "scheme": "SLH-BLAKE2s-128s",
    "tx_format": "action",
    "block_interval_secs": 5,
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
        "0x0fbb7dfa5f25a80f201401f757802a14bdaacf1f4b087c1e1ec0d8c1443c6457",
        "0xa2c87e2935bec277fe451f6e67fa2948ee650054aa86904751b0b679dd94f32e",
        "0xecaec290079535fcf85ebab68db059bbe92713313ec9b9789a9a97fc735ac605"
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
    "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
    "height": 196,
    "timestamp": 1797341371,
    "next_base_price": "1"
  }
}
```

### spq_getBlock (by height, bodies: transfers paid at once and delayed)

```json
// request
{"jsonrpc":"2.0","id":3,"method":"spq_getBlock","params":{"block_id":143,"bodies":true}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "hash": "0x58762b9807216a6b6ca4a9a9f8ea19ec33e2c02425168b6283b8211779d05ca4",
    "height": 143,
    "parent_hash": "0x81d13e6ac93e09ba94748951cf2076bf292cc5921310e9a03edfd00c9a8f8b16",
    "timestamp": 1797341129,
    "gas": 808584,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "tx_list_commitment": "0xae9e112cf54af7b5b053f1d1d7ac6ba049460782c1d85c7d87339620001eed18",
    "release_commitment": "0x53e0f026b68817cf0d19153f014b4a6edfdce94e53f863691a2e095bd0b31c9d",
    "tx_hashes": [
      "0xe7ebe12954d267ef9ad31117b2cb2afa5d4a41efc084da5f7497789ac4f829db",
      "0xb726b48c3cfd83e402b491f6ed511693cf2a6e61ec8d346aa388220f813dcb8c",
      "… (7 more)"
    ],
    "tx_key_hashes": [
      {
        "owner": "0xceb4eb98eb38daf7a37a3c1024f10896413a1b0f237796d569686b44d3829f0c",
        "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
      },
      {
        "owner": "0x1f8b462c821a3163a684541eb7f6f7bbe4338a2d0b094d7c396e14882a0b85f5",
        "guardian": "0x117616b21a68d949f5813f8b7589c46a010a69fcf8786ae3b0fc184ad4563aef"
      },
      "… (7 more)"
    ],
    "transactions": [
      {
        "hash": "0xe7ebe12954d267ef9ad31117b2cb2afa5d4a41efc084da5f7497789ac4f829db",
        "sender": "0x58323727873557a2668a6af789b05945dd5ca956f4ba2ee05bb643b8dd7f7781",
        "nonce": 2,
        "price": "18",
        "priority": "16",
        "action": "transfers",
        "transfers": [
          {
            "recipient": "0x4f4682633622cc8b343810451c3e8edacb88d8b3196b1a590f9a3e1e140ae9bf",
            "amount": "1000000000"
          }
        ],
        "definition": null,
        "effect": "delayed",
        "release_time": 1797341340
      },
      {
        "hash": "0xb726b48c3cfd83e402b491f6ed511693cf2a6e61ec8d346aa388220f813dcb8c",
        "sender": "0x2a606d4395fc086569403959f058ac4a4e39a4a4432af4725a415666f61df502",
        "nonce": 3,
        "price": "14",
        "priority": "12",
        "action": "transfers",
        "transfers": [
          {
            "recipient": "0x2a606d4395fc086569403959f058ac4a4e39a4a4432af4725a415666f61df502",
            "amount": "999999993343144"
          }
        ],
        "definition": null,
        "effect": "delayed",
        "release_time": 1797341340
      },
      "… (7 more)"
    ]
  }
}
```

### spq_getBlock (releases)

```json
// request
{"jsonrpc":"2.0","id":4,"method":"spq_getBlock","params":{"block_id":193,"releases":true}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 4,
  "result": {
    "hash": "0x761ee52763d3a2985a8dd236ee371956bcf717328308a0c8be8f9e5984859051",
    "height": 193,
    "parent_hash": "0xa6a8094f33ba14dc1bbede4a6bc482642e91928623594c5d62b363102f7a2ac2",
    "timestamp": 1797341355,
    "gas": 1763520,
    "base_price": "1",
    "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000002",
    "tx_list_commitment": "0xb9538f0311b0ba87092bfd3ddd537843dddd05c0e12dc1c392208826a45f8f6f",
    "release_commitment": "0xb8eae582a7d4073185e7ab1196d270120207e32c94157249196e29cd537cf348",
    "tx_hashes": [
      "0xc6142faa0f8f589a363b6cd50348d477d6f92dd999b05b5ba7e7b20254f09ee4",
      "0xd83ad958286e8214549983d32599cd302356e9acb702c20ff5ec6ac218b8687a",
      "… (18 more)"
    ],
    "tx_key_hashes": [
      {
        "owner": "0x24e78ec73f1676e7ff941d57acf37caf7513374fac066e51a59429b894457cdd",
        "guardian": null
      },
      {
        "owner": "0x213e3681aa8af404077af66344c155cec0a8b3df498130d44617c60ecaf6306a",
        "guardian": null
      },
      "… (18 more)"
    ],
    "releases": [
      {
        "hash": "0x4252c3a61212465a96d072ab0a4d7326b059cd0fa776a73abd7cff6384aca56f",
        "sender": "0xeae05839b380d185a48fed9b560eed01d506b6130f00cfae7c0b955a375bfe78",
        "outcome": "released",
        "reason": null,
        "release_time": null
      },
      {
        "hash": "0x0b6e9accbee04d7613d74d6381100a8d48c4198e9fb35b002af8eb0851a30adf",
        "sender": "0x26aa0ef3d3e9487151aad180de8ecf710c22ccff78bfa901c8612e65d73fb194",
        "outcome": "released",
        "reason": null,
        "release_time": null
      },
      "… (37 more)"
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
    "hash": "0xa24ca7b462b510446a04f48214979d76b090f1367590d2c558aa7400a58c64e5",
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
{"jsonrpc":"2.0","id":7,"method":"spq_getAccount","params":{"address":"0x0067c4a9db9d2609c166f8c5b94d3f805dc23f196f841cb27cb46ab6ca3b1400"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 7,
  "result": {
    "tip": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "address": "0x0067c4a9db9d2609c166f8c5b94d3f805dc23f196f841cb27cb46ab6ca3b1400",
    "exists": true,
    "balance": "999999996395190",
    "nonce": 2,
    "config": {
      "timestamp": 1797341371,
      "stored": {
        "key_hashes": [
          "0x744da027e2d9fa49c926c03359a3d76fb7e436e98b929c8a9a6ab9d70d7c30cb"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 180,
        "owner_delay_seconds": 180,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": "0x4296a205412632ca02b11055009e6dbe585af743d543bc0777ceb77c3bffe89d"
      },
      "in_force": {
        "key_hashes": [
          "0x744da027e2d9fa49c926c03359a3d76fb7e436e98b929c8a9a6ab9d70d7c30cb"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 180,
        "owner_delay_seconds": 180,
        "recovery_delay_seconds": null,
        "watchtowers": [],
        "guardian": "0x4296a205412632ca02b11055009e6dbe585af743d543bc0777ceb77c3bffe89d"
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

### spq_getAccount (names a watchtower)

```json
// request
{"jsonrpc":"2.0","id":8,"method":"spq_getAccount","params":{"address":"0x759512c6fc565768d313867d11b4291b2779eaa9df4b9db64aece46ac113a7bb"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 8,
  "result": {
    "tip": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "address": "0x759512c6fc565768d313867d11b4291b2779eaa9df4b9db64aece46ac113a7bb",
    "exists": true,
    "balance": "49539608",
    "nonce": 3,
    "config": {
      "timestamp": 1797341371,
      "stored": {
        "key_hashes": [
          "0xb05d34f004c4c656015cc6f96ddf57ccd8817ea6587ce925a87b477f5d83500a"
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
          "0xb05d34f004c4c656015cc6f96ddf57ccd8817ea6587ce925a87b477f5d83500a"
        ],
        "threshold": 1,
        "transfer_delay_seconds": 180,
        "owner_delay_seconds": 180,
        "recovery_delay_seconds": null,
        "watchtowers": [
          "0xa2c87e2935bec277fe451f6e67fa2948ee650054aa86904751b0b679dd94f32e"
        ],
        "guardian": null
      },
      "cancel_count": 1,
      "pending_change": {
        "change": {
          "transfer_delay_seconds": 180,
          "owner_delay_seconds": 180,
          "watchtowers": [
            "0xa2c87e2935bec277fe451f6e67fa2948ee650054aa86904751b0b679dd94f32e"
          ]
        },
        "signer_set": "owner",
        "requested_at": 1797341109,
        "own_due_time": 1797341109,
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

### spq_getAccount (a watchtower, after its alert)

```json
// request
{"jsonrpc":"2.0","id":9,"method":"spq_getAccount","params":{"address":"0xa2c87e2935bec277fe451f6e67fa2948ee650054aa86904751b0b679dd94f32e"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 9,
  "result": {
    "tip": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "address": "0xa2c87e2935bec277fe451f6e67fa2948ee650054aa86904751b0b679dd94f32e",
    "exists": true,
    "balance": "999999999782096",
    "nonce": 2,
    "config": {
      "timestamp": 1797341371,
      "stored": {
        "key_hashes": [
          "0xbfc46a55d74668a2ac93821f3286804a74353d84b2c8f3a66a8ae9193fbb4027"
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
          "0xbfc46a55d74668a2ac93821f3286804a74353d84b2c8f3a66a8ae9193fbb4027"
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
      "raised_at": 1797341142,
      "expires_at": 1797341760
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
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "address": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "exists": true,
    "balance": "455261484",
    "nonce": 0,
    "config": null,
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
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "address": "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
    "exists": false,
    "balance": "0",
    "nonce": 0,
    "config": null,
    "pool_tx": null,
    "alert": null
  }
}
```

### spq_getAccount (at an old tip: TIP_MOVED)

```json
// request
{"jsonrpc":"2.0","id":13,"method":"spq_getAccount","params":{"address":"0x759512c6fc565768d313867d11b4291b2779eaa9df4b9db64aece46ac113a7bb","at":"0x4d93739dcb54ec4018b03ae856d6c9710b236faea60818e2f77579b31df215fb"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 13,
  "error": {
    "code": 20,
    "message": "TIP_MOVED",
    "data": {
      "tip": {
        "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
        "height": 196
      }
    }
  }
}
```

### spq_getTransactionStatus (included, its transfer moved by an alert)

```json
// request
{"jsonrpc":"2.0","id":14,"method":"spq_getTransactionStatus","params":{"hash":"0x3f8898373c4ff89d8cbf21f3e1a06e032b462b796a1eead88c59b192b793eac7"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 14,
  "result": {
    "tip": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "status": "included",
    "block_hash": "0x58762b9807216a6b6ca4a9a9f8ea19ec33e2c02425168b6283b8211779d05ca4",
    "height": 143,
    "position": 4,
    "depth": 54,
    "delayed": {
      "state": "waiting",
      "reason": null,
      "release_time": 1797341460,
      "block_hash": null
    }
  }
}
```

### spq_getTransactionStatus (included, its transfer canceled by a config change)

```json
// request
{"jsonrpc":"2.0","id":15,"method":"spq_getTransactionStatus","params":{"hash":"0xe6ad4d9957070750337ee9f194019f613495133120aa46ba3e1ea681d940d4c8"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 15,
  "result": {
    "tip": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "status": "included",
    "block_hash": "0x58762b9807216a6b6ca4a9a9f8ea19ec33e2c02425168b6283b8211779d05ca4",
    "height": 143,
    "position": 7,
    "depth": 54,
    "delayed": {
      "state": "dropped",
      "reason": "canceled",
      "release_time": 1797341340,
      "block_hash": "0x761ee52763d3a2985a8dd236ee371956bcf717328308a0c8be8f9e5984859051"
    }
  }
}
```

### spq_getTransactionStatus (unknown)

```json
// request
{"jsonrpc":"2.0","id":16,"method":"spq_getTransactionStatus","params":{"hash":"0xefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 16,
  "result": {
    "tip": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "status": "unknown"
  }
}
```

### spq_submitTransaction (garbage bytes)

```json
// request
{"jsonrpc":"2.0","id":17,"method":"spq_submitTransaction","params":{"transaction":"0xdeadbeef"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 17,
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
{"jsonrpc":"2.0","id":18,"method":"spq_getBlock","params":{"block_id":"zz"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 18,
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
{"jsonrpc":"2.0","id":19,"method":"spq_getHistory","params":{"address":"0x759512c6fc565768d313867d11b4291b2779eaa9df4b9db64aece46ac113a7bb"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 19,
  "error": {
    "code": -32601,
    "message": "Method not found"
  }
}
```

### batch of two

```json
// request
[{"jsonrpc":"2.0","id":20,"method":"spq_getTip"},{"jsonrpc":"2.0","id":21,"method":"spq_getBlock","params":{"block_id":1}}]
// HTTP 200
[
  {
    "jsonrpc": "2.0",
    "id": 20,
    "result": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196,
      "timestamp": 1797341371,
      "next_base_price": "1"
    }
  },
  {
    "jsonrpc": "2.0",
    "id": 21,
    "result": {
      "hash": "0xf6938c7483066801cb24505c99ee697090dc923f473c9357901d7fa52b9c7b8e",
      "height": 1,
      "parent_hash": "0xa24ca7b462b510446a04f48214979d76b090f1367590d2c558aa7400a58c64e5",
      "timestamp": 1797340571,
      "gas": 0,
      "base_price": "1",
      "reward_address": "0x0000000000000000000000000000000000000000000000000000000000000001",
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
// request (8,118-byte transaction, cut)
{"jsonrpc":"2.0","id":23,"method":"spq_submitTransaction","params":{"transaction":"0x00010100000000000000651c3e1e517dc83e585a90858c4ee3f8a793d14eb2ddf58b860efb598f…"}}
// HTTP 200, same answer when the same bytes are sent again
{
  "jsonrpc": "2.0",
  "id": 23,
  "result": {
    "hash": "0x43e6eb6532746ad91f22c422860215c47f60b59f6e07f811523c779c5e016342",
    "status": "pool"
  }
}
```

### spq_getTransactionStatus (in the pool)

```json
// request
{"jsonrpc":"2.0","id":25,"method":"spq_getTransactionStatus","params":{"hash":"0x43e6eb6532746ad91f22c422860215c47f60b59f6e07f811523c779c5e016342"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 25,
  "result": {
    "tip": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "status": "pool",
    "price_below_base": false
  }
}
```

### spq_getAccount (with pool_tx)

```json
// request
{"jsonrpc":"2.0","id":26,"method":"spq_getAccount","params":{"address":"0x651c3e1e517dc83e585a90858c4ee3f8a793d14eb2ddf58b860efb598fdd3dee"}}
// HTTP 200
{
  "jsonrpc": "2.0",
  "id": 26,
  "result": {
    "tip": {
      "hash": "0x26b3883432e143440cab4f975f6dc4cf5371f59de325f05f35d4a79a1f936518",
      "height": 196
    },
    "address": "0x651c3e1e517dc83e585a90858c4ee3f8a793d14eb2ddf58b860efb598fdd3dee",
    "exists": true,
    "balance": "1000000000000000",
    "nonce": 0,
    "config": null,
    "pool_tx": "0x43e6eb6532746ad91f22c422860215c47f60b59f6e07f811523c779c5e016342",
    "alert": null
  }
}
```

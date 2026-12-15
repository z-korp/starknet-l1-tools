# Demonstration watchtower

A small service that watches the accounts naming one watchtower, and raises an alert when one of their waiting
transfers looks wrong. **It is a demonstration on a devnet, with a watchtower account whose key is public.** It
protects nothing of value.

On Starknet L1, an account can give its transfers a delay and name watchtowers from the network's list. A
watchtower can do one thing: raise an alert on its own account, at level 1, 2 or 3 (5, 10 or 20 minutes on a
devnet). While it lasts, the transfers waiting in the accounts that name it wait longer. That leaves the owner
time to cancel them, which only the owner can do.

## The demonstration

With the devnet, the indexer and the explorer of the [main README](../../README.md#run-it-against-a-devnet) running:

```bash
npm run demo -w apps/watchtower      # about ten minutes, can be run again
```

It starts the service in live mode, plays the account owner, and prints the explorer page to open at each step:

| Step | What you see |
|---|---|
| 1. A new account sets a 3-minute delay and names the watchtower | The account appears on the watchtower's page |
| 2. It sends 1% of its balance to a shop | The service logs `OK … no rule fired`; the transfer is paid after its delay |
| 3. It sends 60% of its balance to an address it never paid | The service logs `SUSPICIOUS`, one line per rule, then `RAISED … level 2` |
| 4. The alert is active | It is on the watchtower's page, and the transfer's page says which alert holds it |
| 5. The transfer comes due | The node pushes it back to the end of the alert |
| 6. The owner cancels, with a config change that changes nothing else | The transfer is `dropped`, the stranger received nothing; the service logs `ENDED … dropped: canceled` |

The script exits with an error if the chain does anything else. It takes whichever of the devnet's three
watchtowers has no active alert, so that an earlier run does not hold its first transfer.

## The service

```bash
npm start -w apps/watchtower              # dry run: says what it would raise, sends nothing
npm start -w apps/watchtower -- --live    # raises alerts
```

A dry run holds no key: it does not load the code that signs. It leaves no trace on the chain either, so after a restart
it decides again on the transfers still waiting, and marks those lines `requested before this start`. In live mode the
alert is on the chain, and a restart raises it only once.

It reads each new block for delayed transfers, keeps those whose sender names the watchtower, and applies three rules:

| Rule | Fires when a transaction | Level | Settings (default) |
|---|---|---|---|
| `large-amount` | sends a large share of the balance | 2 | `LARGE_PCT` (50) |
| `new-recipient` | sends a fair share of the balance to addresses the account never paid | 1 | `NEW_RECIPIENT_PCT` (10) |
| `burst` | is one of many from the account in a short time | 1 | `BURST_COUNT` (5), `BURST_SECS` (600) |

The highest level asked for wins. It raises nothing when the account's own delay is already as long (`NO ALERT`). When an alert is
already active, it goes up only if that alert is lower than asked, or ends before half the time asked. Every decision is one line with its reason: the account, the transfer, the rule, the level.

Other settings: `SPQ_RPC_URL`, `INDEXER_URL`, `WATCHTOWER_ADDRESS` (the first on the network's list),
`INDEXER_WAIT_SECS` (60: without an answer from the indexer for that long, it decides on a transfer without the
`new-recipient` rule, and says so), `MAX_FLAGGED` (1000 suspicious transfers followed at most),
`POLL_MS` (1000), `HEALTH_FILE` (touched each time everything up to the tip has been decided on), and `LOOK_BACK_BLOCKS` (100), how far back it looks for waiting transfers when it starts.

## Before live mode

The [public devnet's deployment](../../deploy/README.md) runs the service dry. Live mode (`SPQ_WATCHTOWER_MODE=live`) has
one danger a dry run does not: **an alert has no target, and anyone can name a watchtower.** A stranger who names it and
sends one odd transfer from an account of their own makes it delay every account that names it, by up to 20 minutes
on a devnet, and again as often as they like.

So run it live only where you know every account that names the watchtower (its page in the explorer lists them), such
as a local devnet. For a watchtower strangers can name, first restrict it to a list of accounts it agreed to
watch, and ignore the others. **This service has no such list**: it has to be written before live mode on a public network.

## Limits

- **The keys are public.** A devnet's watchtower list is three funded accounts whose keys anyone can derive. On a
  public devnet, anyone who can send a transaction to a node can raise an alert with them, in place of this service.
  Our gateway refuses alerts from funded accounts, so behind it this service would have to call the node directly.
- **An alert has no target.** It holds the transfers of every account that names the watchtower, not only the
  suspicious one. Any account can name it, so anyone can make this service delay all the others with one odd transfer.
- **The protocol does not pay watchtowers.** Each alert costs its watchtower a transaction fee, and nothing comes back.
- **It buys time, no more.** An alert cancels nothing: an owner who does not act is paid out when it ends. This
  service does not notify the owner.
- **An account without a transfer delay is not protected**: its transfer is paid in its block, before any alert.
- The rules are simple on purpose. They miss a theft split into small payments, and they fire on honest large ones.
  Config changes are not watched.

## Tests

```bash
npm test -w apps/watchtower       # the rules, that a dry run sends nothing, and what it does without the indexer
npm run build -w apps/explorer && npm run e2e:watchtower   # the demonstration and its explorer pages, on a running devnet
```

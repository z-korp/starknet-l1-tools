# Demonstration watchtower

A small service that watches the accounts naming one watchtower, and raises an alert when one of their waiting
transfers looks wrong. **It is a demonstration on a devnet, with a watchtower account whose key is public.** It
protects nothing of value.

Watchers are named in account policies. An alert stays active until explicitly lowered or cleared.
Tags 3 through 9 impose delays from two hours to two weeks, measured from the transfer request.
The level can only decrease once its current delay has elapsed since the level was set.

## The demonstration

On a fresh local devnet with the indexer running, run `npm run demo -w apps/watchtower`.
Allow about twenty minutes. The demo enables the watcher role on an unused public account
(248, 250 or 252), configures a ten-minute delay, checks a normal payment, then checks
that a large transfer is postponed to six hours. It submits a cancellation and checks the
recipient balance. Final rejection is recorded at the extended deadline, after the demo exits.
The watcher level remains set.

## The service

```bash
npm start -w apps/watchtower              # dry run: says what it would raise, sends nothing
npm start -w apps/watchtower -- --live    # raises alerts
```

Dry mode derives a public demo address by default and submits nothing. Live mode requires the watcher role with threshold one.

It reads each new block for delayed transfers, keeps those whose sender names the watchtower, and applies three rules:

| Rule | Fires when a transaction | Level | Settings (default) |
|---|---|---|---|
| `large-amount` | sends a large share of the balance | 4 | `LARGE_PCT` (50) |
| `new-recipient` | sends a fair share of the balance to addresses the account never paid | 3 | `NEW_RECIPIENT_PCT` (10) |
| `burst` | is one of many from the account in a short time | 3 | `BURST_COUNT` (5), `BURST_SECS` (600) |

The highest level asked for wins. It raises nothing when the account's own delay is already as long (`NO ALERT`). When an alert is
already active, it goes up only if that alert is lower than asked. Every decision is one line with its reason: the account, the transfer, the rule, the level.

Other settings: `SPQ_RPC_URL`, `INDEXER_URL`, `WATCHTOWER_ADDRESS` (default funded index 248),
`INDEXER_WAIT_SECS` (60: without an answer from the indexer for that long, it decides on a transfer without the
`new-recipient` rule, and says so), `MAX_FLAGGED` (1000 suspicious transfers followed at most),
`POLL_MS` (1000), `HEALTH_FILE` (touched each time everything up to the tip has been decided on), and `LOOK_BACK_BLOCKS` (100), how far back it looks for waiting transfers when it starts.

## Before live mode

The [public devnet's deployment](../../deploy/README.md) runs the service dry. Live mode (`SPQ_WATCHTOWER_MODE=live`) has
one danger a dry run does not: **an alert has no target, and anyone can name a watchtower.** A stranger who names it and
sends one odd transfer from an account of their own makes it delay every account that names it, by up to six hours per transfer
on a devnet, and again as often as they like.

So run it live only where you know every account that names the watchtower (its page in the explorer lists them), such
as a local devnet. For a watchtower strangers can name, first restrict it to a list of accounts it agreed to
watch, and ignore the others. **This service has no such list**: it has to be written before live mode on a public network.

## Limits

- **The keys are public.** The demo reserves three funded accounts whose keys anyone can derive. On a
  public devnet, anyone who can send a transaction to a node can raise an alert with them, in place of this service.
  Our gateway refuses alerts from funded accounts, so behind it this service would have to call the node directly.
- **An alert has no target.** It holds the transfers of every account that names the watchtower, not only the
  suspicious one. Any account can name it, so anyone can make this service delay all the others with one odd transfer.
- **The protocol does not pay watchtowers.** Each alert costs its watchtower a transaction fee, and nothing comes back.
- **It buys time, no more.** An alert cancels nothing: an owner who does not act may see payment at the scheduled time. This
  service does not notify the owner.
- **An account without a transfer delay is not protected**: its transfer is paid in its block, before any alert.
- The rules are simple on purpose. They miss a theft split into small payments, and they fire on honest large ones.
  Config changes are not watched.

## Tests

```bash
npm test -w apps/watchtower       # the rules, that a dry run sends nothing, and what it does without the indexer
npm run build -w apps/explorer && npm run e2e:watchtower   # the demonstration and its explorer pages, on a running devnet
```

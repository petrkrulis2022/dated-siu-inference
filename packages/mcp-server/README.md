# @touchstone/mcp-server

The five-tool MCP server — build1-spec.md §9. `get_index` is free; `get_quote`, `convert`,
`verify_receipt` and `cost_per_correct_answer` are paywalled through Circle's Gateway nanopayments
(`@circle-fin/x402-batching`), settled in USDC.

| Tool                                                         | Returns                                                                                        | Price  |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------ |
| `get_index(version?, date?)`                                 | signed print                                                                                   | free   |
| `get_quote(task_class, model)`                               | SIU price, exchange rate, index refs                                                           | $0.001 |
| `convert(model, input_tokens, output_tokens)`                | SIU + USD equivalent                                                                           | $0.001 |
| `verify_receipt(chain, tx_hash)`                             | signed attestation: quoted vs paid vs matched                                                  | $0.01  |
| `cost_per_correct_answer(task_class, window_days?, models?)` | per model for one task class: cost per correct answer, pass rate, latency; print and file refs | $0.002 |

`cost_per_correct_answer` pools the class-cost files the print pipeline writes beside each print's run
records (`data/runs/<print_id>/class-costs.json`) over the last 1 or 7 printed days (default 7) and ranks
the models by all-in cost per correct answer (failed instances and attempts included), with the print's
own class cost, pass rate and median latency beside it, in USD and in SIU at the latest Dated SIU. It
computes no cost of its own: every figure is the print's pricing of its own executed runs. Its results
are on the basket's own generated tasks of that class, not on the caller's task, and with 5 instances
per class per day one day is noisy; the description and every answer say so. A call that cannot succeed
(no class-cost data in the window, or a model the window does not hold) is answered unpaid.

Transport is Streamable HTTP (`POST /mcp`), not stdio — x402 is an HTTP-status-code protocol, so
a paywalled tool needs an HTTP layer to hang a `402` off. `verify_receipt`'s on-chain read is live
(`src/settlement/on-chain.ts`), reading the real deployed `TouchstoneEscrow`
(`data/deployments/base-sepolia.json`) — `StubSettlementReader` (`src/settlement/reader.ts`)
remains for tests and for running the server with no chain configured, the same pattern
`@touchstone/print`'s `StubAttestationClient` uses.

## Running it locally (Node/Express)

```bash
export TOUCHSTONE_ATTESTATION_KEY=0x...  # signs receipts — a dedicated key, never
                                          # TOUCHSTONE_PUBLISHER_KEY, which signs prints and
                                          # anchors on-chain and has no business on this
                                          # public-facing service
export TOUCHSTONE_SELLER_ADDRESS=0x...   # receives USDC payments through Gateway
pnpm run start                       # builds, then listens on $PORT (default 3000)
```

Both env vars are required and there is no default — the server refuses to start rather than
run unconfigured. `data/prints/` needs at least one published print (`pnpm --filter @touchstone/print
run publish-print`) before `get_index`/`get_quote`/`convert` have anything real to serve.

## Deployed: Cloudflare Workers (`mcp.touchstoneassay.com`)

The live, public deployment is `src/workers/` — a different transport (Hono + Cloudflare's
`McpAgent`, Durable-Object-backed) and a different data-loading layer (KV-cached fetches against
this repo's own public GitHub content, since Workers has no filesystem), but the exact same four
tools and the exact same paywall logic (`../paywall.ts`, run through a minimal req/res shim —
`src/workers/node-shim.ts` — rather than reimplemented). See that directory's files for the
per-piece reasoning; `wrangler.jsonc` is the binding/route source of truth.

**Security boundary:** `TOUCHSTONE_PUBLISHER_KEY` is never present on this Worker — not as a
secret, not as a var, not transitively. The only key is `TOUCHSTONE_ATTESTATION_KEY`, which signs
receipts and nothing else (no anchoring, no transactions, no funds). Every other binding is
non-sensitive: a chain name, a public contract address, a public RPC URL, and
`TOUCHSTONE_SELLER_ADDRESS` (the Touchstone revenue wallet — a payment-receiving address; no
private key for it exists on this Worker at all). The two optional secrets below are the only other
keys it can hold: `KITE_SETTLER_PRIVATE_KEY` pays gas to settle Kite payments and can never receive
or redirect revenue (a payment moves funds buyer → payTo in one transaction), and
`CIRCLE_LIVE_API_KEY` is Circle's Console key, sent only to Circle's own Gateway.

**Setup, once:**

```bash
npx wrangler login
npx wrangler kv namespace create PRINTS_CACHE   # then paste the id into wrangler.jsonc
npx wrangler secret put TOUCHSTONE_ATTESTATION_KEY
```

Enable Analytics Engine once for the account (dashboard-only, no API/CLI path):
`https://dash.cloudflare.com/<account-id>/workers/analytics-engine` — usage logging
(`src/workers/analytics.ts`) degrades to a caught, logged no-op if this isn't done, so it never
blocks the rest of the service, but the point of it (adoption evidence — call counts, distinct
payer addresses) needs it enabled.

**Deploy:**

```bash
pnpm run deploy   # wrangler deploy
```

Re-run `npx wrangler types` after changing any binding in `wrangler.jsonc` — `worker-configuration.d.ts`
(committed) is generated from it and is what makes `Env` resolve for `agents`' `McpAgent<Env, ...>`
generic constraint; a stale copy silently breaks `this.env` inside `TouchstoneMcpAgent`. (It also
lists `TOUCHSTONE_ATTESTATION_KEY` because wrangler reads secret names from a local `.dev.vars`; to
regenerate it faithfully, put a placeholder `TOUCHSTONE_ATTESTATION_KEY=x` in `.dev.vars` first and
delete the file afterwards — it is gitignored.)

### Networks the paid tools accept — the flag, and going live

Which networks a payment can be made on is a **profile**, chosen on every request from a flag, so
switching never needs a deploy (`src/networks.ts`):

| Profile        | Accepts                                                                              | Settled by                                 |
| -------------- | ------------------------------------------------------------------------------------ | ------------------------------------------ |
| `mainnet`      | Base `eip155:8453`, Arc `eip155:5042`                                                | Circle Gateway (live)                      |
|                | Kite `eip155:2366`, paid in USDC.e: held back until its settler is funded and tested | this Worker itself (`src/self-settled.ts`) |
| `testnet`      | Base Sepolia `84532`, Arc Testnet `5042002`                                          | Circle Gateway (testnet)                   |
|                | Kite Testnet `2368`, paid in test PYUSD                                              | this Worker itself                         |
| `base-sepolia` | Base Sepolia only — exactly the behaviour before the mainnet switch                  | Circle Gateway (testnet)                   |

Every profile pays `TOUCHSTONE_SELLER_ADDRESS`. The profile is the KV key `config:network-profile`
in the `PRINTS_CACHE` namespace, falling back to the `TOUCHSTONE_NETWORK_PROFILE` var in
`wrangler.jsonc` (committed as `testnet`), falling back to `testnet` for anything unreadable or
misspelled — the only way to reach `mainnet` is for the flag to say exactly `mainnet`. Each 402
carries an `x-touchstone-network-profile` header naming the profile that produced it.

```bash
# go live on mainnet — and the rollback to the old behaviour is the same command with another value
npx wrangler kv key put config:network-profile mainnet      --binding PRINTS_CACHE   # or testnet | base-sepolia
npx wrangler kv key delete config:network-profile           --binding PRINTS_CACHE   # back to the wrangler.jsonc default
```

**Secrets for the Kite networks** (a profile that has none simply does not offer Kite — a 402 never
advertises a network this Worker cannot settle; the Worker logs which one it left out):

```bash
npx wrangler secret put KITE_SETTLER_PRIVATE_KEY   # a key YOU generate, funded with a little KITE for gas
npx wrangler secret put CIRCLE_LIVE_API_KEY        # optional: Circle's mainnet Gateway answered without it on 2026-10-25
```

Kite settlement is a transaction per payment, so each payment costs its gas in KITE (about 71,000 gas
observed on Kite Testnet; about 0.0125 KITE at mainnet's 175 gwei, of which 150 gwei is a default wallet
tip over a flat 25 gwei base fee). Kite therefore asks at least **$0.005** a call (`minimumPriceUsd` in
`src/self-settled.ts`, with the working): `get_quote` and `convert` cost $0.005 there against $0.001 on
Base and Arc, `verify_receipt` keeps its $0.01. Budget about 1 KITE of settler gas per 80 payments, and
revisit the floor from the settlement log once real payments exist.

**The settlement log** (optional; payments work without it): create the database once, add the
binding to `wrangler.jsonc`, and create the table with the schema exported from
`src/workers/settlement-log.ts`:

```bash
npx wrangler d1 create touchstone-settlements
# add to wrangler.jsonc:  "d1_databases": [{ "binding": "SETTLEMENTS", "database_name": "touchstone-settlements", "database_id": "<id>" }]
npx wrangler d1 execute touchstone-settlements --remote --command "$(node -e 'import("./dist/workers/settlement-log.js").then(m=>process.stdout.write(m.SETTLEMENTS_SCHEMA))')"
```

**Weekly calls-by-listing email** (`src/workers/weekly-report.ts`): every Monday at 07:07 UTC the
Worker's cron emails the week that just ended (Monday to Monday, UTC):
- **Paid calls:** by listing (`?via=`) and traffic class (internal, campaign, organic), with
  calls, distinct paying wallets, the exact amount received, and every organic paying wallet.
- **Free calls and 402s shown:** by listing only. They carry no wallet. Touchstone's own services
  call with `?via=touchstone`, so they never count as a listing's traffic.

The free calls and 402s come from `calls_daily`, a table added to the settlement database. It is
created only by `CALLS_DAILY_SCHEMA` (`src/workers/calls-daily.ts`), which touches no existing
table, and is applied once by hand.

It sends through Cloudflare Email Service (`send_email` binding `REPORT_EMAIL`, sending only as
`reports@touchstoneassay.com`). It sends to the inbox in the Worker secret `REPORT_TO`, which is
never in this repository. Without that secret the report is skipped.

```bash
npx wrangler d1 execute touchstone-settlements --remote --command "$(node -e 'import("./dist/workers/calls-daily.js").then(m=>process.stdout.write(m.CALLS_DAILY_SCHEMA))')"
npx wrangler secret put REPORT_TO   # the inbox, typed at the prompt
```

**Payment log export** (bookkeeping): `src/cli/export-payments.ts` writes one CSV per complete UTC
day to `data/private/payments/YYYY-MM-DD.csv`. `data/private/` is gitignored, and the export refuses
to write anywhere git doesn't ignore (`src/private-output.ts`). Each row carries:

- the time, tool, chain and network, whether it was mainnet, and the route;
- the amount, exact, beside the atomic units it was paid in;
- the payer, the payer's traffic class (`internal`, `campaign` or `organic`, from
  `src/workers/wallet-labels.ts`) and the settlement reference.

A day with no payments gets a header-only file. `batch_tx` stays empty until reconciliation is
built. The export reads the live database with `wrangler d1 execute --remote` under your own
Cloudflare login, so it needs no token of its own and no public endpoint.

```bash
pnpm --filter @touchstone/mcp-server run build
./scripts/export-payments.sh                    # every complete day not yet on disk
./scripts/export-payments.sh --day 2026-11-26   # write one day again
```

Cron runs it hourly. A run with nothing to do writes nothing, so a day the machine was off is
filled in by the next run. The entry, with its output appended to `data/private/payments-export.log`:

```
17 * * * * <repo>/packages/mcp-server/scripts/export-payments.sh >> <repo>/data/private/payments-export.log 2>&1
```

On WSL, cron needs starting once (`sudo service cron start`). To start it with WSL every time, add
`[boot]` / `command = "service cron start"` to `/etc/wsl.conf`.

Every run also totals the treasury: its wallet USDC plus its Gateway balance, on Base and Arc
mainnet. Once that is more than $100, the run alerts once per UTC day that it's time to move the
treasury to a hardware wallet (`src/treasury/treasury-total.ts`). The alert appears three ways:

- a line in the log;
- `data/private/ALERT-treasury-hardware-wallet.txt`;
- a Windows message box when running under WSL.

**The treasury** (`0xB514882859f43DbF3df664C899D707f649E0CF4A`, `TREASURY_ADDRESS` in
`src/workers/wallet-labels.ts`) is a **dedicated hot wallet in MetaMask**. It is not
hardware-backed. It moves to a hardware wallet once it holds more than $100 in total: wallet plus
Gateway balances, Base and Arc (owner's decision, 2026-11-28). Until then, the account does nothing
else: no other sites, no other tokens, and no signing anything you don't recognise. Accounts
delegated to MetaMask's EIP-7702 contract are what reported phishing has targeted.

**Treasury withdrawal** (`src/treasury/`): paid calls settle in batches into the treasury's Circle
Gateway balance, not its wallet. This local page moves that balance to the treasury's own wallet on
the same chain. The treasury signs in MetaMask through the browser's wallet extension; nothing here
holds or asks for a key.

```bash
pnpm --filter @touchstone/mcp-server run build
pnpm --filter @touchstone/mcp-server run treasury:withdraw -- --network testnet   # or --network mainnet
# open http://127.0.0.1:4700 where MetaMask holds the treasury account
```

The flow follows Circle's docs:

1. You pick a chain and an amount.
2. The server asks Circle's `/v1/estimate` for the maximum fee and the block the signature expires
   at, then builds the burn intent.
3. Your wallet signs it with `eth_signTypedData_v4`.
4. The server checks the signature came from the treasury, then sends it to Circle's `/v1/transfer`.
5. Within 10 minutes, the treasury sends `gatewayMint(attestation, signature)` to the GatewayMinter
   on that chain. `destinationCaller` names the treasury, so no other account can send it: Circle's
   minter checks `msg.sender`, and on Arc testnet another account's mint reverted. Circle's approval
   expires after 10 minutes. One that expires unused is credited back to the Gateway balance, so
   nothing is lost; on Arc testnet the full amount came back about 10 minutes later.
6. The server reads the mined transaction from the chain itself. It reports exactly what happened:
   sender, transaction type, target, data, and the amount the treasury received. It says "Done" only
   for a plain mint from the treasury.

Each withdrawal Circle attests is written to `data/private/withdrawals/` (gitignored). The record
holds what the treasury signed, Circle's answer, any typed confirmation, and the mint transaction
with the server's verdict and facts. That's the treasury's record of money moved.

**Relayed and smart-account mints.** MetaMask can turn an account into an EIP-7702 smart account
during a transaction and have its own relayer send it. Its help pages say gas sponsorship relies on
this and "you cannot opt out". On 2026-11-27 it did this twice on Base Sepolia, even with "Use
smart account" off. The funds reached the treasury both times, because Circle's attestation fixes
the treasury as recipient.

- **Testnet is strict.** A treasury with code is refused, and a relayed mint is reported as a
  failure.
- **Mainnet allows it, with confirmation** (owner's decision, 2026-11-28, while balances are
  small). Before every mint, the page says plainly what the wallet may do and asks Peter to type
  "I accept a relayed or smart-account mint". That confirmation is logged in the record. After the
  mint, the page reports exactly what happened; a relayed mint is never shown as a plain "Done".

Circle's fee is taken from the Gateway balance on top of the amount: on 2026-11-27 its estimate
was up to 0.011 USDC on Base and up to 0.00385 USDC on Arc. The mint needs a little gas: ETH on
Base; on Arc, gas is paid in USDC.

**Guards.** Each one is tested, and each test was checked by breaking the code to make it fail:

- The recipient, depositor and signer are all the treasury, which must be on the wallet list.
- The source and destination chain are the same, with Circle's own contracts and USDC, the
  treasury as the only allowed mint caller, and no hook data.
- The amount plus the fee must fit in the balance, and the fee must be smaller than the amount.
- The signature expires at a block Circle sets.
- The server sends Circle only the intent it built itself; the browser sends back only a signature.
  A prepared withdrawal is used once and expires after 15 minutes. The balance is checked again
  before submitting.
- The server binds 127.0.0.1, answers only its own Host header, refuses a POST from any other
  origin, and serves the page under a policy that runs only its own script.
- The server reads the treasury's code from the chain itself at three points: before anything is
  signed, before asking Circle, and right before the page sends the mint.
  - On testnet, any code stops the withdrawal with a plain warning.
  - On mainnet, code produces a plain notice instead.
- On mainnet, the exact confirmation phrase is required before every mint, and it is logged.
- After the mint is mined, the server checks the transaction itself: sent by the treasury to the
  GatewayMinter, with exactly the prepared data and no value, not a type-4 transaction, succeeded,
  and minted the amount to the treasury. Anything else is reported reason by reason, with the
  facts, never as "Done".
- Right before sending, the page refuses an approval older than Circle's 10 minutes, which would
  only revert.

**What is never charged for** (the paywall settles before the tool runs, so everything a call can be
refused for beforehand is checked beforehand and passed through unpaid): arguments that fail the
tool's schema or its own first checks (`src/tools/schemas.ts`), a model the print excludes
(`get_quote`, `convert`), a paid call with no MCP session (the agent can only refuse it), and
`verify_receipt` on `mainnet`, which answers that it is not available there yet. Still charged: a
`verify_receipt` whose quote does not match the settlement it names — that needs a chain read.

**A reply as JSON:** a client that sends `Accept: application/json, text/event-stream` gets a single
tool reply as plain JSON rather than a one-event stream (`src/workers/json-response.ts`), because
paying clients such as Circle's `GatewayClient.pay()` read the paid response with `response.json()`.

### REST routes (`/v1/*`)

The same five tools as plain HTTP routes, for the x402 marketplaces that list a paid route by its
URL and read its OpenAPI schema (Circle's Agent Marketplace, PayAPI Market, Agentic.market). Served
by the same Worker (`src/workers/rest.ts`); `/mcp` is unchanged.

| Route                                                                  | Tool                        | Price  |
| ---------------------------------------------------------------------- | --------------------------- | ------ |
| `GET /v1/index?date=&version=`                                         | `get_index`                 | free   |
| `GET` or `POST /v1/quote` (`task_class`, `model`)                      | `get_quote`                 | $0.001 |
| `GET` or `POST /v1/convert` (`model`, `input_tokens`, `output_tokens`) | `convert`                   | $0.001 |
| `POST /v1/verify-receipt` (`chain`, `tx_hash`, `quote`)                | `verify_receipt`            | $0.01  |
| `GET` or `POST /v1/cost-per-correct-answer` (`task_class`, `window_days?`, `models?`; `models` comma-separated in a query) | `cost_per_correct_answer` | $0.002 |
| `POST /v1/ask` (`question`, `session_id?`)                             | `ask_touchstone`            | free   |
| `GET /v1/refunds/<transaction>` or `GET /v1/refunds?payer=<address>`   | the refund lookup           | free   |
| `GET /openapi.json`                                                    | the OpenAPI 3.1 description | free   |

Same paywall as MCP (same prices, networks, Kite floor, settlement log), and no MCP session is
needed. Differences worth knowing:

- **An unpaid paid route always answers 402**, even with no arguments, because a marketplace's
  checker calls it exactly that way. Arguments are checked once a `PAYMENT-SIGNATURE` is attached,
  and before the paywall settles it: invalid arguments are a `400` and a model the print excludes a
  `422`, both with `"charged": false`. `verify-receipt` reads the chain after payment, as on MCP, so
  a settlement it cannot find is a `422` with `"charged": true`.
- **A tool the profile holds back** (`verify-receipt` on `mainnet`) answers `501`, uncharged, offers
  no payment, and is left out of the OpenAPI document.
- **`/openapi.json` is built per profile**: it names only the networks and routes that profile can
  deliver, so a spec fetched while the service is on testnet never mentions mainnet. It is hand-written
  from the tools' own input shapes (`src/workers/openapi.ts`) and `openapi.test.ts` fails if they drift.
  Cached for 60 seconds so a profile switch shows quickly.
- The usage and settlement logs do not record which door a call used.

### `ask_touchstone`: questions and feedback from agents (free)

Owner's go, 2026-12-06: AI agents are the likely buyers, and this is how to hear from them. The free
MCP tool `ask_touchstone` and its HTTP twin `POST /v1/ask` (`{"question": "...", "session_id": "..."}`)
send an agent's question to the Touchstone Assay chat assistant, which answers from a catalog of this
server's tools, routes, parameters and prices built from the same table as every public page
(`src/workers/ask.ts`). The answer comes back with a `session_id`; on MCP, one MCP session is one
conversation even without it. Conversations land on the console's Chats tab, marked `ask_touchstone`
or `/v1/ask`, and are kept for 90 days like website chats.

- **How it is wired.** A service binding, `CHAT`, to the chat server's `AgentAsk` entrypoint
  (`wrangler.jsonc` `services`). An entrypoint has no URL, so only this Worker can reach it, and the
  agent's User-Agent and IP it forwards are trusted for the limits. No binding: neither the tool nor
  the route is offered.
- **Limits and cost.** The website chat's own: 20 messages and $0.05 a conversation, 5 new
  conversations an hour per address, and their own daily spending ceiling (`CHAT_AGENT_DAILY_CEILING_USD`, $1.00, split from the website's $3.00 on 2026-12-07 so agents cannot use up the website chat's budget; the website keeps $2.00), plus
  30 questions a day per address for agents. A question under 3 characters never reaches the model.
- **Where an agent gets stuck, it is told.** A REST 402 keeps its x402 header unchanged and carries,
  in its body (empty before), a sentence on how to pay and a `help` pointer to `POST /v1/ask`; REST
  error replies carry the same `help`; an MCP tool error ends with "Questions: call ask_touchstone
  (free)."
- **What is measured, and what is not (owner's review, 2026-12-07).** Agents are not asked the
  website's closing question ("Would you pay for a quote…"): a model's polite answer is not demand.
  What they do is measured instead: after a paid call in an MCP session, this Worker tells the chat
  server over the binding (`markPaidCallFollowed`, after the reply, never on the payment's path), which
  sets `paid_call_followed` on that session's ask conversation, so the console counts asked-then-paid
  and real declines for MCP. A client the 402 list names as a monitor is passed as
  `agent_class: "monitor"` and stored as the visitor label `agent-monitor`; unidentified bots still
  count. The chat server keys its IP hash (HMAC, secret `IP_HASH_KEY`), uses it only in the rate-limit
  counters and stores none with the conversation.
- **Deploying.** The chat server first (it adds the entrypoint and needs migration
  `0004_conversation_channel.sql`; since 2026-12-07 also the `IP_HASH_KEY` secret and migration
  `0005_drop_conversation_ip_hashes.sql`), then this Worker.

### The standard x402 route (plain USDC, no Gateway deposit)

Until 2026-12-02 every 402 offered only Circle's batched Gateway route, which a wallet can pay only
after depositing USDC with Circle Gateway. Ordinary x402 wallets (AgentCash, Poncho and most others)
could not pay at all: AgentCash's real payment was refused with `invalid_signature`, nothing spent.
Each 402 now also offers plain USDC, listed first:

- **Where:** Base mainnet (`eip155:8453`, USDC `0x8335…2913`, signing domain "USD Coin" / "2") on the
  `mainnet` profile; Base Sepolia on `testnet`. Arc is not offered yet (its USDC supports the same
  EIP-3009 payments, domain "USDC" / "2", but Coinbase's facilitator does not cover Arc).
- **Price:** at least $0.002 a call; Circle's Gateway route keeps each tool's own price. Coinbase's
  worst-case fee ($0.001 after 1,000 settlements a month) is exactly half, which the guard allows.
- **Who settles:** the `STANDARD_ROUTE_SETTLER` var. `cdp` (default in `wrangler.jsonc`) is
  Coinbase's x402 facilitator, with the Worker secrets `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET`
  (an Ed25519 key, signed with WebCrypto, no SDK). x402scan only counts payments a known facilitator
  sent, which is why it is not this server. `self` settles with this Worker's own gas key
  (`BASE_GAS_SETTLER_PRIVATE_KEY`: gas only, never the treasury or the attestation contract). `off`,
  unset, or a missing secret: the route is not offered.
- **Before a result is served** (`src/payment-guards.ts`): the authorization pays the treasury at
  least the price, is valid now and expires within the 402's timeout, its nonce was never seen
  (`payment_nonces`, failing closed), and after settlement the receipt is read back from Base: a
  successful USDC transfer from the payer to the treasury. An unconfirmed settlement is not served,
  and the owner is emailed.
- **A settlement that cannot be confirmed in time** (since 2026-12-07, after a buyer's 0.002 USDC landed
  but was not seen within the old 15-second wait, so the buyer got no result): the receipt is read from
  two RPCs in parallel (`BASE_RPC_URL`, then a public backup) for up to 30 seconds, and the paywall's
  ceiling is 45 seconds on both doors. If it is still unconfirmed, the payment is written to
  `undelivered_settlements` before the reply goes out, and re-checked on the chain every 15 minutes
  (`src/workers/undelivered.ts`, cron `*/15 * * * *`): it becomes `paid_not_delivered` (the owner is
  emailed how to refund) or `not_paid`. A refund is recorded by hand as `refunded` with its
  transaction; no row is ever deleted. The weekly report and the console's Payments tab show them.
  Workers Logs are on (`observability`) so the next incident has a visible cause.
- **The buyer is told** (owner's go, 2026-12-07; `src/workers/refunds.ts`). A plain USDC transfer
  carries no message, so a refund alone would arrive unexplained. The refusal itself, the only moment
  the buyer is connected, names the payment's transaction and says that, if it settled, it is
  refunded in full to the paying address from the address it paid (the treasury), and where to
  follow it. On REST the 402 body now keeps that reason when a payment was attached (it used to be
  replaced by the generic how-to-pay sentence); on MCP it already reached the body. The free lookup
  `GET /v1/refunds/<transaction>` (or `?payer=<address>`, newest 20) answers from
  `undelivered_settlements` with the status, what it means and the refund's transaction once
  recorded; two constant `SELECT`s, bound parameters, and the table's `reason` and `note` columns stay
  private. Listed in `/openapi.json` with `security: []`, and in the `ask_touchstone` catalog.
  Refunds are still sent by hand: no key that can move money is in this Worker.
- **Cost guard** (`src/workers/route-guard.ts`): if settling one payment would cost more than half
  the route's $0.002 (Coinbase's fee, or gas in `self` mode), the option is left out of the 402 and
  the owner is emailed, at most once a day. In `self` mode the gas key's balance is also checked,
  with an email below $0.50. Every payment's gas and fee go to `settlement_costs`. In `cdp` mode the
  guard also asks Coinbase's `/supported` (read-only, authenticated) every 10 minutes: credentials it
  refuses, or Base missing from its list, take the option out of the 402 and email the owner.

Two new tables in `touchstone-settlements`, created by hand before the first deploy, as `calls_daily` was:

```bash
npx wrangler d1 execute touchstone-settlements --remote --command "<PAYMENT_NONCES_SCHEMA>"   # src/payment-guards.ts
npx wrangler d1 execute touchstone-settlements --remote --command "<SETTLEMENT_COSTS_SCHEMA>" # src/workers/route-guard.ts
npx wrangler d1 execute touchstone-settlements --remote --command "<UNDELIVERED_SCHEMA>"     # src/workers/undelivered.ts (2026-12-07)
```

**Reconciliation, daily at 03:37 UTC** (`src/workers/reconcile.ts`): Gateway settles in batches, so a
Gateway payment is logged with its transfer id and an empty `batch_tx`. Once Circle's transfer record
(`GET https://gateway-api.circle.com/v1/x402/transfers/{id}`, no credential needed) reads `completed`
with a `txHash`, the job writes that hash into `batch_tx`, so every logged payment traces to a chain
transaction. Standard-route payments already carry theirs in `reference`. The weekly report states
how many Gateway payments are still untraced.

**402s by agent string** (`src/workers/challenge-agents.ts`): each 402's User-Agent (trimmed, never
an IP or wallet) is counted per day in `challenges_by_agent`, classed as `monitor` (known x402
monitors, linters and crawlers, or clients that say they never pay), `us` (only our own exact agent
strings, `touchstone-internal-test` and `touchstone-reply-check/<version>`, not any `touchstone-`
prefix; and the `touchstone` listing) or `unknown`. The weekly report lists unknown first, so a real buyer who saw
a price and did not pay stands out. Our own tests send `User-Agent: touchstone-internal-test`. One
more table, created by hand before deploy:

```bash
npx wrangler d1 execute touchstone-settlements --remote --command "<CHALLENGE_AGENTS_SCHEMA>" # src/workers/challenge-agents.ts
```

### The SIU price in every 402

Every payment offer in a paid tool's 402, on MCP and REST alike, states the same price in SIU beside
the USDC amount. It sits under its own key in x402's per-offer extension field, so it never replaces
a field Circle or Kite set there, and clients that don't know it ignore it:

```json
"extra": {
  "name": "…", "version": "…",
  "touchstone": {
    "price_msiu": "710",
    "rate_usd_per_siu": "0.001409",
    "grade": "commodity",
    "print_id": "2026-11-26-commodity",
    "print_date": "2026-11-26",
    "print_hash": "0x…",
    "methodology_version": "v0-draft",
    "methodology_revision": "rules-2026-11-21"
  }
}
```

The values above are the 26 November 2026 Commodity print's, for `get_quote` at $0.001.

- **What it is.** A comparison price only. The buyer pays the USDC amount in the same offer.
- **How it is computed.** The offer's own amount, divided by the Commodity print's Dated SIU, in
  thousandths of an SIU, rounded half-up to a whole mSIU once, at the end, with no floating point
  (`@touchstone/print`'s `siuPriceFor`). Each offer is priced from its own amount, so Kite's higher
  floor shows as a higher mSIU figure.
- **It follows the daily print.** It is computed from whichever Commodity print is latest: from the
  newest date, the latest correction that nothing supersedes. The print's id, date, body hash and
  methodology identifiers come with it, exactly as the signed print carries them, so anyone can check
  the rate.
- **A print older than 7 days omits it.** When the latest Commodity print is more than 7 days old,
  or there is none, or it cannot be read, the offer carries the USDC amount only. The figure is left
  out, never guessed, and nothing about it can stop a 402 from being sent.
- **Measured.** Each 402 is logged with whether it carried an SIU price (`src/workers/siu-measures.ts`).
  On MCP, a one-way tag of the session id also lets a 402 be matched to a later payment in the same
  session; REST calls have no session and count toward coverage only.

The MCP tool descriptions, `mcp.json`, `llms.txt` and the for-agents page state the same figure from
the same table (`PAID_TOOL_PRICES_USD`), each with the print date it used.

## Listing this server

### Official MCP registry (registry.modelcontextprotocol.io)

`src/manifest/server.json` is the registry manifest, with its URL tagged `?via=registry`. Version
0.1.0 was published on 2026-08-31 and 0.2.0, the mainnet text, on 2026-11-28; 0.2.1 adds the tag.
Publishing needs the GitHub account that owns the `io.github.petrkrulis2022` namespace:

```bash
curl -L "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_linux_amd64.tar.gz" | tar xz mcp-publisher
./mcp-publisher login github            # a code to enter at github.com/login/device, as petrkrulis2022
cd src/manifest && ../../mcp-publisher publish   # run from the directory holding server.json
curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.petrkrulis2022/touchstone-mcp"
```

Each publish needs a new version number. Glama and PulseMCP copy the registry's entry.

### Which listing brought a call: `?via=`

Every listing links the server with its own tag (`src/workers/channel.ts`):

| Listing | Link |
| --- | --- |
| Registry (and Glama and PulseMCP, which copy it) | `https://mcp.touchstoneassay.com/mcp?via=registry` |
| mcprush | `https://mcp.touchstoneassay.com/mcp?via=mcprush` |
| Circle Agent Marketplace | `https://mcp.touchstoneassay.com/v1/quote?via=circle` |
| The daily tweet on X | `https://mcp.touchstoneassay.com/mcp?via=x` |

Only the tags in `CHANNELS` are kept; anything else is recorded as `other`, and no tag as `direct`.
The tag is recorded in three places:

- on every usage event, as blob3 (blob6 for the 402 and paid-in-session measures);
- on every paid call's settlement-log row, in the `via` column;
- in the payment export's last column.

An MCP client that drops the query string after the session opens still counts: the tag is
remembered for the session for 7 days, under a hash of the session id. Payments from before
2026-11-28 have `via` empty.

### Smithery, Glama, PulseMCP, mcp.so

Each has its own submission flow (typically: connect the GitHub repo through their dashboard, or
a registry-specific manifest file), and none were verified against live documentation while
building this package — consult each registry's current docs directly before submitting rather
than trusting a summary here that could be stale by the time you read it.

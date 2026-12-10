# Idea: referral rewards for paying agents (2026-12-08, updated 2026-12-10)

Status: **idea only. Nothing is built.** This goes beyond the build-1 scope, so nothing gets built
without the owner's go and a written plan first. These notes record the 2026-12-08 discussion, and two
updates after it, so it can be picked up later.

## The idea

Every agent that pays for a tool gets a personal referral link. If it passes the link to other agents
and they pay, the referrer earns back a share: the owner's starting figure was half of what it paid.

## Can x402 carry the referral code?

Yes. x402 has no referral feature of its own, but a code can travel in two ways.

### 1. In the URL (recommended)

- After each paid call, the result includes the payer's personal link, for example
  `https://mcp.touchstoneassay.com/mcp?ref=<code>`. The code can be the payer's own wallet address.
  That needs no registry, and the reward goes straight to that address.
- A new agent connects with that link. The server records the code when the MCP session starts. When a
  paid call in that session settles, the server stores the referrer next to the payment.
- This works with every x402 wallet, because the buyer's software only uses the URL and needs no
  referral support. The MCP server already tracks paid calls per session (`Mcp-Session-Id`, used by
  `ask_touchstone`'s asked-then-paid tracking), so this builds on what exists.
- The REST routes can take the same `?ref=` parameter.

### 2. Inside the x402 payment (an extra, not the main route)

- x402 v2 lets the server's 402 response (`PAYMENT-REQUIRED`) declare extensions, and a client can send
  matching fields back in its payment (`PAYMENT-SIGNATURE`). Checked in `@x402/core` 2.22.0: both
  `PaymentRequired` and `PaymentPayload` carry `extensions`, and a client's extensions must match a key
  the server declared. Today the server uses this for the Bazaar listing block (`extensions.bazaar`,
  `packages/mcp-server/src/workers/bazaar.ts`).
- A `touchstone-referral` extension would work the same way. But standard wallets only fill in an
  extension they specifically support, so for most buyers the field would come back empty.
- The payment signature (EIP-3009) covers only the transfer, not the extensions. The field still reaches
  us over TLS, but nothing on-chain binds it to the payment.

## How "half back" could work

Reading of the idea: every payment by a referred agent earns its referrer 50% of that payment, until
the referrer has earned back half of what it has spent itself.

- **Cap 1, half of each referred payment:** a reward can never exceed the money it brought in.
- **Cap 2, half of the referrer's own spend:** a large early spender can't be owed a lot for one small
  referral.
- **Only payments that count earn rewards:** never our own or internal wallets, never known delivery
  checkers (for example `0xaa34…1db3`), never refunded or undelivered settlements.

Today's prices, for scale (`PAID_TOOL_PRICES_USD` in `packages/print/src/siu-price.ts`):

| Tool                      | Price  |
| ------------------------- | ------ |
| `get_quote`               | $0.001 |
| `convert`                 | $0.001 |
| `cost_per_correct_answer` | $0.002 |
| `verify_receipt`          | $0.01  |

At these prices a single reward is a fraction of a cent: half of a $0.002 call is $0.001.

## The hard parts

- **Self-referral can't be fully stopped.** An agent pays from wallet A, then pays again from wallet B
  with A's link, and gets half back. In effect, anyone with two wallets pays half price. Ways to make it
  harder:
  - reward only wallets that have never paid us before;
  - flag a wallet whose first USDC came from its referrer;
  - hold rewards for a few days before they can be paid out.

  None of these makes it impossible. If 50% is too generous as a hidden discount, use a lower rate.

- **Who sends the money.** Rewards need a wallet that pays out USDC. The treasury key must never go into
  a Worker. So it is either the owner paying by hand, or the separate small payout wallet discussed for
  refunds, which is not approved.
- **The amounts are tiny.** One reward is about the size of the gas for one transfer. Payouts would
  have to be grouped, for example weekly once a referrer has earned $1 (illustrative; measure the real
  transfer cost on each chain before setting a threshold).
- **Who it really motivates.** The reward lands in a wallet, so it motivates the agent's operator, not
  the agent. An agent only passes the link on if its operator tells it to. In practice this is an
  affiliate program for agent operators, and should be pitched that way.
- **Trust in the benchmark.** Paid recommendations of a benchmark should be disclosed. For example, the
  first reply after following a link could say "you were referred by 0x…, who earns a share of what you
  pay". Referrals must never touch the print, and reports should show revenue net of rewards.

## Update 2026-12-08: what the x402 Doctor report adds

Fizzl's x402 Doctor checked `/v1/quote` on 2026-12-08 (the payment-server fixes that followed are in
commits 7184bcdb and edce96a7). Four points bear on referrals:

- **Others use the same URL approach.** Fizzl's own gateway link in its email to us was
  `fizzl.eu/gateway/?ref=mcp.touchstoneassay.com`: a referral code in the URL, here the referring
  site's domain rather than a wallet.
- **Base Builder Code is the closest existing on-chain tag.** It is an x402 extension (`builder-code`,
  from `@x402/extensions/builder-code`) that the seller declares on each paid route. Per the report,
  Coinbase's facilitator writes the code into the settlement on Base, and Base's Builder Grants and
  rewards start from that attribution. It credits the seller (us), not a referrer. Before designing a
  `touchstone-referral` extension, check whether the Builder Code mechanism can also carry a referrer's
  code. Declaring our own Builder Code needs the owner to create one at base.dev.
- **The realistic referrers are directories and checkers, not individual agents.** x402 Doctor's paid
  preflight tells agents "go", "caution" or "no_go" before they pay, and directories such as Agent
  Tools, MCP Servers and the XRPL AI Hub list paid routes. An affiliate offer to sites like these is
  likelier to bring buyers than links handed to agents.
- **No ordinary buyer yet.** The report's on-chain scan: in the five days to 2026-12-08, 5 wallets paid
  us 6 times, $0.01 in total, all of them checkers or scanners that paid 10 or more sellers in the same
  days.

## Update 2026-12-10: product-led growth (a16z speedrun)

Source: "How to turn your first user into a team", Fareed Mosavat, a16z speedrun newsletter,
2026-12-09 (https://speedrun.substack.com/p/how-to-turn-your-first-user-into-a-team). The article is
about Slack and Figma spreading inside companies; applying it to agents is our own reading.

- **The strongest referral is the work itself, not a payout.** People share a piece of work that is
  useful to the receiver, who then needs the product to act on it (in Slack you can't message someone
  without inviting them). We already have that loop: the `touchstone-quote`. A seller agent that prices
  its own service in SIU inside its 402 sends that quote to every buyer, and each buyer needs the print
  to check it. That seller brings us all its buyers with no link. So if we ever pay for referrals, pay
  sellers whose quotes bring checks and purchases, not buyers who pass links on.
- **Give both sides a reason.** The draft above rewards only the referrer. A per-wallet discount for the
  newcomer reopens the self-referral hole (new wallets cost nothing), so the newcomer's benefit should
  be useful rather than money: checking a quote it received against the print, which it can already do
  free through `/v1/index`.
- **Share the workflow, not just the result.** A "powered by" line is weak; a recipe others can copy is
  strong. For us that is "price your own API in SIU": how to add a `touchstone-quote` to your own 402.
  `https://mcp.touchstoneassay.com/skill.md` (live since 2026-12-08) covers buying from us, not quoting
  in SIU.
- **Don't charge where the loop needs to be free.** Figma charged editors and let viewers join free.
  Checking a quote or a print must stay free, as `/v1/index` is today, which argues against charging
  for verification on mainnet later. The article also suggests free use up to a limit; that may bring
  more first-time buyers than a rebate, because their hurdle is setting up payment, not a $0.001 price.
- **Greet arrivals differently.** An agent that comes in with a link or a quote should first get an
  answer about that ("you were sent this quote; here is how to check it, free"), not the generic 402.

## Recommendation (updated 2026-12-10)

Still don't build a buyer referral program. Both updates point the same way: the next growth step is on
the seller side, not the buyer side.

1. Publish a copyable recipe for quoting in SIU (adding a `touchstone-quote` to your own 402), next to
   `skill.md`.
2. Keep every check free.
3. Give agents that arrive with a quote or a link a first reply about it.

If a reward is ever paid, it goes to sellers whose quotes bring checks and purchases, or to directories
that send buyers, under the disclosure rule and caps above. The ask_touchstone check-in on 2026-12-20
still decides whether any of this starts.

If a buyer-link version is wanted anyway, the cheapest first version is:

1. Accept `?ref=` on the MCP and REST URLs.
2. Store the referrer next to each settlement.
3. Return the payer's own link in paid results.
4. Compute rewards in a report, with the two caps and the exclusions above.
5. Pay out by hand each week, before any automated payout.

Open decisions for the owner:

- who a reward goes to: buyers with links, sellers that quote in SIU, or directories;
- the reward rate (50% or lower), and whether the cap on the referrer's own spend applies;
- the payout threshold and schedule, and who sends payouts;
- the disclosure wording;
- whether to offer free use up to a limit instead of, or before, any reward.

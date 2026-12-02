# CLAUDE.md — Touchstone Assay project context

_Save this file at the repo root. Claude Code reads it at the start of every session. Keep it current; it is the single source of shared context._

---

## What this is

**Touchstone Assay publishes Dated SIU — the benchmark price of AI inference work.**

One **SIU** (Standard Inference Unit) is a fixed quantity of AI work: a versioned benchmark basket of inference tasks completed at a defined quality threshold. Its dollar price floats and is published as a signed, versioned print. Every model carries an exchange rate into SIU. Quotes travel as an extension of the x402 and MPP payment protocols; settlement is in USDC.

Touchstone Assay is a **measurement standard and data publication**. The Assay measures and never issues, clears or holds a position in what it measures. The paid data tools are sold by Markets, which design document v6.4 places on the currency company's side, not the Assay's ("two sides"). Never write "backed by", "peg", "invest", "real-time" or "oracle" in code comments, docs or UI copy. Prints are _signed and hash-anchored_ — that is integrity of publication, not oracle computation.

Our own instruments (AGU, fSIU, or any instrument denominated in SIU) are never called "pegged", a "stablecoin", or said to pay "yield". Describe them as _denominated in work, held against a reserve of claims on future verified work_. The ban is on describing our instruments, not on the words themselves: USDC, or SIUSD later, is correctly called a stablecoin.

The analogy that governs the print: Dated Brent is a benchmark grade priced in dollars. Inference is the commodity, SIU is the grade, the dollar settles. Instruments denominated in SIU belong to the currency company and are kept apart from the print. A touchstone is the fine-grained stone assayers have used since antiquity to test a metal's purity — rub the sample against the stone, compare the streak to a set of known-purity reference streaks. That is an assay, not a currency: the stone holds no position in the gold it tests. Touchstone Assay tests and publishes the price of inference the same way — it takes no position in what it measures.

**Positioning:** Silicon Data prices the machine-hour; Dated SIU prices the completed task.
**Method:** verified, not surveyed. The index is measured by actually buying inference, not by surveying prices.

---

## Vocabulary — use these exact terms

| Term                   | Meaning                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------ |
| **Touchstone Assay**   | The protocol and publisher. The project name.                                        |
| **Touchstone**         | Conversational short form of the project name.                                       |
| **SIU**                | The unit. Standard Inference Unit.                                                   |
| **Dated SIU**          | The published spot assessment — "the print".                                         |
| **Model SIU**          | The published index — Dated SIU itself. Workload is fixed and reproducible.          |
| **Workflow SIU / Outcome SIU** | Never an index — no canonical workflow exists to standardize against. An analytics product computed per customer about their own agents, never a print. |
| **the basket**         | The versioned set of benchmark tasks defining one SIU. Current version: `SIU-2026a`. |
| **the print**          | One published assessment, dated, signed.                                             |
| **exchange rate**      | A model's cost expressed in SIU terms.                                               |
| **the floor**          | Hardware cost of producing one basket, published as a comparison column.             |
| **market spread**      | print ÷ floor.                                                                       |
| **`touchstone-quote`** | The pricing extension inside an x402/MPP payment-required response.                  |
| **fSIU**               | A dated claim on work (v6.4's "work claim"). Testnet only.                           |
| **pooled fSIU**        | Later (v7 instrument table). Pooled claims redeemable on demand are retired (v7).     |
| **AGU**                | Working name of the work balance. Its design is not chosen: the candidates are compared in Stage 0 (v7); v6's AGU as designed is retired and kept only as a Stage 0 baseline. |
| **TallyMarket**        | The marketplace where buyers post work and operators are paid only on a pass. Run by Markets. Clearing in it runs on testnet. |
| **clearing accounts**  | Accounts in SIU at a clearing operator (Markets, inside TallyMarket, or a third party), so most agent payments are ledger entries. Testnet. |
| **SIU-indexed contracts** | Contracts denominated in SIU and settled in dollars. Need no token; start now (v7). |
| **SIU price field**    | A standard field carrying the SIU price, any instrument or contract can read. Needs no token; starts now (v7). |
| **the currency company** | The separate company (name to be chosen) that runs Markets: TallyMarket, clearing, issuance and the work balance. The Assay leaves for a foundation before any currency carries real value. |
| **Markets**            | The currency company's operating side, including the paid data tools.                |
| **Stage 0**            | The mechanism simulation that comes next (v7): compares the work-balance candidates before anything is built for real. |
| **wSIU**               | Retired (v6.4 C8): economically identical to holding USDC. Do not build.             |
| **SIUSD**              | Later, white-label (M0 or Open USD), only after the lab and counsel (v6.4 C9). Do not build. |
| **AIXD**               | Legacy internal codename. Do not use in new code or docs.                            |

---

## Roadmap (design document v6.4)

**Phase 0 — now to December 2026. The price live, paid and credible.**
The SIU basket and measurement harness; price scrapers; the print pipeline with signing and publication, anchored on Base and Arc mainnet; a public index page; a five-tool MCP server behind x402 payment (the fifth, `cost_per_correct_answer`, added by the owner on 2026-11-30); the `touchstone-quote` specification; the agentic-settlement metadata specification; a non-custodial escrow contract (testnet); a listing on the Circle for Agents marketplace; demo buyer and seller agents. Fee capture comes from being in the payment path, not from issuing an instrument. The products that need no token start now (v7): SIU-indexed contracts, a standard SIU price field, and clearing in TallyMarket on testnet. Next: the Stage 0 mechanism simulation (v7).

**Phase 1 — Q1 2027. The ecosystem lab.**

**Phase 2 — Q2–Q3 2027. Outside issuers.** Instruments are issued by others against the published standard.

**Phase 3 — after counsel's opinion. The spin-out.** The currency company separates; the Assay leaves for a foundation before any currency carries real value.

**Phase 4 — scale.** Reference-rate licensing to licensed derivatives venues. **Never** a Touchstone-operated derivatives venue — a benchmark's commercial value is that its publisher holds no position.

_Design consequence:_ receipt and quote formats stay additive, so instruments denominated in SIU can read them without a rewrite. Solana is planned only as a network for x402 payments later (v6.1), not a port.

---

## Hard invariants — never violate these

1. **The print is computed from executed runs only.** Published list prices inform exchange rates and are never inputs to the print. Evidence ranks: executed runs and reconciled invoices first, routed-market realised flows second, list prices last.
2. **The escrow contract is non-custodial.** Funds move only to the pre-agreed seller, back to the buyer, or to the fee treasury. No admin path to user money exists in any code path.
3. **Tokens: testnet only.** A task may mint, wrap or issue a test instrument on testnet without stopping to ask: the Gate Market fSIU testbed's `WorkClaim`, `CapacityBond` and `ClaimRouter` (`docs/gate-market-spec.md`, companion `docs/monetary-design.md`) and the Blockworks trial's inside unit, AGU-lab, among them. Never a governance, reward, staking or profit-share token; never a token sale; no airdrops, allowlists, waitlists or early access. Until counsel's full opinion, nothing except the paid data tools carries real value on mainnet (v6.4 D1): for any mainnet issuance, stop and ask. Every other invariant here still applies. (Kept at number 3 so references to invariants 4–7 stay valid.)
4. **No floats in money maths.** Decimal strings or integer minor units throughout. Rounding applied at publication only, per stated rules.
5. **Never use public benchmark datasets.** HumanEval and similar are in every training set. Task instances are generated from public templates with a per-print seed; the seed is published after the print so anyone can reproduce.
6. **Quality gates are objective in v1.** No judge models — they cost money, add variance, and import someone else's opinion into the number.
7. **Verified-work proofs feed receipts and reputation, never supply.**

---

## Stack and conventions

TypeScript everywhere except contracts, strict mode, ESM, pnpm workspaces. Vitest for tests. Solidity with Foundry for contracts. Stage 0's mechanism simulation uses the existing TypeScript lab engine; Python only for analysis, or for the benchmark's optimiser if needed.

Storage is flat files under `data/`, git-tracked — no database. `data/prints/` being a public git repo _is_ the publication strategy: immutable history, free hosting, verifiable by anyone.

Deployment chain for contracts: **Base**. Write contracts with no chain-specific assumptions so Arc (Circle's L1) is a deployment target rather than a rewrite. The MCP paywall settles through Circle's Gateway and is chain-abstracted.

Arc mainnet (chain id 5042) is live: the paid tools have accepted payment on Base and Arc mainnet since 2026-11-26, and `TouchstoneAttestationV2` (same address on Base and Arc, `data/deployments/base-mainnet.json`, `arc-mainnet.json`) has anchored every print on both since 2026-12-01 (`docs/anchoring-mainnet.md`). Arc Testnet (chain id 5042002) keeps `TouchstoneAttestation`/`TouchstoneEscrow` (`data/deployments/arc-testnet.json`) and the buyer/seller demo loop running as Cloudflare Workers (`packages/agents/src/workers/`, `docs/demo-arc.md`). `TouchstoneEscrow` stays on testnet on every chain until the mainnet preconditions are met (Safe treasury, settled `feeBps`, an air-gapped publisher key, external review).

Circle Agent Stack components in use: Nanopayments/Gateway for the paywall, Agent Wallets for the demo agents, Circle CLI for provisioning, Agent Marketplace for distribution. Circle's own MCP server should be installed so SDK documentation is current.

---

## Repo layout

```
touchstone-assay/
  packages/
    basket/          SIU-2026a task definitions + seeded instance generators + graders
    harness/         run orchestration, provider adapters, usage capture
    prices/          scrapers, model registry, immutable price snapshots
    print/           index computation, canonicalisation, signing
    sdk/             touchstone-quote types, quote builder/validator, receipt verifier
    mcp-server/      five tools + x402 paywall
    contracts/       Solidity: TouchstoneAttestation, TouchstoneEscrow
    agents/          demo buyer + seller agents
  data/
    registry/        models.json, price snapshots
    runs/            raw run records
    prints/          signed prints — the product
  docs/
    build1-spec.md   the engineering specification
    methodology.md   the published methodology, versioned
    datum-quote.md   the extension spec (filename kept from the pre-rename name; prose updated)
    settlement-metadata.md
  site/              static index page
```

---

## Working agreement

Plan before implementing anything that touches more than two files; show the plan and wait. Tests are mandatory for graders, print computation, and contracts — optional elsewhere. No new runtime dependencies without saying why. If a task appears to require scope beyond the current phase, stop and ask rather than implementing it. Never invent numbers in documentation or UI copy; if an example value is needed, label it illustrative.

Reference documents: design document v6.4 (https://claude.ai/artifact/NkLBqJkTqyYUmHqWdPBhCa) is the authority for direction; v7 (https://claude.ai/artifact/UQWpmvM19VjLHZD3bKivvq) replaces it once adopted. The confirmed v7 direction note governs Experiment 4 until v7 is adopted. `docs/build1-spec.md` is the record of what build 1 shipped. This file is the authority for vocabulary, invariants and boundaries.

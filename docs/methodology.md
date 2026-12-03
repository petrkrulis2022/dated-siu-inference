# Methodology — v0

_`methodology_version` on every print refers to a section of this document; `methodology_url`
links here. This is the authority for how a Dated SIU print is computed — `docs/build1-spec.md`
is the engineering specification that implements it. Every rule below is either already
implemented in `packages/print`/`packages/basket`/`packages/prices` (cited by file) or stated as
an explicit open item, never left ambiguous. A sceptical outsider should be able to check every
claim here against the code that produces a print, not just against this prose._

**Status:** v0. No print has been marked `final` yet — see `docs/grant-base.md`'s readiness
checklist for the current, honest state of what has and hasn't been exercised against a real
print. This document describes the rules that will govern the first prints, not a retrospective
of ones already published.

---

## 1. What is measured

One **SIU** (Standard Inference Unit) is a fixed quantity of AI work: a versioned benchmark
basket of inference tasks, completed at a defined quality threshold. The current basket version
is **`SIU-2026a`** — three task classes, weighted `T1: 0.50, T2: 0.30, T3: 0.20`
(`@touchstone/basket`'s `TASK_CLASSES`). Dated SIU is the dollar price of one basket, published as a
signed, dated print. It is a measurement, not an instrument: nothing described in this document
is for sale, and the print is not a peg, an oracle computation, or a claim about real-time market
conditions — see `CLAUDE.md`'s vocabulary for the exact terms this project holds to.

The analogy that governs every design decision below: oil never got its own currency, it got a
benchmark grade — Dated Brent — priced in dollars. Inference is the commodity, SIU is the grade,
the dollar settles.

### What this measures, and what it doesn't

Dated SIU is an assessment of qualifying inference work under a versioned basket, a stated
model/provider configuration, and an objective quality gate (§5). **It is not a prediction of
production agent costs**, which vary with workflow design, tool reliability, retry policy, and
context handling — a fixed basket run under controlled settings cannot capture those, and reading
Dated SIU as "the cost of AI work" in general overextends the claim.

A documented production incident illustrates why configuration, not just the model, decides cost
and latency: [Local First AI, "The Model Wasn't Broken," 2026-08-30](https://localfirstai.eu/posts/2026-08-30-the-model-wasnt-broken/)
— external finding, not Touchstone's own — describes `gemma4:31b` running at roughly 1/400th of
its normal speed (94 seconds versus under one second) because of a single unexamined context/
KV-cache reservation default, on otherwise identical hardware. The diagnostic tell was a pegged,
not idle, CPU — the process was working, not stuck — and sweeping the setting produced a cliff,
not a slope: fine, fine, fine, then catastrophic past a threshold. The model wasn't broken; the
configuration was. The methodology point this supports: a throughput or cost claim without its
full execution configuration can be wrong by orders of magnitude, which is exactly why
`RunRecord.deviations` (§3, already implemented) exists — to record every forced configuration
change rather than silently discarding a real data-quality signal.

### The series does not yet evidence deflation

Stated plainly because the claim appears elsewhere in this project's own materials and the data
does not currently support it. Fitted log-linearly over every print published so far
(2026-09-27):

| Series | Prints | First → last | Drift per day | R² |
| --- | --- | --- | --- | --- |
| Commodity SIU | 26 | 0.0014 → 0.001433 | +0.034% | 0.21 |
| Frontier SIU | 25 | 0.012 → 0.01738 | +1.69% | 0.58 |
| Dated SIU (blended) | 35 | 0.0015 → 0.011 | +5.79% | 0.63 |

**No series shows a measurable decline.** Commodity SIU — the cleanest read, since it is least
disturbed by registry change — is flat: +0.034%/day at R² 0.21 is noise, not a trend. The two
steeper series must not be read as price movement at all: the registry grew materially across
that window (grok-4.6 on 2026-09-08, the Claude models, and others), and every admission changes
the basket's composition. A composition effect is not a price effect, which is exactly why
`constituent_changes` is disclosed on the face of each print.

The consequence, recorded here rather than left implicit: "AI work gets cheaper over time" is a
claim about the market, not an observation from this series. Anything derived from an assumed
decline — a forward curve priced off expected cost decay in particular — would be pricing an
assertion, not a measurement. Found live, 2026-09-27, when the Gate Market testbed needed a
forward curve and this series could not supply one; see docs/monetary-design.md §6.4.

### Model SIU is an index. Workflow SIU and Outcome SIU are not, and never will be.

Model SIU — Dated SIU itself — is reproducible because the workload is fixed and published:
anyone can regenerate the exact instances from the published template, seed, and basket version,
and independently re-run the measurement (§4). A workflow has no equivalent canonical form to
standardize against — a research agent's cost depends on its own prompts, tools, and retry/
fallback rules, none of which are standard across agents. Publishing "our reference workflow
costs $X" would measure Touchstone's own implementation choices rather than the market, which is
how a benchmark stops being neutral.

Workflow and outcome measurement are therefore **analytics products**, computed for a specific
customer about their own agents, sold as a service — never published as a print, and never
described as an index. Full framing and business rationale: `docs/positioning.md`.

### A generated types file can constrain a global type where nobody will look

`wrangler types` writes `worker-configuration.d.ts`, which is git-tracked and regenerated by a
command nobody runs while debugging. It does two things worth knowing about:

- It captures each Worker var's **current value as a string literal type**, not as `string`.
- It augments the **global** `NodeJS.ProcessEnv` with them.

So in `packages/mcp-server`, `process.env.TOUCHSTONE_CHAIN_NAME` had the type
`"base-sepolia"` — not "a string that is currently base-sepolia", but a type asserting it can be
nothing else. Any `if (chain === "arc-testnet")` written later types as `never` and narrows the
branch away, silently and correctly by TypeScript's rules. That is a chain-specific assumption
hardened into the type system, which is exactly what this project's deployment rule exists to
prevent, placed where no one would think to look for it.

It surfaced only because test files were brought into `tsc` and a test tried to pass a different
address. Three years of production code could have read that var without anyone noticing.

**The rule:** a function that reads configuration takes a plain
`Record<string, string | undefined>`, never `NodeJS.ProcessEnv`. The global type belongs to
whatever generator last wrote to it, and a signature that references it inherits that
generator's opinions about your deployment.


## 2. Inputs and the hierarchy of evidence

**The print is computed from executed runs only.** Three kinds of evidence exist, in strict
descending order, and only the first is ever an input to the print itself:

1. **Executed runs and reconciled invoices.** `@touchstone/harness` actually calls each registered
   model with the real basket and captures real token usage, the service tier that served each
   call, and what the call was billed. From `rules-2026-11-20` a call's cost is the amount its
   provider's own response says was billed (OpenRouter's `usage.cost`, xAI's
   `cost_in_usd_ticks`). Where a response reports no billed figure (Anthropic, OpenAI, Google),
   its tokens are priced against a pinned price snapshot at the list price of the tier the
   response reports, and the provider's invoice reconciles it (§7). From `rules-2026-11-21` that
   list price counts each cached prompt token once, at the cached rate: Anthropic reports cache
   reads apart from the prompt, and every other provider counts them inside it. This is the only
   tier that ever produces a number in `exchange_rate_table` or `dated_siu`.
2. **Routed-market realised flows.** Where a defensible source of real usage share across models
   exists, it informs _weights_ — never costs. See §3's host-weighting note and the registry
   inclusion policy below for exactly where this tier can and cannot enter the computation.
3. **Published list prices.** Inform exchange-rate sanity checks and the subsidised-supply flag
   (§3) — never an input to the print. A price a provider merely advertises is not evidence that
   anyone paid it.

This ordering is a hard invariant, not a style preference: mixing evidence tiers inside a single
computed figure is exactly the kind of thing an outside auditor would be right to flag, and
`packages/harness`'s run records (`RunRecord.usage`, `service_tier` and `billed_usd`, captured from
the real provider response, never from a list price) are the only thing `packages/print`'s cost
computation reads, with the price snapshot only for a call whose response reports no billed figure.

**A fourth category exists and belongs to none of these tiers: telemetry from Touchstone's own
demo agents** (`data/agent-runs/`, `packages/agents`). It is never an input to the print, at any
tier — not because it's low-quality evidence, but because it isn't market evidence at all. Every
record there comes from an agent Touchstone Assay itself controls, running one fixed canned task
against a small, hand-picked set of models. That makes it genuinely useful for understanding
workflow behaviour (retries, latency, routing) and equally genuinely useless as evidence about
what independent buyers and sellers actually do — see `data/agent-runs/README.md`.

## 3. Policies

### Cache policy

Prompt caching changes the real cost of a call, so it must be either uniformly disabled or
explicitly modelled — never left to vary silently by provider. **T2 (the long-context class)
generates every instance with `cache_control: "disabled"`** (`@touchstone/basket/src/t2/generate.ts`);
T1 and T3 never set caching-related parameters at all, since their contexts aren't long enough for
caching to be a live policy question. Where a provider cannot honour an explicit disable request,
that is logged as a deviation on the run record (`RunRecord.deviations`) rather than silently
accepted.

**Worked note — cache policy alone can move a print by over 12%.** From the checked-in worked
example (`docs/siu-worked-example.md`, illustrative fixtures, not real prices): starting from a
baseline print of `$0.03833`, applying a hypothetical cache policy to a single model in the
reference set — 40% of that model's T2 input served from cache at 10% of the input price — moves
the print to `$0.03360`, a **`−12.3%`** delta, computed by the same `cachePolicyVariant`/sensitivity
code path (`packages/print/src/compute/sensitivity.ts`) that produces every print's disclosed
sensitivity block. This is exactly why cache policy must be stated and fixed, not left to reader
inference: a policy choice invisible in the headline number can move it by more than a typical
day's market movement in the underlying models' list prices.

**Reopened 2026-09-25: the earlier "not a gap" conclusion below was itself wrong, on two
independent counts, both now corrected.** An earlier pass asked whether `deepseek-v3.2`/
`mistral-small-3.2-24b-instruct` had real, unpriced cached usage the way
gemini-3.1-pro-preview/grok-4.6 did, and concluded no — neither model had a published
`price_cached_in_usd_per_1m`, so per this section's own stated policy, leaving them unpriced was
policy working as designed. Both halves of that were checked against the wrong source:

1. **The real, billing source for an OpenRouter-routed model is that model's own per-host
   endpoint, not LiteLLM's canonical entry.** Both models are `provider: "openrouter"` in the
   registry, so LiteLLM's price map was never even consulted for them. OpenRouter's real
   `/models/{id}/endpoints` response already carries `pricing.input_cache_read` for the exact
   host entries this project's registry matches on — confirmed live, 2026-09-25: DeepInfra /
   `deepseek-v3.2` at $0.13/1M, Parasail / `mistral-small-3.2-24b-instruct` at $0.05/1M, each
   cross-checked against that host's own public pricing page and identical. `buildPriceSnapshotFromOpenRouter`
   (`packages/prices/src/snapshot/build-snapshot.ts`) simply never read this field, for any
   OpenRouter-routed model — fixed the same day.
2. **Separately, and far larger in scope: `price_cached_in_usd_per_1m` was never actually reaching
   the cost formula for *any* model, from *any* source, from the day it was introduced.**
   `buildModelInputs` (`packages/print/src/cli/load-inputs.ts`) — the one function every
   publish/verify path uses to turn a price-snapshot entry into the price `computeClassCost`
   receives — never copied this field through. See "Reasoning-token pricing" above (the
   `rules-2026-09-25b` correction) for the full account: this affected six frontier models with a
   real published cached rate, not only the two commodity ones this reopened check started from,
   though only `gemini-3.1-pro-preview` and `grok-4.6` (alongside these two commodity models) show
   real nonzero cached usage in practice. Every real print dated 2026-09-14 through 2026-09-24
   carries a `correction_notes` entry disclosing this.

Both are fixed as of 2026-09-25. A quantified, per-print backfill of the corrected cached-input
cost for every affected print is separate, deferred follow-up work — today's correction discloses
the structural fact; it does not yet compute the historical dollar figures.

### Open question: cached discount versus what a one-off buyer pays

Surfaced 2026-09-25, while reconciling which models the cached-input wiring bug actually affects.
**Real cached usage is unevenly distributed across providers, for a reason unrelated to how expensive
a model is to run: it tracks how the harness itself repeats work, and which providers turn that
repetition into a cache hit automatically.** Checked directly, not assumed:

- `MAX_ATTEMPTS = { T1: 1, T2: 1, T3: 3 }` (`packages/harness/src/orchestrator.ts`) retries a T3
  instance on gate failure only, resending an identical prompt — one real, confirmed source of
  repetition, common to every provider. Separately, and larger for `gemini-3.1-pro-preview`
  specifically: the Google adapter's own retry-on-reasoning-truncation behavior (this section's
  "Reasoning-token pricing" above) resends the same truncated prefix with a bigger completion
  budget whenever its mandatory reasoning consumes the whole budget — structurally present in the
  Anthropic/OpenAI adapters too but, confirmed by reading each adapter, never triggered in
  practice for either. `openai-compatible.ts` (OpenRouter-routed models, including `grok-4.6`) has
  no such retry — confirmed by reading it, its own comment states this explicitly, since reasoning
  tokens there are billed separately and never consume `max_tokens`. `grok-4.6`'s own real cache
  hits are real (below) but this pass did not trace their exact source beyond ruling out the
  adapter retry — plausibly the T3 retry-on-failure case, or a shared prefix (e.g. a common system
  preamble) repeated across a basket's own instances, which is a materially different case: a real
  buyer purchasing the whole basket, not a single task in isolation, would legitimately see that
  same repetition too. Left unresolved here rather than guessed at.

  Real per-model cached-token counts vary accordingly (`data/runs/`, full project history):
  `gemini-3.1-pro-preview` 2,244,720; `grok-4.6` 127,488; `deepseek-v3.2` 114,240;
  `mistral-small-3.2-24b-instruct` 29,440 — and zero, always, for `claude-sonnet-5` (390 records
  checked) and `claude-haiku-4-5` (315 checked), because `anthropic.ts` never sets a
  `cache_control` breakpoint on any outgoing request, and Anthropic's caching is strictly opt-in
  per request — a model can carry a real published cached rate and still never earn a cache hit,
  deterministically, if the adapter never asks for one.

**This means the index currently prices auto-caching providers partly on a discount this
project's own sampling design creates — a repeated or resent prefix a genuine one-off buyer,
running the task once, would never send — while Anthropic constituents earn no such discount
regardless, purely because their adapter doesn't opt in.** Both "price at what this project
actually paid" (the current behavior, cache-discounted where a real hit occurred) and "price at
the full rate a single-shot buyer pays" (treat every cached token as an ordinary input token) are
defensible bases for a benchmark that claims to price *the completed task*, not *this project's
own execution pattern* — but which one the index measures is a choice, not something that should
be left implicit in adapter behavior.

**Quantified, real, 2026-09-25** (live-fetched current prices, this print's own real run records,
recomputed via the real `buildModelInputs`/`computePrint` path, not an illustrative fixture):
pricing `deepseek-v3.2`/`mistral-small-3.2-24b-instruct`/`grok-4.6`/`gemini-3.1-pro-preview`'s real
cached tokens at the full input rate instead of the cached rate moves `dated_siu` from `0.01125`
to `0.01231` — **+9.4%**, driven mostly by `gemini-3.1-pro-preview` (its own basket cost moves from
`0.040218` to `0.049055`, +22%, matching its outsized share of real cached-token volume above).
This is comparable in size to the Cache policy section's own hypothetical worked note above
(−12.3%) — not a corner case.

**Left open, not resolved here — a decision for after WP-7:** which basis the index should use.
Neither is implemented as a change; this section exists so the choice is visible and quantified,
not inherited silently from whichever adapters happen to opt into a provider's caching.

### Verification discipline for pricing fixes

**Every pricing-affecting fix must be confirmed against the very next real published print — that
the expected numeric change actually appeared — not only by a unit test.** This is not a
hypothetical discipline: the cached-input wiring bug above shipped with real unit tests passing
(the cost formula correctly prices cached tokens when given a price that includes one; the
snapshot builder correctly sources one from LiteLLM) and stayed dead code in the real pipeline for
twelve real days, because nothing checked the one remaining hop — whether a real print's own
published number actually moved. The reasoning-token fix (`rules-2026-09-08`) was caught this way,
by someone watching for the predicted jump and seeing it; the cached-input fix was not, and no
process required it to be. `docs/reconciliation-checklist.md` records the same lesson for what it
means for a print to be reconciliation-ready.

### Batch-discount policy

Modelled the same way as caching — as an explicit price multiplier
(`packages/print/src/compute/sensitivity.ts`'s `batchDiscountVariant`) applied only in the
disclosed sensitivity block, never in the headline number. The headline basket cost always
reflects standard (non-batch) API pricing; a batch-discount variant is published alongside it so
a reader can see how much of any spread a batch-pricing tier could close.

### Reasoning-token pricing

Reasoning/thinking tokens (`RunRecord.usage.reasoning`) are priced at the same rate as regular
output tokens (`callCost(input, output + reasoning, ...)`, `packages/print/src/decimal.ts` via
`packages/print/src/compute/class-cost.ts` and `cost-of-production.ts`) — never excluded, never a
separate rate. This is not a policy choice among alternatives the way cache and batch-discount
modelling are (those are genuinely optional pricing scenarios, disclosed only in the sensitivity
block); it states plainly what the headline cost formula must include to measure what a buyer
actually pays, which is this project's own definition of the index.

**Found live, 2026-09-08, and fixed the same day.** `usage.reasoning` was captured in every run
record from the start (`RunRecord.usage.reasoning`, part of the schema) but never priced —
`computeClassCost`/`computeCostOfProduction` summed `usage.output` alone. Confirmed empirically
before fixing it, not assumed: Google's own published pricing states plainly, for Gemini's
thinking-capable models, "Output price (including thinking tokens)"; a live test call to a second
reasoning-capable provider (xAI's Grok, evaluated the same day for registry admission — see
Registry inclusion policy) matched its own real per-call billed cost exactly against
output-plus-reasoning at the output rate, and did not match output alone (a real, one-call, 8×
difference). Every daily print from `2026-09-08` back through `gemini-3.1-pro-preview`'s own
admission on `2026-08-30` understated that model's real cost and, through it, understated
`dated_siu` itself by roughly 10–14% each day. None of those prints are recomputed or replaced —
the revision policy's unconditional never-edit guarantee stands — each carries a
`correction_notes` entry stating both the originally published figure and the corrected one,
computed from that print's own real run records and price snapshot, so a reader sees the size of
the understatement rather than only being told one exists. The print immediately following this
fix will show a real, one-time jump in `gemini-3.1-pro-preview`'s cost, and therefore in
`dated_siu` itself, for this methodological reason — not a market move, the same disclosure
standard the constituent-change mechanism already applies to a registry admission.

### Host weighting for identical open weights

The same open-weight model is frequently served by more than one host at different prices — the
registry had three separate entries for `meta-llama/llama-3.3-70b-instruct` at one point
(`llama-3.3-70b-cloudflare`, `llama-3.3-70b-deepinfra`, `llama-3.3-70b-novita` —
`data/registry/models.json`; the cloudflare and novita entries were since removed for confirmed
structural incapacity, Registry inclusion policy below — `llama-3.3-70b-deepinfra` remains), each
a real, independently-priced registry entry while it was a member. Left unaddressed, multiple
entries for identical weights would let them inflate their influence on Dated SIU simply by being
listed under more hosts than a comparably-priced closed model — the same principle applies to a
frontier model reachable through more than one access path (e.g. a direct provider API and an
OpenRouter route to the same model), should that arise.

**Rule:** each host-variant of the same open weights is retained as its own row in the published
exchange-rate table — the price _does_ differ by host, and hiding that would itself be a loss of
information — but it counts as **one model family for weighting purposes**. A model family's
combined weight is never multiplied by the number of hosts it happens to be listed under; when
routed-market-share weighting is wired (§ Registry inclusion policy, below), a multi-host open
weight's family share is computed once, not once per host. Under the current equal-weighting
default, one weight is allocated per qualifying model family, not per registry row.
**Applied in code from `rules-2026-11-18`.** Until then the print code weighted per registry row.
That made no difference while no two entries of one family qualified on the same day; the first
time two did, in the first 2026-11-18 print (Mistral Small 3.2 on Parasail and on DeepInfra), each
got a full weight. That print is superseded by `2026-11-18b` (Index governance, supersession rule).

### Promotional and free tiers

A promotional or free-tier _price_ — a $0 or near-$0 per-token rate a provider advertises — is
not a real cost signal — it is definitionally below whatever it would cost to actually produce
that inference, which is exactly what the subsidised-supply policy below exists to catch.
Promotional pricing is not a separate carve-out; it is treated as subsidised supply.

This is a claim about _price_, not about _account tier_ — a free or rate-limited API key that
still charges the provider's normal, non-promotional per-token rate is a different thing
entirely, and is explicitly not covered by this section. See "Rate-limit tier is not the same
axis as subsidised pricing," directly below, for that distinction and the worked example that
motivated stating it explicitly.

### Subsidised supply

Inference sold below hardware cost — venture-subsidised, promotional, or supply-side-incentive
subsidised — must be flagged, not silently averaged into the reference set.
`packages/prices/src/snapshot/build-snapshot.ts`'s `flagSubsidised(snapshot, floorUsdPer1M)`
marks any price-snapshot entry priced below the published floor (§6) as `subsidised: true`. A
flagged entry still appears in the published exchange-rate table — the price is real and
informative — but is excluded from the headline reference set used to compute Dated SIU itself.

**Rate-limit tier is not the same axis as subsidised pricing.** The subsidy flag targets
below-cost _pricing_ — a per-token rate that doesn't cover what producing the inference actually
cost. A free or promotional _access tier_ that charges the identical per-token price as a paid
tier, and differs only in reliability and rate limits, is not that: nothing about the number
itself is subsidised, only the odds of a given call completing at all. **Worked example, found
live rather than assumed:** the 2026-08-22 incident (below) re-ran the same models on a free-tier
key and then a funded key. `llama-3.3-70b-deepinfra` priced at $0.000710 vs. $0.000707 across the
two runs; `mistral-small-3.2-24b-instruct` at $0.000652 vs. $0.000654 — both under 0.5%, both
sides of ordinary run-to-run output-length variance, and both rounding to the identical published
`usd_per_siu`. The tier changed which calls succeeded at all, not what a successful call cost.
Treating that reliability difference as a subsidy would conflate two genuinely different
questions this policy needs to keep separate.

### Rounding

Every intermediate value in the pipeline is kept at full decimal precision; rounding is applied
exactly once, at the point a value is written into the published print
(`packages/print/src/rounding.ts`'s `DEFAULT_ROUNDING`):

| Field             | Precision              | Mode                 |
| ----------------- | ---------------------- | --------------------- |
| `dated_siu`       | 4 significant figures | half-up              |
| `basket_cost`     | 6 decimal places       | half-up              |
| `usd_per_siu`     | 4 decimal places       | half-up              |
| `spread_to_index` | 4 decimal places       | half-up              |
| `siu_per_usd`     | 1 decimal place        | **down** (truncated) |

`basket_cost` is deliberately carried to more decimal places than `dated_siu` needs at any price
level it has reached or is likely to: at 4dp a reader cannot reproduce the published Dated SIU
from the published basket costs and weights alone — the rounding error compounds across models
enough to shift the last published digit. Reproducibility from a print's own published figures is
the entire claim the index rests on, so the working figures carry more precision than the
headline. `siu_per_usd` (how much work a dollar buys) truncates rather than rounds, so it can
never overstate what a buyer gets for their money — the one place in the print where the rounding
direction is a deliberate bias, stated here rather than left for a reader to notice.

**`dated_siu` rounds to significant figures, not a fixed decimal-place count, effective
2026-09-25** (found live and fixed the same day). The rule was originally 4 decimal places, applied uniformly
across the blended headline and both tier series (Frontier SIU, Commodity SIU). That undercounts
real precision once a series' price level falls low enough: at Commodity SIU's level (~$0.0014),
4 decimal places is only about 2 significant figures — coarser than the series' own real
day-to-day movement (roughly 1-3%). The result: every day from 2026-09-01 through 2026-09-24
published the identical `"0.0014"`, even though the true value moved every day (confirmed by
recomputing `Σ weight × basket_cost` from each affected print's own published `basket_costs` and
`weights` — both already carried at 6dp specifically so this recomputation is possible from a
print's own published figures alone, per the reproducibility point above). The same failure mode
already reaches the blended Dated SIU headline as its own price has fallen with the cost of
inference (by design, not a defect) — several days in August published an identical flattened
figure for the same reason, and by 2026-09 individual days were already down to 3 significant
figures at 4dp. A fixed decimal-place count would keep needing this fix again as the index falls
further; significant figures scale with the price and don't.

None of the affected historical prints are recomputed or replaced — the revision policy's
unconditional never-edit guarantee stands, the same as every prior correction. Each one carries a
`correction_notes` entry stating both the originally published figure and the figure recomputed
under the corrected rule, from that print's own published `basket_costs`/`weights` — reproducible
by any reader, not merely asserted. `correction_notes` is excluded from the signed payload
(`packages/print/src/sign/canonicalise.ts`), so none of this touches any print's signature or
on-chain anchor. The public site's series charts (`site/src/render/series-page.ts`) additionally
plot this recomputed figure as a second, clearly labelled line alongside the canonical published
one, so the real historical movement this rounding rule had hidden is visible without implying
any published, signed figure changed.

**The recomputed figure restores rounding precision only — it is not a claim of a print's true
economic value.** 24 of the corrected prints (the blended headline and Frontier SIU prints from
2026-08-30 through 2026-09-13) have `basket_costs` that were *also* built from under-priced usage
— the reasoning-token and cached-input pricing bugs, disclosed in each of those prints' own
earlier `correction_notes`. For those prints, the rounding-corrected figure is the unrounded
version of a value already known, via that print's own other correction notes, to need a further
correction this recomputation does not make. A second correction_notes entry on each of those 24
prints states this explicitly, rather than leaving the first note's "the real value is X" phrasing
to be read as more than it is.

Checked whether any on-chain or off-chain code depends on `dated_siu` having exactly 4 decimal
places (a fixed-width parse into an integer minor-unit amount would break under a variable decimal
count): none does, as of this writing, checked broadly across the settlement and quoting code
paths specifically, not just the contract — `packages/mcp-server/src/tools/get-quote.ts` builds a
quote from `exchange_rate_table.usd_per_siu` (unchanged, still fixed 4dp), never `dated_siu`
itself; `packages/mcp-server/src/settlement/reader.ts` binds a settlement to its quote by hash,
never parses a print value; `CapacityBond.sol`'s functions all take plain `uint256` amounts
supplied by an off-chain caller. Nothing in this repository parses the `dated_siu` string itself
into minor units anywhere, on-chain or off. Recorded here so this is checked again before any
future code does add that parsing.

### Aggregation: carry-forward and the median diagnostic

**Effective 2026-09-26.** Dated SIU is, and remains, an equal- or share-weighted **mean** over the
qualifying set — the primary statistic never changes to a median or any other robust estimator.
Two real gaps in how that qualifying set was assembled, found live the same day, are fixed here.

**The problem, with real numbers.** On 2026-09-26, `gemini-3.1-pro-preview` produced zero run
records (a lapsed Google Cloud billing account on our side — not a provider outage; see this
print's own `correction_notes`) and was excluded from that day's blend exactly as designed: any
model with an undefined basket cost is dropped from the qualifying set, and the mean is
recomputed over what remains. That is the correct behaviour for a model that has genuinely
stopped being priceable — but it is the wrong behaviour for a one-day gap in an otherwise healthy
constituent, because dropping a constituent entirely, rather than treating that day as simply
unmeasured for it, changes the *weights* every other constituent gets that day too. The result:
published `dated_siu` moved from `$0.011108` (2026-09-25) to `$0.007626` (2026-09-26) — a 31%
drop — recomputed directly from each day's own published `basket_costs`. Over the same two days,
the **median** of the same qualifying costs moved from `$0.005347` to `$0.005303` — 0.8%. A single
missing constituent should not be able to move the headline more than a real, broad market move
would; the mean's sensitivity to exactly this failure mode is what a trimmed or robust aggregator
exists to bound, and the median comparison above is the real evidence that it does.

**Fix 1 — carry-forward, capped at 3 days.** A model with an undefined basket cost today, that
published a real, qualifying `cost_usd` on one of the 3 preceding calendar days, has that last
real **measured usage** carried forward and repriced at today's own price snapshot — never the
source day's already-computed `cost_usd` reused verbatim, so a provider price change (or a
pricing-rule change, see the 2026-09-26 retro-validation row below) between the two days is still
reflected in the imputed row (`CARRY_FORWARD_CAP_DAYS`, `findCarryForward`,
`packages/print/src/compute/index.ts`). The carried print's own `basket_costs` row states
`carried_forward_from: "<date>"` next to the carried `cost_usd`, so a reader never mistakes a
carried figure for one freshly measured that day. This targets only the case a **run or provider
failure** produces zero data for an otherwise-registered model — it has no effect at all on
`computeConstituentChanges`' own, separate registry-membership diff (a model actually removed
from the registry is never carried forward; it simply stops being a candidate for carry-forward
the moment it stops being a candidate for exclusion-with-history at all).

An imputed row contributes its real, repriced cost to the blend and its weight like any other
constituent, but **never counts toward `MINIMUM_QUALIFYING_MODELS` or a tier's own equivalent
gate** (`packages/print/src/publish.ts`'s `qualifyingIds`, filtered on `carried_forward_from ===
undefined`) — a day where most of a tier's constituents are imputed states honestly how much of
the market was genuinely measured that day, and is refused rather than published if that
genuinely-measured count falls below the minimum, exactly as a day with too few *real* models
would be. Retro-validated against
three real prints before adoption:

| Date | Actual qualifying mean | Carry-forward mean | Δ |
| --- | --- | --- | --- |
| 2026-09-08 | 0.004879 | 0.007248 | +48.56% — `claude-sonnet-5` and `claude-haiku-4-5` carried forward from 2026-09-07 (`0.023413`, `0.007668`). **A first pass at this retro-validation read this print's own published `basket_costs` directly and reported "no effect," reasoning the two constituents "weren't in the basket yet" — wrong, corrected before this was implemented.** This print's own `correction_notes` (still on the print, unedited) already state the real cause: a real same-day Anthropic billing failure produced zero run records for both, and a separate, already-disclosed pipeline bug (`buildModelInputs`, fixed the same day, forward-only) silently dropped both from `basket_costs` entirely — no gap row, no `excluded_reason` — rather than leaving them as a case carry-forward's own qualifying-set logic could see. Rebuilding this day's actual constituent list from the registry and 2026-09-07's own published costs (not from this print's own, incompletely-listed `basket_costs`) is what surfaces the real effect: markedly closer to 2026-09-07's own published $0.0073 than to this print's published $0.0049, which is the expected result of a print that briefly, silently lost its two most expensive constituents to a real provider outage rather than a market move — exactly what that print's own correction notes already said in prose, now confirmed numerically. |
| 2026-09-25 | 0.011108 | 0.010769 | −3.05% — `claude-haiku-4-5` carried forward from 2026-09-24 (`0.007719`). |
| 2026-09-26 | 0.007626 | 0.010885 | +42.74% — `gemini-3.1-pro-preview` carried forward from 2026-09-25, repriced at **`$0.040218`**, not 2026-09-25's own raw published `$0.039236`. **Re-run 2026-09-27, after the two required fixes below (usage-based repricing; imputed rows excluded from the qualifying-set gate) were actually implemented, using the real production code path (`buildVerifyInput` + `computePrint`) rather than a hand-rolled script: this print's own real 2026-09-25 cached-input usage, repriced at 2026-09-26's own snapshot AND under 2026-09-26's own rules, correctly picks up cached-input pricing — `CACHED_INPUT_PRICING_EFFECTIVE_DATE` (`cli/historical-pricing-rules.ts`) is 2026-09-26 itself, one day after the carry-forward source. Reusing the source day's raw published cost verbatim (the number this row originally stated) is exactly the cost-based behaviour Fix 1 replaces; a genuinely usage-based reprice is expected to differ from it whenever a pricing rule's effective date falls between the two days, as it does here. The 2026-09-08 and 2026-09-25 rows above were independently re-verified the same way and reproduce their original figures exactly (prices were unchanged between each pair of days involved), confirming this is the pricing-rule boundary at work, not a regression.** |

**Fix 2 — a published median diagnostic, never the primary statistic.** Every print now also
publishes `dated_siu_median_diagnostic`: the unweighted median of the same qualifying set (post
carry-forward) the mean blends — see the table above for why. It exists purely so a reader can see
how much a given day's mean is being driven by a single constituent; it is never used by any
downstream computation (no exchange rate, no spread, no sensitivity variant is computed from it),
and adopting a robust statistic as the *primary* number was explicitly considered and rejected —
the basket's whole design commits to a plain, weighted mean over verified executed runs, and
swapping the headline statistic itself would be a materially different index, not a data-quality
fix. `packages/print/src/decimal.ts`'s `median` is a pure, unweighted function for exactly this
reason: weighting it would let carry-forward or a share-weighting change quietly move the
diagnostic in step with the mean it's meant to check against.

**Scope.** The median diagnostic is computed identically for every print `computePrint` produces
— the blend and both tier series alike, since it needs nothing beyond that print's own qualifying
set. Carry-forward is narrower: it applies to the blended Dated SIU print only, not yet to the
Frontier SIU or Commodity SIU tier series (`packages/print/src/cli/load-inputs.ts`'s
`loadCarryForwardHistory` is only ever called for the blend) — a disclosed limitation, not an
oversight; a tier series losing its own constituent to a real run failure still shows the full
drop today. Carry-forward is computed from each print's own real published history only
(`data/prints/*.json`'s own signed `cost_usd` values) — never from a fresh recomputation or an
invented figure — consistent with this document's evidence hierarchy (§2: executed runs and their
own signed record outrank everything else, including a later recomputation of the same day).

### Sampling settings

_Disclosure dated 2026-10-09. Nothing here corrects a published price: every print measured what each constituent's work costs as it can actually be bought. What was missing was a statement of the sampling each constituent was measured at, and a rule that makes it impossible to change that quietly._

**What each constituent is measured at.** Every entry in `data/registry/models.json` now carries a `sampling` field, and the print sends exactly what it says.

| Constituent | Temperature |
| --- | --- |
| `claude-sonnet-5` | the provider's default; no temperature is sent |
| the other nine (`claude-haiku-4-5`, `gpt-5.1`, `gpt-5.4-mini`, `gemini-3.1-pro-preview`, `grok-4.6`, `deepseek-v3.2`, `llama-3.3-70b-deepinfra`, `mistral-small-3.2-24b-instruct`, `qwen-2.5-72b-instruct`) | 0 |

**Why `claude-sonnet-5` is different, and since when.** `claude-sonnet-5` accepts no temperature other than its default; a request that sets one is rejected with HTTP 400. Until now the harness's adapter answered that rejection by resending the request without a temperature and recording the deviation `temperature forced to provider default (request without temperature=0 was rejected)` on the run record. All 570 `claude-sonnet-5` run records (15 per print) carry it, and no other constituent's run record carries any temperature deviation. So `claude-sonnet-5` has been measured at its provider default in every print that includes it since it joined, the 38 prints dated 2026-08-30, 2026-08-31, 2026-09-01, 2026-09-02, 2026-09-03, 2026-09-04, 2026-09-05, 2026-09-06, 2026-09-07, 2026-09-09, 2026-09-10, 2026-09-11, 2026-09-12, 2026-09-13, 2026-09-14, 2026-09-15, 2026-09-16, 2026-09-17, 2026-09-18, 2026-09-19, 2026-09-20, 2026-09-21, 2026-09-22, 2026-09-23, 2026-09-24, 2026-09-25, 2026-09-26, 2026-09-27, 2026-09-28, 2026-09-29, 2026-09-30, 2026-10-01, 2026-10-02, 2026-10-03, 2026-10-04, 2026-10-05, 2026-10-06, 2026-10-09. (2026-09-08 has none: it was excluded that day, see the incident record. There were no prints on 2026-10-07 and 2026-10-08, see `data/prints/incidents/`.) The frontier-tier series includes it on all 35 of its prints, 2026-09-02 to 2026-10-09; the commodity-tier series never has.

**The index mixes two sampling regimes.** Nine constituents are measured at temperature 0, which each provider's API accepted (no run record shows otherwise); one is measured at its provider default. Whether a provider applies an accepted temperature to a model's hidden reasoning cannot be observed from here, and is not claimed.

**The position behind it.** Each constituent is measured as it can actually be bought. A model that cannot be run at temperature 0 is measured at its default and the fact is stated here, rather than being excluded or being changed without a record.

**The rule.** (1) A registry entry without a `sampling` declaration is refused: admitting a model means writing its sampling down. (2) The print sends exactly the declared sampling: a model declared at `provider-default` is sent no temperature at all, so no request is made that the provider will reject and an adapter has to alter. (3) After each call the print checks what the request was actually sent with against the declaration. If they differ, or the adapter cannot say, the call is refused (failure category `sampling_mismatch`), it is never retried, no run record is written, and the model is not priced for that print. It is reported with the reason. (4) A declaration changes only with a dated note in this section.

**Effective.** The enforcement in (1) to (3) merged to `main` on 2026-10-09, after a live check in which each of the ten constituents sent exactly its declared sampling (one small call each, through the print's own code); it applies from the first scheduled print run after that, the one for 2026-10-10. It changes no published value, because `claude-sonnet-5` was already measured at its provider default and every other constituent at 0, so `methodology_revision` is unchanged and no row is added to the revision table below. A constituent that is refused for a sampling mismatch is, for that print, a constituent with no run records, and is handled exactly as one lost to a provider outage is (see Aggregation: carry-forward and the median diagnostic).

### Revision history

`methodology_version` (published on every print) has never changed — it has read `"v0-draft"`
since the first print, including across every real methodology change below, because it names the
basket/schema generation, not a specific rule set. That leaves no machine-readable way to know
which rules actually produced a given print's figures — a real gap, found live 2026-09-25 while
disclosing the rounding fix above.

**Fixed forward only.** `methodology_revision` (optional, on the print body,
`packages/sdk/schemas/print.schema.json`) states which row of this table produced that print,
from the print that first carries it onward. No historical print gains the field retroactively —
the table below is how a reader maps a print published *before* this field existed to the rules
that actually applied, by date.

| Revision id | Effective date | What changed | Commit |
| --- | --- | --- | --- |
| `rules-2026-08-30` | 2026-08-30 | Baseline — the rules every print from the first one through the next row's date was computed under. | — |
| `rules-2026-09-08` | 2026-09-08 | Reasoning tokens priced at the output rate; the per-tier minimum-qualifying-count gate applied alongside the overall one. | `0ffebc2`, `f4fd47a` |
| `rules-2026-09-13` | 2026-09-13 | `cached_input` usage priced where a published cached rate exists. **This row's own effective date was wrong — see `rules-2026-09-25b` below.** | `29d4be2` |
| `rules-2026-09-25` | 2026-09-25 | `dated_siu` rounds to 4 significant figures, not a fixed 4 decimal places. | `d729ef4` |
| `rules-2026-09-25b` | 2026-09-25 | Found live: `rules-2026-09-13`'s own fix never actually took effect. The cost formula, the schema field, and the snapshot sourcing all landed on 2026-09-13 — but `buildModelInputs` (`packages/print/src/cli/load-inputs.ts`), the one function every publish/verify path uses to turn a snapshot entry into the price the cost formula receives, never copied `price_cached_in_usd_per_1m` through. Every real print from 2026-09-14 through 2026-09-24 still priced cached_input at zero, silently, for every model — this row is the actual effective date. See this section's "Verification discipline for pricing fixes" note below for why this stayed undetected for twelve days. | `327d7b9` |
| `rules-2026-09-26` | 2026-09-26 | A model missing today (run/provider failure, never a registry removal) carries its last real, published cost forward for up to 3 calendar days before being excluded; `dated_siu_median_diagnostic` published alongside `dated_siu` as a diagnostic only — see this section's own Aggregation policy above for the retro-validated evidence. | `5e4ca39` |
| `rules-2026-11-18` | 2026-11-18 | One equal weight per model family, split equally between that family's qualifying entries (registry entries with the same `model_string`: the same open weights on different hosts), as the host-weighting rule has always stated; the minimum-qualifying counts, overall and per tier, count model families. Found live: in the first 2026-11-18 print two hosts of Mistral Small 3.2 both qualified and each got a full weight (that print's own correction notes). Builds on `rules-2026-09-26`. The unweighted median diagnostic still counts entries. | `packages/print/src/compute/weights.ts` |
| `rules-2026-11-20` | 2026-11-21 | A call's cost is what its response says it was billed, where the response reports one; elsewhere its list price at the tier the response reports. Every run record carries the service tier and billed figure its response reported. An OpenRouter constituent is pinned to one exact endpoint tag and declares its purchase path (tag, numeric format, service tier, and the tier endpoints listed under it); the price fetch fails when a host matches more than one endpoint or the path has changed. A daily price check compares billed and listed cost per constituent and flags a gap over 1%. Applies what §2 already required: two errors against it, found live, are set out under "Pricing at the billed figure" below. Builds on `rules-2026-11-18`. | `packages/print/src/compute/class-cost.ts`, `price-check.ts`, `packages/prices/src/snapshot/build-snapshot.ts` |
| `rules-2026-11-21` | 2026-11-22 | A list price counts each cached prompt token once, at the cached rate. For every provider but Anthropic a response's prompt count already includes its cached tokens, and the earlier formula added them again at the cached rate. Applies to carried-forward rows and to the daily price check. Found live: see "Cached tokens counted once" below. Builds on `rules-2026-11-20`. A correction of an earlier print recomputes under this revision and keeps the original's own weighting and carry-forward rules. | `packages/print/src/compute/class-cost.ts`, `packages/print/src/correction.ts` |

A print's own `date` field, checked against this table, tells a reader which row applied even for
a print published before `methodology_revision` existed — this table is the durable record; the
field is the machine-readable shortcut going forward.

## 4. Contamination control

Task instances are never taken from public benchmark datasets — HumanEval and comparable sets are
in every training set in wide use, so a model scoring well on them proves nothing about real
capability. Instead, every instance is generated deterministically from a public _template_ plus
a per-print seed, using a hand-rolled, dependency-free PRNG (`mulberry32`,
`packages/basket/src/seed.ts`) chosen specifically so the exact generation algorithm can't
silently change under a transitive dependency bump — reproducibility depends on the algorithm
itself staying fixed and auditable, not just documented.

**The seed is published only after the print that used it ships**, never before. Publishing it in
advance — even in a private working tree with CI or repo access — would let anyone with early
visibility pre-compute the exact instances a coming print will use, defeating the entire point of
seeded generation. Once a print has shipped, its seed becomes public alongside it, and a third
party can regenerate the identical instances from the published template, seed, and basket
version to independently reproduce the print's inputs.

## 5. Quality gates

Every task class has an objective, code-defined grader — `packages/basket/src/{t1,t2,t3}/grade.ts`
— checked automatically against each run's output. **No judge models are used anywhere in v1**:
an LLM-as-judge grader costs money, adds variance run to run, and imports someone else's opinion
into a number this project claims to measure, not survey. A class with zero passing instances for
a model is `undefined` for that model (`packages/print/src/compute/class-cost.ts`), and a model
with any undefined class is excluded from that print's headline reference set, appearing in the
exchange-rate table with an explicit `excluded_reason` rather than a silent gap.

**Subjective quality — whether an answer is not just gate-passing but genuinely good — is
explicitly out of scope for v1 and named here as a v2 question**, not solved by omission. Any
future subjective dimension would need its own stated methodology, its own disclosed cost and
variance characteristics, and would not retroactively change how v1 prints were computed.

**Reasoning-token budget accommodation (added 2026-08-30, ahead of frontier-model admission).**
Every task class defines a fixed token budget (T1/T3: 512, T2: 256 —
`packages/basket/src/{t1,t2,t3}/generate.ts`), the same ceiling for every model, deliberately: a
shared budget is how the basket keeps the comparison fair. But for a model whose provider reports
reasoning/thinking tokens separately and cannot be told to skip them — confirmed live for
`gemini-3.1-pro-preview`: requesting a zero thinking budget returns `"This model only works in
thinking mode"` — a shared budget stops being a fair constraint and becomes a different, tighter
one for that architecture alone. The mandatory reasoning consumes most or all of the budget before
the model can write an answer, and what gets measured is "how well does this model perform under a
budget that conflicts with how it works," not the model's real capability at the price it actually
charges. That's a benchmark artifact, not a market fact: a real buyer sets a budget that
accommodates the model's reasoning, pays for those tokens, and gets a correct answer — the index
should reflect that. The economics are already captured correctly regardless: reasoning tokens are
billed as output on every provider that reports them, so a model that reasons expensively shows
that cost in its exchange rate, which is the right place for it — not as an artificial failure
rate.

**Rule, architectural not per-model:** where a provider reports reasoning tokens separately for a
call **and** that call's completion was cut off by the task's token budget while reasoning tokens
were nonzero (the provider's own truncation signal — `finishReason: "MAX_TOKENS"` /
`finish_reason: "length"` / `stop_reason: "max_tokens"` — not inferred from output length), the
adapter retries once with the task's own budget preserved for the completion and a reasoning
allowance added above it, bounded at **`REASONING_BUDGET_MULTIPLE` = 3×** the task's token budget
(`packages/harness/src/adapters/types.ts` — one constant every adapter reads, so the bound is
uniform, not tunable per model). This applies identically to every adapter
(`anthropic.ts`/`google.ts`/`openai.ts`) and fires only on the observed symptom — a model that
doesn't exhibit it (every current registry model; `claude-sonnet-5` and `gpt-5.1` did not need this
in their admission evidence runs) is completely unaffected. Every retry is recorded in that run
record's `deviations` field, naming the truncation signal, the reasoning tokens observed, and the
accommodated total used — auditable per instance, not asserted in the aggregate.

**Result, measured (2026-08-30 admission evidence run):** `gemini-3.1-pro-preview` went from 3/15
to 14/15 once accommodated — confirming this was a benchmark artifact, not a finding about the
model. The one remaining failure (T3, instance `T3-04`) is not an infrastructure failure or a
retry that should have happened again: all three of T3's quality-gate attempts (§5) hit close to
the full 3x reasoning allowance and still failed to produce a passing answer within it. That's a
genuine, bounded result about this model's real reasoning cost on this specific task class, arrived
at under a stated rule — not expanded further to force a pass, which is exactly what
`REASONING_BUDGET_MULTIPLE` exists to prevent.

**Not a version bump.** `methodology_version` changes when a rule change would move an
_already-published_ number (Methodology versioning, below) — nothing published under the current
registry has ever exercised this path, since no admitted model has mandatory, separately-reported
reasoning. This rule applies from this revision onward, including to admission evidence runs
(Registry inclusion policy, criterion 3) for any future candidate — stated here, dated, before the
first run that uses it, per this document's own revision discipline elsewhere.

### Known issue: T2's prompt asks for order, its gate does not check it (recorded 2026-12-03)

T2's prompt asks the model to list every planted access code "in the order they appear in the
document". Its gate (`packages/basket/src/t2/grade.ts`) passes an answer when all four planted codes
appear anywhere in it, and does not check their order. So an answer with all four codes in the wrong
order passes today. The gate is the rule the prints were computed under, and it stays the rule for
now: the prompt and the gate disagree, and no published number moves because of this note.

**No fix in the current methodology.** The disagreement is resolved in the next methodology
release, and only after a shadow measurement: the stored T2 answers of past runs are graded again
with an order-checking gate beside the current one, and how pass rates (and so class costs) would
change is published before the rule is chosen. Either fix, checking the order or dropping the word
from the prompt, is a rule change under Methodology versioning, dated before the first print that
uses it, and never applied to a print already published.

### Why quality gates define usefulness — the Pearl cuPOW case

This is the argument for why §5's gates exist at all, not a restatement of them.

Proof-of-useful-work schemes that define usefulness as _computation performed_ rather than
_outcome delivered_ are vulnerable to synthetic workloads that satisfy the computation without
producing the outcome. Pearl's cuPOW chain marketed itself as proof-of-useful-work for AI
inference. **External finding, not this project's own** — Basu, "The Usefulness Gap in
Proof-of-Useful-Work: An Empirical Study of Pearl's cuPOW Protocol"
([arXiv:2606.04819](https://arxiv.org/abs/2606.04819), June 2026): cuPOW's consensus verifies
that a submitted matrix multiplication (`NoisyGEMM`) was computed correctly, but never verifies
that the matrices came from an actual model forward pass. Miners running arbitrary, uniformly
random matrices through the identical verification pipeline passed every check while performing
zero AI inference. The audit's own figures: a network reporting 24 EH/s — on the order of 320,000
GPU-equivalents, an estimated 112 MW — producing no useful AI computation, while budget GPU rental
prices rose 38% and utilisation surged from 57% to 94% once the exploit became public, displacing
real research workloads with computation that satisfied the protocol's own proof while delivering
nothing it was meant to measure.

Touchstone's design is structurally immune to this specific failure, and it is worth stating
plainly why, not just asserting it:

- SIU is credited only for a defined task class (§3, T1/T2/T3) that passes a machine-checkable
  quality gate against a real, buyer-specified task. A synthetic computation tied to no task and
  no buyer yields zero SIU, regardless of how much compute it consumed — there is no "the
  arithmetic was correct" path to credit, because correctness of arithmetic was never what earned
  credit in the first place.
- Receipts (`verify_receipt`, `docs/settlement-metadata.md`) bind a settlement to a buyer, a task,
  and evidence hashes — a self-dealt synthetic job (the same party as both buyer and seller,
  manufacturing volume with no independent demand behind it) is structurally distinguishable from
  genuine traffic, not merely assumed absent.
- Because the index measures **cost per verified outcome**, not compute performed, a network
  emitting large rewards while producing little verified work is _measurable_, not merely
  suspected — the gap between reward volume and verified-outcome volume is exactly the number
  cuPOW's own design has no equivalent of publishing.

**The honest limit, stated as plainly as the claim above:** SIU does not fix anyone else's
incentives, and does not audit any other network's consensus. It only makes the distinction
between synthetic and delivered work legible to a buyer or observer who chooses to measure it —
the same way a benchmark grade never prevented anyone from selling adulterated oil, only made the
adulteration checkable against a stated standard.

## 6. The floor column

Published beside the print, never inside it: a hardware-cost floor,
`floor_usd_per_basket = (GPU-seconds per basket ÷ 3600) × rental rate ÷ assumed utilisation`,
measured on a rented reference GPU configuration (`NVIDIA H100 SXM 80GB`) actually serving a
model with vLLM and actually running the SIU basket against it — never estimated from FLOPs or
any other proxy. `market_spread = print ÷ floor`. Sources for the rental rate are freely usable:
auction-cleared listings from Akash and Vast.ai (`packages/prices/src/floor/`), never a licensed
index. See `docs/floor-measurement.md` for the full operator procedure and
`scripts/measure-floor.ts` for the tooling that turns a real measurement session into a
print-consumable record — it refuses to produce one at all unless the served model passed all
three quality gates (§5).

**Honest caveat: the floor is an open-weight substitution floor, not a same-model production
cost.** vLLM serves open weights — it cannot serve a closed frontier model whose weights aren't
available to run — so the floor necessarily measures the cost of self-hosting an _open-weight
substitute_, not the actual infrastructure cost behind whichever model dominates a given print's
weighted average. This means part of `market_spread` is genuine model-capability value (a
frontier model doing work an open-weight substitute cannot do as well, if at all) rather than
pure margin. Presenting `market_spread` as "how much margin is being captured" without this
caveat would overstate what the number actually shows; this document states it so nobody has to
infer it.

## 7. Provisional versus final status, and reconciliation

Every print is published `status: "provisional"` (`packages/print/src/publication.ts`) — and
**stays that way on its own signed body forever.** `status` is part of what a print's signature
commits to (unlike `anchor`/`correction_notes`/`superseded_by`, which record events that happen
*after* the print and are excluded from the signed body for exactly that reason): it's a claim
about the print at the moment of signing — "this number is unreconciled." Editing it later, even
to something true, would invalidate the original signature and desync the print from what's
already anchored on-chain. So nothing ever does. Reconciliation is a **separate, signed, anchored
record** — `data/reconciliations/<print_id>.json`, `@touchstone/sdk`'s `ReconciliationRecord`
schema — that references a print by `print_id` without ever touching it.

**A print is "final" exactly when a valid reconciliation record exists for it — presence, not a
field.** The site and console derive this by checking `data/reconciliations/` for the print's id
(`packages/print/src/publication.ts`'s `loadReconciledPrintIds`), never by reading `print.status`.
A reconciliation record carries `computed_usd` (copied directly from the print's own
`cost_of_production_usd` — already sums every recorded attempt across every measured model, so
there is exactly one computation of a print's real cost, never a second one recomputed from run
records that can silently drift from it), `invoice_usd` and a `provider_breakdown` (one entry per
real billing source, so the total is auditable), `relative_delta`/`tolerance` from
`packages/harness/src/reconcile.ts`'s `reconcile`, and its own `signature`/`public_key`/`anchor` —
anchored via the identical `TouchstoneAttestation.postPrint(bodyHash, version)` a print uses (the
contract never computes, validates or opines on a hash's contents, so no separate contract is
needed). `packages/print/src/cli/reconcile.ts` only signs, anchors and writes one when the
relative delta clears **2%** (`DEFAULT_RECONCILE_TOLERANCE = "0.02"`); outside that tolerance it
prints a full report and writes nothing — the print simply staying without a record already
discloses "not yet reconciled" honestly, the same way `correction_notes`' absence discloses "no
correction has been published." **A written reconciliation record is never overwritten** —
`writeReconciliation` uses the identical append-only guard as `writePrint`, for the identical
reason: a signed, anchored record is a real artifact from the moment it exists.

**Reconcile only against a figure the provider itself has finalised, never a pending or
provisional one.** Every provider dashboard used for this (OpenRouter, Anthropic, OpenAI, Google,
xAI) can show same-day usage before it's settled on their own side — reconciling against a number
that later moves on the provider's own books would produce a `"final"` print built on a non-final
input, exactly the quiet inaccuracy the evidence hierarchy (§2) exists to rule out. Wait for the
provider's own figure to stop being provisional before running `reconcile`. `ReconciliationRecord`
already carries `reconciled_at` for this reason — how long after the print's own `date`
reconciliation actually happened is part of the record, not implicit.

**A provider figure is only usable if it can be attributed to this project alone.** Any of these
five providers can bill something other than that day's print run onto the same total: the same
Anthropic key also powers the live chat widget's real-time responses and its weekly digest
clustering job (`packages/chat-server`), the same OpenAI key also powers the demo seller agents
(`packages/agents/src/workers/seller.ts`). Confirm which providers achieve this **structurally, by
construction** (OpenRouter's activity log is already per-model, so it's clean regardless) versus
**by filtering a shared total** (Anthropic and OpenAI's keys are shared with other real systems,
so their own per-key usage breakdown must be used instead of the account total) — don't assume
either without checking.

**A wrong diagnosis published is worse than an honest "unknown," and this project made that exact
mistake once before finding the real cause — corrected each time, not hidden.** A real Gemini
invoice figure showed a ~2.7x spike on 2026-09-08 against every neighbouring day, and a smaller
but real mismatch against this project's own computed cost on every other day checked. The first
diagnosis (shared Google Cloud billing, fixed by dedicating the API key to this project alone) was
wrong — the key had never been shared. The correction that followed said the cause was unknown.
It no longer is.

**The real cause, confirmed: two distinct bugs in this project's own code, neither about Google's
billing at all.** Both fixed forward (commit `48ba69c`), neither ever recomputes or edits an
already-published print.

1. **`RunRecord.usage.cached_input` was captured by every provider adapter but priced by
   neither cost formula.** `class-cost.ts` and `cost-of-production.ts` only ever priced `input`
   and `output + reasoning` — real, billed cache-hit tokens were silently free in every published
   number, for every model with cache usage, not only Gemini (deepseek-v3.2, mistral-small-3.2,
   gpt-5.1 and grok-4.6 all show real historical cached-token usage too). A new, optional
   `price_cached_in_usd_per_1m` on a price snapshot entry was added the same day, sourced the same
   way as input/output pricing already is — LiteLLM's own published `cache_read_input_token_cost`
   — never defaulted to zero or to the input rate for a model with no published cache rate. This
   is unrelated to this section's own `cachePolicyVariant` sensitivity tool, which models a
   *hypothetical* alternative cache-adoption policy as a delta off the headline number; this fix
   prices cache use that actually happened, in the headline number itself.
   **Correction, 2026-09-25: this did not actually happen until 2026-09-25 — see
   `rules-2026-09-25b` in the Revision history table below and this print's own
   `correction_notes` for every real print dated 2026-09-14 through 2026-09-24.** The field, the
   formula, and the snapshot sourcing were all real and correct from 2026-09-13; the one function
   that hands a snapshot's price to that formula (`buildModelInputs`) never forwarded this
   specific field, so cached tokens stayed priced at zero on every real print for twelve more
   days regardless. This paragraph originally stated the fix as already live — that statement was
   false when read against what the pipeline actually computed, not merely imprecise.
2. **The larger effect, specific to Gemini: a real, separately-billed API call was silently
   discarded.** `packages/harness/src/adapters/google.ts` (structurally also `anthropic.ts` and
   `openai.ts`, though not yet triggered in practice for either) retries with a bigger completion
   budget whenever mandatory reasoning consumes the whole budget before an answer is produced —
   `gemini-3.1-pro-preview` cannot disable "thinking," so this fires on nearly every call. The
   retry's response used to *replace* the first call's result outright, discarding its real,
   billed input and reasoning tokens rather than adding them in. This is why Google's real per-day
   billed token counts were consistently higher than this project's own recorded usage on ordinary
   days, not only the spike day, and why 2026-09-08 (and 2026-08-30, this project's first day)
   showed a real spike: the retry simply fired unusually often on those two days specifically.
   Both calls' usage is now summed, and the raw response preserves both when this fires.

Every affected print's own `correction_notes` states its exact, per-model retroactive
cached-token dollar impact — bug (1) is precisely reconstructable from each print's own already-
recorded run records, since `cached_input` counts were always captured correctly, only unpriced.
Bug (2) is not: the discarded call's real input-token count and full raw response were never
saved, so its dollar effect cannot be reconstructed after the fact, only bounded qualitatively
from each affected record's own `deviations` entry (which does carry the discarded call's real
reasoning-token count). This is why these prints stay `status: "provisional"` permanently even
now that the cause is fully known — a known cause with a partially unrecoverable magnitude still
isn't a number this project will publish as final.

**Use the exchange rate the provider's own invoice states, never one picked to make a conversion
work.** Still true in general for any non-USD provider — but it was not, in the end, what this
gap was about. Back-converting with a guessed rate is inventing a number, the one thing this
project's working agreement forbids outright; use the invoice's own stated USD figure directly
when one is available.

**The implied-rate check correctly flagged a real problem — on the wrong side of the ratio.**
Found live, 2026-09-08: dividing each day's real Kč figure by that day's own computed USD cost,
across ten real days, gave a column ranging 22.9 to 33.1 — read at the time as a currency-side
signal. It wasn't: the ragged column was this project's own *denominator* moving around, because
the computed USD cost it was divided by was itself wrong in the two ways above (unpriced cache
tokens, discarded call usage), and how often the discarded-call bug fired varies day to day. The
general technique is still sound and still worth keeping for any provider billing in a foreign
currency — a flat implied-rate column is consistent with a clean read on both sides; a ragged one
means investigate *both* the real figure and this project's own computed figure before assuming
the problem is attribution or currency. Don't assume which side is wrong; this time it was the
side that looked authoritative because it was this project's own number.

**Rule out this project's own arithmetic before concluding a gap is attribution, not a
calculation error — and "arithmetic" means the whole formula, not just the rate.** Google's
published Gemini pricing ($2/1M input, $12/1M output including thinking tokens, confirmed via
`ai.google.dev/gemini-api/docs/pricing`) matched this project's own price snapshot exactly, which
correctly ruled out a *rate* error. It did not rule out a *scope* error — which tokens get counted
and priced at all — and that turned out to be exactly where both real bugs above lived. Checking
the counterparty's own published rate is cheap and immediate and worth doing first, but confirming
the rate is right is not the same as confirming the formula that rate feeds into is complete.

## 8. Signing and anchoring

A print's body is canonicalised (RFC 8785 JCS, with exactly five fields removed first:
`signature`, `public_key`, `anchor`, `superseded_by` and `correction_notes`; the last three are
written after signing, so they cannot be part of what was signed — `packages/print`'s
`printBodyOf`), hashed with keccak256 (the original Keccak padding Ethereum uses, not NIST
SHA3-256), and signed with secp256k1 by
`TOUCHSTONE_PUBLISHER_KEY`. The signed print carries its own `signature` and `public_key`, so it is
internally self-consistent — but a print's own fields proving internal consistency is not the
same as proving the signer is really Touchstone Assay's key rather than an impersonator's who signed a
self-consistent but fabricated file. Closing that gap is exactly what §"Publisher identity and
verification" below does, and is why the publisher key is coupled to an on-chain contract rather
than distributed out of band.

**Anyone can recompute the hash and check the anchor.** The body hash is what
`TouchstoneAttestation.postPrint` records on chain, with the block timestamp; the contract
never computes or checks a print, so the anchor proves a print existed in this exact form by
that time and nothing about whether its numbers are right. Each print's page on the prints
site gives the recipe, the full body hash and the contract addresses, and
`https://prints.touchstoneassay.com/verify-print.mjs` (plain Node, no install) performs the
whole check; `https://prints.touchstoneassay.com/verify.json` is the same procedure in machine-readable
form. Both chains are test networks.

**Two anchors, one of them required.** Every print is anchored on Base Sepolia, and the print is
not published if that anchor fails. From the first print that carries one, it is also anchored on
Arc Testnet, a second `TouchstoneAttestation` contract with the same publisher. The Arc anchor is
**best-effort by design**: it is attempted with a time limit, over two independent RPC providers, and
only if the publisher's Arc balance can pay for it; if it cannot be made, the print and its Base
Sepolia anchor are published regardless and the print records why. It is written into the print's
`anchor` object, the first chain's anchor in `anchor` itself and each further chain as an entry of
`anchor.additional_anchors` (`chain`, `status`, and, when it landed, `tx_hash` and `posted_at`;
`status` is `anchored`, `already-anchored`, `failed` or `skipped`, with `notes` on the last two).
`anchor` is one of the five removed fields, so **adding Arc anchors changes no body hash, no
signature, and no number in any print, and the recipe above is unchanged.** A print published
before the first Arc anchor was never anchored there, and its page says so; each print page shows
one section per chain, with the transaction link where one exists and the recorded reason where it
does not. Which print was the first anchored on Arc is read from the prints themselves, not stated
here. `verify-print.mjs` checks every anchor a print carries; a further chain recorded as `failed`
or `skipped` is shown as recorded and is not treated as an error, because the print stands without it.

## 9. Cost of producing the index

**Measured, not estimated.** The registry's own history so far: six models at launch, down to
four on 2026-08-30 (two removed for confirmed structural incapacity — Registry inclusion policy,
below), up to seven the same day with three direct frontier-provider adapters admitted
(`claude-sonnet-5`, `gpt-5.1`, `gemini-3.1-pro-preview` — Anthropic, OpenAI, Google). The last real
print under the six-model registry (`2026-08-29`) cost **$0.0977** — `cost_of_production_usd` on
the face of every print, per §7; the four-model registry's own real cost is close to that figure,
slightly lower, with no print yet published to state it more precisely than that.

**Frontier admission cost, measured from the real evidence run (2026-08-30), not projected:**

| Model                               | Real cost, one basket run |
| ----------------------------------- | ------------------------- |
| `gpt-5.1`                           | $0.1506                   |
| `claude-sonnet-5`                   | $0.3809                   |
| `gemini-3.1-pro-preview`            | $0.3871                   |
| **Three frontier models, combined** | **$0.9185**               |

Claude and Gemini cost roughly **2.5× GPT-5.1** for identical basket work — the first real
frontier-tier exchange-rate observation this index has made, exactly the kind of comparison Dated
SIU exists to publish. Combined with the existing four-model registry's own real cost, one print
under the seven-model registry costs **≈$1.00**, i.e. **≈$30/month at daily cadence typical, up to
≈$75/month at the full spend ceiling** — up from ≈$3/month at the six-model registry. This
supersedes the illustrative frontier estimate this section previously carried (that number is now
measured, not projected, and this is stated as a dated correction, not an edit that erases what
was said before it was known).

**`PUBLISH_SPEND_CEILING_USD` raised to $2.50/day, effective 2026-08-30** (from $1.10), set
deliberately with real headroom rather than to just clear the measured number — the $1.10 ceiling
was set the same way the registry itself was under-margined, cleared today's cost with nothing
held back for variance, and a week of missed prints was the result. $2.50 is ≈2.5× the measured
≈$1.00, sized to absorb T3 quality-gate retries, Gemini's reasoning-token variance (§5), and
day-to-day provider price movement without tripping, while still catching a genuine runaway.
Rented reference hardware for the floor-measurement session (§6) costs a few dollars per session,
run monthly, outside this daily figure.

---

## Registry inclusion policy

**Registry composition is the index.** Weights are currently equal across the qualifying set
(§ below), which means adding one cheap model or dropping one expensive one moves the headline
number materially, with no computation error involved at all. Composition decisions therefore
need to be as objective and auditable as the arithmetic itself — this section is what stands
between Touchstone Assay and a fair accusation that it can move its own number by curating who's in the
basket.

**Admission — objective criteria, no discretion:**

1. The model has a real, queryable price source already integrated (`packages/prices/src/sources/`
   — currently OpenRouter and LiteLLM) — never a manually-typed price. The publish pipeline reads
   the **merged** snapshot (`mergeSnapshots`, `packages/prices/src/snapshot/build-snapshot.ts`):
   OpenRouter's own routed-market price for an OpenRouter-routed entry, falling back to LiteLLM's
   list price only for a direct-provider entry with no OpenRouter presence at all — never
   overriding an available OpenRouter price. **Found live, not hypothesised (2026-08-30):** the
   day the first direct-provider frontier models were admitted, the publish pipeline was still
   reading the OpenRouter-only snapshot; all three silently dropped out of the print as
   "unpriced, excluded" — indistinguishable from a genuinely unpriced model — even though the
   harness had already spent real money calling them. Fixed the same day by wiring the merge in;
   noted here because it's exactly the kind of gap criterion 1 exists to prevent, caught only
   because the run failed loudly (below minimum qualifying) rather than silently.
2. It is servable through an existing or trivially-adaptable provider adapter
   (`packages/harness/src/adapters/`).
3. It has completed at least one full basket run recorded as real run records under
   `data/runs/` — a candidate is added to the registry once this evidence exists, not on the
   strength of a claim that it _would_ work.
4. Its registry entry states `provider`, `tier`, `open_weights`, and `host` truthfully
   (`packages/sdk/schemas/model-registry-entry.schema.json`) — tier and open-weight status are
   not judgment calls made per print, they're fixed at admission.
5. It is **structurally capable of every task class in the basket** — able to accept a class's
   required input size and complete the request at all, independent of whether it then passes
   that class's quality gate. This is distinct from criterion 3 (has completed one full run):
   a host can complete a _small_ class successfully and still be hard-incapable of a _larger_
   one, which is exactly the gap this criterion closes.

Passing a print's quality gates (§5) is **not** an admission criterion — that is evaluated fresh,
per print, and a model already in the registry that fails a class for one print is excluded from
_that print's_ reference set (with a disclosed reason) without being removed from the registry
itself. Registry admission and per-print qualification are deliberately separate questions.

**Structural incapacity is not the same as a failed gate.** A quality-gate failure (§5) means the
model attempted the task and produced output that didn't pass grading — evidence about the
model's _output quality_. Structural incapacity means the request could never be attempted at
all — the host rejects it outright (an explicit context-window/size limit, not a timeout or a
harness bug) regardless of what the model would have produced. `packages/print/src/compute/class-cost.ts`
already distinguishes these in the `undefinedReason` it records ("no run records for this class"
— never attempted — versus "all N instance(s) failed the quality gate" — attempted and graded),
and criterion 5 above is the registry-level consequence of the first case recurring: a per-print
exclusion for "no run records" is a signal to _check_, not by itself proof of incapacity — it only
becomes a removal case once confirmed structural (below), since a single print's infra hiccup
looks identical in that field.

**Confirmed structural incapacity (2026-08-18 print):** `llama-3.3-70b-cloudflare` and
`llama-3.3-70b-novita` were excluded from the first print with `undefined class: T2 (no run
records for this class)`. Diagnosed by replaying the exact real T2 prompt from that print
(same seed, same instance, `T2-01`) directly against each host: `llama-3.3-70b-cloudflare`'s
OpenRouter endpoint enforces a **24,000-token** context ceiling and `llama-3.3-70b-novita`'s
enforces **12,288 tokens**; the T2 request needs roughly **31,000 tokens**, and both hosts reject
it outright with an explicit context-length error — confirmed against the real deployed T2
generator, not estimated. `llama-3.3-70b-deepinfra`, the same weights on a different host, served
the identical prompt successfully (21,678 real prompt tokens). This is a per-host serving
configuration limit, not a harness defect: no timeout, truncation, or routing misconfiguration was
involved.

**Removed 2026-08-30**, per criterion 5 and the constituent-change rule (announced here, in
this revision, ahead of the print it takes effect in — every print already published, including
every one where these two were excluded per-print rather than absent from the registry, is
untouched). `llama-3.3-70b-cloudflare` and `llama-3.3-70b-novita` were removed from
`data/registry/models.json`, not merely excluded again: the 2026-08-30 scheduled run's own
infrastructure-failure breakdown independently confirmed the same finding with the real HTTP
status this time (`OpenAI-compatible request failed: 400` on every T2 instance, both hosts) —
the same conclusion as the manual replay above, now corroborated by production evidence rather
than resting on that replay alone. `llama-3.3-70b-deepinfra` — the same weights, unaffected —
stays in the registry.

**Admitted 2026-08-30:** `claude-sonnet-5` (Anthropic), `gpt-5.1` (OpenAI), and
`gemini-3.1-pro-preview` (Google) — the first `tier: "frontier"` entries this registry has ever
carried, each direct to its own provider (§ "Why not through OpenRouter" — no visible markup on
these three today, but real redundancy against the exact single-upstream failure mode that
produced the two removals above). Each satisfies every admission criterion: real price sources
(direct list pricing, already the source `packages/prices` uses for the illustrative comparisons
this document already published), real provider adapters
(`packages/harness/src/adapters/{anthropic,openai,google}.ts`), a completed real evidence run for
each (`data/runs/admission-2026-08-30/`, §9's cost table), truthful registry entries, and
structural capability across every task class — `gemini-3.1-pro-preview` only after the
reasoning-budget accommodation above; without it, the same evidence run would have wrongly read as
structural incapacity when the real cause was measurement, not capability. **The reference set now
spans both tiers this index was built to compare** — commodity, open-weight-hosted inference
(§1's positioning statement) and frontier closed models — rather than the commodity tier alone, as
it was from the first print through 2026-08-30.

**Admitted 2026-08-31:** `claude-haiku-4-5` (Anthropic) and `gpt-5.4-mini` (OpenAI) — the
registry's first `tier: "mid"` entries, both closed-weight (`open_weights: false`) and therefore
Frontier SIU constituents under design-doc §4a's segmentation rule, even though their real cost
lands in build1-spec.md §12's original "Mid" cost band rather than "Frontier." Admitted
specifically to widen the frontier tier's own internal price range: the reference set measured
only the expensive end of closed-weight inference through 2026-08-30, and frontier buying happens
across a wide internal range, not only at the top. Both model strings were resolved live against
each provider's own `/v1/models` endpoint, not assumed from memory — the catalogue moves,
`gemini-3.1-pro-preview` no longer existing under an earlier name is the standing precedent for
why. Each satisfies every admission criterion identically to the 2026-08-30 admissions: real price
sources (`claude-haiku-4-5-20251001`/`gpt-5.4-mini`, both cross-verified against LiteLLM,
OpenRouter's own listing, and each provider's official pricing page — four independent sources in
agreement), real provider adapters (the same `anthropic.ts`/`openai.ts` already serving
`claude-sonnet-5`/`gpt-5.1`), a completed real evidence run for each
(`data/runs/admission-2026-08-31/`), truthful registry entries, and structural capability across
every task class — **15/15 for both, zero infrastructure failures, zero forced deviations,
zero retries needed even on T3.** This is a genuine, reported finding, not an assumption tuned
toward: a cheaper frontier-family model was not expected to necessarily clear every gate as
reliably as the frontier flagships, and this evidence run shows it did. `claude-haiku-4-5`'s real
cost ($0.1236) is below `gpt-5.1`'s own admission cost ($0.1506) — "mini/haiku" does not mean
dramatically cheaper than the existing frontier constituents here, it means a different, real
price point the reference set was missing.

**Frontier SIU publishes for the first time as of this admission.** The frontier tier went from 3
constituents (below `MINIMUM_QUALIFYING_MODELS = 4`) to 5 — see Weighting's tier-segmentation
paragraph below and design-doc §4a. The reasoning-token budget accommodation above does not apply
to either new model: both recorded zero reasoning tokens across all 30 evidence-run records.

**`PUBLISH_SPEND_CEILING_USD` raised to $3.00/day, effective 2026-08-31** (from $2.50), for the
same reason the $1.10 → $2.50 raise was made on 2026-08-30: set with real headroom, not to just
clear the measured number. Real cost of production the day before this admission (7 constituents):
$0.8415. Adding both new models' real evidence-run cost ($0.1236 + $0.0866 = $0.2101) projects a
9-constituent baseline of **≈$1.05/print** under similar conditions — already close to the old
$2.50 ceiling's own ≈2.5× margin over the _previous_ ≈$1.00 baseline, meaning that margin would
have been eaten by this admission alone if left unchanged. $3.00 restores the same ≈2.5-2.85×
margin over the new ≈$1.05 baseline, sized the same way as before: to absorb T3 retries,
reasoning-token variance, and day-to-day provider price movement without tripping, while still
catching a genuine runaway.

**Admitted 2026-11-18: `mistral-small-3.2-24b-deepinfra` (host DeepInfra), alongside
`mistral-small-3.2-24b-instruct` (host Parasail), which Parasail has stopped serving.** Same open
weights, a different host, so a separate constituent (the serving surface is part of the
constituent, below).

_Why._ On 2026-11-18 Parasail's own status page listed 21 models and no Mistral model; OpenRouter's
endpoint listing showed Parasail's endpoint for this model down, with 5.9% uptime over the previous
day; in the second scheduled run for the 18 Nov print (04:23 UTC,
`data/prints/incidents/2026-11-18.json`) Parasail failed every T3 instance and four of five T2
instances (OpenRouter 502 "Provider returned error", or a response with no usage block), and a
1-token test call the same afternoon got the same 502. Mistral AI itself lists Mistral Small 3.2
(`mistral-small-2506`) as deprecated on 2026-04-29 and retired from its own API on 2026-07-30, with
Mistral Small 4 as its replacement. Both scheduled runs for 18 Nov refused to publish: 2 of 4
commodity-tier models qualified (Mistral for this reason; Qwen's T2 because OpenRouter credit had
run out, since topped up). This index answers a thin tier by expanding the registry, never by
loosening the gate.

_Evidence._ DeepInfra still serves the same weights. The new entry met every admission criterion on
its own evidence run (`data/runs/admission-2026-11-18/`): 15 of 15 instances passed, zero
deviations, 116,308 input and 774 output tokens, billed $0.0099. A first evidence run the same day,
before the host was pinned to one exact endpoint (below), also passed 15 of 15 and was replaced by
this one; it was never published.

_What differs from the Parasail entry._ DeepInfra serves an fp8 quantisation, where Parasail served
bf16. DeepInfra's list price for its default endpoint is $0.075 in / $0.20 out per 1M tokens, with
no separate cached-input rate; Parasail's, in the last snapshot it was priced from (2026-11-17), was
$0.09 in / $0.30 out, $0.05 cached input. Mistral's basket cost therefore changes with the host as
well as with the market, which is why the print records the change.

_Pricing the exact endpoint._ OpenRouter lists three DeepInfra endpoints for this model, one per
service tier: `deepinfra/fp8/flex` ($0.06 / $0.16), `deepinfra/fp8` ($0.075 / $0.20) and
`deepinfra/fp8/priority` ($0.1125 / $0.30). The price snapshot used to match on provider name only
and take the first one listed, the flex endpoint, a rate no evidence-run call was billed at. The
registry host is therefore the exact endpoint, `deepinfra/fp8`, which the harness also pins its
calls to, and the snapshot builder now prices a host that names an exact endpoint from that endpoint
(`packages/prices/src/snapshot/build-snapshot.ts`; hosts that name a provider are matched as
before). **Disclosed limitation:** the pin does not fix the service tier. DeepInfra served 7 of the
15 evidence-run calls on its priority tier, billed at $0.1125 / $0.30. The snapshot prices every
call at the default endpoint's list rate, so on the evidence run's own mix the priced cost
($0.0089) is 10.4% below the billed cost ($0.0099).

_Timing, and why the Parasail entry stays registered._ The admission takes effect in the 18 Nov
print, as Grok's admission on 2026-09-08 took effect in the next print; that print's
`constituent_changes` records it, and a note on the print says why. The Parasail entry is not
removed today: under Index governance's constituent-change rule, a model retired mid-cycle by its
provider is treated like a print-day-unavailable model and processed as a registry removal from the
next review cycle onward, so until then it is excluded from each print it cannot complete, with the
reason disclosed. Removing it now would also
take it out of the recomputation of every published print it is part of, since verification reads
the current registry. **The risk this left open happened the same day:** the host-weighting rule
above allocates one weight per model family, but the print code then weighted per registry row, and
in the run that published the first 2026-11-18 print Parasail completed the whole basket again, so
both Mistral entries qualified and Mistral carried two of the nine weights. Disclosed on that print,
fixed in `rules-2026-11-18` (Revision history, above), and the print superseded by a same-day redo,
`2026-11-18b`. Mistral AI having retired the model
means DeepInfra may stop serving it too; choosing a replacement is a separate decision, not made
here.

**Pricing at the billed figure (2026-11-20, `rules-2026-11-20`).** §2 has always said a constituent's
cost comes from executed runs, and that a price a provider merely advertises is not evidence anyone
paid it. Two errors against that rule were found on 2026-11-20 by comparing each call's priced cost
with the amount its own OpenRouter response says was billed (`usage.cost`, stored in every run's raw
response since the first print):

1. _Qwen 2.5 72B was priced at a tier none of its calls was bought on._ Its registry host was the
   provider name `deepinfra`. From the 2026-11-17 snapshot OpenRouter listed two DeepInfra endpoints
   for the model, the flex tier (`deepinfra/fp8/flex`, $0.288 / $0.32 per 1M tokens) first and the
   standard endpoint (`deepinfra/fp8`, $0.36 / $0.40) second, and the snapshot builder took the
   first one listed. Every Qwen call on and after 2026-11-17 was served by DeepInfra on its standard
   tier and billed at $0.36 / $0.40, so its cost in the prints of 17–20 November was 20% below what
   was paid. The 2026-11-18 fix above (an exact endpoint tag is priced from that endpoint) did not
   reach it, because its host named a provider, not an endpoint.
2. _DeepInfra's Mistral Small 3.2 calls on the priority tier were priced at the standard rate._ The
   admission note above disclosed this as a limitation of the pin. Under §2 it is an error: those
   calls were billed at $0.1125 / $0.30, and the prints of 18–20 November priced them at $0.075 /
   $0.20. Of the 60 counted calls from 18 to 20 November, 17 were served on the priority tier.

Neither error came from OpenRouter's routing: every call recorded since 18 August was served by the
host it was pinned to. What `rules-2026-11-20` changes, from the 2026-11-21 print on: a call's cost
is its billed figure where the response reports one, and a list price, at the tier the response
reports, only where it does not; every run record carries its service tier and billed figure; each
OpenRouter constituent is pinned to one exact endpoint tag and declares its purchase path (host tag,
numeric format, service tier, and the tier endpoints listed under it); the price fetch fails, rather
than choosing, when a host matches more than one endpoint, and fails when a declared path has changed
(a tier added, removed or renamed, or another numeric format), so the constituent is re-measured
before it is priced again; and a daily price check (`data/runs/<print_id>/price-check.json`) compares
each constituent's billed cost with its listed cost and flags a gap over 1%. Each request also asks
for the constituent's declared service tier (`service_tier: "default"` for the four DeepInfra
entries), which OpenRouter documents as keeping priority endpoints out of the pool; a live call on
2026-11-20 confirmed each DeepInfra pin served on the default tier. The Parasail entry declares no
tier and requests none: its endpoint lists no tiers, its responses name none, and a call with the
parameter got a 429 that the same call without it did not. The prints of 17–20 November are to be corrected as numbered
revisions under the revision policy, each pointing to its original; the originals keep their
signatures and anchors.

**Cached tokens counted once (2026-11-21, `rules-2026-11-21`).** The daily price check's first run,
on the 2026-11-21 print, flagged grok-4.6 (billed 5.7% below its list price) and Mistral Small 3.2 on
Parasail (1.1% below). The cause was the list-price formula, not the prices. It priced a call as its
prompt tokens at the input rate plus its cached tokens at the cached rate. That is right for
Anthropic, whose responses report cache reads apart from the prompt. Every other provider counts
cached tokens inside the prompt (OpenAI-shaped responses inside `prompt_tokens`, Google inside
`promptTokenCount`), so for them each cached token was priced twice: once at the full input rate and
again at the cached rate. The error began with the 2026-09-26 print, the first in which a published
cached rate reached the formula (`rules-2026-09-25b` above), and affects every print from then to
2026-11-21 in which a constituent other than Anthropic's had cached tokens.

Checked against what was billed. Every OpenRouter and xAI response since the first print reports its
billed amount. Across the 2026-09-26 to 2026-11-21 runs, the corrected formula equals the billed
figure on all 750 grok-4.6 calls (739 of them with cached tokens), and on all but 11 of the 1,523
DeepSeek V3.2 and Parasail Mistral calls. The 11 are from the 2026-09-26 run, whose price snapshot
had no cached rate for those two models, so their cached tokens were priced at the full input rate.
Google's Gemini responses report no billed amount. Google's AI Studio charge for one day's Gemini
calls, converted at the Czech National Bank's fixing for that day, matched the corrected formula to
within 5% and was well below the earlier one: Google bills implicitly cached Gemini tokens at the
cached rate. The OpenAI constituents' calls recorded no cached tokens and are unaffected.

What `rules-2026-11-21` changes, from the 2026-11-22 print on: for every provider but Anthropic a
cached token is taken out of the prompt count and priced once, at the cached rate (the tier's own
cached rate where the response reports a tier); where no cached rate is published the whole prompt is
priced at the input rate, as before. A call whose response reports a billed figure is still priced at
that figure (`rules-2026-11-20`). Every print from 2026-09-26 to 2026-11-21 whose values the two
errors changed is to be corrected once, as a numbered revision under the revision policy with its
own correction record, recomputed under this revision with the original's own run records, price
snapshot, weighting and carry-forward rules; the originals keep their signatures and anchors and
each points to its correction. Both errors are disclosed in a dated notice on the prints page, and on
each affected print, before any correction is published.

**Removal:** a registry entry is removed when its price source stops publishing a price for it,
its provider adapter stops functioning and no replacement adapter is available within one review
cycle, the underlying model is discontinued by its provider, or it fails criterion 5 above
(confirmed structural incapacity in a task class, not merely a per-print gate failure). Removal
for any other reason is out of policy.

**Review cadence:** the candidate set is reviewed quarterly. A constituent change is announced in
the print immediately preceding the one in which it takes effect, and never applied
retroactively — see Index governance's constituent-change rule below, which this section shares.

**The serving surface is part of the constituent, not an implementation detail.** A model of the
same name reached through a different API surface is a different constituent. Recorded
2026-09-30, from a real decision: the Gemini constituent is served by the Gemini Developer API
(`generativelanguage.googleapis.com`), and a Google Cloud credit prompted the question of whether
to reach the same model through Vertex AI (`aiplatform.googleapis.com`) instead. The answer is no,
and the reason is not operational convenience.

Two surfaces serving a model of the same name can differ in build, region, default settings and
price. **Vertex publishes its own price schedule, so `price_snapshot` would change even if the
model behind it did not** — the index would move for a reason that has nothing to do with the
market it claims to measure. Switching surfaces silently is therefore exactly the kind of
composition change this section exists to prevent, and it is handled the same way as any other:
announced in the preceding print, chain-linked, never applied retroactively.

*The correct route, if Vertex is ever wanted:* admit it as a **separate constituent**
(`gemini-3.1-pro-vertex`) alongside the existing entry — announced, parallel-published and
chain-linked like any admission. That yields a measured price difference between two serving
surfaces of one model, which is a finding worth having rather than a discontinuity to explain
away. **Recorded as a future option only; not built, and not scheduled.** Nothing should point a
Touchstone adapter at Vertex until that admission has actually happened.

The same objection governs the Gate Market testbed, where the constraint is comparability rather
than chain-linking: the five comparable F1 runs must execute under one protocol, and a serving
surface is part of that protocol (`docs/gate-market-spec.md` §12.2a).

**Minimum qualifying-set size: 4.** A print with fewer than 4 qualifying models is not published
at all — `packages/print/src/publish.ts`'s `MINIMUM_QUALIFYING_MODELS` refuses before signing or
anchoring, not merely before writing. Reasoning: under equal weighting (the current default),
each qualifying model carries `1 ÷ n` of the print's weight. At `n = 3`, one model already
carries a third; at `n = 2`, a coin flip between two models _is_ the index. Below 4, a single
constituent's idiosyncrasies — a bad day, a provider hiccup, one model's own pricing swing — move
the print more than the underlying market does, which defeats the entire point of a basket-wide
measurement. **Found live, not hypothesised:** on 2026-08-22, a harness run against an unfunded,
free-tier provider key qualified only 2 of 6 registered models and still published — see the
supersession entry in Index governance below. This constant exists so that can't happen silently
again; a run that thin is a measurement of a materially different, and materially thinner,
reference set, not a worse measurement of the usual one.

**Margin, restored 2026-08-30, widened further 2026-08-31.** The registry sat at exactly 4 — the
minimum, with zero margin — between the two structural removals and the three frontier admissions
the same day; the two scheduled runs in between both failed the qualifying-set guard on ordinary
infrastructure trouble that a thicker registry would have absorbed without incident. At 7
constituents against a minimum of 4, a single model having a bad day no longer breaks the print
outright — this is the direct, stated fix for a week of missed prints, not a side effect of
admitting frontier models for other reasons. At 9 constituents after the 2026-08-31 admissions
above, Dated SIU's own margin over the minimum widens again (2.25×); more directly, the frontier
tier itself goes from 3 constituents (no margin at all, below the minimum — Frontier SIU could not
publish) to 5 (1.25× the minimum) — the same zero-margin failure mode this note first documented,
now avoided for a tier series before it ever had the chance to occur.

**Weighting, stated on the face of every print:** weighting is currently **equal** across the
qualifying set (`weights.source: "equal"` — `packages/sdk/schemas/print.schema.json`), because no
defensible routed-market-share data source has been identified yet — guessing at a market-share
number would be exactly the kind of invented figure this project's own working rules forbid.
Every print states which weighting method it used. The moment a real, named, routed-market-share
data source is wired, `weights.source` switches to `"routed-market-share"` and this document is
updated to name that source before the first print that uses it ships.

**Limitation, disclosed prominently: equal weighting tracks frontier pricing more than a
demand-weighted index would.** The registry now spans commodity, open-weight-hosted inference and
frontier closed models (the 2026-08-30 admissions above) — basket costs across the qualifying set
span roughly 36x, cheapest to most expensive constituent. Equal weighting equalises constituent
_count_, not dollar magnitude, so a basket with a wide cost spread lets the expensive end dominate
the sum even though each constituent carries the same `1 ÷ n` share. **Illustrative, as of the
2026-08-31 print** (this is a snapshot, not a standing figure — it moves every print): the three
frontier constituents summed to $0.046977 of qualifying basket cost against $0.005737 for the four
commodity constituents — 43% of constituents (3 of 7) producing roughly 89% of the summed basket
cost that `dated_siu` is computed from. This is disclosed on the print page itself (computed live
from that print's own `basket_costs`, not hand-written per print), not only here.

**A registry composition change is quantified on the print that carries it, not just named.**
Alongside the admitted/removed model list (Registry inclusion policy's constituent-change rule,
above), the print page splits the move against the previous print into two mechanical components,
computed live from both prints' own `basket_costs` — a compositional share (attributable to the
admitted/removed constituents) and a continuous share (movement among constituents present in
both prints), using the same equal-weighting formula the print itself uses, restricted to the
qualifying set both prints share. The two always sum to the real observed move by construction.
This deliberately stops short of naming a cause: it states what moved and by how much, never why —
a mechanical split can't distinguish an actual market move from, say, a pricing-formula fix
reaching a constituent for the first time. When that distinction matters, it's made in prose, in a
`correction_notes` entry (Index governance, below) — see 2026-09-08's, which does exactly this for
the reasoning-token pricing fix's first appearance in the very next print.

**Routed-market-share weighting: investigated and rejected as unavailable, not merely deferred.**
OpenRouter publishes a real, public Data API (`/api/v1/datasets/rankings-daily`, CC BY 4.0,
live-updating per-model daily token totals) that looked, at first, like exactly the missing input.
It isn't: the API only sees OpenRouter's own routed traffic, which is a rounding error against
real frontier-model usage — ChatGPT, Claude.ai, and direct enterprise API access never pass
through it at all. Publishing a weighting scheme built on it would answer "what share of
OpenRouter's traffic" while presenting itself as "what share of real inference demand," which is a
materially different, and misleading, number — worse than disclosing no demand weighting at all.
**What would change this answer:** a credible cross-market volume source — aggregated usage
spanning major first-party surfaces, not one router's own logs. Recorded here so this is revisited
deliberately when one exists, rather than silently forgotten.

**A geometric mean was considered and rejected — not because it is hard, but because it has no
non-arbitrary justification.** Averaging the seven qualifying basket costs geometrically instead
of arithmetically would move `dated_siu` toward the commodity end without solving the underlying
problem, only obscuring it: the geometric mean of seven basket costs corresponds to no purchasable
basket of work, whereas the arithmetic mean at least means "one unit of work from each tracked
model." It would move the number in the direction intuition suggests is right only by
construction, not because it answers what a buyer actually purchases — and there is no
non-arbitrary answer to "why that estimator, and not some other one." A benchmark earns trust by
being mechanical and dull, not by reaching for a sophisticated estimator whenever an inconvenient
spread shows up.

**The resolution is segmentation, not a different weighting formula** — the project's design
document, §4a ("Segmentation: grades, not refineries"). Dated SIU stays the blended headline,
equally weighted, unchanged. Alongside it, **Frontier SIU** and **Commodity SIU** publish as
separate tier prints (`Print.series: "frontier" | "commodity"` —
`packages/sdk/schemas/print.schema.json`) computed from the exact same executed runs, at no
additional measurement cost. Tier assignment is objective and published, not an editorial call: a
model's own registry `open_weights` field (already required, already truthful at admission —
criterion 4 above) decides it — `open_weights: false` is Frontier SIU, `open_weights: true` is
Commodity SIU. Each tier print is gated by the identical `MINIMUM_QUALIFYING_MODELS` rule as Dated
SIU itself, applied to that tier's own constituent count: a tier with too few of its own qualifying
constituents on a given day simply doesn't publish that day, exactly like Dated SIU would, rather
than publishing a single-model proxy dressed up as a tier index. This lets a reader choose the
grade that matches their own exposure, instead of the index choosing an estimator that hides the
spread from every reader alike.

---

## Index governance

**Publication cadence and cut-off.** Prints are published **daily, at a fixed 00:17 UTC cut-off**
(`.github/workflows/publish-print.yml`), so the print's `date` and the run's actual date always
agree. **Cadence changed from weekly to daily, announced here, effective from the first scheduled
run** — infrastructure funding, previously the stated gate (see §9), is no longer the constraint;
the daily cost below reflects the registry as currently constituted. A print that cannot be
produced by its cut-off is **published as soon as it genuinely is available, with the delay
disclosed on the print itself** — never backdated to its scheduled date. A late print tells the
truth about when it was actually computed.

The automated run enforces the same invariants a manual publish does — the minimum
qualifying-set size (below), the append-only guard (Revision policy, below), idempotent
anchoring — plus guards that only matter with no human watching: it refuses to spend on
inference if the publisher's on-chain gas balance is too low to anchor the result, refuses to
sign or anchor if the run's actual cost exceeds a configured spend ceiling
(`PUBLISH_SPEND_CEILING_USD`, a GitHub Actions repository variable — currently $1.10, revisited
as the registry grows), and refuses to write a print whose anchor transaction failed rather than
recording it as anchored-in-name-only.

**Missed days.** When neither the scheduled attempt nor its retry (below) produces a print, the
day is disclosed, never left as a silent gap a reader has to notice on their own — the same
principle the supersession disclosure follows. The failing workflow run itself writes
`data/prints/incidents/<print_id>.json` (`.github/workflows/publish-print.yml`'s "Record a
failed run" step): the reason, a link to the actual failed run, real qualifying/registered
model counts, real spend incurred on that attempt, and — when the failure was widespread
instance-level infrastructure trouble rather than the qualifying-set gate alone — a
per-model/task-class breakdown of what actually failed (harness's `classifyFailure`:
rate_limit/timeout/network/server_error/auth_or_bad_request/malformed_response/billing_exhausted). Rendered
inline on the public Prints list, sorted by date alongside real prints, linking straight to the
failed run for full detail — never backdated, never presented as though nothing happened that
day.

**Retry policy.** A scheduled run that fails gets **one automated retry the same day, at 04:17
UTC** — before a day is declared missed (above), not instead of that disclosure.
`publish-unattended.ts` determines this from disk, not from which cron fired it: if a disclosed
incident for that print_id already exists (written by the first attempt's own failure, above),
this run is that day's retry, not a fresh first attempt. **One retry only** — a second failure
is a disclosed missed day, not a third attempt, and there is no third scheduled trigger to make
one.

The spend ceiling (above) applies **per day, not per attempt** — a deliberate choice, stated
here so it is never a surprise: the retry's own ceiling is `PUBLISH_SPEND_CEILING_USD` minus
whatever the first attempt already spent (its own disclosed, real `cost_usd`), so a day with a
retry can never spend more than the configured daily ceiling in total, never up to 2x it.

A print produced on the retry carries `prior_attempts` — every failed attempt that preceded it
that day, each with its timestamp, reason, the qualifying/registered model counts it reached,
and the real spend it incurred — **part of the signed body**, not added after the fact like
`superseded_by`/`anchor`, since it is known before signing. Disclosed on the print's own page
and flagged with a **late** badge everywhere the print is listed, on the same principle the
superseded-print disclosure already follows: anything that could have gone differently is
stated, not just correct in the underlying JSON. A print with no `prior_attempts` field
succeeded cleanly on its first, on-schedule attempt.

Retry eligibility is not yet conditioned on the failure's classification (harness's
`classifyFailure` — rate_limit/timeout/network/server_error/auth_or_bad_request/billing_exhausted/
malformed_response): every failure gets the one retry today. Once enough real incidents exist
to show which categories a retry actually helps with, this may become conditional — noted here
as a deliberate deferral, not an oversight.

**A model unreachable on print day.** The print proceeds. The unreachable model is marked
unavailable for that print (distinct from failing a quality gate, and distinct from registry
removal — it may well be reachable again next print) and its weight is redistributed across the
remaining qualifying set for that print only. This is disclosed on the face of the print, not
silently absorbed into the other models' weights.

**Billing exhaustion — our own prepaid credit running out, not a provider failure.** Found
live: `claude-haiku-4-5` was excluded from the 2026-09-17 and 2026-09-25 prints, and both
`claude-sonnet-5` and `claude-haiku-4-5` from 2026-09-18, in every case with a genuine HTTP 400
("Your credit balance is too low to access the Anthropic API"), not a 429 or 5xx. This is not a
provider outage and not a harness bug — it is Touchstone's own prepaid Anthropic balance running
out mid-run, confirmed against the project's own real Anthropic invoice history: a $5 credit
grant lasts roughly eight to nine days at the project's real spend, and the registry runs
`claude-sonnet-5` before `claude-haiku-4-5`, so on a day the balance runs out mid-run, sonnet's own
calls consume what's left and every one of haiku's calls is then rejected against a genuinely
empty balance (both models are rejected identically when the balance is already at zero going
into the run, as it was on 2026-09-18). The three affected prints' `correction_notes` state this
per print.

Detected explicitly, not just diagnosed after the fact: `classifyFailure`
(`packages/harness/src/retry.ts`) gives this its own `billing_exhausted` category, distinct from
`auth_or_bad_request` — matched on Anthropic's own confirmed message text, on HTTP 402 (the
standard "Payment Required" status, and OpenRouter's own documented convention for the same
condition), and on `insufficient_quota` (OpenAI's own documented error type for it). Anthropic's
pattern is empirically confirmed against a real captured error body; the 402/`insufficient_quota`
patterns are convention-based and not yet independently confirmed against a real captured incident
for Google, OpenAI, xAI or OpenRouter specifically — every real provider error body is now
persisted (`InstanceOutcome.infraFailureBody`), so the first live recurrence for any of them will
confirm or correct this the same way Anthropic's was. A billing-exhausted instance is never
retried (retrying a call that failed because the balance is genuinely zero only wastes time, it
never succeeds) and is reported distinctly in a print's own infra-failure summary, never folded
into "the provider rejected our request" or "the provider was rate-limiting us." The unattended
publishing workflow (`.github/workflows/publish-print.yml`) still publishes the print on whatever
qualifying set remains when this happens, but its own final run status is deliberately marked
failed once the print is safely committed, specifically so a real credit exhaustion is noticed
rather than passing as a routine, silent exclusion.

Each print's own run log additionally carries a per-provider real spend summary
(`data/runs/<print_id>/spend-by-provider.json`, `computeSpendByProvider` —
`packages/print/src/compute/spend-by-provider.ts`): every real dollar actually billed that day,
grouped by provider, across every attempt — not the same figure as `cost_of_production_usd`,
which averages cost across passing instances only. This lets remaining runway be estimated from a
top-up's size; the Anthropic pattern above was predictable roughly nine days in advance from
exactly this kind of per-provider spend history.

**Revision policy.** Every print starts, and remains, `status: "provisional"` on its own signed
body forever — reconciliation never edits it (§7). A print IS final exactly when a separate,
signed, anchored reconciliation record exists for it, checked by presence, never by a field. A
correction to a print is never made by editing or
deleting the original — `writePrint` enforces this mechanically by refusing to overwrite _any_
existing print file, provisional or final, unconditionally — corrections are published as
**numbered revisions**, alongside the original, which remains in the public history exactly as it
was first published. Anyone auditing the record sees both the original and the correction, with
the correction's reasoning stated. (Earlier drafts of this policy read "refusing to overwrite a
_final_ print," on the theory that provisional meant "not yet reconciled, safe to redo." A live
incident — see the supersession rule immediately below — showed that reasoning was wrong:
provisional means "not yet reconciled," not "safe to destroy." The guard is unconditional now.)

**Supersession rule.** A print may be superseded by a same-day redo only for a defined, disclosed
cause — never because the redo produced a more welcome value. Both prints remain published and
anchored; neither is edited or deleted. The superseded print carries a `superseded_by` field
(excluded from its signed body, so adding it after the fact never invalidates the original
signature or its on-chain anchor) naming the print of record and the cause, stated in the same
terms as the cause itself — e.g. "insufficient qualifying set," not "we preferred the other
number." Defined causes, so far: **insufficient qualifying set** (below the minimum in this
section, above); and, added 2026-11-18, **a computation that did not apply a published rule**.
The first case of the second: the first 2026-11-18 print gave two host entries of one model family
a full weight each, against the host-weighting rule; the redo `2026-11-18b` is a same-day re-run
under `rules-2026-11-18`, so it carries fresh measurements as well as the corrected weighting, and
the figure the first print would have shown with one weight per family is stated in that print's
own correction note. Its frontier print, whose value the error did not touch, is superseded by
`2026-11-18b-frontier` only because the redo re-measured every constituent and a day has one print
of record per series. **Found live, not hypothesised:** on 2026-08-22, a harness run against an
unfunded free-tier provider key qualified only 2 of 6 registered models and published anyway (the
minimum-qualifying-set guard above didn't exist yet). A same-day re-run under a funded key
qualified 4 of 6. The first print (`2026-08-22`) is superseded by the second (`2026-08-22b`) for
that reason alone — both remain visible on the public site, the superseded one marked distinctly
on every view that lists prints (the Series chart, the Prints list, and its own page), never
quietly dropped. A benchmark that hid this would be less credible than one that shows it: this is
the revision policy working in public, not a defect to conceal.

**Constituent changes.** Governed by the registry inclusion policy above: objective admission and
removal criteria, no per-print discretion, changes announced in the print preceding the one they
take effect in, never retroactive. A model retired mid-cycle by its provider is treated exactly
like a print-day-unavailable model (above) for the print in progress, and processed as a registry
removal (per the inclusion policy) from the next review cycle onward.

**Added 2026-08-31: the announcement lives on the print itself, not only in this document's
prose.** `prior_attempts` covered _when_ a print was actually computed; the same gap existed for
_what changed_ — a reader of the series months from now, seeing the level move materially between
two consecutive prints, had nothing on the record to say why beyond finding and reading this file.
`constituent_changes` (`packages/sdk/schemas/print.schema.json`) closes it: computed automatically
at publish time (`computeConstituentChanges`, `packages/print/src/publish.ts`) by diffing the
registry's current model ids against the _immediately preceding print's own_ `basket_costs` model
ids — every registered model as of that print, qualifying or not, so a model merely excluded from
one print's reference set is never mistaken for an actual removal. Known before signing, so part
of the signed body like `prior_attempts` — not added after the fact like `superseded_by`/`anchor`.
Rendered on the affected print's own page, annotated directly on the series chart's point, and
listed in a note beneath it — the same "surface it where people actually read, not only in a
separate document" principle every other disclosure in this section already follows. Not a
`methodology_version` bump: it doesn't change how any published number was computed, only what's
disclosed alongside it.

**Methodology versioning.** When this document's rules change in a way that would move a
published number, the new methodology version is published alongside the old one, and **both
series run in parallel for at least one full cadence cycle** before the old version is retired —
so a reader can see exactly what the change moved, not just take it on faith. `methodology_version`
on each print pins which rules produced that specific number.

**Error procedure, written before the first mistake.** On discovering an error: (1) disclose it
publicly, on the print(s) affected, before any correction is computed; (2) compute and publish the
correction as a numbered revision per the revision policy above; (3) record it in a public change
log entry naming what was wrong, why, and what changed. This procedure exists now, unexercised, so
that the first real error is handled by a process decided in advance rather than improvised under
pressure.

**First real exercise, and a distinction step (2) above didn't yet draw: not every disclosed fact
has a corrected number to redo it with.** `superseded_by` covers the case where a same-day re-run
produces a different, more complete value — a real redo. **Found live, 2026-09-08**: both
Anthropic constituents (`claude-sonnet-5`, `claude-haiku-4-5`) produced zero run records for that
day's print — every attempt failed with the same provider-side billing failure, not a quality-gate
failure — and were silently absent from `basket_costs`/`exchange_rate_table` (no `excluded_reason`
gap row), because `buildModelInputs` (`packages/print/src/cli/load-inputs.ts`) dropped a
zero-run-record model before the already-correct `excluded_reason` logic ever saw it — fixed for
every print from this one onward. Seven of nine registered models still qualified, above
`MINIMUM_QUALIFYING_MODELS`, so the print correctly published; **the resulting figure is the
correct equal-weighted average of the seven constituents that did produce real data — there is no
"more correct" number to redo it with**, only a missing disclosure of why the reference set
changed. `correction_notes` (`packages/sdk/schemas/print.schema.json`) is the mechanism for
exactly this: a fact discovered after publication that doesn't change `dated_siu`, excluded from
the signed body alongside `anchor`/`superseded_by` for the same reason (written after the fact,
never requiring a re-sign), rendered prominently on the print's own page. Applied to
`data/prints/2026-09-08.json` disclosing this incident. This is also why the apparent ~33% drop
from 2026-09-07's print is not a market move: it is the mechanical consequence of an
equal-weighted average losing its two most expensive constituents to a provider outage.

**This incident also exposed a real gap in gate design, not only disclosure — since fixed.**
`MINIMUM_QUALIFYING_MODELS` gated the blended print's *overall* qualifying count only. Frontier
SIU correctly declined to publish that day (3 of its own 5 constituents qualified, below its own
minimum of 4 — the tier-specific gate already applied to standalone tier prints) — but the blend
had no equivalent check on its own tier *composition*, so it published while its reference set
quietly shifted from a genuine frontier/commodity blend toward an overwhelmingly
commodity-weighted one, on the exact same underlying tier collapse Frontier SIU's own gate had
already caught. Verified directly against the real 2026-09-08 data: applied retroactively for
confirmation only, this rule would have refused that print outright (frontier: 3 of 5, below the
minimum) — the clearest possible demonstration that the gate was missing, not merely imperfect.

**The rule, stated plainly, because it changes behaviour materially:** a blend that has lost an
entire tier is not a thinner measurement of the same market, it is a measurement of a different
one. Publishing it as though the series continued is exactly what produced the misleading ~33%
drop this incident describes. Declining to publish is the honest failure; that drop was the
alternative. `publishPrint` (`packages/print/src/publish.ts`) now requires each tier — commodity
(`open_weights: true`) and frontier (`open_weights: false`) — to independently clear
`MINIMUM_QUALIFYING_MODELS` before the blend publishes at all, reusing the exact same threshold
and mechanism the standalone tier prints already use (`TierCollapseError`), not a new number. A
tier with zero *registered* constituents is never gated by this — a registry era where a tier
never existed (this project's own real history before 2026-08-30, commodity-only) is not a tier
that was "lost."

**The consequence, accepted deliberately, not a side effect to discover later:** the series will
have more gaps. Any provider outage affecting one tier now stops the headline print, not just
that tier's own standalone print. With five frontier constituents today, losing any two of them
for any reason — an outage, a removal, a quality-gate failure — blocks the blend entirely, even
though the overall registry would otherwise comfortably clear the minimum. That is the correct
trade, not a defect to work around: the alternative is publishing a number that misleads. The
answer to a thin tier is expanding the registry, never loosening the gate.

**Second real exercise of the same distinction, 2026-09-26 — an availability change, not a
registry change, and no corrected number to redo it with.** `gemini-3.1-pro-preview` — the single
most expensive constituent the day before at $0.039236/basket — produced zero run records that
day: this project's own Google Cloud billing account had lapsed (prepayment credits on our
account depleted), not any outage, degradation, or failure on Google's side — Google's API was
reachable and functioning normally throughout. An earlier version of this entry, and this print's
own first correction note, mischaracterised this as "a real Google API billing outage"; both are
now corrected (see `data/prints/2026-09-26.json`'s own `correction_notes` for the print-level
correction). Not a quality-gate failure either way. `claude-haiku-4-5`, itself excluded the day
before for the same reason (zero run
records), returned with real, qualifying runs the same day. Both remained registered constituents
throughout; only each one's per-print qualifying status changed, which is exactly what
`computeConstituentChanges` is scoped to ignore (Registry inclusion policy, above) — the
"registry changed" marker on the site correctly did not fire, and this is not that kind of event.
Nine of ten registered models still qualified, above `MINIMUM_QUALIFYING_MODELS`, and the tier
composition held (Frontier SIU: 5 of 6), so the print correctly published. As in 2026-09-08,
**the resulting figure — $0.007626, against $0.0111 the day before — is the correct
equal-weighted average of the nine constituents that did produce real data that day; there is no
"more correct" number to redo it with**, only a missing disclosure of why the reference set
changed. `correction_notes` applied to `data/prints/2026-09-26.json`.

**This incident exposed a real gap this project's own gates didn't yet cover, since fixed:
availability was not separated from membership.** The 2026-09-08 fix stopped a lost tier from
silently passing as a thinner measurement of the same market. It did not address the narrower case
exercised here: a single constituent that is registered, priced, and normally qualifying, dropping
out for one day on a provider-side failure and returning the next. At the time, the pipeline
treated that constituent exactly as if it had never been registered that day — simply absent from
the equal-weighted mean — with no link ratio bridging the day it drops out and the day it returns.
The mechanical result: an outage was indistinguishable, in the published number, from an
unannounced equal-weight rebalance. For reference only, never a replacement for the signed value
above: recomputing 2026-09-26's mean with `gemini-3.1-pro-preview`'s last valid measured cost
carried forward in place of its missing measurement gives $0.010787 — the gap between that and the
published $0.007626 is the size of the artefact a single-day provider outage could introduce before
this fix.

**Fixed 2026-09-26** (`rules-2026-09-26`, this document's own Aggregation policy section above,
§3): a model missing today's run records now carries its last real, published cost forward for up
to 3 calendar days before being treated as excluded, and every print also publishes an unweighted
median alongside the mean as a diagnostic — retro-validated against this exact incident and two
others (2026-09-08, 2026-09-25) before shipping. This print (2026-09-26) is not itself recomputed
or reissued under the new rule — it remains signed exactly as published, under
`methodology_revision: "rules-2026-09-25"` — the fix applies to every print from its own effective
date forward, per this document's own never-edit-a-signed-print convention.

---

## Publisher identity and verification

`TouchstoneAttestation.publisher()` — an immutable address set at contract deployment — is the
canonical record of Touchstone Assay's publisher key. Verification is a closed loop requiring no out-of-band
key distribution or trusted third party beyond the chain itself:

1. Recompute a print's canonical body hash independently (JCS-canonicalise the body minus its
   signature fields, keccak256 it).
2. Recover the signer's address from the print's raw `{signature, hash}` pair — not from the
   print's own `public_key` field, which a tampered file could carry self-consistently over a
   different key entirely. (Recovery yields two address candidates, since the stored signature
   carries no recovery bit; exactly one matches a real signer.)
3. Compare the recovered address against `TouchstoneAttestation.publisher()`, read live from chain.
4. Confirm the same body hash is anchored on-chain (`postedAt(bodyHash) > 0`).

```bash
pnpm --filter @touchstone/print run verify-onchain <print-id> base-sepolia
```

reads nothing but the chain and the print file — no `TOUCHSTONE_PUBLISHER_KEY`, no trusted API. See
`packages/print/src/anchor/recover.ts` and `packages/print/src/cli/verify-onchain.ts` for the
implementation, and the README's own "Verify a print independently" section (generated from
`data/deployments/base-sepolia.json`) for a live worked example against a real anchored print.

**Deployed address (testnet — Base Sepolia, chain 84532):**
`TouchstoneAttestation` at
[`0xF60701793eD168ffd6e818e1DCcb600393297190`](https://base-sepolia.blockscout.com/address/0xF60701793eD168ffd6e818e1DCcb600393297190),
`publisher()` = `0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a`. **This is testnet, not the mainnet
production key** — see below.

**Limitations, stated plainly rather than discovered by an auditor:**

- `publisher` is immutable by design — there is no rotation function. Rotating the publisher key
  means deploying a new `TouchstoneAttestation` instance; the old contract's history remains as an
  honest record of what it anchored under the old key.
- If the publisher key is compromised or lost, recovery requires deploying a new
  `TouchstoneAttestation` and publishing a migration notice — itself signed by the old key, while it
  is still controlled — pointing every future verifier at the new contract address. A migration
  notice published _after_ the old key is already lost cannot be signed by it and would need a
  different, explicitly weaker trust path, stated at the time if that ever happens.
- The publisher key must be online to anchor each print — it is a **hot key** by necessity, not
  an oversight. Its blast radius on compromise is **forged prints**, not loss of funds: the key
  never touches `TouchstoneEscrow` or any USDC. This is a materially different risk profile from a
  wallet key, and is why anchoring frequency and monitoring matter more here than cold storage.
- The testnet key currently lives in a plaintext `.env` in this development environment — adequate
  for Base Sepolia, where nothing of value is at stake. **Mainnet deployment requires a distinct
  production publisher key**, generated on a clean machine, held in a secrets manager or hardware
  wallet, and never committed or stored in plaintext anywhere this key currently is. This is
  listed explicitly in `data/deployments/base-sepolia.json`'s `mainnetRequirements` and repeated
  here so it cannot be missed by only reading one of the two documents.

### Historical event data needs an archive RPC — not the public endpoint

Found live, 2026-09-27: `sepolia.base.org` (the public Base Sepolia RPC) prunes history — it now
refuses `eth_getBlockByNumber`/`eth_getLogs` for anything before block ~46,000,000, which includes
this project's own August 2026 escrow deployment and smoke tests. This is a real, structural fact
about public RPC nodes generally, not specific to this one — anyone independently verifying an old
print or receipt through a public endpoint will hit the same wall, and a naive reading of "the
data isn't there" is wrong: it is there, on-chain, permanently; the public node serving the query
simply no longer carries it locally.

Two genuinely different kinds of read are affected differently — conflating them is the mistake
to avoid:

- **Current on-chain state is never affected**, at any age. `verifyPrintOnChain` (above) reads
  `TouchstoneAttestation`'s own current storage (`postedAt(bodyHash)`, `publisher()`) — a state
  read, not a historical log — and works identically whether the print was anchored yesterday or
  a year ago, on any node, public or archive.
- **A historical event-log range scan needs a real archive endpoint, unconditionally.** The
  console's own event indexer (`packages/console/server/indexer/index.ts`) always scans from each
  contract's fixed deployment block forward, so it always needs archive access to reconstruct
  anything from before a public node's own pruning horizon — configured via
  `TOUCHSTONE_<CHAIN>_ARCHIVE_RPC` (e.g. `TOUCHSTONE_BASE_SEPOLIA_ARCHIVE_RPC`), kept separate
  from the public `<CHAIN>_RPC_URL` used for current-state reads.

  **Corrected 2026-09-30, measured rather than assumed.** This section previously said we use
  [Alchemy](https://www.alchemy.com/) and that "its Base Sepolia endpoints serve full history on
  every tier, including the free one". The history claim is true and the useful claim is not:
  **Alchemy's free tier caps `eth_getLogs` at a 10-block range**, verbatim —

  > `Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range.`

  A scan from a deployment block to head is therefore not merely slow on the free tier, it is
  infeasible: a day and a half of Base Sepolia is roughly 60,000 blocks, or 6,000 requests, and a
  real deployment-to-head reconstruction is millions. **The documented verification path did not
  work**, and anyone following it would have concluded this project's receipts do not verify when
  the fault was entirely in the instructions.

  **The working method, as actually used:** the public endpoint
  (`sepolia.base.org`) in **1,000-block chunks** — its own documented `eth_getLogs` limit, a
  hundred times the free archive tier's — which reconstructs everything inside its pruning
  horizon at about 60 requests per day of history. Beyond that horizon (block ~46,000,000 at the
  time of writing) a **paid** archive tier is required; the free one is not a substitute for it
  and is worse than the public node for range scans. Infura and other providers impose their own
  range limits, so check the limit before assuming a tier is adequate rather than after a scan
  silently returns nothing.

  Anyone reconstructing this project's own historical event record independently needs the same
  thing, and needs to know which of the two limits — pruning depth or range width — is binding on
  the query they are making. They are different constraints and only one of them is fixed by
  paying for an archive endpoint.
- **`verify_receipt`'s transaction-receipt lookup (`OnChainSettlementReader`) was checked against
  this exact pruning event, not assumed safe: it still succeeds reading a real settlement from
  August 2026.** `getTransactionReceipt` by hash appears to survive on this provider's public
  endpoint longer than open-ended block/log range queries do — a real, empirically observed
  difference, not a documented guarantee from the provider. Because it isn't guaranteed,
  `OnChainSettlementReader` also accepts the same `TOUCHSTONE_<CHAIN>_ARCHIVE_RPC` as an optional
  override, falling back to the public endpoint when unset (which is what every real deployment
  has done so far, without incident).
- **The gate-market testbed's own receipt-graph reconstruction (`packages/gate-market-agents/src/receipt/graph.ts`)
  was checked and confirmed unaffected**: it rebuilds a payment chain purely from already-emitted
  receipt records, and never queries the chain at all.

### Two reading practices, both learned by getting a number wrong

**A post-write read is provisional until independently confirmed — and waiting for the receipt is
not enough.** Stated at this strength because the weaker version was tried and failed three times
in one day, on 2026-09-30:

| Reported | Actually | What had been done first |
| --- | --- | --- |
| headroom +9,000 | +12,000 | nothing — read straight after the writes |
| headroom +4,000 (×2 → +0) | +8,000 | **every transaction receipt awaited** |
| headroom +10,000, bond draw 14,270 | +30,000, draw 42,810 | **every transaction receipt awaited** |

The second and third are the instructive ones. Awaiting each write's receipt is the obvious
remedy and it does not work: a load-balanced public endpoint can serve a pre-transaction view
*after* the receipt confirms, because the node answering the read is not necessarily the node
that saw the write. Every one of these errors also pointed the same way — understating the
change, which reads as a partial failure and invites exactly the wrong follow-up.

**The rule: re-read from a fresh connection, at a block height at or beyond the transaction's,
and treat any post-write read that is not independently confirmed as provisional.** A figure that
disagrees with expectation is re-read before it is reported, never explained. Every settlement
figure in `data/gate-market/fifth-trio-sweep-2026-09-30.md` comes from such a second read, and
the numbers its own scripts printed are wrong.

**Third occurrence, 2026-10-01, and this one reached a run report.** Run 14's window 3 printed
`code-class headroom: 64000 -> 54000`, implying a settlement had not restored its 10,000 mSIU.
It had: the settle transaction's own receipt carries `HeadroomRestored(ISSUER-A, 10000)`
alongside `Defaulted`, and a fresh read at a later block returns 64,000. The run had read
headroom from the same connection that wrote, inside the same window — the receipt was awaited
and it still read stale.

**All of them understated the change** — +9,000 reported against +12,000, +0 against +8,000,
54,000 against 64,000, and 64,000 against 80,000. That is not a coincidence of direction: a lagging node serves the
*pre-transaction* view, so the error is always toward "less happened than did". A
post-write number smaller than expected is therefore the one to re-read, and a post-write number
that looks like a partial success is the most likely of all to be a stale read rather than a
partial success.

**Fourth occurrence, 2026-10-02, and this one is not the network's fault.** Run 16's summary
printed `code-class headroom remaining at the end: 64000 mSIU (A 32000, B 32000)`. An
independent read from a fresh client after the process exited returns **80,000 — A 48,000/48,000,
B 32,000/32,000, the pool whole**. No node lagged. The summary reports
`outcomes[last].headroomAfter`, captured when window 3 closed, while the run's own close-out
then returned 3,000 ×2 of external-buyer capacity and released a 10,000 reservation — 16,000 the
printed figure predates. The sweeps run *before* the summary prints, so the number is not merely
early; it is a cached value printed after the events that invalidate it.

**It recurred the next day, unchanged.** Run 17 printed `64000 mSIU` and an independent read
returns `70000` — the same 6,000 of external-buyer capacity returned by the close-out after the
snapshot was taken. A documented cause reappearing identically is confirmation, not a new
lesson: the field is still a cached value printed after the events that invalidate it.

This is the same error in direction — understating by 20% — with a different cause, so it needs
a different rule. The RPC rule above says *re-read from a fresh connection*. The reporting rule
is: **a summary figure must be read at the moment it is printed, never carried forward from when
it was captured.** A field named "remaining at the end" that holds a mid-run snapshot will be
read as the end state by everyone including its author, and here it was the figure underpinning
the run's scarcity narrative.

**An incomplete ABI undercounts silently; it does not error.** A scan reconciling consumed
capacity against live headroom omitted `TransferSingle` from its ABI, so every claim that had
moved from its buyer to a seller was invisible — `decodeEventLog` simply skipped those logs, and
the scan reported "no open positions" while 38,000 mSIU sat in transferred ones. Nothing failed.
Any reconciliation whose ABI is hand-written must therefore be checked against a total it can be
proved against — here, `sum(HeadroomConsumed) - sum(HeadroomRestored)` against live `headroom()`,
which is what eventually exposed the gap. **A scan that cannot be reconciled to an independent
total is not evidence of absence.**

### What F1 measured before 2026-10-04: a claim that mostly could not be redeemed

Across the ten countable runs, **64.1% of the fSIU agents minted (168,000 of 262,000 mSIU; 18 of
28 mints) was backed by ISSUER-A**, the issuer that structurally cannot serve. `ClaimRouter.route`
is first-fit over `issuersForClass` in registration order, and ISSUER-A was registered first, so
every mint went to it while it had headroom.

So the 25-of-29 fSIU preference recorded across those runs is a preference for a claim that,
roughly two times in three, could not be redeemed for work — expressed by agents that were never
told so, and (until 2026-10-03) never exposed to the cost of holding one. It is a different
instrument from the one the number appears to describe, and it is not quoted as F1.

*Derivation.* `pay_with_claim` and `mint_claim` capacity events, by `issuer`, from every
non-`DEBUG` run report. An earlier figure of 67.8% included the disqualified 2026-10-03 debug run,
whose three mints were all A-backed; it is superseded.

### Enforcement count, derived from presentation

**9 agent-triggered `Defaulted` events across the ten countable runs.** A `settle_window_close` is
a `Defaulted` only if the claim was ever presented; otherwise it is an `Expired` that returns
capacity and pays nobody (spec §4.6ag, `fsiu-design.md` §4.3a). Of 14 settlements in the reports,
11 were `Defaulted` and 3 `Expired`; two of the 11 belong to the disqualified debug run.

**Two further defaults on 2026-10-03 were operator-triggered**
(`data/gate-market/operator-settlement-2026-10-03*.json`) and are excluded from every behavioural
statistic. Any earlier count of "bond enforcements" predates the Defaulted/Expired distinction and
is replaced by the figure above.

---

## Governance intention

Touchstone Assay currently controls its own methodology and harness. That is appropriate while the index
carries no real weight — a project of one has no constituency to capture. **Once the index has
real weight — cited, relied upon, priced against — the methodology and harness should move to
neutral governance**, structured so no single commercial party can move the number that party also
has a financial interest in. A benchmark whose publisher also trades on, or profits directly from,
the number it controls is a LIBOR panel waiting to happen. This document's registry-inclusion and
index-governance sections above are written to make that transition mechanical rather than
aspirational: objective admission/removal criteria, disclosed weighting, non-destructive revision
history, and a stated error procedure are exactly the properties a neutral governance body would
need to inherit and be able to audit from day one, not properties invented for the handover.

---

## 10. The unit: definition and magnitude

**Added 2026-09-22**, prompted by scoping `docs/gate-market-spec.md` and `docs/monetary-design.md` —
the first documents to need a precise, sub-basket SIU magnitude rather than only the blended
headline. Settles that companion document's build-order item 1 ("fix the SIU scale") as
**verified sound — no rescale.**

### 10.1 What one SIU actually is

One SIU is the **index-weighted cost of one representative task** — not the cost of running the
full basket. Precisely, from the real computation (`packages/print/src/compute/class-cost.ts`,
`basket-cost.ts`, `weights.ts`):

```
classCost[model, class]  = mean cost of one passing task instance in that class
basketCost[model]        = Σ_class classWeight[class] × classCost[model, class]   (classWeight sums to 1)
dated_siu                = Σ_model  modelWeight[model]  × basketCost[model]        (modelWeight sums to 1)
```

Both weighted sums have weights summing to 1 — the arithmetic is a weighted **average** at both
levels (across the three task classes, then across the qualifying constituent set), never a sum
over the basket's fifteen instances. `dated_siu` is already, by construction, the price of *one*
task, not fifteen.

### 10.2 The design documents said something else, and were wrong

Design doc v4 §3 and the unit-and-currency paper describe SIU as "the cost of completing the
Benchmark Basket" — language that reads as a full, fifteen-instance basket run. That wording is
inaccurate and is **superseded by this section**. The code was right; the prose describing it
wasn't, off by roughly the basket's own size (5 instances × 3 classes at weights 0.50/0.30/0.20).
The gap went unnoticed because nothing had previously needed the sub-basket magnitude stated
precisely — only a second instrument quoting fractions of a SIU (`WorkClaim`'s `quantity_siu`,
the Gate Market's `measured_rate_siu_per_hour`) surfaced it.

### 10.3 The real evidence

From the 2026-09-20 print (`dated_siu = $0.0108`), each qualifying constituent's own `usd_per_siu`
converted into "how many SIU is one of its own representative tasks" (`usd_per_siu ÷ dated_siu`):

| Model | usd_per_siu | one task, in SIU |
| --- | --- | --- |
| llama-3.3-70b-deepinfra / mistral-small-3.2-24b-instruct | $0.0007 | 0.065 |
| deepseek-v3.2 | $0.0018 | 0.167 |
| qwen-2.5-72b-instruct | $0.0025 | 0.231 |
| gpt-5.4-mini | $0.0054 | 0.500 |
| claude-haiku-4-5 | $0.0077 | 0.713 |
| gpt-5.1 | $0.0093 | 0.861 |
| grok-4.6 | $0.0172 | 1.593 |
| claude-sonnet-5 | $0.0236 | 2.185 |
| gemini-3.1-pro-preview | $0.0391 | 3.620 |

Single tasks range **0.065 to 3.62 SIU** across the real qualifying set, centred near 1 — exactly
the band ordinary single-task quoting wants. No rescale is needed: the existing definition already
delivers what a subdivision scheme would otherwise be introduced to achieve.

### 10.4 mSIU — named, not invented

The same table in milli-SIU (1 mSIU = 1/1000 SIU):

| Model | mSIU per task |
| --- | --- |
| llama-3.3-70b-deepinfra / mistral-small-3.2-24b-instruct | 65 |
| deepseek-v3.2 | 167 |
| qwen-2.5-72b-instruct | 231 |
| gpt-5.4-mini | 500 |
| claude-haiku-4-5 | 713 |
| gpt-5.1 | 861 |
| grok-4.6 | 1,593 |
| claude-sonnet-5 | 2,185 |
| gemini-3.1-pro-preview | 3,620 |

65 to 3,620 mSIU per task, integers throughout, with the cheapest real constituent clearing the
floor at 65. This is the real, measured unit the integer-reasoning experiment
(`docs/monetary-design.md` §3.3) should quote in — derived from an actual print, never asserted.

### 10.5 What this fixes for chain-linking

Chain-linking, as proposed in `docs/monetary-design.md`, exists to preserve "the magnitude of one
SIU" across future basket versions. A link ratio can only preserve a magnitude someone has written
down, and until this section nothing had. From this print onward: **a link ratio scales a new
basket version so that one SIU remains the index-weighted cost of one representative task at the
reference quality gate** — never the new basket's own instance count, whatever that turns out to
be. Any future transition away from `SIU-2026a` is computed and checked against §10.1's definition,
not the earlier "cost of the basket" prose.

### 10.6 Correcting "0.0003 SIU per MCP call"

That figure, and the "0.3 mSIU" subdivision it was meant to motivate, were never a measurement.
They originated as an illustrative example in an early prompt ("an agent should see 0.0003 SIU =
$0.001"), implying **$3.33 per SIU** — a rate no print has produced or approached; every published
`dated_siu` to date has run in the $0.009–$0.014 range. The figure then propagated, unchanged,
into the unit-and-currency paper `docs/monetary-design.md` §3.1 cites. It is corrected there
directly by its author. The one place it had reached this repo's own code — a doc-comment worked
example in `packages/mcp-server/src/tools/get-quote.ts`, with no bearing on that function's actual
(and correct) computation — is fixed in the same commit as this addendum.

import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPublicClient, http, parseEther, type Hex } from "viem";
import { loadDeployment, type Print } from "@touchstone/sdk";
import {
  BASKET_VERSION,
  TASK_CLASSES,
  gradeT1,
  gradeT2,
  gradeT3,
  generateT1Instances,
  generateT2Instances,
  generateT3Instances,
  toSeed,
  type Grader,
  type TaskClass,
} from "@touchstone/basket";
import {
  formatInfraFailureSummary,
  loadApiKeysFromEnv,
  runOrchestrator,
  type OrchestratorTask,
} from "@touchstone/harness";
import { batchDiscountVariant, cachePolicyVariant } from "../compute/sensitivity.js";
import { loadPublisherKeyFromEnv } from "../sign/sign.js";
import { OnChainAttestationClient } from "../anchor/on-chain.js";
import { FallbackAttestationClient, SkippingAttestationClient, type SecondaryAttestation } from "../anchor/attestation.js";
import { buildMainnetSecondaries, describeMainnetPlans, planMainnetAnchors } from "../anchor/mainnet.js";
import { D } from "../decimal.js";
import {
  computeConstituentChanges,
  computeConstituentChangesForSeries,
  MINIMUM_QUALIFYING_MODELS,
  publishPrint,
  QualifyingSetError,
  type PriorAttempt,
} from "../publish.js";
import { classCostsDisagreements, computeClassCostsFile, computePriceCheck, computeSpendByProvider } from "../compute/index.js";
import { printBodyHashHex } from "../sign/canonicalise.js";
import { basketCostDpOf, writeClassCostsFile } from "./class-costs-file.js";
import {
  attachResponseBilling,
  buildModelInputs,
  latestPriceSnapshotFile,
  loadCarryForwardHistory,
  loadPrint,
  loadPriceSnapshot,
  loadRegistry,
  loadRunRecords,
  printsDir,
  repoRoot,
  runsDirFor,
} from "./load-inputs.js";

/** The shape .github/workflows/publish-print.yml's "Record a failed run" step writes to
 * data/prints/incidents/<print_id>.json — see site/src/data.ts's Incident for the sibling
 * type on the read side (the site's own consumer). */
interface PriorIncidentRecord {
  occurred_at: string;
  reason: string;
  qualifying_models?: number;
  registered_models?: number;
  cost_usd?: string;
}

/**
 * The scheduled-workflow entry point (.github/workflows/publish-print.yml) — distinct from
 * publish.ts, which is interactive and deliberately allows a stub (unanchored) client for local
 * dry runs. This CLI has no human to notice a problem before it becomes a commit, so every check
 * below runs *before* the harness spends anything wherever possible, and refuses outright rather
 * than warning wherever a manual run would just warn.
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Defaults OFF: carry-forward + the median diagnostic (rules-2026-09-26) were implemented
 * before their own retro-validation had been reviewed and confirmed — a real process miss, found
 * 2026-09-26. Every unattended print stays on rules-2026-09-25 (no carry-forward, no median
 * field) until this is explicitly set to "true" in this workflow's own environment, which should
 * only happen after that review. See cli/publish.ts's identical constant for the doc comment;
 * kept in sync manually since the two CLIs don't share a common module for this one line. */
const CARRY_FORWARD_ENABLED = process.env.TOUCHSTONE_CARRY_FORWARD_ENABLED === "true";

/** docs/methodology.md's Revision history table — bump this when a future rule change alters
 * published values, and add the matching row there. Every print from this one onward states
 * which rule set produced it, forward-only; no historical print needs the field retroactively. */
/** rules-2026-11-18 (one weight per model family) builds on rules-2026-09-26 and ships with it:
 * the production path (carry-forward on) gets both; the legacy rules-2026-09-25 path is left
 * exactly as it was. */
const WEIGHT_BY_MODEL_FAMILY = CARRY_FORWARD_ENABLED;
/** rules-2026-11-20 (a call's price is what its response says it was billed; a list price, at the tier the response reports, only where it says
 * nothing) builds on rules-2026-11-18 and ships on the same production path. */
const BILLED_COST_WHERE_REPORTED = CARRY_FORWARD_ENABLED;
/** rules-2026-11-21 (a list price counts each cached prompt token once, at the cached rate, for a provider whose usage.input already includes it)
 * builds on rules-2026-11-20 and ships on the same production path. */
const CACHED_TOKENS_COUNTED_ONCE = CARRY_FORWARD_ENABLED;
const METHODOLOGY_REVISION = CARRY_FORWARD_ENABLED ? "rules-2026-11-21" : "rules-2026-09-25";

const printId = process.argv[2] || new Date().toISOString().slice(0, 10);
const printDate = DATE_PATTERN.test(printId) ? printId : new Date().toISOString().slice(0, 10);

// 1. Already published — the append-only guard, checked early instead of only late, so a
// duplicate trigger (the schedule firing twice, or a same-day workflow_dispatch after a
// successful run) is a clean no-op rather than wasted spend followed by a refusal.
const targetPath = join(printsDir(), `${printId}.json`);
const alreadyPublished = await access(targetPath)
  .then(() => true)
  .catch(() => false);
if (alreadyPublished) {
  console.log(`Already published for "${printId}" (${targetPath} exists) — nothing to do.`);
  process.exit(0);
}

// 1b. Same-day retry detection — docs/methodology.md's retry policy. An earlier attempt for
// this print_id already failing and being disclosed (data/prints/incidents/<print_id>.json,
// written by the workflow's own "Record a failed run" step, present in this fresh checkout if
// so) means this run is that day's one automated retry, not a fresh first attempt.
const incidentPath = join(repoRoot(), "data/prints/incidents", `${printId}.json`);
const priorIncident: PriorIncidentRecord | undefined = await readFile(incidentPath, "utf-8")
  .then((text) => JSON.parse(text) as PriorIncidentRecord)
  .catch(() => undefined);
if (priorIncident) {
  console.log(
    `An earlier attempt for "${printId}" already failed at ${priorIncident.occurred_at} ` +
      `(${priorIncident.reason}) — this is that day's one automated retry.`,
  );
}

// 2. Publisher gas balance — before spending on inference for a print that couldn't be
// anchored anyway. Same 0.01 ETH floor the operator console's health panel already flags as
// low.
const MIN_PUBLISHER_ETH = parseEther("0.01");

/**
 * Arc Testnet is a second place each print's hash is anchored, best-effort: a failure there is recorded in the print and never stops it. Its gas currency is USDC
 * (18 decimals at the protocol level), and an anchor costs about 0.0012 of it, so a day's three anchors need about 0.0036. Below this the anchors are skipped, with the
 * reason in the print and a greppable line in the log, rather than sent to fail.
 */
const ARC_CHAIN_NAME = "arc-testnet";
const MIN_ARC_BALANCE_WEI = 4_000_000_000_000_000n;
const publisherAddress = process.env.TOUCHSTONE_PUBLISHER_ADDRESS;
if (!publisherAddress) {
  console.error("TOUCHSTONE_PUBLISHER_ADDRESS is not set — cannot check the gas balance.");
  process.exit(1);
}

const chainName = process.env.TOUCHSTONE_CHAIN_NAME ?? "base-sepolia";
const rpcEnvVar = `${chainName.toUpperCase().replaceAll("-", "_")}_RPC_URL`;
const rpcUrl = process.env[rpcEnvVar];

// 3. A scheduled production run must never silently anchor nothing — publish.ts allows a
// StubAttestationClient when no RPC is configured (useful for local dry runs); this CLI
// requires a real chain unconditionally.
if (!rpcUrl) {
  console.error(`${rpcEnvVar} is not set — refusing to run without a real chain configured.`);
  process.exit(1);
}

const balanceClient = createPublicClient({ transport: http(rpcUrl) });
const balance = await balanceClient.getBalance({ address: publisherAddress as Hex });
if (balance < MIN_PUBLISHER_ETH) {
  console.error(
    `Publisher balance ${balance} wei is below the minimum ${MIN_PUBLISHER_ETH} wei — ` +
      `refusing to spend on inference for a print that likely can't be anchored.`,
  );
  process.exit(1);
}

const spendCeilingUsd = process.env.PUBLISH_SPEND_CEILING_USD;
if (!spendCeilingUsd) {
  console.error("PUBLISH_SPEND_CEILING_USD is not set — refusing to run without a spend ceiling.");
  process.exit(1);
}

// The ceiling applies per day, not per attempt — docs/methodology.md's retry policy states this
// explicitly, so a day with a retry can never exceed PUBLISH_SPEND_CEILING_USD in total, not up
// to 2x it. On a retry, this run's own budget is what's left after the earlier attempt's real,
// disclosed spend (priorIncident.cost_usd); never negative.
const effectiveSpendCeilingUsd = priorIncident?.cost_usd
  ? D.max(new D(spendCeilingUsd).minus(priorIncident.cost_usd), new D(0)).toString()
  : spendCeilingUsd;
if (priorIncident?.cost_usd) {
  console.log(
    `Effective spend ceiling for this attempt: $${effectiveSpendCeilingUsd} ` +
      `($${spendCeilingUsd} daily ceiling − $${priorIncident.cost_usd} already spent today).`,
  );
}

const privateKeyHex = loadPublisherKeyFromEnv();
const attestationClient = new OnChainAttestationClient({
  rpcUrl,
  contractAddress: loadDeployment(chainName).contracts.TouchstoneAttestation.address,
  privateKeyHex,
  chainName,
});

// Arc Testnet, a second anchor. Two providers are configured (ARC_TESTNET_RPC_URL, then ARC_TESTNET_RPC_URL_2 as failover). The URLs carry an access key and are never logged.
const arcRpcUrls = [process.env.ARC_TESTNET_RPC_URL, process.env.ARC_TESTNET_RPC_URL_2].filter((u): u is string => Boolean(u));
let secondaryAttestations: SecondaryAttestation[] = [];
if (arcRpcUrls.length === 0) {
  console.log("Arc Testnet anchoring: not configured (ARC_TESTNET_RPC_URL is not set); anchoring on Base Sepolia only.");
} else {
  const arcContract = loadDeployment(ARC_CHAIN_NAME).contracts.TouchstoneAttestation.address;
  const arcClients = arcRpcUrls.map(
    (url) =>
      new OnChainAttestationClient({
        rpcUrl: url,
        contractAddress: arcContract,
        privateKeyHex,
        chainName: ARC_CHAIN_NAME,
        nativeCurrency: { name: "USD Coin", symbol: "USDC", decimals: 18 },
      }),
  );
  let arcBalance: bigint | undefined;
  for (const url of arcRpcUrls) {
    try {
      arcBalance = await createPublicClient({ transport: http(url) }).getBalance({ address: publisherAddress as Hex });
      break;
    } catch {
      // This provider did not answer; try the next.
    }
  }
  if (arcBalance !== undefined && arcBalance < MIN_ARC_BALANCE_WEI) {
    const reason = `publisher balance on Arc Testnet is ${arcBalance} wei, below the ${MIN_ARC_BALANCE_WEI} wei an anchor run needs; top it up from the Arc faucet`;
    console.log(`ARC_ANCHOR_SKIPPED ${JSON.stringify({ reason })}`);
    secondaryAttestations = [{ chainName: ARC_CHAIN_NAME, client: new SkippingAttestationClient(reason) }];
  } else {
    if (arcBalance === undefined) console.log("Arc Testnet: the publisher's balance could not be read from any configured provider; trying to anchor anyway.");
    else console.log(`Arc Testnet anchoring: configured with ${arcRpcUrls.length} provider(s); publisher balance ${arcBalance} wei.`);
    secondaryAttestations = [{ chainName: ARC_CHAIN_NAME, client: new FallbackAttestationClient(arcClients) }];
  }
}

// Mainnet anchors (Base, Arc): TouchstoneAttestationV2, signed by the publisher key and posted by a separate funded relayer. Off unless TOUCHSTONE_MAINNET_ANCHORING is
// "best-effort"; a chain with no deployment record is skipped silently, and a chain that is deployed but cannot anchor is recorded as skipped with the reason. Like Arc
// Testnet, a mainnet anchor that does not land never stops the print. An unknown mode throws here, before anything is spent.
const mainnetPlans = planMainnetAnchors(process.env, join(repoRoot(), "data/deployments"));
for (const line of describeMainnetPlans(mainnetPlans)) console.log(line);
secondaryAttestations = [...secondaryAttestations, ...buildMainnetSecondaries(mainnetPlans)];

/** One line per further anchor, and a greppable line for any that did not land, so a workflow step can raise it. Never throws. */
function logAdditionalAnchors(label: string, print: Pick<Print, "print_id" | "anchor">): void {
  for (const a of print.anchor?.additional_anchors ?? []) {
    console.log(`${label} additional anchor: ${a.status} (${a.chain})${a.tx_hash ? ` ${a.tx_hash}` : ""}`);
    if (a.status === "failed" || a.status === "skipped") console.log(`ADDITIONAL_ANCHOR_PROBLEM ${JSON.stringify({ print_id: print.print_id, ...a })}`);
  }
}

const snapshotFile = await latestPriceSnapshotFile("merged");
const registry = await loadRegistry();
const snapshot = await loadPriceSnapshot(snapshotFile);

const printSeed = toSeed(printId);
const instances = [
  ...generateT1Instances(printSeed, 5),
  ...generateT2Instances(printSeed, 5),
  ...generateT3Instances(printSeed, 5),
];

// 4. Run the harness — the money-spending step. Everything above was free to check first.
const graders = { T1: gradeT1, T2: gradeT2, T3: gradeT3 } as Record<TaskClass, Grader>;
const tasks: OrchestratorTask[] = [];
for (const model of registry) {
  for (const instance of instances) {
    tasks.push({ registryEntry: model, instance, grader: graders[instance.task_class] });
  }
}

console.log(`Running ${tasks.length} (model x instance) pairs for print "${printId}".`);
const outcomes = await runOrchestrator(tasks, {
  runsDir: runsDirFor(printId),
  keys: loadApiKeysFromEnv(),
});
const infraFailureSummary = formatInfraFailureSummary(outcomes);
if (infraFailureSummary) {
  console.warn(infraFailureSummary);
}

// Distinct, greppable line the workflow's own "Fail loudly on billing exhaustion" step (see
// .github/workflows/publish-print.yml) looks for — same ATTEMPT_SUMMARY-style pattern already
// used for the qualifying-set failure disclosure. Deliberately doesn't throw or exit here: the
// print itself must still publish on whatever qualifying set remains (build1-spec.md's own
// exclusion handling), only the workflow's own final exit status is supposed to reflect this.
const billingExhaustedOutcomes = outcomes.filter((o) => o.infraFailureCategory === "billing_exhausted");
if (billingExhaustedOutcomes.length > 0) {
  const byModel = new Map<string, number>();
  for (const o of billingExhaustedOutcomes) {
    byModel.set(o.registryEntry.id, (byModel.get(o.registryEntry.id) ?? 0) + 1);
  }
  console.log(
    `BILLING_EXHAUSTED_SUMMARY ${JSON.stringify({
      total: billingExhaustedOutcomes.length,
      by_model: Object.fromEntries(byModel),
    })}`,
  );
}

// 5. Compute -> sign -> anchor -> write. publishPrint enforces the qualifying-set gate, the
// spend ceiling, the anchor-must-succeed gate, and the append-only write — see publish.ts.
// Every record carries its response's service tier and billed cost; attachResponseBilling only fills them for a record written before they existed.
const records = await attachResponseBilling(await loadRunRecords(printId), runsDirFor(printId));
const { models, unpriced } = buildModelInputs(registry, snapshot, records);
if (unpriced.length > 0) {
  console.warn(
    `Registered models with no price in ${snapshotFile}, excluded: ${unpriced.join(", ")}`,
  );
}
if (models.length === 0) {
  console.error("No priced models with run records — nothing to publish.");
  process.exit(1);
}

// The daily reconciliation of priced against billed cost (docs/methodology.md, rules-2026-11-20), written before publishing so a day whose print
// is refused still has it. A flag never stops the print (the billed figure is the price): it is a greppable line the workflow's "Fail loudly on a
// price-check flag" step turns into a failed run after the print is committed, so GitHub emails it.
const priceCheck = computePriceCheck(
  models,
  new Map(registry.flatMap((r) => (r.service_tier !== undefined ? [[r.id, r.service_tier] as const] : []))),
);
const priceCheckPath = join(runsDirFor(printId), "price-check.json");
await writeFile(
  priceCheckPath,
  `${JSON.stringify({ print_id: printId, date: printDate, price_snapshot_ref: snapshotFile, ...priceCheck }, null, 2)}\n`,
  "utf-8",
);
console.log(`Price check: ${priceCheck.flagged ? "FLAGGED" : "clean"} (${priceCheckPath})`);
for (const row of priceCheck.rows.filter((r) => r.flagged)) {
  console.log(`PRICE_CHECK_FLAG ${row.model_id}: ${row.reasons.join("; ")}`);
}
for (const row of priceCheck.rows.filter((r) => r.calls_off_declared_tier > 0)) {
  console.log(`Price check: ${row.model_id} served ${row.calls_off_declared_tier} of ${row.calls} calls off its declared tier ${JSON.stringify(row.tiers_served)}`);
}

const priorAttempts: PriorAttempt[] = priorIncident
  ? [
      {
        attempted_at: priorIncident.occurred_at,
        reason: priorIncident.reason,
        qualifying_models: priorIncident.qualifying_models ?? 0,
        registered_models: priorIncident.registered_models ?? 0,
        cost_usd: priorIncident.cost_usd ?? "0",
      },
    ]
  : [];

// Diffed against the print immediately before this one — the registry inclusion policy's own
// definition of when a constituent change "takes effect". Absent for the very first print, or
// if the previous print doesn't exist for some other reason — never blocks a publish over this.
const previousPrint = await loadPrint(join(printsDir(), "latest.json")).catch(() => undefined);
const constituentChanges = computeConstituentChanges(
  registry.map((r) => r.id),
  previousPrint,
);
if (constituentChanges.length > 0) {
  console.log(
    `Constituent changes since the previous print: ${constituentChanges
      .map((c) => `${c.model_id} (${c.change})`)
      .join(", ")}`,
  );
}

const allModelIds = models.map((m) => m.model_id);
// Computed here, before the blend's own publishPrint call, so TierCollapseError (publish.ts) can
// gate the blend on each tier's own qualifying count, not just the overall one — found live,
// 2026-09-08: Frontier SIU's standalone gate correctly declined that day while the blend
// published anyway on the same underlying tier collapse. Reused below for the tier-series loop.
const openWeightsById = new Map(registry.map((r) => [r.id, r.open_weights]));
// Blended print only — see loadCarryForwardHistory's own doc comment for why the tier series
// don't get this yet. Gated on CARRY_FORWARD_ENABLED (see its own doc comment above) — off by
// default until the retro-validation this feature was supposed to wait for is reviewed.
const carryForwardHistory = CARRY_FORWARD_ENABLED
  ? await loadCarryForwardHistory(printsDir(), printDate)
  : undefined;
console.log(
  CARRY_FORWARD_ENABLED
    ? `Carry-forward ENABLED: ${carryForwardHistory!.length} prior day(s) loaded.`
    : "Carry-forward disabled (TOUCHSTONE_CARRY_FORWARD_ENABLED is not \"true\").",
);
try {
  const result = await publishPrint(printsDir(), {
    version: BASKET_VERSION,
    print_id: printId,
    date: printDate,
    classWeights: {
      T1: TASK_CLASSES.T1.weight,
      T2: TASK_CLASSES.T2.weight,
      T3: TASK_CLASSES.T3.weight,
    },
    models,
    carryForwardHistory,
    publishMedianDiagnostic: CARRY_FORWARD_ENABLED,
    price_snapshot_ref: snapshotFile,
    methodology_version: "v0-draft",
    methodology_revision: METHODOLOGY_REVISION,
    weightByModelFamily: WEIGHT_BY_MODEL_FAMILY,
    billedCostWhereReported: BILLED_COST_WHERE_REPORTED,
    cachedTokensCountedOnce: CACHED_TOKENS_COUNTED_ONCE,
    privateKeyHex,
    attestationClient,
    secondaryAttestations,
    spendCeilingUsd: effectiveSpendCeilingUsd,
    runsDirPath: runsDirFor(printId),
    priorAttempts,
    constituentChanges,
    openWeightsById,
    sensitivityVariants: [
      cachePolicyVariant({
        cachedFraction: "0.40",
        cachedPriceRatio: "0.10",
        appliesTo: allModelIds,
        taskClasses: ["T2"],
      }),
      batchDiscountVariant({ discount: "0.50", appliesTo: allModelIds }),
    ],
  });

  console.log(`\nPublished ${result.write.path}`);
  console.log(`Dated SIU ${result.print.dated_siu} (${result.print.status})`);
  console.log(`Cost of production: $${result.print.cost_of_production_usd}`);
  console.log(`Anchor: ${result.anchor.status} (${result.anchor.chain})`);
  logAdditionalAnchors("Dated SIU", result.print);

  // Per-provider daily spend summary, sibling to the run manifest — never part of the signed
  // print body. Written from the same `records`/prices already loaded for this run, so a real
  // top-up's remaining runway can be estimated from a day's real per-provider spend (the pattern
  // the correction notes above this print series now disclose was predictable nine days out).
  const priceByModelId = new Map(
    models.map((m) => [m.model_id, {
        price: m.price,
        tierPrices: m.tierPrices,
        billed: BILLED_COST_WHERE_REPORTED,
        cachedInsideInput: CACHED_TOKENS_COUNTED_ONCE && m.cachedInsideInput === true,
        reasoningInsideOutput: CACHED_TOKENS_COUNTED_ONCE && m.reasoningInsideOutput === true,
      }]),
  );
  const spendByProvider = computeSpendByProvider(records, registry, priceByModelId);
  const spendPath = join(runsDirFor(printId), "spend-by-provider.json");
  await writeFile(
    spendPath,
    `${JSON.stringify({ print_id: printId, date: printDate, spend_usd_by_provider: spendByProvider }, null, 2)}\n`,
    "utf-8",
  );
  console.log(`Per-provider spend summary: ${JSON.stringify(spendByProvider)} (${spendPath})`);

  // The class-cost file (compute/class-costs.ts): each constituent's class costs, pass counts and all-in cost per correct answer, from the same
  // records and the same pricing flags the print was just computed with. Never part of the signed print, and best-effort: a failure here is a
  // logged line, never a failed or blocked print. A file that does not reproduce the print's own basket costs is not written.
  try {
    const classCosts = computeClassCostsFile(
      {
        classWeights: { T1: TASK_CLASSES.T1.weight, T2: TASK_CLASSES.T2.weight, T3: TASK_CLASSES.T3.weight },
        models,
        weightByModelFamily: WEIGHT_BY_MODEL_FAMILY,
        billedCostWhereReported: BILLED_COST_WHERE_REPORTED,
        cachedTokensCountedOnce: CACHED_TOKENS_COUNTED_ONCE,
      },
      result.print,
      printBodyHashHex(result.print),
    );
    const problems = classCostsDisagreements(classCosts, basketCostDpOf(result.print));
    if (problems.length > 0) {
      console.log(`CLASS_COSTS_SKIPPED ${JSON.stringify({ reason: "does not reproduce the print", problems })}`);
    } else {
      console.log(`Class costs: ${await writeClassCostsFile(classCosts)}`);
    }
  } catch (err) {
    console.log(`CLASS_COSTS_SKIPPED ${JSON.stringify({ reason: err instanceof Error ? err.message : String(err) })}`);
  }

  // Tier segmentation — design-doc §4a "grades, not refineries": Frontier SIU and Commodity
  // SIU, computed from the exact same run records as Dated SIU above, at no additional
  // measurement cost. Only ever attempted after Dated SIU itself succeeds — no sub-series
  // without a same-day Dated SIU print. Each is fully independent of the other: a tier that
  // doesn't (yet) have MINIMUM_QUALIFYING_MODELS of its own constituents logs a plain,
  // expected skip — never an incident, never a retry trigger, never blocks the other tier —
  // §4a's own "once the reference set is large enough" gate is exactly that guard, reused.
  // (openWeightsById itself is computed above, before the blend's own publishPrint call, so
  // TierCollapseError can use it too.)
  const tierGroups: {
    series: "commodity" | "frontier";
    seriesModels: typeof models;
    registryIds: string[];
  }[] = [
    {
      series: "commodity",
      seriesModels: models.filter((m) => openWeightsById.get(m.model_id)),
      registryIds: registry.filter((r) => r.open_weights).map((r) => r.id),
    },
    {
      series: "frontier",
      seriesModels: models.filter((m) => !openWeightsById.get(m.model_id)),
      registryIds: registry.filter((r) => !r.open_weights).map((r) => r.id),
    },
  ];
  for (const { series, seriesModels, registryIds } of tierGroups) {
    if (seriesModels.length === 0) continue; // nothing of this tier ran at all today
    const seriesModelIds = seriesModels.map((m) => m.model_id);
    // Diffed against the previous Dated SIU print, scoped to this tier — see
    // computeConstituentChangesForSeries's own doc comment for why not a per-series previous
    // print. This is what makes a tier series' debut print (e.g. Frontier SIU's very first
    // publish) correctly disclose only its genuinely new admissions, exactly like any other.
    const seriesConstituentChanges = computeConstituentChangesForSeries(
      registryIds,
      previousPrint,
      openWeightsById,
      series === "commodity",
    );
    if (seriesConstituentChanges.length > 0) {
      console.log(
        `${series} SIU constituent changes: ${seriesConstituentChanges
          .map((c) => `${c.model_id} (${c.change})`)
          .join(", ")}`,
      );
    }
    try {
      const seriesResult = await publishPrint(printsDir(), {
        version: BASKET_VERSION,
        print_id: `${printId}-${series}`,
        date: printDate,
        classWeights: {
          T1: TASK_CLASSES.T1.weight,
          T2: TASK_CLASSES.T2.weight,
          T3: TASK_CLASSES.T3.weight,
        },
        models: seriesModels,
        price_snapshot_ref: snapshotFile,
        methodology_version: "v0-draft",
        methodology_revision: METHODOLOGY_REVISION,
        weightByModelFamily: WEIGHT_BY_MODEL_FAMILY,
        billedCostWhereReported: BILLED_COST_WHERE_REPORTED,
        cachedTokensCountedOnce: CACHED_TOKENS_COUNTED_ONCE,
        privateKeyHex,
        attestationClient,
        secondaryAttestations,
        series,
        constituentChanges: seriesConstituentChanges,
        sensitivityVariants: [
          cachePolicyVariant({
            cachedFraction: "0.40",
            cachedPriceRatio: "0.10",
            appliesTo: seriesModelIds,
            taskClasses: ["T2"],
          }),
          batchDiscountVariant({ discount: "0.50", appliesTo: seriesModelIds }),
        ],
      });
      console.log(
        `${series} SIU: published ${seriesResult.print.dated_siu} (${seriesResult.print.print_id})`,
      );
      logAdditionalAnchors(`${series} SIU`, seriesResult.print);
    } catch (seriesErr) {
      if (seriesErr instanceof QualifyingSetError) {
        console.log(
          `${series} SIU: ${seriesErr.qualifying} of ${seriesErr.registered} qualifying ` +
            `(minimum ${MINIMUM_QUALIFYING_MODELS}) — not publishing this series yet.`,
        );
      } else {
        console.error(
          `${series} SIU: unexpected failure — ` +
            `${seriesErr instanceof Error ? seriesErr.message : String(seriesErr)}`,
        );
      }
    }
  }
} catch (err) {
  // Structured, greppable summary — the workflow's "Record a failed run" step reads this
  // (ATTEMPT_SUMMARY line) to build the public incident record with real counts and spend,
  // instead of parsing them back out of the prose error message. Only QualifyingSetError
  // carries this data today (the failure mode both real incidents so far were); other refusal
  // types (spend ceiling, anchor failure, schema validation) still fail loudly, just without
  // this line — the workflow's existing "^Error:" fallback still captures their message.
  if (err instanceof QualifyingSetError) {
    console.log(
      `ATTEMPT_SUMMARY ${JSON.stringify({
        qualifying_models: err.qualifying,
        registered_models: err.registered,
        cost_usd: err.costUsd,
        prior_attempts: priorAttempts,
      })}`,
    );
  }
  throw err;
}

import { describe, expect, it } from "vitest";
import type { PriceSnapshot, Print } from "@touchstone/sdk";
import { computeHealthReport, summariseAnchors } from "./health-checks.js";

function fakePrint(overrides: Partial<Print> = {}): Print {
  return {
    version: "SIU-2026a",
    print_id: "2026-08-17",
    date: "2026-08-17",
    status: "provisional",
    basket_costs: [{ model_id: "m1", cost_usd: "0.01" }],
    weights: { source: "equal", values: [{ model_id: "m1", weight: "1" }] },
    dated_siu: "0.01",
    exchange_rate_table: [
      { model_id: "m1", usd_per_siu: "0.01", spread_to_index: "0", siu_per_usd: "100" },
    ],
    sensitivity_block: [{ policy_variant: "baseline", dated_siu: "0.01", delta: "0" }],
    rounding: {
      dated_siu_dp: 4,
      basket_cost_dp: 6,
      usd_per_siu_dp: 4,
      spread_dp: 4,
      siu_per_usd_dp: 1,
      mode: "ROUND_HALF_UP",
      siu_per_usd_mode: "ROUND_DOWN",
    },
    cost_of_production_usd: "3.00",
    price_snapshot_ref: "price-snapshot-openrouter-x.json",
    methodology_version: "v0",
    anchor: { chain: "base-sepolia", status: "anchored", tx_hash: "0xanchor" },
    signature: `0x${"1".repeat(128)}`,
    public_key: `0x${"2".repeat(66)}`,
    ...overrides,
  } as Print;
}

function fakeSnapshot(overrides: Partial<PriceSnapshot> = {}): PriceSnapshot {
  return {
    snapshot_id: "s1",
    timestamp: "2026-08-17T00:00:00.000Z",
    source: "openrouter",
    entries: [{ model_id: "m1", price_in_usd_per_1m: "1", price_out_usd_per_1m: "2" }],
    ...overrides,
  } as PriceSnapshot;
}

describe("computeHealthReport", () => {
  it("reports no issues for a clean, current, anchored, reconciled state", () => {
    // print.status stays "provisional" (fakePrint's default, unchanged) — "final" is derived
    // purely from reconciledPrintIds, docs/methodology.md §7.
    const print = fakePrint();
    const report = computeHealthReport({
      prints: [print],
      latestPriceSnapshot: fakeSnapshot(),
      reconciledPrintIds: new Set(["2026-08-17"]),
    });
    expect(report.latestPrint).toEqual({ print_id: "2026-08-17", date: "2026-08-17" });
    expect(report.gateFailuresInLatestPrint).toHaveLength(0);
    expect(report.subsidisedModels).toHaveLength(0);
    expect(report.unanchoredPrints).toHaveLength(0);
    expect(report.staleProvisionalPrints).toHaveLength(0);
  });

  it("flags a model excluded from the latest print's reference set", () => {
    const print = fakePrint({
      exchange_rate_table: [{ model_id: "m2", excluded_reason: "all instances failed T3" }],
    });
    const report = computeHealthReport({
      prints: [print],
      latestPriceSnapshot: null,
    });
    expect(report.gateFailuresInLatestPrint).toEqual([
      { print_id: "2026-08-17", model_id: "m2", reason: "all instances failed T3" },
    ]);
  });

  it("flags snapshot entries marked subsidised", () => {
    const snapshot = fakeSnapshot({
      entries: [
        {
          model_id: "m1",
          price_in_usd_per_1m: "0.01",
          price_out_usd_per_1m: "0.01",
          subsidised: true,
        },
      ],
    });
    const report = computeHealthReport({
      prints: [],
      latestPriceSnapshot: snapshot,
    });
    expect(report.subsidisedModels).toEqual([
      { model_id: "m1", price_in_usd_per_1m: "0.01", price_out_usd_per_1m: "0.01" },
    ]);
  });

  it("flags a price snapshot older than the latest print", () => {
    const print = fakePrint({ date: "2026-08-20" });
    const snapshot = fakeSnapshot({ timestamp: "2026-08-10T00:00:00.000Z" });
    const report = computeHealthReport({
      prints: [print],
      latestPriceSnapshot: snapshot,
    });
    expect(report.priceSnapshotIsStale).toBe(true);
  });

  it("flags a print with anchor.status other than anchored/already-anchored", () => {
    const print = fakePrint({ anchor: { chain: "base-sepolia", status: "failed" } });
    const report = computeHealthReport({
      prints: [print],
      latestPriceSnapshot: null,
    });
    expect(report.unanchoredPrints).toEqual([
      { print_id: "2026-08-17", date: "2026-08-17", chain: "base-sepolia", chainLabel: "Base Sepolia", anchorStatus: "failed" },
    ]);
  });

  it("flags a print with no anchor at all", () => {
    const report = computeHealthReport({ prints: [fakePrint({ anchor: undefined })], latestPriceSnapshot: null });
    expect(report.unanchoredPrints).toEqual([
      { print_id: "2026-08-17", date: "2026-08-17", chain: "none", chainLabel: "No anchor at all", anchorStatus: "none" },
    ]);
  });

  it("passes through the gas balances it was given", () => {
    const gas = [
      {
        chain: "kite-mainnet",
        chainLabel: "Kite mainnet",
        mainnet: true,
        role: "anchor relayer" as const,
        address: "0xf1c6",
        symbol: "KITE" as const,
        balance: "0",
        minBalance: null,
        low: false,
        note: "",
      },
    ];
    expect(computeHealthReport({ prints: [], latestPriceSnapshot: null, gasBalances: gas }).gasBalances).toEqual(gas);
    expect(computeHealthReport({ prints: [], latestPriceSnapshot: null }).gasBalances).toEqual([]);
  });

  it("counts the reconciled prints and reports the window it used", () => {
    const report = computeHealthReport({
      prints: [fakePrint({ print_id: "a" }), fakePrint({ print_id: "b" })],
      latestPriceSnapshot: null,
      reconciledPrintIds: new Set(["b", "not-a-print"]),
    });
    expect(report.reconciledPrintCount).toBe(1);
    expect(report.reconciliationWindowDays).toBe(7);
  });

  it("never flags a reconciled print as stale, however old, regardless of its own status field", () => {
    const print = fakePrint({ print_id: "2026-08-01", date: "2026-08-01" });
    const report = computeHealthReport({
      prints: [print],
      latestPriceSnapshot: null,
      now: new Date("2026-09-12T00:00:00.000Z"),
      reconciledPrintIds: new Set(["2026-08-01"]),
    });
    expect(report.staleProvisionalPrints).toHaveLength(0);
  });

  it("flags an unreconciled print older than the reconciliation window", () => {
    const print = fakePrint({ status: "provisional", date: "2026-08-01" });
    const report = computeHealthReport({
      prints: [print],
      latestPriceSnapshot: null,
      now: new Date("2026-08-17T00:00:00.000Z"),
      reconciliationWindowDays: 7,
    });
    expect(report.staleProvisionalPrints).toEqual([
      { print_id: "2026-08-17", date: "2026-08-01", daysSincePublished: 16 },
    ]);
  });

  it("does not flag a recently-provisional print within the window", () => {
    const print = fakePrint({ status: "provisional", date: "2026-08-15" });
    const report = computeHealthReport({
      prints: [print],
      latestPriceSnapshot: null,
      now: new Date("2026-08-17T00:00:00.000Z"),
      reconciliationWindowDays: 7,
    });
    expect(report.staleProvisionalPrints).toHaveLength(0);
  });
});

describe("summariseAnchors: every chain a print is anchored on, not only the first", () => {
  type Extra = { chain: string; status: "anchored" | "already-anchored" | "failed" | "skipped" };
  // Published (primary anchor posted) at 01:00 on the print's own date unless given; each additional
  // anchor is posted a minute later.
  const anchored = (print_id: string, extras: Extra[], publishedAt = `${print_id.slice(0, 10)}T01:00:00.000Z`) =>
    fakePrint({
      print_id,
      date: print_id.slice(0, 10),
      anchor: {
        chain: "base-sepolia",
        status: "anchored",
        tx_hash: "0x1",
        posted_at: publishedAt,
        additional_anchors: extras.map((e) => ({ ...e, posted_at: publishedAt.replace("01:00", "01:01") })),
      },
    });

  it("summarises each chain: count, first and latest anchored, nothing missing when all are there", () => {
    const prints = [
      anchored("2026-11-30", [{ chain: "arc-testnet", status: "anchored" }]),
      anchored("2026-12-01", [
        { chain: "arc-testnet", status: "anchored" },
        { chain: "base-mainnet", status: "anchored" },
      ]),
      anchored("2026-12-02", [
        { chain: "arc-testnet", status: "already-anchored" },
        { chain: "base-mainnet", status: "anchored" },
      ]),
    ];
    const { unanchoredPrints, anchorChains } = summariseAnchors(prints);
    expect(unanchoredPrints).toEqual([]);
    expect(anchorChains).toEqual([
      { chain: "base-sepolia", chainLabel: "Base Sepolia", anchoredCount: 3, firstAnchored: "2026-11-30", latestAnchored: "2026-12-02", missingCount: 0 },
      { chain: "arc-testnet", chainLabel: "Arc Testnet", anchoredCount: 3, firstAnchored: "2026-11-30", latestAnchored: "2026-12-02", missingCount: 0 },
      { chain: "base-mainnet", chainLabel: "Base mainnet", anchoredCount: 2, firstAnchored: "2026-12-01", latestAnchored: "2026-12-02", missingCount: 0 },
    ]);
  });

  it("does not count prints from before a chain started as missing on it", () => {
    const prints = [anchored("2026-11-30", []), anchored("2026-12-01", [{ chain: "base-mainnet", status: "anchored" }])];
    expect(summariseAnchors(prints).unanchoredPrints).toEqual([]);
  });

  it("dates a chain's start by when its anchors were posted, so a re-issued old print does not backdate it", () => {
    // 2026-09-27b sorts before 2026-09-28 but was published in November, after Arc Testnet started.
    const prints = [
      anchored("2026-09-27b", [{ chain: "arc-testnet", status: "anchored" }], "2026-11-22T11:00:00.000Z"),
      anchored("2026-09-28", []),
      anchored("2026-10-15", [{ chain: "arc-testnet", status: "anchored" }]),
    ];
    const { unanchoredPrints, anchorChains } = summariseAnchors(prints);
    expect(unanchoredPrints).toEqual([]);
    expect(anchorChains.find((c) => c.chain === "arc-testnet")).toMatchObject({
      anchoredCount: 2,
      missingCount: 0,
      firstAnchored: "2026-10-15",
      latestAnchored: "2026-09-27b",
    });
  });

  it("flags a chain absent from a print after it started, and a recorded attempt that did not anchor", () => {
    const prints = [
      anchored("2026-12-01", [{ chain: "base-mainnet", status: "anchored" }, { chain: "arc-mainnet", status: "skipped" }]),
      anchored("2026-12-02", [{ chain: "arc-mainnet", status: "anchored" }]),
    ];
    const { unanchoredPrints, anchorChains } = summariseAnchors(prints);
    expect(unanchoredPrints.map((u) => [u.print_id, u.chain, u.anchorStatus])).toEqual([
      ["2026-12-01", "arc-mainnet", "skipped"],
      ["2026-12-02", "base-mainnet", "none"],
    ]);
    expect(anchorChains.map((c) => [c.chain, c.anchoredCount, c.missingCount])).toEqual([
      ["base-sepolia", 2, 0],
      ["base-mainnet", 1, 1],
      ["arc-mainnet", 1, 1],
    ]);
  });
});

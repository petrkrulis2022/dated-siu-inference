import { describe, expect, it } from "vitest";
import type { Print, RunRecord } from "@touchstone/sdk";
import type { ModelPrice } from "./class-cost.js";
import {
  basketCostFromClassCosts,
  classCostsDisagreements,
  computeClassCostsFile,
  TASK_CLASS_NAMES,
} from "./class-costs.js";
import type { ModelInput } from "./index.js";

const PRICE: ModelPrice = { price_in_usd_per_1m: "1.00", price_out_usd_per_1m: "2.00" };
const WEIGHTS = { T1: "0.50", T2: "0.30", T3: "0.20" };

// 1000 input @ $1/1M + 1000 output @ $2/1M = $0.003 an attempt, unless billed_usd says otherwise.
function rec(
  modelId: string,
  cls: "T1" | "T2" | "T3",
  instance: string,
  attempt: number,
  passed: boolean,
  latency = 100,
  billed?: string,
): RunRecord {
  return {
    run_id: `${modelId}-${instance}-${attempt}`,
    model_id: modelId,
    task_class: cls,
    instance_id: instance,
    seed: 1,
    attempt,
    usage: { input: 1000, output: 1000, cached_input: 0, reasoning: 0 },
    latency_ms: latency,
    gate_passed: passed,
    raw_response_ref: "r.json",
    deviations: [],
    ...(billed !== undefined ? { billed_usd: billed } : {}),
  } as RunRecord;
}

const passingAll = (id: string): RunRecord[] => [
  rec(id, "T1", "T1-01", 1, true),
  rec(id, "T2", "T2-01", 1, true),
  rec(id, "T3", "T3-01", 1, true),
];

function model(id: string, records: RunRecord[]): ModelInput {
  return { model_id: id, price: PRICE, records };
}

function printOf(
  rows: Print["basket_costs"][number][],
): Pick<
  Print,
  "print_id" | "date" | "basket_costs" | "methodology_revision" | "price_snapshot_ref"
> {
  // The schema types basket_costs as non-empty; an empty list here only exercises rows that are not in the print.
  return {
    print_id: "2026-12-01",
    date: "2026-12-01",
    basket_costs: rows as Print["basket_costs"],
    methodology_revision: "rules-2026-11-21",
    price_snapshot_ref: "snap.json",
  };
}

describe("computeClassCostsFile", () => {
  it("keeps the print's class cost (attempts to first pass) apart from the all-in cost (failures included)", () => {
    // T3: instance 1 fails twice then passes; instance 2 fails all three attempts.
    const records = [
      rec("m", "T1", "T1-01", 1, true),
      rec("m", "T2", "T2-01", 1, true),
      rec("m", "T3", "T3-01", 1, false, 10),
      rec("m", "T3", "T3-01", 2, false, 20),
      rec("m", "T3", "T3-01", 3, true, 30),
      rec("m", "T3", "T3-02", 1, false, 40),
      rec("m", "T3", "T3-02", 2, false, 50),
      rec("m", "T3", "T3-02", 3, false, 60),
    ];
    const file = computeClassCostsFile(
      { classWeights: WEIGHTS, models: [model("m", records)] },
      printOf([{ model_id: "m", cost_usd: "0.0042" }]),
      "0xab",
    );
    const t3 = file.models[0]!.classes.T3;
    expect(t3).toEqual({
      instances: 2,
      passing_instances: 1,
      attempts: 6,
      class_cost_usd: "0.009", // three attempts to the first pass of T3-01
      spend_usd: "0.018", // all six attempts
      all_in_cost_per_pass_usd: "0.018", // 0.018 / 1 pass
      median_latency_ms: "35",
    });
    expect(file.models[0]!.print).toEqual({ status: "measured", cost_usd: "0.0042" });
  });

  it("gives no class cost and no all-in cost when no instance passed, and says why", () => {
    const records = [rec("m", "T1", "T1-01", 1, false), rec("m", "T1", "T1-02", 1, false)];
    const t1 = computeClassCostsFile(
      { classWeights: WEIGHTS, models: [model("m", records)] },
      printOf([]),
      "0xab",
    ).models[0]!.classes.T1;
    expect(t1.class_cost_usd).toBeUndefined();
    expect(t1.all_in_cost_per_pass_usd).toBeUndefined();
    expect(t1.undefined_reason).toBe("all 2 instance(s) failed the quality gate");
    expect(t1.spend_usd).toBe("0.006");
  });

  it("prices a call at its billed figure when the print did (rules-2026-11-20), and at list price when it did not", () => {
    const records = [
      rec("m", "T1", "T1-01", 1, true, 100, "0.5"),
      rec("m", "T2", "T2-01", 1, true),
      rec("m", "T3", "T3-01", 1, true),
    ];
    const billed = computeClassCostsFile(
      { classWeights: WEIGHTS, models: [model("m", records)], billedCostWhereReported: true },
      printOf([]),
      "0x",
    );
    const listed = computeClassCostsFile(
      { classWeights: WEIGHTS, models: [model("m", records)] },
      printOf([]),
      "0x",
    );
    expect(billed.models[0]!.classes.T1.class_cost_usd).toBe("0.5");
    expect(listed.models[0]!.classes.T1.class_cost_usd).toBe("0.003");
  });

  it("keeps a row, with the print's own reason, for a constituent the print excluded or carried forward, never dropping it", () => {
    const file = computeClassCostsFile(
      {
        classWeights: WEIGHTS,
        models: [model("ok", passingAll("ok")), model("gone", []), model("carried", [])],
      },
      printOf([
        { model_id: "ok", cost_usd: "0.003" },
        {
          model_id: "gone",
          excluded_reason: "undefined class: T1 (no run records for this class)",
        },
        { model_id: "carried", cost_usd: "0.02", carried_forward_from: "2026-11-30" },
      ]),
      "0xab",
    );
    expect(file.models.map((m) => [m.model_id, m.print.status])).toEqual([
      ["ok", "measured"],
      ["gone", "excluded"],
      ["carried", "carried-forward"],
    ]);
    expect(file.models[1]!.print.excluded_reason).toMatch(/no run records/);
    expect(file.models[1]!.classes.T2).toMatchObject({
      instances: 0,
      attempts: 0,
      spend_usd: "0",
      undefined_reason: "no run records for this class",
    });
    expect(file.models[2]!.print.carried_forward_from).toBe("2026-11-30");
  });

  it("names the classes and states that the file is derived and unsigned", () => {
    const file = computeClassCostsFile({ classWeights: WEIGHTS, models: [] }, printOf([]), "0xab");
    expect(file.task_classes).toEqual(TASK_CLASS_NAMES);
    expect(file.notes.join(" ")).toMatch(/Not part of the signed print/);
    expect(file.notes.join(" ")).toMatch(/not on any caller's own task/);
    expect(file.print_body_hash).toBe("0xab");
  });
});

describe("classCostsDisagreements", () => {
  const file = computeClassCostsFile(
    { classWeights: WEIGHTS, models: [model("m", passingAll("m"))] },
    printOf([{ model_id: "m", cost_usd: "0.003000" }]),
    "0x",
  );

  it("reproduces the basket cost as the weighted sum of the class costs", () => {
    expect(basketCostFromClassCosts(file, file.models[0]!)?.toString()).toBe("0.003");
    expect(classCostsDisagreements(file, 6)).toEqual([]);
  });

  it("reports a print whose basket cost the class costs do not reproduce", () => {
    const wrong = {
      ...file,
      models: [
        { ...file.models[0]!, print: { status: "measured" as const, cost_usd: "0.003001" } },
      ],
    };
    expect(classCostsDisagreements(wrong, 6)).toEqual([
      "m: class costs give 0.003000, the print published 0.003001",
    ]);
  });

  it("reports a measured constituent with a class cost missing", () => {
    const partial = computeClassCostsFile(
      { classWeights: WEIGHTS, models: [model("m", [rec("m", "T1", "T1-01", 1, true)])] },
      printOf([{ model_id: "m", cost_usd: "0.003000" }]),
      "0x",
    );
    expect(classCostsDisagreements(partial, 6)[0]).toMatch(/class cost is missing/);
  });
});

import { describe, expect, it } from "vitest";
import type { ClassCostsEntry, ClassCostsFile, ClassCostsModel } from "@touchstone/print";
import { defaultDataSource } from "../print-data-source.js";
import { toolArgumentsAreValid } from "./schemas.js";
import {
  costPerCorrectAnswerTool,
  loadCostPerCorrectAnswerData,
  windowPrintIds,
  type ClassCostsForDay,
} from "./cost-per-correct-answer.js";

const empty: ClassCostsEntry = {
  instances: 0,
  passing_instances: 0,
  attempts: 0,
  spend_usd: "0",
  undefined_reason: "no run records for this class",
};

function entry(
  passing: number,
  attempts: number,
  classCost: string,
  spend: string,
  latency: string,
): ClassCostsEntry {
  return {
    instances: 5,
    passing_instances: passing,
    attempts,
    ...(passing > 0
      ? { class_cost_usd: classCost, all_in_cost_per_pass_usd: "unused-by-the-tool" }
      : {}),
    spend_usd: spend,
    median_latency_ms: latency,
  };
}

function model(
  id: string,
  t3: ClassCostsEntry,
  status: ClassCostsModel["print"] = { status: "measured", cost_usd: "0.01" },
): ClassCostsModel {
  return { model_id: id, print: status, classes: { T1: empty, T2: empty, T3: t3 } };
}

function day(date: string, models: ClassCostsModel[]): ClassCostsForDay {
  const file = {
    version: 1,
    print_id: date,
    date,
    print_body_hash: `0x${date.replaceAll("-", "")}`,
    price_snapshot_ref: "snap.json",
    class_weights: { T1: "0.50", T2: "0.30", T3: "0.20" },
    task_classes: { T1: "structured extraction", T2: "long-context lookup", T3: "code" },
    notes: [],
    models,
  } as ClassCostsFile;
  return { date, file };
}

const RATE = { print_id: "2026-11-30", usd_per_siu: "0.01" };

describe("costPerCorrectAnswerTool", () => {
  const days = [
    // cheap: per-day class cost 0.001 and 0.003 with 5 and 1 passes; spend 0.005 + 0.009 over 6 passes
    day("2026-11-30", [
      model("cheap", entry(5, 5, "0.001", "0.005", "100")),
      model("dear", entry(5, 5, "0.002", "0.01", "300")),
    ]),
    day("2026-11-29", [
      model("cheap", entry(1, 7, "0.003", "0.009", "200")),
      model("dear", entry(5, 5, "0.002", "0.01", "500")),
    ]),
  ];

  it("pools passes and spend over the window: class cost weighted by passes, all-in = all spend / all passes", () => {
    const out = costPerCorrectAnswerTool({ task_class: "T3", window_days: 7 }, days, [], RATE);
    const cheap = out.rows.find((r) => r.model_id === "cheap")!;
    expect(cheap).toMatchObject({
      days_measured: 2,
      instances: 10,
      passing_instances: 6,
      pass_rate: "6/10",
      attempts: 12,
      class_cost_usd: "0.00133333", // (0.001×5 + 0.003×1) / 6
      all_in_cost_per_pass_usd: "0.00233333", // (0.005 + 0.009) / 6
      all_in_cost_per_pass_siu: "0.233333", // ÷ 0.01 USD per SIU
      median_latency_ms: "150",
    });
  });

  it("ranks by all-in cost per correct answer, not by the print's class cost", () => {
    // dear: all-in 0.02/10 = 0.002 < cheap's 0.00233; its class cost 0.002 is above cheap's 0.00133.
    const out = costPerCorrectAnswerTool({ task_class: "T3" }, days, [], RATE);
    expect(out.rows.map((r) => r.model_id)).toEqual(["dear", "cheap"]);
    expect(out.window_days).toBe(7);
    expect(out.task_class_name).toBe("code");
  });

  it("keeps a model that did not run in the window, last, with the print's reason, and a model with no pass, with a note", () => {
    const out = costPerCorrectAnswerTool(
      { task_class: "T3" },
      [
        day("2026-11-30", [
          model("cheap", entry(5, 5, "0.001", "0.005", "100")),
          model("down", empty, {
            status: "excluded",
            excluded_reason: "undefined class: T1 (no run records for this class)",
          }),
          model("bad", entry(0, 5, "", "0.004", "90")),
        ]),
      ],
      ["2026-11-29"],
      RATE,
    );
    expect(out.rows.map((r) => r.model_id)).toEqual(["cheap", "bad", "down"]);
    expect(out.rows[1]).toMatchObject({
      pass_rate: "0/5",
      note: "No instance passed in the window.",
    });
    expect(out.rows[1]!.all_in_cost_per_pass_usd).toBeUndefined();
    expect(out.rows[2]!.note).toMatch(
      /Did not run this class in the window \(latest print: excluded: undefined class/,
    );
    expect(out.days_without_data).toEqual(["2026-11-29"]);
  });

  it("filters to the models asked for, and refuses one the window holds no data for", () => {
    expect(
      costPerCorrectAnswerTool({ task_class: "T3", models: ["cheap"] }, days, [], RATE).rows.map(
        (r) => r.model_id,
      ),
    ).toEqual(["cheap"]);
    expect(() =>
      costPerCorrectAnswerTool({ task_class: "T3", models: ["ghost"] }, days, [], RATE),
    ).toThrow(/No data for model\(s\) ghost.*Nothing was charged/);
  });

  it("refuses an unknown task class or window", () => {
    expect(() => costPerCorrectAnswerTool({ task_class: "T9" }, days, [], RATE)).toThrow(
      /Unknown task_class/,
    );
    expect(() =>
      costPerCorrectAnswerTool({ task_class: "T1", window_days: 3 }, days, [], RATE),
    ).toThrow(/window_days/);
  });

  it("names every print it pooled, with its signed body hash and the files to verify against", () => {
    const out = costPerCorrectAnswerTool({ task_class: "T3" }, days, [], RATE);
    expect(out.prints[0]).toEqual({
      print_id: "2026-11-30",
      date: "2026-11-30",
      print_body_hash: "0x20261130",
      print_file: "data/prints/2026-11-30.json",
      class_costs_file: "data/runs/2026-11-30/class-costs.json",
    });
    expect(out.caveats.join(" ")).toMatch(/not on your task/);
    expect(out.caveats.join(" ")).toMatch(/5 instances per class per day/);
  });
});

describe("windowPrintIds", () => {
  it("takes the most recent printed dates up to the latest, newest first, ignoring series prints and later dates", () => {
    const ids = [
      "2026-11-27",
      "2026-11-28",
      "2026-11-28-frontier",
      "2026-11-29",
      "2026-11-30",
      "2026-11-30-commodity",
      "2026-12-01",
    ];
    expect(windowPrintIds(ids, "2026-11-30", 2)).toEqual([
      { date: "2026-11-30", ids: ["2026-11-30"] },
      { date: "2026-11-29", ids: ["2026-11-29"] },
    ]);
  });

  it("tries a date's latest revision first (a same-day redo or a correction), then the plain id", () => {
    expect(
      windowPrintIds(["2026-11-18", "2026-11-18b", "2026-11-18b-frontier"], "2026-11-18", 7),
    ).toEqual([{ date: "2026-11-18", ids: ["2026-11-18b", "2026-11-18"] }]);
  });
});

describe("toolArgumentsAreValid for cost_per_correct_answer", () => {
  it.each([
    [{ task_class: "T1" }, true],
    [{ task_class: "T3", window_days: 1 }, true],
    [{ task_class: "T2", window_days: 7, models: ["a", "b"] }, true],
    [{}, false],
    [{ task_class: "T4" }, false],
    [{ task_class: "T1", window_days: 3 }, false],
    [{ task_class: "T1", window_days: "7" }, false],
    [{ task_class: "T1", models: "a" }, false],
  ])("%j -> %s", (args, valid) => {
    expect(toolArgumentsAreValid("cost_per_correct_answer", args)).toBe(valid);
  });
});

describe("against the committed class-cost files (2026-11-23..2026-11-30)", () => {
  it("pools the 7 most recent printed days and ranks every constituent for T3", async () => {
    const dataSource = defaultDataSource();
    const input = { task_class: "T3", window_days: 7 };
    const { days, daysWithoutData, rate } = await loadCostPerCorrectAnswerData(input, dataSource);
    const { print } = await dataSource.loadLatestPrint();
    expect(rate).toEqual({ print_id: print.print_id, usd_per_siu: print.dated_siu });
    expect(days.length + daysWithoutData.length).toBe(7);
    const out = costPerCorrectAnswerTool(input, days, daysWithoutData, rate);
    expect(out.rows.length).toBeGreaterThanOrEqual(10);
    const ranked = out.rows.filter((r) => r.all_in_cost_per_pass_usd !== undefined);
    for (let i = 1; i < ranked.length; i++) {
      expect(
        Number(ranked[i]!.all_in_cost_per_pass_usd) >=
          Number(ranked[i - 1]!.all_in_cost_per_pass_usd),
      ).toBe(true);
    }
  });
});

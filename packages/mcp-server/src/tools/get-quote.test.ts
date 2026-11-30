import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Print } from "@touchstone/sdk";
import { CLASS_COSTS_FILE_VERSION, printBodyHashHex, type ClassCostsFile } from "@touchstone/print";
import { getQuoteTool } from "./get-quote.js";

function fixturePrint(overrides: Partial<Print> = {}): Print {
  return {
    version: "SIU-2026a",
    print_id: "2026-08-14",
    date: "2026-08-14",
    status: "provisional",
    basket_costs: [{ model_id: "A", cost_usd: "0.001" }],
    weights: { source: "equal", values: [{ model_id: "A", weight: "1" }] },
    dated_siu: "0.0019",
    exchange_rate_table: [
      { model_id: "A", usd_per_siu: "0.10", spread_to_index: "0", siu_per_usd: "10" },
    ],
    sensitivity_block: [{ policy_variant: "none", dated_siu: "0.0019", delta: "0" }],
    rounding: {
      dated_siu_dp: 4,
      basket_cost_dp: 6,
      usd_per_siu_dp: 4,
      spread_dp: 4,
      siu_per_usd_dp: 1,
      mode: "ROUND_HALF_UP",
      siu_per_usd_mode: "ROUND_DOWN",
    },
    cost_of_production_usd: "0.06",
    price_snapshot_ref: "snap-1.json",
    methodology_version: "v0-draft",
    signature: `0x${"ab".repeat(64)}`,
    public_key: `0x${"cd".repeat(33)}`,
    ...overrides,
  } as Print;
}

const entry = (class_cost_usd?: string, undefined_reason?: string) => ({
  instances: 5,
  passing_instances: class_cost_usd ? 5 : 0,
  attempts: 5,
  ...(class_cost_usd ? { class_cost_usd, all_in_cost_per_pass_usd: class_cost_usd } : {}),
  ...(undefined_reason ? { undefined_reason } : {}),
  spend_usd: "0.01",
  median_latency_ms: "100",
});

function fixtureClassCosts(print: Print, over: Partial<ClassCostsFile> = {}): ClassCostsFile {
  return {
    version: CLASS_COSTS_FILE_VERSION,
    print_id: print.print_id,
    date: print.date,
    print_body_hash: printBodyHashHex(print),
    price_snapshot_ref: print.price_snapshot_ref,
    class_weights: { T1: "0.50", T2: "0.30", T3: "0.20" },
    task_classes: { T1: "structured extraction", T2: "long-context lookup", T3: "code" },
    notes: [],
    models: [
      {
        model_id: "A",
        print: { status: "measured", cost_usd: "0.001" },
        classes: {
          T1: entry("0.002"),
          T2: entry(undefined, "all 5 instance(s) failed the quality gate"),
          T3: entry("0.0005"),
        },
      },
    ],
    ...over,
  } as ClassCostsFile;
}

describe("getQuoteTool reads the print's own class cost", () => {
  it("states the class-cost file's figure as usd_per_call, and divides it by usd_per_siu for siu_per_call", () => {
    const print = fixturePrint();
    const result = getQuoteTool({ task_class: "T1", model: "A" }, print, fixtureClassCosts(print));
    expect(result.usd_per_call).toBe("0.002");
    expect(result.siu_per_call).toBe("0.02"); // 0.002 / 0.10
    expect(result.usd_per_siu).toBe("0.10");
    expect(result.index_version).toBe("SIU-2026a");
    expect(result.print_id).toBe("2026-08-14");
    expect(result.print_hash).toBe(printBodyHashHex(print));
  });

  it("answers for the class asked, not another", () => {
    const print = fixturePrint();
    expect(
      getQuoteTool({ task_class: "T3", model: "A" }, print, fixtureClassCosts(print)).usd_per_call,
    ).toBe("0.0005");
  });

  it("says plainly that a print without a class-cost file has no quote, and computes nothing else", () => {
    expect(() => getQuoteTool({ task_class: "T1", model: "A" }, fixturePrint(), undefined)).toThrow(
      /has no class-cost file .*predates that file/,
    );
  });

  it("refuses a class-cost file that belongs to another print", () => {
    const print = fixturePrint();
    const other = fixtureClassCosts(print, { print_body_hash: `0x${"00".repeat(32)}` });
    expect(() => getQuoteTool({ task_class: "T1", model: "A" }, print, other)).toThrow(
      /does not belong to that print/,
    );
    const otherDay = fixtureClassCosts(print, { print_id: "2026-08-13" });
    expect(() => getQuoteTool({ task_class: "T1", model: "A" }, print, otherDay)).toThrow(
      /does not belong to that print/,
    );
  });

  it("gives the print's own reason when the class has no cost", () => {
    const print = fixturePrint();
    expect(() =>
      getQuoteTool({ task_class: "T2", model: "A" }, print, fixtureClassCosts(print)),
    ).toThrow(/No class cost for "A" on T2 .*failed the quality gate/);
  });

  it("rejects an unknown task_class", () => {
    const print = fixturePrint();
    expect(() =>
      getQuoteTool({ task_class: "T9", model: "A" }, print, fixtureClassCosts(print)),
    ).toThrow(/Unknown task_class/);
  });

  it("throws honestly when the model has no published exchange rate", () => {
    const print = fixturePrint();
    expect(() =>
      getQuoteTool({ task_class: "T1", model: "Z" }, print, fixtureClassCosts(print)),
    ).toThrow(/no published exchange rate/);
  });
});

describe("the 2026-11-30 print, read from the repository: get_quote now equals the print", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const print = JSON.parse(
    readFileSync(resolve(root, "data/prints/2026-11-30.json"), "utf-8"),
  ) as Print;
  const classCosts = JSON.parse(
    readFileSync(resolve(root, "data/runs/2026-11-30/class-costs.json"), "utf-8"),
  ) as ClassCostsFile;

  it("quotes grok-4.6 on T3 at the print's own class cost (0.0030684), not the list-price 0.0047964 it gave before", () => {
    const result = getQuoteTool({ task_class: "T3", model: "grok-4.6" }, print, classCosts);
    expect(result.usd_per_call).toBe("0.0030684");
    expect(result.print_hash).toBe(classCosts.print_body_hash);
  });

  it("matches the class-cost file for every model and class that has a cost", () => {
    let checked = 0;
    for (const m of classCosts.models) {
      for (const tc of ["T1", "T2", "T3"] as const) {
        const cost = m.classes[tc]?.class_cost_usd;
        const rate = print.exchange_rate_table.find((r) => r.model_id === m.model_id)?.usd_per_siu;
        if (cost === undefined || rate === undefined) continue;
        expect(
          getQuoteTool({ task_class: tc, model: m.model_id }, print, classCosts).usd_per_call,
        ).toBe(cost);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(25);
  });
});

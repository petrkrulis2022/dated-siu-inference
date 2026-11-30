import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Print } from "@touchstone/sdk";
import { TASK_CLASSES } from "@touchstone/basket";
import {
  basketCostFromClassCosts,
  classCostsDisagreements,
  type ClassCostsFile,
} from "../compute/class-costs.js";
import { printBodyHashHex } from "../sign/canonicalise.js";
import {
  basketCostDpOf,
  classCostsFromPublishedPrint,
  classCostsPathFor,
  writeClassCostsFile,
} from "./class-costs-file.js";
import { loadPrint, printsDir } from "./load-inputs.js";

// Real, published prints: 2026-11-25 measured all ten families; 2026-11-30 published without gemini-3.1-pro-preview (Google prepaid credit
// depleted from 2026-11-26), so it must carry Gemini as an excluded row with the print's own reason.
describe("the class-cost file of a real print reproduces its basket costs", () => {
  for (const id of ["2026-11-25", "2026-11-30"]) {
    it(`reproduces every measured basket cost of ${id} from its class costs and the basket's class weights`, async () => {
      const print = await loadPrint(join(printsDir(), `${id}.json`));
      const file = await classCostsFromPublishedPrint(print);
      expect(file.print_body_hash).toBe(printBodyHashHex(print));
      expect(file.class_weights).toEqual({
        T1: TASK_CLASSES.T1.weight,
        T2: TASK_CLASSES.T2.weight,
        T3: TASK_CLASSES.T3.weight,
      });
      expect(classCostsDisagreements(file, basketCostDpOf(print))).toEqual([]);

      const measured = print.basket_costs.filter(
        (row) => row.cost_usd !== undefined && row.carried_forward_from === undefined,
      );
      expect(measured.length).toBeGreaterThanOrEqual(9);
      for (const row of measured) {
        const fileRow = file.models.find((m) => m.model_id === row.model_id)!;
        expect(basketCostFromClassCosts(file, fileRow)!.toFixed(basketCostDpOf(print))).toBe(
          row.cost_usd,
        );
        for (const cls of ["T1", "T2", "T3"] as const) {
          const entry = fileRow.classes[cls];
          expect(entry.instances).toBe(TASK_CLASSES[cls].instancesPerPrint);
          expect(entry.passing_instances).toBeGreaterThan(0);
          expect(entry.attempts).toBeGreaterThanOrEqual(entry.instances);
          // All-in never costs less than the print's class cost: it only adds failed work.
          expect(Number(entry.all_in_cost_per_pass_usd) >= Number(entry.class_cost_usd)).toBe(true);
        }
      }
      expect(file.models.map((m) => m.model_id).sort()).toEqual(
        print.basket_costs.map((row) => row.model_id).sort(),
      );
    });
  }

  it("keeps the excluded Gemini row on 2026-11-30 with the print's own reason", async () => {
    const print = await loadPrint(join(printsDir(), "2026-11-30.json"));
    const file = await classCostsFromPublishedPrint(print);
    const gemini = file.models.find((m) => m.model_id === "gemini-3.1-pro-preview")!;
    expect(gemini.print.status).toBe("excluded");
    expect(gemini.print.excluded_reason).toBe(
      print.basket_costs.find((r) => r.model_id === "gemini-3.1-pro-preview")!.excluded_reason,
    );
    expect(gemini.classes.T1).toMatchObject({ instances: 0, attempts: 0 });
  });

  it("refuses a series print: class-cost files are kept for the blended print only", async () => {
    const print = await loadPrint(join(printsDir(), "2026-11-30-frontier.json"));
    await expect(classCostsFromPublishedPrint(print)).rejects.toThrow(/blended print only/);
  });
});

describe("the committed class-cost files", () => {
  const BACKFILLED = [
    "2026-11-23",
    "2026-11-24",
    "2026-11-25",
    "2026-11-26",
    "2026-11-27",
    "2026-11-28",
    "2026-11-29",
    "2026-11-30",
  ];

  for (const id of BACKFILLED) {
    it(`${id}'s file is the one its print rebuilds to`, async () => {
      const committed = JSON.parse(
        await readFile(classCostsPathFor(id), "utf-8"),
      ) as ClassCostsFile;
      const print: Print = await loadPrint(join(printsDir(), `${id}.json`));
      expect(committed).toEqual(await classCostsFromPublishedPrint(print));
    });
  }

  it("is never overwritten", async () => {
    const id = "2026-11-30";
    await access(classCostsPathFor(id)); // the file must exist, so the write below can only be refused, never create one
    const committed = JSON.parse(await readFile(classCostsPathFor(id), "utf-8")) as ClassCostsFile;
    await expect(writeClassCostsFile(committed)).rejects.toThrow(/already exists/);
  });
});

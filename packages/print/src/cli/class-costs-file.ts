import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Print } from "@touchstone/sdk";
import {
  CLASS_COSTS_FILE,
  classCostsDisagreements,
  computeClassCostsFile,
  type ClassCostsFile,
} from "../compute/class-costs.js";
import { DEFAULT_ROUNDING, type RoundingRules } from "../rounding.js";
import { printBodyHashHex } from "../sign/canonicalise.js";
import { runsDirFor } from "./load-inputs.js";
import { buildVerifyInput } from "./verify-support.js";

/** Where a print's class-cost file lives: next to its run records, like spend-by-provider.json. */
export function classCostsPathFor(printId: string): string {
  return join(runsDirFor(printId), CLASS_COSTS_FILE);
}

/** The basket-cost precision a print was published at (its own `rounding`, or today's default for a print that predates the field). */
export function basketCostDpOf(print: Pick<Print, "rounding">): number {
  return (
    (print.rounding as RoundingRules | undefined)?.basket_cost_dp ?? DEFAULT_ROUNDING.basket_cost_dp
  );
}

/** Writes a class-cost file next to its print's run records. Never overwrites: a file already there is an error, as for a print. */
export async function writeClassCostsFile(file: ClassCostsFile): Promise<string> {
  const path = classCostsPathFor(file.print_id);
  try {
    await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf-8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`${path} already exists: a class-cost file is never overwritten.`, {
        cause: err,
      });
    }
    throw err;
  }
  return path;
}

/**
 * The class-cost file of an already-published blended print, rebuilt from its own public run records, price snapshot and methodology revision
 * (buildVerifyInput, the same reconstruction verify uses), and checked against the print before it is returned: a file that does not reproduce
 * every measured basket cost the print published is refused.
 */
export async function classCostsFromPublishedPrint(print: Print): Promise<ClassCostsFile> {
  if (print.series !== undefined)
    throw new Error(
      `${print.print_id} is a ${print.series} series print: class-cost files are kept for the blended print only.`,
    );
  const built = await buildVerifyInput(print);
  if (built.input === undefined)
    throw new Error(
      `Could not rebuild ${print.print_id}'s input: ${built.loadErrorMessage ?? "unknown error"}`,
    );
  const file = computeClassCostsFile(built.input, print, printBodyHashHex(print));
  const problems = classCostsDisagreements(file, basketCostDpOf(print));
  if (problems.length > 0)
    throw new Error(`The class costs do not reproduce ${print.print_id}: ${problems.join("; ")}`);
  return file;
}

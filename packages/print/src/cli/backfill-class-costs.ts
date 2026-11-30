/**
 * Writes the class-cost file (compute/class-costs.ts) for blended prints published before the daily run wrote it, so a window of past days exists
 * from the first day the file is read:
 *
 *   pnpm --filter @touchstone/print run backfill-class-costs -- <print_id>...
 *
 * Each file is rebuilt from the print's own public run records, price snapshot and methodology revision, checked to reproduce every basket cost
 * the print measured, and written to data/runs/<print_id>/class-costs.json. A file already there is never overwritten; one print that fails stops
 * nothing else, and the run exits non-zero if any did.
 */
import { join } from "node:path";
import { classCostsFromPublishedPrint, writeClassCostsFile } from "./class-costs-file.js";
import { loadPrint, printsDir } from "./load-inputs.js";

const ids = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (ids.length === 0) {
  console.error("Name at least one blended print_id, e.g. 2026-11-30.");
  process.exit(2);
}

let failed = 0;
for (const id of ids) {
  try {
    const print = await loadPrint(join(printsDir(), `${id}.json`));
    const file = await classCostsFromPublishedPrint(print);
    const path = await writeClassCostsFile(file);
    console.log(`${id}: wrote ${path} (${file.models.length} models)`);
  } catch (err) {
    failed++;
    console.error(`${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
process.exit(failed > 0 ? 1 : 0);

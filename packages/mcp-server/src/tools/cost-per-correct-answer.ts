import {
  D,
  TASK_CLASS_NAMES,
  type ClassCostsFile,
  type DecimalValue,
  type TaskClass,
} from "@touchstone/print";
import type { PrintDataSource } from "../print-data-source.js";
import { TASK_CLASSES } from "./get-quote.js";

/**
 * cost_per_correct_answer(task_class, window_days?, models?): which model gives correct answers cheapest for one kind of task.
 *
 * Read from the class-cost files the print pipeline writes beside each print's run records (data/runs/<print_id>/class-costs.json,
 * @touchstone/print's compute/class-costs.ts): per constituent and task class, the print's own class cost, the instances that passed, and
 * everything spent including failures, priced exactly as the signed print priced them. This tool only pools those files over a window of printed
 * days and ranks the models; it computes no cost of its own.
 */

export interface CostPerCorrectAnswerInput {
  task_class: string;
  window_days?: number;
  models?: string[];
}

export const WINDOW_DAYS_ALLOWED = [1, 7] as const;
export const DEFAULT_WINDOW_DAYS = 7;

/** What every answer, and the tool's description, says about what the numbers are and are not. */
export const COST_PER_CORRECT_ANSWER_CAVEATS = [
  "Results are on Touchstone Assay's own generated benchmark tasks of this class (basket SIU-2026a), not on your task.",
  "Each model runs 5 instances per class per day, so one day is noisy; the default window is 7 printed days.",
  "class_cost is the print's own figure: attempts up to the first pass, averaged over passing instances. all_in_cost_per_pass divides everything spent, failed instances and attempts included, by the number of passes.",
  "Rows are ranked by all_in_cost_per_pass_usd; no pass-rate threshold is applied, so read pass_rate yourself.",
  "Figures are rounded half-up to 6 significant digits; the unrounded values, and the signed prints they reproduce, are in the files named in prints[].",
] as const;

export interface CostPerCorrectAnswerRow {
  model_id: string;
  /** Printed days in the window on which this model ran this class. */
  days_measured: number;
  instances: number;
  passing_instances: number;
  /** passing_instances/instances, e.g. "33/35". */
  pass_rate: string;
  attempts: number;
  class_cost_usd?: string;
  class_cost_siu?: string;
  all_in_cost_per_pass_usd?: string;
  all_in_cost_per_pass_siu?: string;
  /** The median of the days' median call latencies, in milliseconds. */
  median_latency_ms?: string;
  /** Why a figure is missing (never ran in the window, or no instance passed). */
  note?: string;
}

export interface CostPerCorrectAnswerPrintRef {
  print_id: string;
  date: string;
  /** keccak-256 of the print's signed body: the hash anchored on chain. */
  print_body_hash: string;
  /** Repository paths of the signed print and its class-cost file (https://github.com/petrkrulis2022/dated-siu-inference). */
  print_file: string;
  class_costs_file: string;
}

export interface CostPerCorrectAnswerOutput {
  task_class: TaskClass;
  task_class_name: string;
  window_days: number;
  prints: CostPerCorrectAnswerPrintRef[];
  /** Printed days in the window with no class-cost file (not counted). */
  days_without_data: string[];
  /** The rate the SIU figures use: the latest Dated SIU print, in USD per SIU. */
  siu_rate: { print_id: string; usd_per_siu: string };
  rows: CostPerCorrectAnswerRow[];
  caveats: readonly string[];
}

/** One day's class-cost file, under the print id it was read for. */
export interface ClassCostsForDay {
  date: string;
  file: ClassCostsFile;
}

const BLEND_PRINT_ID = /^(\d{4}-\d{2}-\d{2})([b-y]?)$/;

/**
 * The blended print ids of the `windowDays` most recent printed dates up to `latestDate`, newest first, each date's ids ordered from the latest
 * revision letter down (a same-day redo or a correction supersedes the plain id; a correction has no runs of its own, so the caller falls back
 * to the next id that has a class-cost file).
 */
export function windowPrintIds(
  printIds: string[],
  latestDate: string,
  windowDays: number,
): { date: string; ids: string[] }[] {
  const byDate = new Map<string, string[]>();
  for (const id of printIds) {
    const m = BLEND_PRINT_ID.exec(id);
    if (!m || m[1]! > latestDate) continue;
    const list = byDate.get(m[1]!) ?? [];
    list.push(id);
    byDate.set(m[1]!, list);
  }
  return [...byDate.keys()]
    .sort()
    .reverse()
    .slice(0, windowDays)
    .map((date) => ({ date, ids: byDate.get(date)!.sort().reverse() }));
}

export function isAllowedWindow(value: unknown): boolean {
  return value === undefined || (WINDOW_DAYS_ALLOWED as readonly unknown[]).includes(value);
}

/** Loads what one call needs: the window's class-cost files and the latest print's rate. Throws, with a caller-facing message, when nothing usable exists. */
export async function loadCostPerCorrectAnswerData(
  input: CostPerCorrectAnswerInput,
  dataSource: PrintDataSource,
): Promise<{
  days: ClassCostsForDay[];
  daysWithoutData: string[];
  rate: { print_id: string; usd_per_siu: string };
}> {
  const windowDays = input.window_days ?? DEFAULT_WINDOW_DAYS;
  const { print } = await dataSource.loadLatestPrint();
  const window = windowPrintIds(await dataSource.listPrintIds(), print.date, windowDays);
  const days: ClassCostsForDay[] = [];
  const daysWithoutData: string[] = [];
  for (const { date, ids } of window) {
    let found: ClassCostsFile | undefined;
    for (const id of ids) {
      found = await dataSource.loadClassCosts(id);
      if (found) break;
    }
    if (found) days.push({ date, file: found });
    else daysWithoutData.push(date);
  }
  if (days.length === 0) {
    throw new Error(
      `No class-cost data for the ${windowDays} most recent printed day(s) up to ${print.date}. Nothing was charged.`,
    );
  }
  return {
    days,
    daysWithoutData,
    rate: { print_id: print.print_id, usd_per_siu: print.dated_siu },
  };
}

const sig6 = (value: DecimalValue): string =>
  value.toSignificantDigits(6, D.ROUND_HALF_UP).toString();

function medianOf(values: DecimalValue[]): DecimalValue | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : sorted[mid - 1]!.plus(sorted[mid]!).dividedBy(2);
}

/** Pools the window's class-cost files for one task class and ranks the models. Pure: every input is already loaded. */
export function costPerCorrectAnswerTool(
  input: CostPerCorrectAnswerInput,
  days: ClassCostsForDay[],
  daysWithoutData: string[],
  rate: { print_id: string; usd_per_siu: string },
): CostPerCorrectAnswerOutput {
  if (!TASK_CLASSES.has(input.task_class)) {
    throw new Error(`Unknown task_class "${input.task_class}". Expected one of T1, T2, T3.`);
  }
  if (!isAllowedWindow(input.window_days)) {
    throw new Error(`window_days must be one of ${WINDOW_DAYS_ALLOWED.join(", ")}.`);
  }
  const cls = input.task_class as TaskClass;
  const usdPerSiu = new D(rate.usd_per_siu);

  // Every constituent any file in the window lists, newest file's order first.
  const ids: string[] = [];
  for (const { file } of days)
    for (const m of file.models) if (!ids.includes(m.model_id)) ids.push(m.model_id);
  if (input.models !== undefined) {
    const unknown = input.models.filter((m) => !ids.includes(m));
    if (unknown.length > 0) {
      throw new Error(
        `No data for model(s) ${unknown.join(", ")} in this window. Known: ${ids.join(", ")}. Nothing was charged.`,
      );
    }
  }
  const selected =
    input.models === undefined ? ids : ids.filter((id) => input.models!.includes(id));

  const rows: CostPerCorrectAnswerRow[] = selected.map((modelId) => {
    let instances = 0;
    let passing = 0;
    let attempts = 0;
    let daysMeasured = 0;
    let spend = new D(0);
    let classCostTotal = new D(0);
    const latencies: DecimalValue[] = [];
    let latestStatus: string | undefined;
    for (const { file } of days) {
      const model = file.models.find((m) => m.model_id === modelId);
      if (!model) continue;
      latestStatus ??=
        model.print.status === "excluded"
          ? `excluded: ${model.print.excluded_reason ?? "no reason given"}`
          : model.print.status;
      const entry = model.classes[cls];
      if (entry.instances === 0) continue;
      daysMeasured++;
      instances += entry.instances;
      passing += entry.passing_instances;
      attempts += entry.attempts;
      spend = spend.plus(entry.spend_usd);
      if (entry.class_cost_usd !== undefined)
        classCostTotal = classCostTotal.plus(
          new D(entry.class_cost_usd).times(entry.passing_instances),
        );
      if (entry.median_latency_ms !== undefined) latencies.push(new D(entry.median_latency_ms));
    }
    const row: CostPerCorrectAnswerRow = {
      model_id: modelId,
      days_measured: daysMeasured,
      instances,
      passing_instances: passing,
      pass_rate: `${passing}/${instances}`,
      attempts,
    };
    if (passing > 0) {
      const classCost = classCostTotal.dividedBy(passing);
      const allIn = spend.dividedBy(passing);
      row.class_cost_usd = sig6(classCost);
      row.class_cost_siu = sig6(classCost.dividedBy(usdPerSiu));
      row.all_in_cost_per_pass_usd = sig6(allIn);
      row.all_in_cost_per_pass_siu = sig6(allIn.dividedBy(usdPerSiu));
    } else {
      row.note =
        instances === 0
          ? `Did not run this class in the window (latest print: ${latestStatus ?? "not listed"}).`
          : "No instance passed in the window.";
    }
    const latency = medianOf(latencies);
    if (latency !== undefined) row.median_latency_ms = latency.toString();
    return row;
  });

  rows.sort((a, b) => {
    if (a.all_in_cost_per_pass_usd !== undefined && b.all_in_cost_per_pass_usd !== undefined) {
      const order = new D(a.all_in_cost_per_pass_usd).comparedTo(new D(b.all_in_cost_per_pass_usd));
      return order !== 0 ? order : a.model_id.localeCompare(b.model_id);
    }
    if (a.all_in_cost_per_pass_usd !== undefined) return -1;
    if (b.all_in_cost_per_pass_usd !== undefined) return 1;
    return a.model_id.localeCompare(b.model_id);
  });

  return {
    task_class: cls,
    task_class_name: TASK_CLASS_NAMES[cls],
    window_days: input.window_days ?? DEFAULT_WINDOW_DAYS,
    prints: days.map(({ date, file }) => ({
      print_id: file.print_id,
      date,
      print_body_hash: file.print_body_hash,
      print_file: `data/prints/${file.print_id}.json`,
      class_costs_file: `data/runs/${file.print_id}/class-costs.json`,
    })),
    days_without_data: daysWithoutData,
    siu_rate: rate,
    rows,
    caveats: COST_PER_CORRECT_ANSWER_CAVEATS,
  };
}

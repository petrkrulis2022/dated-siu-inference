import type { Print } from "@touchstone/sdk";
import { D, printBodyHashHex, type ClassCostsFile, type TaskClass } from "@touchstone/print";

type ExchangeRateRow = Print["exchange_rate_table"][number];

export interface GetQuoteInput {
  task_class: string;
  model: string;
}

export interface GetQuoteOutput {
  siu_per_call: string;
  /** The same call's cost in USD — what actually settles over x402, alongside the SIU figure,
   * so an agent sees e.g. "0.09 SIU = $0.001 USDC" rather than SIU alone (illustrative ratio:
   * real prints have run $0.009-$0.014/SIU — see methodology.md §10). Not `wSIU`: that stays
   * gated on wSIU existing at all (Build 2, CLAUDE.md), and quoting in a token that doesn't
   * exist isn't possible — SIU is the work-denominated unit, wSIU would only ever be its
   * transferable wrapper. */
  usd_per_call: string;
  usd_per_siu: string;
  index_version: string;
  print_id: string;
  print_hash: string;
}

export const TASK_CLASSES = new Set<string>(["T1", "T2", "T3"]);

/**
 * get_quote(task_class, model) — build1-spec.md §9: "SIU price, exchange rate, index refs."
 *
 * `usd_per_call` is the print's own class cost for this model and task class, read from the class-cost
 * file the print pipeline writes beside the print (data/runs/<print_id>/class-costs.json, priced
 * exactly as the print priced its runs: the billed cost where a response reports one, cached tokens
 * counted once, rules-2026-11-21). This tool has no pricing code of its own, so it can never disagree
 * with the print (owner's decision, 2026-11-30). Until then it recomputed the class cost from list
 * prices, which overstated it for providers that report what they billed: on the 2026-11-30 print,
 * grok-4.6 T3 by 56.3% (0.0047964 against the print's 0.0030684).
 *
 * `siu_per_call` is that cost divided by the model's own published `usd_per_siu` (one call's cost as
 * a fraction of one SIU, methodology.md §10.1). A print without a class-cost file (one from before
 * the file existed) gets a plain error rather than a figure from any other source.
 */
export function getQuoteTool(
  input: GetQuoteInput,
  print: Print,
  classCosts: ClassCostsFile | undefined,
): GetQuoteOutput {
  if (!TASK_CLASSES.has(input.task_class)) {
    throw new Error(`Unknown task_class "${input.task_class}". Expected one of T1, T2, T3.`);
  }

  const row = print.exchange_rate_table.find((r: ExchangeRateRow) => r.model_id === input.model);
  if (!row || row.usd_per_siu === undefined) {
    throw new Error(
      `Model "${input.model}" has no published exchange rate in print ${print.print_id}` +
        (row?.excluded_reason ? ` (${row.excluded_reason}).` : "."),
    );
  }

  if (!classCosts) {
    throw new Error(
      `Print ${print.print_id} has no class-cost file (data/runs/${print.print_id}/class-costs.json). ` +
        "get_quote states only the print's own class cost, and this print predates that file.",
    );
  }
  const printHash = printBodyHashHex(print);
  if (classCosts.print_id !== print.print_id || classCosts.print_body_hash !== printHash) {
    throw new Error(
      `The class-cost file for print ${print.print_id} does not belong to that print ` +
        `(file print ${classCosts.print_id}, body hash ${classCosts.print_body_hash}).`,
    );
  }

  const entry = classCosts.models.find((m) => m.model_id === input.model)?.classes[
    input.task_class as TaskClass
  ];
  if (entry?.class_cost_usd === undefined) {
    throw new Error(
      `No class cost for "${input.model}" on ${input.task_class} in print ${print.print_id}` +
        (entry?.undefined_reason ? `: ${entry.undefined_reason}.` : "."),
    );
  }

  return {
    siu_per_call: new D(entry.class_cost_usd).dividedBy(new D(row.usd_per_siu)).toString(),
    usd_per_call: entry.class_cost_usd,
    usd_per_siu: row.usd_per_siu,
    index_version: print.version,
    print_id: print.print_id,
    print_hash: printHash,
  };
}

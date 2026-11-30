import type { Print } from "@touchstone/sdk";
import { D } from "../decimal.js";
import type { TaskClass } from "../compute/basket-cost.js";
import type { ClassCostsFile } from "../compute/class-costs.js";

/**
 * The daily tweet, written for developers (owner's decision, 2026-11-30): the print, one finding from that day's own measured runs, and how to
 * connect an agent to the MCP server. Every number comes from the print or its class-cost file; nothing is written by hand.
 */

/** The MCP server, tagged so calls that arrive from the tweet are counted under their own channel (mcp-server's workers/channel.ts). */
export const TWEET_MCP_URL = "https://mcp.touchstoneassay.com/mcp?via=x";
export const TWEET_SITE = "prints.touchstoneassay.com";

/** X's limit, counting every link as 23 characters, whatever its length (X shortens each one to a t.co link). */
export const TWEET_MAX_WEIGHTED_LENGTH = 280;
const LINK_WEIGHT = 23;

const CLASS_ROTATION: TaskClass[] = ["T1", "T2", "T3"];

/**
 * Short labels for the three task classes (the full names are compute/class-costs.ts's TASK_CLASS_NAMES). The tweet's fixed lines take 161 of
 * X's 280 characters, so the finding line has about 119: with the full class name, the longest model id and "that day's" it would not fit.
 */
export const TWEET_CLASS_LABELS: Record<TaskClass, string> = {
  T1: "extraction",
  T2: "long-context",
  T3: "coding",
};

/**
 * The task class a day's tweet reports on: T1, T2 and T3 in turn, by the print's date (whole days since 1970-01-01, modulo 3). Fixed in advance
 * by the date alone, so the class is never picked for the day's most striking number.
 */
export function tweetClassFor(date: string): TaskClass {
  const [y, m, d] = date.split("-").map(Number);
  const days = Math.floor(Date.UTC(y!, m! - 1, d!) / 86_400_000);
  return CLASS_ROTATION[days % 3]!;
}

export interface CheapestCorrectAnswer {
  taskClass: TaskClass;
  modelId: string;
  /** Unrounded, from the class-cost file. */
  allInCostPerPassUsd: string;
  passingInstances: number;
  instances: number;
}

/**
 * The constituent with the lowest all-in cost per correct answer (everything spent on the class, failures included, per pass) on the print's own
 * day, among those the print measured that day with at least one pass. Ties go to the model id that sorts first. No pass-rate threshold: the
 * tweet states the pass count beside the figure.
 */
export function cheapestCorrectAnswer(
  file: ClassCostsFile,
  taskClass: TaskClass,
): CheapestCorrectAnswer | undefined {
  let best: CheapestCorrectAnswer | undefined;
  for (const model of file.models) {
    if (model.print.status !== "measured") continue;
    const entry = model.classes[taskClass];
    if (entry.all_in_cost_per_pass_usd === undefined || entry.passing_instances === 0) continue;
    const candidate: CheapestCorrectAnswer = {
      taskClass,
      modelId: model.model_id,
      allInCostPerPassUsd: entry.all_in_cost_per_pass_usd,
      passingInstances: entry.passing_instances,
      instances: entry.instances,
    };
    if (best === undefined) {
      best = candidate;
      continue;
    }
    const order = new D(candidate.allInCostPerPassUsd).comparedTo(new D(best.allInCostPerPassUsd));
    if (order < 0 || (order === 0 && candidate.modelId < best.modelId)) best = candidate;
  }
  return best;
}

/** A dollar figure as the tweet shows it: three significant digits, half-up (rounding at publication only, invariant 4). */
function dollars(value: string): string {
  // toPrecision keeps a trailing zero (0.0000340, not 0.000034); this package's Decimal never switches to exponent notation.
  return new D(value).toPrecision(3, D.ROUND_HALF_UP);
}

/** The length X counts: each link (a URL, or a bare domain X turns into one) as 23 characters, everything else per code point. */
export function weightedTweetLength(text: string): number {
  const placeholder = "L".repeat(LINK_WEIGHT);
  const linked = text
    .replace(/https?:\/\/\S+/g, placeholder)
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|io|ai|org|net|xyz)\b(?:\/\S*)?/gi, placeholder);
  return [...linked].length;
}

export interface TweetOptions {
  /** The print's class-cost file (data/runs/<print_id>/class-costs.json). Missing, or for another print: the tweet goes without the finding. */
  classCosts?: ClassCostsFile;
  /** The UTC date the tweet is posted. The text no longer depends on it (it names no day since 2026-11-30); kept for callers. */
  postedOn: string;
}

export function composeTweetText(
  print: Pick<Print, "print_id" | "date" | "dated_siu">,
  options: TweetOptions,
): string {
  // "per SIU", as the print, the chat and every public page say (owner's wording, 2026-11-30).
  const head = `Dated SIU ${print.date}: $${print.dated_siu} per SIU of verified AI work.`;
  const tail = [
    `Query it from your agent (MCP): ${TWEET_MCP_URL}`,
    `Method and data: ${TWEET_SITE}`,
  ];

  const file = options.classCosts;
  const taskClass = tweetClassFor(print.date);
  const finding =
    file !== undefined && file.print_id === print.print_id
      ? cheapestCorrectAnswer(file, taskClass)
      : undefined;
  if (finding !== undefined) {
    // "our ... tasks": the figure is on Touchstone's own benchmark tasks, not the reader's (the tool's own caveat), so it never reads as a
    // general verdict on the model. It names no day, so a late re-post says nothing untrue (owner's wording, 2026-11-30).
    const line =
      `Lowest cost per correct answer on our ${TWEET_CLASS_LABELS[taskClass]} tasks: ${finding.modelId}, ` +
      `$${dollars(finding.allInCostPerPassUsd)} (${finding.passingInstances}/${finding.instances} passed).`;
    const withFinding = [head, line, ...tail].join("\n");
    // Never post a tweet X would refuse: a finding that does not fit is left out, never shortened.
    if (weightedTweetLength(withFinding) <= TWEET_MAX_WEIGHTED_LENGTH) return withFinding;
  }
  return [head, ...tail].join("\n");
}

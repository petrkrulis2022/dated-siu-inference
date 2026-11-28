/**
 * The daily cross-chain anchor check: for each recent print, does each chain's contract actually
 * hold the print's body hash? It reads the chains and trusts nothing a print says about itself; the
 * print's own `anchor` claims are only compared against what the chain answers.
 *
 * Pure apart from an injected `postedAt` reader per chain, so every state is tested without a
 * network. The same `postedAt(bytes32)` read serves V1 and V2 contracts (the selector is the same).
 *
 * The clean streak is what the "required" mode proposal is judged on: how many printed days in a
 * row had every print anchored on every mainnet. It is recomputed from the prints and the chains on
 * every run, so there is no state file to keep honest. A day with no print is not a day here: there
 * was nothing to anchor, so it neither counts nor breaks the streak.
 */

export interface ClaimedAnchor {
  chain: string;
  status: string;
}

export interface PrintForCheck {
  printId: string;
  date: string;
  bodyHash: string;
  /** What the print's own anchor and additional_anchors say, for comparison only. */
  claimed: readonly ClaimedAnchor[];
}

export type PostedAtReader = (bodyHash: string) => Promise<bigint>;
export type ChainState = "anchored" | "not-anchored" | "unreadable";

export interface CheckRow {
  printId: string;
  date: string;
  chain: string;
  state: ChainState;
  /** The print said it was anchored here and the chain says it is not. An unreadable chain is never a mismatch. */
  mismatch: boolean;
}

const CLAIMS_ANCHORED = new Set(["anchored", "already-anchored"]);
const READ_BATCH = 8;

export async function checkAnchors(prints: readonly PrintForCheck[], readers: ReadonlyMap<string, PostedAtReader>): Promise<CheckRow[]> {
  const jobs = prints.flatMap((p) => [...readers].map(([chain, read]) => ({ p, chain, read })));
  const rows: CheckRow[] = [];
  for (let i = 0; i < jobs.length; i += READ_BATCH) {
    const batch = await Promise.all(
      jobs.slice(i, i + READ_BATCH).map(async ({ p, chain, read }): Promise<CheckRow> => {
        let state: ChainState;
        try {
          state = (await read(p.bodyHash)) > 0n ? "anchored" : "not-anchored";
        } catch {
          state = "unreadable";
        }
        const claim = p.claimed.find((c) => c.chain === chain);
        return {
          printId: p.printId,
          date: p.date,
          chain,
          state,
          mismatch: state === "not-anchored" && claim !== undefined && CLAIMS_ANCHORED.has(claim.status),
        };
      }),
    );
    rows.push(...batch);
  }
  return rows;
}

export type DayVerdict = "clean" | "broken" | "unknown";

export interface DaySummary {
  date: string;
  verdict: DayVerdict;
  prints: number;
  problems: string[];
}

/** One summary per printed day, newest first, judged on the required chains only. */
export function summariseDays(rows: readonly CheckRow[], requiredChains: readonly string[]): DaySummary[] {
  const byDate = new Map<string, CheckRow[]>();
  for (const r of rows) byDate.set(r.date, [...(byDate.get(r.date) ?? []), r]);

  return [...byDate.keys()]
    .sort()
    .reverse()
    .map((date): DaySummary => {
      const dayRows = byDate.get(date)!;
      const printIds = [...new Set(dayRows.map((r) => r.printId))];
      const broken: string[] = [];
      const unknown: string[] = [];
      for (const id of printIds) {
        for (const chain of requiredChains) {
          const r = dayRows.find((x) => x.printId === id && x.chain === chain);
          if (!r) broken.push(`${id} was not checked on ${chain}`);
          else if (r.mismatch) broken.push(`${id} claims ${chain} but the chain has no anchor`);
          else if (r.state === "not-anchored") broken.push(`${id} is not anchored on ${chain}`);
          else if (r.state === "unreadable") unknown.push(`${id} could not be read on ${chain}`);
        }
      }
      const verdict: DayVerdict = broken.length > 0 ? "broken" : unknown.length > 0 ? "unknown" : "clean";
      return { date, verdict, prints: printIds.length, problems: [...broken, ...unknown] };
    });
}

/** Consecutive clean days from the newest back. It stops at the first day that is not clean, and names it. */
export function cleanStreak(daysNewestFirst: readonly DaySummary[]): { count: number; stoppedBy?: DaySummary } {
  let count = 0;
  for (const d of daysNewestFirst) {
    if (d.verdict !== "clean") return { count, stoppedBy: d };
    count += 1;
  }
  return { count, stoppedBy: undefined };
}

export function formatAnchorReport(input: {
  days: readonly DaySummary[];
  streak: { count: number; stoppedBy?: DaySummary };
  rows: readonly CheckRow[];
  requiredChains: readonly string[];
}): string[] {
  const lines: string[] = [];
  if (input.requiredChains.length === 0) {
    lines.push("Mainnet clean streak: not applicable (no mainnet chain is deployed and checked).");
  } else {
    lines.push(`Mainnet clean streak: ${input.streak.count} day(s) in a row with every print anchored on ${input.requiredChains.join(", ")}.`);
    if (input.streak.stoppedBy) {
      const s = input.streak.stoppedBy;
      lines.push(`  The streak stops at ${s.date} (${s.verdict}): ${s.problems.join("; ")}`);
    }
  }
  // With nothing required of them the days would all read "clean", which says nothing: leave them out.
  for (const d of input.requiredChains.length === 0 ? [] : input.days) {
    lines.push(`${d.date}  ${d.verdict.padEnd(7)}  ${d.prints} print(s)${d.problems.length > 0 ? `  ${d.problems.join("; ")}` : ""}`);
  }
  for (const r of input.rows.filter((x) => x.mismatch)) {
    lines.push(`ANCHOR_CHECK_PROBLEM ${JSON.stringify({ print_id: r.printId, date: r.date, chain: r.chain, problem: "the print claims this anchor and the chain does not have it" })}`);
  }
  return lines;
}

/** The print files in a directory listing that belong to the newest `days` dates: `DATE[letter][-commodity|-frontier].json`. Oldest first. */
export function selectPrintFiles(fileNames: readonly string[], days: number): string[] {
  const printFile = /^(\d{4}-\d{2}-\d{2})[a-z]?(?:-commodity|-frontier)?\.json$/;
  const dated = fileNames.flatMap((name) => {
    const m = printFile.exec(name);
    return m ? [{ name, date: m[1]! }] : [];
  });
  const newest = new Set([...new Set(dated.map((d) => d.date))].sort().reverse().slice(0, Math.max(0, days)));
  return dated.filter((d) => newest.has(d.date)).map((d) => d.name).sort();
}

export interface ChainReadTarget {
  chainName: string;
  contractAddress: string;
  /** Tried in order; the first to answer wins. */
  rpcUrls: readonly string[];
}

export type ReadPostedAt = (rpcUrl: string, contractAddress: string, bodyHash: string) => Promise<bigint>;

/**
 * One reader per chain over its endpoints. A reader that no endpoint answered throws a message that
 * names the chain and no endpoint: the URLs carry provider keys and a provider's own error quotes them.
 */
export function readersFor(targets: readonly ChainReadTarget[], readPostedAt: ReadPostedAt): Map<string, PostedAtReader> {
  return new Map(
    targets.map((t): [string, PostedAtReader] => [
      t.chainName,
      async (bodyHash) => {
        for (const url of t.rpcUrls) {
          try {
            return await readPostedAt(url, t.contractAddress, bodyHash);
          } catch {
            // This endpoint did not answer; try the next.
          }
        }
        throw new Error(`no endpoint answered for ${t.chainName}`);
      },
    ]),
  );
}

export interface AnchorCheckInput {
  prints: readonly PrintForCheck[];
  targets: readonly ChainReadTarget[];
  /** The chains the clean streak is judged on. Empty means the streak does not apply. */
  requiredChains: readonly string[];
  readPostedAt: ReadPostedAt;
}

export async function runAnchorCheck(input: AnchorCheckInput) {
  const rows = await checkAnchors(input.prints, readersFor(input.targets, input.readPostedAt));
  const days = summariseDays(rows, input.requiredChains);
  const streak = cleanStreak(days);
  return {
    rows,
    days,
    streak,
    lines: formatAnchorReport({ days, streak, rows, requiredChains: input.requiredChains }),
    /** Prints that claim an anchor the chain does not have. */
    problems: rows.filter((r) => r.mismatch).length,
  };
}

import type { D1Database } from "@cloudflare/workers-types";
import { PAYMENT_NETWORK_FACTS, atomicToDecimal } from "../settlement-csv.js";
import type { CallKind } from "./calls-daily.js";
import { classifyAgent } from "./challenge-agents.js";

/**
 * The weekly calls-by-listing email (owner's decision, 2026-11-30, "option c"): every Monday 07:07
 * UTC (wrangler.jsonc's cron) the Worker reads the week just ended from the settlement database and
 * emails Peter which listing (?via=, ./channel.ts) brought calls, with unlabelled traffic kept apart
 * from Touchstone's own and campaign wallets.
 *
 * - Paid calls come from the settlement log's classified view (./wallet-labels.ts): calls, distinct
 *   paying wallets and the exact amount received per listing and traffic class, and every unlabelled
 *   paying wallet by address. Amounts are summed in atomic units as BigInt and written with every
 *   decimal place (CLAUDE.md invariant 4: no floats in money maths).
 * - Free calls and the 402s agents saw come from the daily counter (./calls-daily.ts). They carry no
 *   wallet, so they are reported by listing only; Touchstone's own services call with the
 *   "touchstone" tag, so they never count as a listing's traffic.
 *
 * Sent through Cloudflare Email Service's send_email binding (REPORT_EMAIL) to the recipient in the
 * Worker secret REPORT_TO: the address is never in the repository, and never logged.
 */

export const REPORT_FROM = {
  email: "reports@touchstoneassay.com",
  name: "Touchstone Assay",
} as const;

export const PAID_ROWS_SQL =
  "SELECT via, traffic, network, amount, payer FROM settlements_classified WHERE at >= ?1 AND at < ?2";
export const COUNT_ROWS_SQL =
  "SELECT via, kind, SUM(calls) AS calls FROM calls_daily WHERE day >= ?1 AND day < ?2 GROUP BY via, kind";

/** 402s by agent string (./challenge-agents.ts), for the week. */
export const AGENT_ROWS_SQL =
  "SELECT agent_class, agent, SUM(calls) AS calls FROM challenges_by_agent WHERE day >= ?1 AND day < ?2 GROUP BY agent_class, agent";
/** Gateway payments whose settlement batch transaction is still unknown (./reconcile.ts fills them). */
/** Payments that settled without their result being served, by status (./undelivered.ts); all time, never deleted. */
export const UNDELIVERED_COUNT_SQL =
  "SELECT status, COUNT(*) AS n FROM undelivered_settlements GROUP BY status";

export const UNRECONCILED_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM settlements WHERE route = 'gateway-batched' AND (batch_tx IS NULL OR batch_tx = '')";

export interface AgentRow {
  agent_class: string;
  agent: string;
  calls: number;
}

/** How many agent strings the report lists per class. */
const AGENTS_PER_CLASS = 10;

/**
 * Agent rows as the report shows them: classed again with today's list (rows are classed when
 * written, so a widened list also sorts the older rows), with "us" kept as stored because it comes
 * from the listing tag, which the row does not carry. Rows that land in the same class merge.
 */
export function reclassAgents(rows: readonly AgentRow[]): AgentRow[] {
  const merged = new Map<string, AgentRow>();
  for (const r of rows) {
    const cls = r.agent_class === "us" ? "us" : classifyAgent(r.agent, "untagged");
    const key = `${cls}|${r.agent}`;
    const prev = merged.get(key);
    merged.set(key, { agent_class: cls, agent: r.agent, calls: Number(prev?.calls ?? 0) + Number(r.calls) });
  }
  return [...merged.values()];
}

/** A listing tag as the report shows it: no ?via= tag reads "untagged", not "direct" (owner, 2026-12-03). */
export function viaLabel(via: string | null): string {
  if (via === null) return "(untracked)";
  return via === "direct" || via === "" ? "untagged" : via;
}

/** The day the call counter started; weeks before it have no free-call or 402 counts. */
export const COUNTING_SINCE = "2026-11-30";

export interface PaidRow {
  /** null for payments from before listing tags were tracked (2026-11-28) */
  via: string | null;
  traffic: string;
  network: string;
  /** atomic units, as the settlement log stores them */
  amount: string;
  payer: string;
}

export interface CountRow {
  via: string;
  kind: CallKind;
  calls: number;
}

const DAY_MS = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** The Monday-to-Monday UTC week before `now` (the week that has fully ended). */
export function reportWeek(now: Date): { start: Date; end: Date } {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daysSinceMonday = (now.getUTCDay() + 6) % 7;
  const end = new Date(midnight - daysSinceMonday * DAY_MS);
  return { start: new Date(end.getTime() - 7 * DAY_MS), end };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

interface Money {
  /** atomic units per asset label ("USDC", "USDC (testnet)") */
  atomic: Map<string, { sum: bigint; decimals: number; mainnet: boolean }>;
  unknownNetworks: number;
}

function addMoney(m: Money, network: string, amount: string): void {
  const facts = PAYMENT_NETWORK_FACTS.get(network);
  if (!facts || !/^(0|[1-9]\d*)$/.test(amount)) {
    m.unknownNetworks++;
    return;
  }
  const label = `${facts.asset}${facts.mainnet ? "" : " (testnet)"}`;
  const prev = m.atomic.get(label) ?? { sum: 0n, decimals: facts.decimals, mainnet: facts.mainnet };
  m.atomic.set(label, { ...prev, sum: prev.sum + BigInt(amount) });
}

function moneyText(m: Money): string {
  const parts = [...m.atomic.entries()]
    .sort(([la, a], [lb, b]) => Number(b.mainnet) - Number(a.mainnet) || la.localeCompare(lb))
    .map(([label, a]) => {
      const [asset, ...rest] = label.split(" ");
      return `${atomicToDecimal(a.sum.toString(), a.decimals)} ${[asset, ...rest].join(" ")}`;
    });
  if (m.unknownNetworks > 0)
    parts.push(`${plural(m.unknownNetworks, "payment")} on an unlisted network`);
  return parts.length ? parts.join(" + ") : "0";
}

const newMoney = (): Money => ({ atomic: new Map(), unknownNetworks: 0 });
const TRAFFIC_ORDER = ["sale", "unlabelled", "verifier", "campaign", "internal"];

/**
 * The class a payment is reported under (owner's rule, 2026-12-02): a wallet not on wallet_labels is
 * "unlabelled", never "organic" or "sale", because nobody has confirmed it is an outside buyer. Only
 * a wallet the owner confirmed (label "confirmed") reads as "sale". The same rule as the console.
 */
export function reportClass(traffic: string): string {
  if (traffic === "internal" || traffic === "campaign" || traffic === "verifier") return traffic;
  if (traffic === "confirmed") return "sale";
  return "unlabelled";
}

export function buildWeeklyReport(input: {
  start: Date;
  end: Date;
  paid: readonly PaidRow[];
  counts: readonly CountRow[];
  /** 402s by agent string; undefined when they could not be read. */
  agents?: readonly AgentRow[];
  /** Gateway payments not yet traced to a chain transaction; undefined when unknown. */
  unreconciled?: number;
  /** Payments settled without a result, by status (./undelivered.ts); absent when the table could not be read. */
  undelivered?: { status: string; n: number }[];
}): { subject: string; text: string } {
  const lastDay = isoDay(new Date(input.end.getTime() - DAY_MS));
  const subject = `Touchstone: calls by listing, week of ${isoDay(input.start)}`;
  const lines: string[] = [
    `Calls by listing, Monday ${isoDay(input.start)} to Sunday ${lastDay} (UTC).`,
    "",
  ];

  // Paid calls, by listing and traffic class.
  lines.push("PAID CALLS");
  if (input.paid.length === 0) {
    lines.push("No paid calls this week.");
  } else {
    const groups = new Map<
      string,
      { via: string; traffic: string; calls: number; wallets: Set<string>; money: Money }
    >();
    const total = newMoney();
    const unlabelledWallets = new Map<string, { via: string; calls: number }>();
    let unlabelledCalls = 0;
    let verifierCalls = 0;
    for (const row of input.paid) {
      const via = viaLabel(row.via);
      const cls = reportClass(row.traffic);
      const key = `${via}|${cls}`;
      const g = groups.get(key) ?? {
        via,
        traffic: cls,
        calls: 0,
        wallets: new Set(),
        money: newMoney(),
      };
      g.calls++;
      g.wallets.add(row.payer.toLowerCase());
      addMoney(g.money, row.network, row.amount);
      addMoney(total, row.network, row.amount);
      groups.set(key, g);
      if (cls === "verifier") verifierCalls++;
      if (cls === "unlabelled") {
        unlabelledCalls++;
        const w = unlabelledWallets.get(row.payer.toLowerCase()) ?? { via, calls: 0 };
        unlabelledWallets.set(row.payer.toLowerCase(), { via: w.via, calls: w.calls + 1 });
      }
    }
    const rank = (t: string) =>
      TRAFFIC_ORDER.includes(t) ? TRAFFIC_ORDER.indexOf(t) : TRAFFIC_ORDER.length;
    const sorted = [...groups.values()].sort(
      (a, b) =>
        rank(a.traffic) - rank(b.traffic) || b.calls - a.calls || a.via.localeCompare(b.via),
    );
    lines.push(
      `  ${"listing".padEnd(14)}${"class".padEnd(12)}${"calls".padStart(6)}${"wallets".padStart(9)}  received`,
    );
    for (const g of sorted) {
      lines.push(
        `  ${g.via.padEnd(14)}${g.traffic.padEnd(12)}${String(g.calls).padStart(6)}${String(g.wallets.size).padStart(9)}  ${moneyText(g.money)}`,
      );
    }
    lines.push(
      `Total: ${plural(input.paid.length, "paid call")}, ${moneyText(total)}. Unlabelled (to confirm): ${plural(unlabelledCalls, "call")} from ${plural(unlabelledWallets.size, "wallet")}. Paid delivery checks: ${plural(verifierCalls, "call")} (third-party checkers, never sales).`,
    );
    if (unlabelledWallets.size > 0) {
      lines.push("", "Unlabelled paying wallets (not confirmed as outside buyers):");
      for (const [address, w] of [...unlabelledWallets.entries()].sort(
        ([, a], [, b]) => b.calls - a.calls,
      )) {
        lines.push(`  ${w.via.padEnd(14)}${address}  ${plural(w.calls, "call")}`);
      }
    }
  }

  // Free calls and 402s, by listing only: they carry no wallet.
  lines.push("", "FREE CALLS AND 402s (no wallet, so by listing only)");
  const byVia = new Map<string, { free: number; challenge: number }>();
  for (const row of input.counts) {
    if (row.kind !== "free" && row.kind !== "challenge") continue;
    const label = viaLabel(row.via);
    const v = byVia.get(label) ?? { free: 0, challenge: 0 };
    v[row.kind] += Number(row.calls);
    byVia.set(label, v);
  }
  if (byVia.size === 0) {
    lines.push("No free calls or 402s counted this week.");
  } else {
    lines.push(`  ${"listing".padEnd(14)}${"free calls".padStart(10)}${"402s shown".padStart(12)}`);
    const rows = [...byVia.entries()].sort(
      ([va, a], [vb, b]) => b.free + b.challenge - (a.free + a.challenge) || va.localeCompare(vb),
    );
    for (const [via, v] of rows)
      lines.push(
        `  ${via.padEnd(14)}${String(v.free).padStart(10)}${String(v.challenge).padStart(12)}`,
      );
    const free = rows.reduce((n, [, v]) => n + v.free, 0);
    const challenges = rows.reduce((n, [, v]) => n + v.challenge, 0);
    lines.push(`Total: ${plural(free, "free call")}, ${challenges} 402s shown.`);
  }

  // 402s by agent string: a real buyer who saw a price and did not pay should stand out here.
  lines.push("", "402s BY AGENT STRING (the User-Agent each client sent)");
  if (input.agents === undefined) {
    lines.push("Not available this week (the agent counts could not be read).");
  } else if (input.agents.length === 0) {
    lines.push("No 402s with an agent string counted this week.");
  } else {
    const classes: { key: string; title: string }[] = [
      { key: "unknown", title: "Unknown (look here for a buyer who failed to pay)" },
      { key: "monitor", title: "Known monitors and crawlers" },
      { key: "us", title: "Us (Touchstone's own tests and services)" },
    ];
    for (const { key, title } of classes) {
      const rows = reclassAgents(input.agents)
        .filter((r) => r.agent_class === key)
        .sort((a, b) => Number(b.calls) - Number(a.calls) || a.agent.localeCompare(b.agent));
      const total = rows.reduce((n, r) => n + Number(r.calls), 0);
      lines.push(`  ${title}: ${total} 402s`);
      for (const r of rows.slice(0, AGENTS_PER_CLASS)) {
        lines.push(`    ${String(r.calls).padStart(5)}  ${r.agent}`);
      }
      if (rows.length > AGENTS_PER_CLASS) {
        lines.push(`    … and ${plural(rows.length - AGENTS_PER_CLASS, "more agent string")}`);
      }
    }
  }

  const undelivered = new Map((input.undelivered ?? []).map((r) => [r.status, Number(r.n)]));
  if (undelivered.size > 0) {
    const count = (status: string) => undelivered.get(status) ?? 0;
    lines.push(
      "",
      `Paid without a result (all time): ${plural(count("paid_not_delivered") + count("refunded"), "payment")}, ` +
        `${count("refunded")} refunded, ${count("paid_not_delivered")} not yet refunded. ` +
        `Still being re-checked: ${count("unconfirmed")}. Not paid after all: ${count("not_paid")}.`,
    );
  }

  if (input.unreconciled !== undefined) {
    lines.push(
      "",
      input.unreconciled === 0
        ? "Every Gateway payment is traced to its settlement transaction."
        : `${plural(input.unreconciled, "Gateway payment")} not yet traced to a settlement transaction (the daily reconciliation retries).`,
    );
  }

  lines.push(
    "",
    "How to read this:",
    "- Traffic classes: internal = Touchstone's own wallets; campaign = wallets funded by Touchstone's own allowances or bounties; verifier = a third-party service that paid once to check delivery (never a sale); unlabelled = any other wallet, not yet confirmed as an outside buyer; sale = a buyer the owner confirmed.",
    '- Listings come from the ?via= tag on the server address: "untagged" = no ?via= tag (crawlers, indexes and anyone calling the plain URL; it does not mean people came to us directly); "touchstone" = Touchstone\'s own services (the chat assistant, health checks); "site" = our own pages; "other" = an unknown tag; "(untracked)" = paid before tags were recorded.',
    "- A 402 is a price shown to a caller that has not paid yet; crawlers and marketplace health checks see them too.",
    `- Free calls and 402s are counted from ${COUNTING_SINCE} on.`,
  );
  return { subject, text: lines.join("\n") };
}

/** The structured send of Cloudflare Email Service's send_email binding (the part this report uses). */
export interface ReportEmailBinding {
  send(message: {
    to: string;
    from: { email: string; name: string };
    subject: string;
    text: string;
  }): Promise<{ messageId: string }>;
}

export interface ReportEnv {
  SETTLEMENTS?: Pick<D1Database, "prepare">;
  REPORT_EMAIL?: ReportEmailBinding;
  /** Worker secret: the inbox the report goes to. Never in the repository, never logged. */
  REPORT_TO?: string;
}

export type ReportResult =
  { sent: true; messageId: string; subject: string } | { sent: false; reason: string };

/** Builds and sends the report for the week before `now`. Never throws; the result says what happened. */
export async function sendWeeklyReport(
  env: ReportEnv,
  now: Date = new Date(),
): Promise<ReportResult> {
  const skip = (reason: string): ReportResult => {
    console.log(`weekly report: skipped (${reason})`);
    return { sent: false, reason };
  };
  if (!env.REPORT_EMAIL) return skip("no REPORT_EMAIL binding");
  if (!env.REPORT_TO) return skip("REPORT_TO is not set");
  if (!env.SETTLEMENTS) return skip("no SETTLEMENTS binding");

  const { start, end } = reportWeek(now);
  let paid: PaidRow[];
  let counts: CountRow[];
  try {
    paid = (
      await env.SETTLEMENTS.prepare(PAID_ROWS_SQL)
        .bind(start.toISOString(), end.toISOString())
        .all<PaidRow>()
    ).results;
    counts = (
      await env.SETTLEMENTS.prepare(COUNT_ROWS_SQL).bind(isoDay(start), isoDay(end)).all<CountRow>()
    ).results;
  } catch {
    console.error("weekly report: the settlement database could not be read");
    return { sent: false, reason: "database read failed" };
  }

  // The agent counts and the reconciliation count are extras: a failure leaves them out, never the report.
  let agents: AgentRow[] | undefined;
  let unreconciled: number | undefined;
  let undeliveredRows: { status: string; n: number }[] | undefined;
  try {
    undeliveredRows = (
      await env.SETTLEMENTS.prepare(UNDELIVERED_COUNT_SQL).bind().all<{ status: string; n: number }>()
    ).results;
  } catch {
    undeliveredRows = undefined;
  }
  try {
    agents = (
      await env.SETTLEMENTS.prepare(AGENT_ROWS_SQL).bind(isoDay(start), isoDay(end)).all<AgentRow>()
    ).results;
  } catch {
    agents = undefined;
  }
  try {
    const row = await env.SETTLEMENTS.prepare(UNRECONCILED_COUNT_SQL).bind().all<{ n: number }>();
    unreconciled = Number(row.results[0]?.n ?? 0);
  } catch {
    unreconciled = undefined;
  }

  const { subject, text } = buildWeeklyReport({
    start,
    end,
    paid,
    counts,
    agents,
    unreconciled,
    undelivered: undeliveredRows,
  });
  try {
    const { messageId } = await env.REPORT_EMAIL.send({
      to: env.REPORT_TO,
      from: REPORT_FROM,
      subject,
      text,
    });
    console.log(`weekly report: sent "${subject}" as ${messageId}`);
    return { sent: true, messageId, subject };
  } catch (err) {
    // Only the error code: a provider's message can quote the recipient.
    const code =
      err instanceof Error && "code" in err
        ? String((err as { code: unknown }).code)
        : err instanceof TypeError
          ? "TypeError"
          : "error";
    console.error(`weekly report: send failed (${code})`);
    return { sent: false, reason: `send failed: ${code}` };
  }
}

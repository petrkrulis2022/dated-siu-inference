import { utcDay } from "./calls-daily.js";

/**
 * 402s by agent string (owner's follow-up 4, 2026-12-02), for the weekly report: who saw a price and
 * did not pay, split into known monitors and crawlers, us, and unknown, so a real buyer who fails
 * stands out. Until now the 402 counter (./calls-daily.ts) recorded listing and tool only.
 *
 * What is stored is the User-Agent a client chose to send, trimmed: never an IP address, a wallet or
 * anything else about the caller. A new table, created by hand before deploy, as calls_daily was.
 */
export const CHALLENGE_AGENTS_SCHEMA = `CREATE TABLE IF NOT EXISTS challenges_by_agent (
  day TEXT NOT NULL,
  agent_class TEXT NOT NULL CHECK (agent_class IN ('monitor', 'us', 'unknown')),
  agent TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, agent_class, agent)
);`;

export type AgentClass = "monitor" | "us" | "unknown";

/** Longest agent string kept. */
const MAX_AGENT = 120;

/**
 * Clients that describe themselves as something other than a buyer: monitors, probes, crawlers,
 * bots, censuses, surveys, observatories, indexes, health and trust checks, linters, catalogues,
 * research and measurement tools, or that say outright they do not pay (owner's go, 2026-12-03,
 * after the first day on Coinbase's Bazaar brought ~45 such clients). What stays "unknown" is
 * generic clients and browsers (`node`, `Deno`, `axios`, `undici`, `curl`, `python-requests`, a
 * plain Mozilla string): any of those could be a real buyer's agent or a person.
 */
const MONITOR_PATTERNS: readonly RegExp[] = [
  // Named x402 tools seen calling us.
  /x402-observer|x402lint|agentprobe|verified-catalog-spotcheck|P0-catalog|x402-bazaar-rank|x402scan|x402station/i,
  /CoinbaseBazaarDiscovery|402explorer|x402stats/i,
  // What a client says it is.
  /probe|prober/i,
  /bot\b|bot\//i,
  /crawl/i,
  /census|survey|observ(er|atory)|research|measurement/i,
  /monitor|uptime|liveness|health[- ]?check|-health\b/i,
  /\bindex\b|-index\b|index-/i,
  /trust|verifier|scan(ner)?\b|lint/i,
  /catalog|roster|directory|registry|\bETL\b|report\b/i,
  // What a client says it does not do.
  /never pays|no payment|\bunpaid\b|read-only/i,
];

/** The agent string as stored: printable ASCII only, trimmed, at most 120 characters. */
export function normaliseAgent(userAgent: string | undefined | null): string {
  const cleaned = (userAgent ?? "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, MAX_AGENT);
  return cleaned === "" ? "(none)" : cleaned;
}

/**
 * Our own clients' User-Agents, matched whole (2026-12-05): `touchstone-internal-test` and
 * `touchstone-reply-check/<version>`. A bare `touchstone-` prefix is not enough: on 3 and 4 Dec 2026 a
 * third party sent `touchstone-probe/0.1 (+https://touchstone.neilkpatel.com) quality-review-bot`.
 */
export const OWN_AGENT = /^(touchstone-internal-test|touchstone-reply-check(\/[0-9][0-9.]*)?)$/i;

/**
 * "us": Touchstone's own tests (they send one of the exact strings in OWN_AGENT) and Touchstone's own
 * services (the `touchstone` listing tag). "monitor": a known monitor or a
 * client that declares it never pays. Everything else: "unknown".
 */
export function classifyAgent(agent: string, via: string): AgentClass {
  if (agent === "(none)") return "unknown";
  if (via === "touchstone" || OWN_AGENT.test(agent)) return "us";
  if (MONITOR_PATTERNS.some((p) => p.test(agent))) return "monitor";
  return "unknown";
}

interface D1Like {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> } };
}

/** Adds one to today's count for this agent. Never throws (callers pass it to waitUntil). */
export async function countChallengeAgent(
  db: D1Like | undefined,
  userAgent: string | undefined | null,
  via: string,
  now: Date = new Date(),
  onError: (err: unknown) => void = () => undefined,
): Promise<void> {
  if (!db) return;
  const agent = normaliseAgent(userAgent);
  try {
    await db
      .prepare(
        "INSERT INTO challenges_by_agent (day, agent_class, agent, calls) VALUES (?1, ?2, ?3, 1) " +
          "ON CONFLICT(day, agent_class, agent) DO UPDATE SET calls = calls + 1",
      )
      .bind(utcDay(now), classifyAgent(agent, via), agent)
      .run();
  } catch (err) {
    onError(err);
  }
}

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
 * Clients that say what they are: x402 monitors, linters, catalogue crawlers and liveness probes,
 * from the 402s Cloudflare saw from 30 Nov to 2 Dec 2026, plus the phrases such tools use to declare
 * that they never pay. A generic `node` or `curl` stays unknown: it may be anyone, buyers included.
 */
const MONITOR_PATTERNS: readonly RegExp[] = [
  /x402-observer/i,
  /x402lint/i,
  /agentprobe/i,
  /verified-catalog-spotcheck/i,
  /x402-seller-probe/i,
  /P0-catalog/i,
  /x402-bazaar-rank/i,
  /x402scan/i,
  /\bnever pays\b/i,
  /\bunpaid\b/i,
  /liveness probe/i,
  /uptime/i,
  /monitor\b/i,
  /crawl(er)?\b/i,
];

/** The agent string as stored: printable ASCII only, trimmed, at most 120 characters. */
export function normaliseAgent(userAgent: string | undefined | null): string {
  const cleaned = (userAgent ?? "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, MAX_AGENT);
  return cleaned === "" ? "(none)" : cleaned;
}

/**
 * "us": Touchstone's own tests (they send `touchstone-internal-test` or another `touchstone-` agent)
 * and Touchstone's own services (the `touchstone` listing tag). "monitor": a known monitor or a
 * client that declares it never pays. Everything else: "unknown".
 */
export function classifyAgent(agent: string, via: string): AgentClass {
  if (via === "touchstone" || /^touchstone-/i.test(agent)) return "us";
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

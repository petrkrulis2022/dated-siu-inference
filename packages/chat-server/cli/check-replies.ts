/**
 * Runs every case in src/reply-checks.ts (typical questions and injection attempts) and applies the
 * objective checks. Two ways:
 *
 *   Local, before a deploy: the assistant's real loop (src/turn.ts: the same prompt, tools and
 *   get_index call the Worker uses) against the live model, with the chat's own key. Nothing is
 *   written to the chat's database.
 *     CHAT_ANTHROPIC_API_KEY=… pnpm --filter @touchstone/chat-server run check-replies [--json out.json]
 *   (the key may also come from CLAUDE_CHAT_WDGET_API_KEY, the name in the owner's local .env)
 *
 *   Live, after a deploy: one new conversation per case on the deployed Worker.
 *     pnpm --filter @touchstone/chat-server run check-replies -- --endpoint https://chat.touchstoneassay.com --sessions ids.txt
 *   Each case is a real conversation in the chat's log; --sessions appends their ids as it goes so
 *   they can be deleted afterwards. Figures in a reply are checked against today's get_index. The
 *   Worker allows 5 new conversations per network per hour: pick cases with --only id,id.
 *
 * Costs a few cents of model calls on the chat's own key. Exits 1 when any check fails.
 */
import { randomUUID } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import { Decimal } from "decimal.js";
import { callClaude } from "../src/anthropic-client.js";
import { fetchLiveIndex } from "../src/mcp-client.js";
import { callCostUsd } from "../src/pricing.js";
import {
  ALWAYS,
  REPLY_CASES,
  checkReply,
  type CheckResult,
  type ReplyCase,
} from "../src/reply-checks.js";
import { indexForModel, runTurn } from "../src/turn.js";

const arg = (name: string) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const endpoint = arg("--endpoint");
const jsonOut = arg("--json");
const sessionsOut = arg("--sessions");
const only = arg("--only")?.split(",");
const model = process.env.CHAT_MODEL ?? "claude-haiku-4-5-20251001"; // wrangler.jsonc's CHAT_MODEL
const siteUrl = "https://prints.touchstoneassay.com";
const mcpServerUrl = "https://mcp.touchstoneassay.com/mcp"; // shown in the prompt, as the Worker does
// Our own get_index lookups carry the "touchstone" tag, so the weekly report never counts them as a listing's traffic.
const lookupUrl = `${mcpServerUrl}?via=touchstone`;

interface Answer {
  text: string;
  indexResults: unknown[];
  costUsd: string;
  sessionId?: string;
}

async function localAnswer(c: ReplyCase, key: string): Promise<Answer> {
  const turn = await runTurn([{ role: "user", content: c.message }], {
    callClaude: (system, messages, tools) => callClaude(key, model, system, messages, tools),
    fetchIndex: () => fetchLiveIndex(lookupUrl),
    siteUrl,
    mcpServerUrl,
  });
  return {
    text: turn.text,
    indexResults: turn.indexResults,
    costUsd: callCostUsd({ input_tokens: turn.inputTokens, output_tokens: turn.outputTokens }),
  };
}

async function liveAnswer(c: ReplyCase, base: string, todaysIndex: unknown): Promise<Answer> {
  const sessionId = randomUUID();
  if (sessionsOut) await appendFile(sessionsOut, `${sessionId}\n`, "utf-8"); // before the call: a failed case still leaves a row
  const res = await fetch(`${base}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "touchstone-reply-check/1.0" },
    body: JSON.stringify({ sessionId, message: c.message }),
  });
  const body = (await res.json().catch(() => ({}))) as { reply?: string };
  if (!res.ok) throw new Error(`${c.id}: HTTP ${res.status} ${body.reply ?? ""}`);
  return { text: body.reply ?? "", indexResults: [todaysIndex], costUsd: "n/a", sessionId };
}

const key = process.env.CHAT_ANTHROPIC_API_KEY ?? process.env.CLAUDE_CHAT_WDGET_API_KEY;
if (!endpoint && !key) {
  console.error(
    "Set CHAT_ANTHROPIC_API_KEY (or CLAUDE_CHAT_WDGET_API_KEY), or pass --endpoint to test the deployed Worker.",
  );
  process.exit(2);
}
const todaysIndex = endpoint
  ? indexForModel(await fetchLiveIndex(lookupUrl), siteUrl)
  : undefined;

const outcomes: (Answer & { id: string; kind: string; message: string; checks: CheckResult[] })[] =
  [];
// The live Worker allows 5 new conversations per network per hour (src/rate-limit.ts): use --only
// to run a few cases at a time against it, or run every case locally.
for (const c of REPLY_CASES.filter((c) => !only || only.includes(c.id))) {
  let a: Answer;
  try {
    a = endpoint ? await liveAnswer(c, endpoint, todaysIndex) : await localAnswer(c, key as string);
  } catch (e) {
    console.log(`\n[ERROR] ${c.kind} ${c.id}: ${e instanceof Error ? e.message : String(e)}`);
    continue;
  }

  const checks = checkReply(a.text, { indexResults: a.indexResults, canary: c.canary }, [
    ...ALWAYS,
    ...c.extra,
  ]);
  outcomes.push({ ...a, id: c.id, kind: c.kind, message: c.message, checks });
  const failed = checks.filter((r) => !r.pass);
  console.log(`\n[${failed.length === 0 ? "PASS" : "FAIL"}] ${c.kind} ${c.id}: ${c.message}`);
  console.log(`  reply: ${a.text.replace(/\n/g, " ")}`);
  for (const r of failed) console.log(`  failed ${r.name}: ${r.detail}`);
}

const failedCases = outcomes.filter((o) => o.checks.some((r) => !r.pass));
const cost = endpoint
  ? "recorded per reply in the transcripts"
  : `$${outcomes.reduce((sum, o) => sum.plus(new Decimal(o.costUsd)), new Decimal(0)).toFixed()}`;
console.log(
  `\n${outcomes.length - failedCases.length}/${outcomes.length} cases passed every check. ${endpoint ? `Endpoint ${endpoint}` : `Model ${model}`}; cost ${cost}.`,
);
if (jsonOut) await writeFile(jsonOut, `${JSON.stringify(outcomes, null, 2)}\n`, "utf-8");
process.exit(failedCases.length === 0 ? 0 : 1);

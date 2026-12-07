import { CHAT_DIGEST_STATEMENTS, summariseChatDigest } from "../server/lib/chat-digest.js";
import {
  CALLS_FUNNEL_SQL,
  CHATS_CONVERSATIONS_SQL,
  CHATS_MESSAGES_SQL,
  summariseChats,
  summariseFunnel,
  type ChatsReport,
  type FunnelReport,
} from "../server/lib/chats.js";
import { PAYMENTS_SQL, summarisePayments, type PaymentRow, UNDELIVERED_SQL, type UndeliveredRow } from "../server/lib/payments.js";

/**
 * The console's one server-side piece: a Cloudflare Pages function ("advanced mode": this file is
 * built to dist/web/_worker.js) that answers three read-only routes from D1, so the console shows live
 * figures without any rebuild:
 *
 *   GET /api/payments     the settlement log (D1 "touchstone-settlements"), for the Payments tab;
 *   GET /api/chat-digest  the chat assistant's digest (D1 "touchstone-chat"), for the Chat tab. The
 *                         chat Worker no longer serves this publicly (2026-11-30).
 *   GET /api/chats        the latest conversations with their transcripts (D1 "touchstone-chat") and the
 *                         funnel of MCP calls by listing (D1 "touchstone-settlements"), for the Chats tab
 *                         (owner's request, 2026-12-02).
 *
 * Everything else is the static console, which this function never touches (_routes.json sends only
 * these paths here).
 *
 * Read-only by construction: the only statements it can run are constant SELECTs, and nothing in the
 * request reaches a database. The console sits behind Cloudflare Access on both its addresses, and
 * both databases are bound to the PRODUCTION deployment only, so a preview deployment cannot read
 * them even if its login were ever removed.
 */

interface D1Like {
  prepare(sql: string): { all(): Promise<{ results: unknown[] }> };
}

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** the settlement log (D1 "touchstone-settlements"); bound to production only */
  SETTLEMENTS?: D1Like;
  /** the chat assistant's database (D1 "touchstone-chat"); bound to production only */
  CHAT_DB?: D1Like;
}

const json = (body: unknown, status: number, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });

async function payments(env: Env): Promise<Response> {
  if (!env.SETTLEMENTS) {
    return json({ error: "The payment log is not connected to this deployment." }, 503);
  }
  let rows: PaymentRow[];
  try {
    rows = (await env.SETTLEMENTS.prepare(PAYMENTS_SQL).all()).results as PaymentRow[];
  } catch {
    // No detail: the failure text can name the database and its tables.
    return json({ error: "The payment log could not be read just now." }, 502);
  }
  // Payments settled without a result (2026-12-07): best-effort, so a missing table never hides the rest.
  let undelivered: UndeliveredRow[];
  try {
    undelivered = (await env.SETTLEMENTS.prepare(UNDELIVERED_SQL).all()).results as UndeliveredRow[];
  } catch {
    undelivered = [];
  }
  return json(summarisePayments(rows, new Date(), undelivered), 200);
}

async function chatDigest(env: Env): Promise<Response> {
  const db = env.CHAT_DB;
  if (!db) {
    return json({ error: "The chat database is not connected to this deployment." }, 503);
  }
  try {
    const [digest, today, costs, quotes, agentDays] = await Promise.all(
      CHAT_DIGEST_STATEMENTS.map(async (sql) => (await db.prepare(sql).all()).results),
    );
    return json(
      summariseChatDigest(
        digest as Record<string, unknown>[],
        today as Record<string, unknown>[],
        costs as { cost_usd: string; channel?: string }[],
        quotes as Record<string, unknown>[],
        agentDays as Record<string, unknown>[],
      ),
      200,
    );
  } catch {
    // No detail: the failure text can name the database and its tables.
    return json({ error: "The chat database could not be read just now." }, 502);
  }
}

/**
 * The Chats tab: the conversations and the call funnel, each read on its own, so one database being unavailable still shows the other. Each part is
 * either its data or a plain error that names no database internals.
 */
async function chats(env: Env): Promise<Response> {
  const read = async (db: D1Like | undefined, sql: string) => (db ? (await db.prepare(sql).all()).results : undefined);
  let conversations: ChatsReport | { error: string };
  let funnel: FunnelReport | { error: string };
  try {
    const [rows, messages] = await Promise.all([read(env.CHAT_DB, CHATS_CONVERSATIONS_SQL), read(env.CHAT_DB, CHATS_MESSAGES_SQL)]);
    conversations =
      rows && messages
        ? summariseChats(rows as Record<string, unknown>[], messages as Record<string, unknown>[])
        : { error: "The chat database is not connected to this deployment." };
  } catch {
    conversations = { error: "The chat database could not be read just now." };
  }
  try {
    const rows = await read(env.SETTLEMENTS, CALLS_FUNNEL_SQL);
    funnel = rows ? summariseFunnel(rows as Record<string, unknown>[]) : { error: "The call log is not connected to this deployment." };
  } catch {
    funnel = { error: "The call log could not be read just now." };
  }
  return json({ conversations, funnel }, 200);
}

const ROUTES: Record<string, (env: Env) => Promise<Response>> = {
  "/api/payments": payments,
  "/api/chat-digest": chatDigest,
  "/api/chats": chats,
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const route = ROUTES[new URL(request.url).pathname];
    if (!route) return env.ASSETS.fetch(request);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "Method not allowed." }, 405, { allow: "GET, HEAD" });
    }
    return route(env);
  },
};

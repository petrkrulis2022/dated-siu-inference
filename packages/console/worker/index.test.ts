import { describe, expect, it } from "vitest";
import {
  CHAT_COSTS_TODAY_SQL,
  CHAT_DIGEST_SQL,
  CHAT_DIGEST_STATEMENTS,
  CHAT_TODAY_SQL,
  sumUsd,
  CHAT_QUOTES_SQL,
  CHAT_AGENT_DAYS_SQL,
} from "../server/lib/chat-digest.js";
import { CALLS_FUNNEL_SQL, CHATS_CONVERSATIONS_SQL, CHATS_MESSAGES_SQL } from "../server/lib/chats.js";
import { PAYMENTS_SQL, UNDELIVERED_SQL, type PaymentRow } from "../server/lib/payments.js";
import worker from "./index.js";

const ROW: PaymentRow = {
  id: 1, at: "2026-11-26T17:04:53.812Z", tool: "get_quote", network: "eip155:8453", route: "gateway-batched",
  amount: "1000", payer: "0x22e2f3427ffbf5d453649824c7bfcb6c8f12d743", reference: "ref-1", batch_tx: null, traffic: "internal", via: null,
};

function fakeEnv(opts: { rows?: PaymentRow[]; fail?: boolean; noDb?: boolean } = {}) {
  const prepared: string[] = [];
  const assets: string[] = [];
  const env = {
    ASSETS: { fetch: async (req: Request) => (assets.push(new URL(req.url).pathname), new Response("static asset", { status: 200 })) },
    ...(opts.noDb
      ? {}
      : {
          SETTLEMENTS: {
            prepare: (sql: string) => (
              prepared.push(sql),
              { all: async () => { if (opts.fail) throw new Error("D1 exploded: secret internals"); return { results: opts.rows ?? [ROW] }; } }
            ),
          },
        }),
  };
  return { env, prepared, assets };
}

const call = (path: string, env: ReturnType<typeof fakeEnv>["env"], init?: RequestInit) =>
  worker.fetch(new Request(`https://console.example${path}`, init), env);

describe("the console's Payments function", () => {
  it("answers GET /api/payments with the figures from the settlement log, never cached", async () => {
    const { env } = fakeEnv();
    const res = await call("/api/payments", env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { mainnet: { calls: number; usdc: string }; latest: { payer: string }[] };
    expect(body.mainnet).toMatchObject({ calls: 1, usdc: "0.001000" });
    expect(body.latest[0]!.payer).toBe(ROW.payer);
  });

  it("runs exactly two fixed SELECTs and nothing the request says reaches the database", async () => {
    const { env, prepared } = fakeEnv();
    await call("/api/payments?tool=x%27%3B%20DROP%20TABLE%20settlements&limit=999999", env);
    expect(prepared).toEqual([PAYMENTS_SQL, UNDELIVERED_SQL]);
    for (const sql of prepared) expect(sql).toMatch(/^SELECT /);
  });

  it("refuses anything but GET, without touching the database", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const { env, prepared } = fakeEnv();
      const res = await call("/api/payments", env, { method, body: method === "DELETE" ? undefined : "{}" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(prepared).toEqual([]);
    }
  });

  it("says plainly when the database is not connected to this deployment, as on a preview", async () => {
    const { env } = fakeEnv({ noDb: true });
    const res = await call("/api/payments", env);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/not connected/i);
  });

  it("answers a failing database with a plain 502 that leaks nothing of the failure", async () => {
    const { env } = fakeEnv({ fail: true });
    const res = await call("/api/payments", env);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toMatch(/exploded|secret/);
    expect(JSON.parse(text).error).toMatch(/could not be read/i);
  });

  it("hands every other path to the static site untouched", async () => {
    const { env, assets, prepared } = fakeEnv();
    const res = await call("/api/prints", env);
    expect(await res.text()).toBe("static asset");
    await call("/", env);
    await call("/api/payments/extra", env);
    expect(assets).toEqual(["/api/prints", "/", "/api/payments/extra"]);
    expect(prepared).toEqual([]);
  });
});

function fakeChatEnv(opts: { fail?: boolean; noDb?: boolean } = {}) {
  const prepared: string[] = [];
  const results: Record<string, unknown[]> = {
    [CHAT_DIGEST_SQL]: [
      {
        week_start: "2026-11-22T02:00:19.017Z", common_questions: '["what is SIU"]', unmet_asks: "[]",
        declined_paid_calls: 0, unanswered_conversations: 1, closing_asked: 2, closing_answered: 1, generated_at: "2026-11-29T02:00:19.017Z",
      },
    ],
    [CHAT_TODAY_SQL]: [{ conversations: 3, messages: 8, closing_asked: 5, closing_answered: 2, agent_closing_asked: 1, agent_closing_answered: 1 }],
    [CHAT_COSTS_TODAY_SQL]: [
      { cost_usd: "0.004215", channel: "widget" },
      { cost_usd: "0.0035", channel: "mcp" },
      { cost_usd: "0.000001", channel: "widget" },
    ],
    [CHAT_QUOTES_SQL]: [{ mcp_declined: 1, mcp_paid: 2, unmeasured: 4 }],
    [CHAT_AGENT_DAYS_SQL]: [{ day: "2026-12-06", questions: 2, conversations: 2, monitor_questions: 3, asked_then_paid: 0 }],
  };
  const env = {
    ASSETS: { fetch: async () => new Response("static asset", { status: 200 }) },
    ...(opts.noDb
      ? {}
      : {
          CHAT_DB: {
            prepare: (sql: string) => (
              prepared.push(sql),
              { all: async () => { if (opts.fail) throw new Error("D1 exploded: secret internals"); return { results: results[sql] ?? [] }; } }
            ),
          },
        }),
  };
  return { env, prepared };
}

describe("the console's chat digest function", () => {
  it("answers GET /api/chat-digest with the weekly digest, today's counts, today's exact model cost and the closing question", async () => {
    const { env } = fakeChatEnv();
    const res = await worker.fetch(new Request("https://console.example/api/chat-digest"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      latest_weekly_digest: {
        week_start: "2026-11-22T02:00:19.017Z", common_questions: ["what is SIU"], unmet_asks: [],
        declined_paid_calls: 0, unanswered_conversations: 1, closing_asked: 2, closing_answered: 1, generated_at: "2026-11-29T02:00:19.017Z",
      },
      today: { conversations: 3, messages: 8, spent_usd: "0.007716", spent_widget_usd: "0.004216", spent_agents_usd: "0.0035" },
      closing: { asked: 5, answered: 2 },
      closing_agents: { asked: 1, answered: 1 },
      quotes_7d: { mcp_declined: 1, mcp_paid: 2, unmeasured: 4 },
      agent_questions: [{ day: "2026-12-06", questions: 2, conversations: 2, monitor_questions: 3, asked_then_paid: 0 }],
    });
  });

  it("runs only the five fixed SELECTs, and nothing the request says reaches the database", async () => {
    const { env, prepared } = fakeChatEnv();
    await worker.fetch(new Request("https://console.example/api/chat-digest?week=x%27%3B%20DROP%20TABLE%20messages"), env);
    expect([...prepared].sort()).toEqual([...CHAT_DIGEST_STATEMENTS].sort());
    for (const sql of prepared) expect(sql).toMatch(/^SELECT /);
  });

  it("refuses anything but GET, says when the database is not bound, and leaks nothing of a failure", async () => {
    const post = await worker.fetch(new Request("https://console.example/api/chat-digest", { method: "POST", body: "{}" }), fakeChatEnv().env);
    expect(post.status).toBe(405);
    const unbound = await worker.fetch(new Request("https://console.example/api/chat-digest"), fakeChatEnv({ noDb: true }).env);
    expect(unbound.status).toBe(503);
    const failing = await worker.fetch(new Request("https://console.example/api/chat-digest"), fakeChatEnv({ fail: true }).env);
    expect(failing.status).toBe(502);
    expect(await failing.text()).not.toMatch(/exploded|secret/);
  });
});

describe("sumUsd", () => {
  it("adds decimal strings exactly and skips anything that is not a plain decimal", () => {
    expect(sumUsd(["0.1", "0.2"])).toBe("0.3");
    expect(sumUsd([])).toBe("0");
    expect(sumUsd(["1.5", "1e-7", "abc", "2"])).toBe("3.5");
  });
});

describe("the console's Chats function", () => {
  const CONV = {
    session_id: "s-1", visitor_type: "agent", started_at: "2026-12-02T10:00:00.000Z", last_message_at: "2026-12-02T10:05:00.000Z",
    message_count: 2, quote_offered: 1, paid_call_followed: 0, closing_asked_at: null, closing_answered: 0, errors: 0, ended_without_answer: 0,
  };
  const MSG = { session_id: "s-1", role: "user", content: "what does a quote cost?", created_at: "2026-12-02T10:01:00.000Z", kind: "message", cost_usd: null };
  const CALL = { via: "direct", tool: "get_quote", kind: "challenge", calls: 3 };

  function chatsEnv(opts: { noChat?: boolean; noSettlements?: boolean; chatFails?: boolean } = {}) {
    const prepared: string[] = [];
    const db = (rowsFor: (sql: string) => unknown[], fails = false) => ({
      prepare: (sql: string) => (
        prepared.push(sql),
        { all: async () => { if (fails) throw new Error("D1 exploded: secret internals"); return { results: rowsFor(sql) }; } }
      ),
    });
    const env = {
      ASSETS: { fetch: async () => new Response("static asset") },
      ...(opts.noChat ? {} : { CHAT_DB: db((sql) => (sql === CHATS_CONVERSATIONS_SQL ? [CONV] : [MSG]), opts.chatFails) }),
      ...(opts.noSettlements ? {} : { SETTLEMENTS: db(() => [CALL]) }),
    };
    return { env, prepared };
  }
  const get = (env: ReturnType<typeof chatsEnv>["env"], path = "/api/chats") =>
    worker.fetch(new Request(`https://console.example${path}`), env as never);

  it("answers with the conversations, their transcripts and the call funnel, never cached", async () => {
    const { env } = chatsEnv();
    const res = await get(env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { conversations: { conversations: { messages: { content: string }[] }[] }; funnel: { totals: { challenge: number } } };
    expect(body.conversations.conversations[0]!.messages[0]!.content).toBe("what does a quote cost?");
    expect(body.funnel.totals.challenge).toBe(3);
  });

  it("runs only its three fixed SELECTs, whatever the request says", async () => {
    const { env, prepared } = chatsEnv();
    await get(env, "/api/chats?session=x%27%3B%20DROP%20TABLE%20messages");
    expect([...prepared].sort()).toEqual([CALLS_FUNNEL_SQL, CHATS_CONVERSATIONS_SQL, CHATS_MESSAGES_SQL].sort());
  });

  it("still shows one part when the other database is missing or failing, and leaks nothing of a failure", async () => {
    const noChat = (await (await get(chatsEnv({ noChat: true }).env)).json()) as { conversations: { error: string }; funnel: { totals: unknown } };
    expect(noChat.conversations.error).toMatch(/not connected/);
    expect(noChat.funnel.totals).toBeDefined();
    const failing = await (await get(chatsEnv({ chatFails: true }).env)).text();
    expect(failing).toMatch(/could not be read/);
    expect(failing).not.toMatch(/exploded|secret/);
    const noCalls = (await (await get(chatsEnv({ noSettlements: true }).env)).json()) as { funnel: { error: string } };
    expect(noCalls.funnel.error).toMatch(/not connected/);
  });
});

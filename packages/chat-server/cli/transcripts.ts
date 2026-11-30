/**
 * The private transcript viewer: a page on 127.0.0.1 only, like the treasury withdrawal page, that
 * reads the chat's own database through `wrangler d1 execute --remote` under the operator's own
 * Cloudflare login. No token of its own, no public endpoint, nothing written: every statement is a
 * constant SELECT, and the only value ever put into one is a conversation id that matched a UUID
 * pattern first.
 *
 *   pnpm --filter @touchstone/chat-server run transcripts [-- --port 4710]
 *
 * (scripts/transcripts.sh selects Node 22, which wrangler needs.) Pages: / lists every conversation
 * kept (90 days), the latest weekly digest and every answer to the closing question; /c/<id> shows
 * one transcript. Visitor text was stripped of emails and key-like strings before it was ever
 * stored (src/pii.ts); here it is HTML-escaped and shown as text.
 */
import { execFile } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Decimal } from "decimal.js";
import { CLOSING_QUESTION } from "../src/closing-question.js";

const execFileP = promisify(execFile);
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATABASE = "touchstone-chat";
const HOST = "127.0.0.1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const portArg = process.argv.indexOf("--port");
const PORT = portArg >= 0 ? Number(process.argv[portArg + 1]) : 4710;

async function d1<T>(sql: string): Promise<T[]> {
  const { stdout } = await execFileP(
    "npx",
    ["wrangler", "d1", "execute", DATABASE, "--remote", "--json", "--command", sql],
    {
      cwd: PACKAGE_DIR,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const parsed: unknown = JSON.parse(stdout);
  const first = (Array.isArray(parsed) ? parsed[0] : parsed) as
    { success?: boolean; results?: T[] } | undefined;
  if (!first?.success || !Array.isArray(first.results)) throw new Error("D1 query failed");
  return first.results;
}

const CONVERSATIONS_SQL = `SELECT c.session_id, c.visitor_type, c.started_at, c.last_message_at, c.message_count, c.quote_offered,
  c.closing_asked_at, c.closing_answered, c.errors, c.ended_without_answer,
  (SELECT COUNT(*) FROM messages m WHERE m.session_id = c.session_id AND m.role = 'user') AS visitor_messages
  FROM conversations c ORDER BY c.started_at DESC LIMIT 500`;
const COSTS_SQL =
  "SELECT session_id, cost_usd, created_at FROM messages WHERE cost_usd IS NOT NULL";
const DIGEST_SQL = "SELECT * FROM weekly_digests ORDER BY week_start DESC LIMIT 1";
const ANSWERS_SQL = `SELECT session_id, content, created_at FROM messages WHERE kind = 'closing_answer' ORDER BY id DESC LIMIT 500`;

interface ConversationRow {
  session_id: string;
  visitor_type: string;
  started_at: string;
  last_message_at: string;
  message_count: number;
  quote_offered: number;
  closing_asked_at: string | null;
  closing_answered: number;
  errors: number;
  ended_without_answer: number;
  visitor_messages: number;
}

const esc = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string,
  );

const STYLE = `body{font:14px/1.5 system-ui,sans-serif;margin:24px;max-width:1100px;color:#1b1b1b;background:#fff}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}
th{font-weight:600;background:#f6f6f6}.muted{color:#666}.msg{border:1px solid #ddd;border-radius:6px;padding:10px 12px;margin:10px 0;white-space:pre-wrap}
.user{background:#f3f7ff}.assistant{background:#fafafa}.closing_answer{background:#fff7e0;border-color:#e6c200}.error{background:#fff0f0;border-color:#e08080}
.tag{display:inline-block;font-size:12px;padding:0 6px;border-radius:4px;background:#eee;margin-left:6px}`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

function sumUsd(values: string[]): string {
  return values.reduce((acc, v) => acc.plus(new Decimal(v)), new Decimal(0)).toFixed();
}

async function indexPage(): Promise<string> {
  const [conversations, costs, digest, answers] = await Promise.all([
    d1<ConversationRow>(CONVERSATIONS_SQL),
    d1<{ session_id: string; cost_usd: string; created_at: string }>(COSTS_SQL),
    d1<Record<string, unknown>>(DIGEST_SQL),
    d1<{ session_id: string; content: string; created_at: string }>(ANSWERS_SQL),
  ]);
  const costBySession = new Map<string, string[]>();
  for (const c of costs)
    costBySession.set(c.session_id, [...(costBySession.get(c.session_id) ?? []), c.cost_usd]);
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();

  const asked = conversations.filter((c) => c.closing_asked_at).length;
  const answered = conversations.filter((c) => c.closing_answered).length;
  const summary = `<p>${conversations.length} conversations kept (90 days). Closing question asked ${asked}, answered ${answered}.
    Model cost today $${esc(sumUsd(costs.filter((c) => c.created_at.startsWith(today)).map((c) => c.cost_usd)))},
    last 7 days $${esc(sumUsd(costs.filter((c) => c.created_at >= weekAgo).map((c) => c.cost_usd)))}
    <span class="muted">(cost is recorded for replies from 2026-11-30 on)</span>.</p>`;

  const d = digest[0];
  const list = (json: unknown) => {
    try {
      const items = JSON.parse(String(json)) as string[];
      return items.length
        ? `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`
        : "<span class=muted>none</span>";
    } catch {
      return "<span class=muted>unreadable</span>";
    }
  };
  const digestHtml = d
    ? `<h2>Latest weekly digest <span class="muted">(week from ${esc(d.week_start)})</span></h2>
       <p>Declined paid calls ${esc(d.declined_paid_calls)}; unanswered conversations ${esc(d.unanswered_conversations)};
       closing question asked ${esc(d.closing_asked ?? 0)}, answered ${esc(d.closing_answered ?? 0)}.</p>
       <p>Common questions:</p>${list(d.common_questions)}<p>Asked for things decided against:</p>${list(d.unmet_asks)}`
    : "<h2>Latest weekly digest</h2><p class=muted>none yet</p>";

  const answersHtml = `<h2>Answers to “${esc(CLOSING_QUESTION)}”</h2>${
    answers.length
      ? `<table><tr><th>When</th><th>Answer</th><th></th></tr>${answers
          .map(
            (a) =>
              `<tr><td>${esc(a.created_at)}</td><td>${esc(a.content)}</td><td><a href="/c/${esc(a.session_id)}">conversation</a></td></tr>`,
          )
          .join("")}</table>`
      : "<p class=muted>none yet</p>"
  }`;

  const rows = conversations
    .map(
      (
        c,
      ) => `<tr><td><a href="/c/${esc(c.session_id)}">${esc(c.started_at)}</a></td><td>${esc(c.visitor_type)}</td>
      <td>${esc(c.visitor_messages)}</td><td>${c.quote_offered ? "yes" : ""}</td>
      <td>${c.closing_asked_at ? (c.closing_answered ? "answered" : "asked") : ""}</td><td>${c.errors || ""}</td>
      <td>${c.ended_without_answer ? "yes" : ""}</td><td>$${esc(sumUsd(costBySession.get(c.session_id) ?? []))}</td></tr>`,
    )
    .join("");
  return page(
    "Chat transcripts",
    `<h1>Chat transcripts <span class="muted">touchstone-chat, read-only</span></h1>${summary}${answersHtml}${digestHtml}
     <h2>Conversations</h2><table><tr><th>Started</th><th>Visitor (a guess)</th><th>Visitor messages</th><th>Wanted a quote</th>
     <th>Closing question</th><th>Errors</th><th>Ended unanswered</th><th>Model cost</th></tr>${rows}</table>`,
  );
}

async function conversationPage(id: string): Promise<string | null> {
  const [conversation] = await d1<ConversationRow>(
    `SELECT *, 0 AS visitor_messages FROM conversations WHERE session_id = '${id}'`,
  );
  if (!conversation) return null;
  const messages = await d1<{
    role: string;
    content: string;
    created_at: string;
    kind: string;
    cost_usd: string | null;
  }>(
    `SELECT role, content, created_at, kind, cost_usd FROM messages WHERE session_id = '${id}' ORDER BY id`,
  );
  const body = messages
    .map((m) => {
      const cls = m.kind === "message" ? m.role : m.kind;
      const tags = [
        m.kind !== "message" ? m.kind.replace("_", " ") : "",
        m.cost_usd ? `$${m.cost_usd}` : "",
      ].filter(Boolean);
      return `<div class="msg ${esc(cls)}"><strong>${m.role === "user" ? "Visitor" : "Assistant"}</strong>
        <span class="muted">${esc(m.created_at)}</span>${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}\n${esc(m.content)}</div>`;
    })
    .join("");
  return page(
    `Conversation ${id}`,
    `<p><a href="/">All conversations</a></p><h1>Conversation <span class="muted">${esc(id)}</span></h1>
     <p>Visitor: ${esc(conversation.visitor_type)} (a guess from the user agent). Started ${esc(conversation.started_at)}.</p>${body}`,
  );
}

function send(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    "x-content-type-options": "nosniff",
  });
  res.end(html);
}

const server = createServer((req, res) => {
  void (async () => {
    if (req.method !== "GET") return send(res, 405, page("Not allowed", "<p>Read-only.</p>"));
    const path = new URL(req.url ?? "/", `http://${HOST}`).pathname;
    try {
      if (path === "/") return send(res, 200, await indexPage());
      const m = /^\/c\/([^/]+)$/.exec(path);
      if (m && UUID.test(m[1] as string)) {
        const html = await conversationPage((m[1] as string).toLowerCase());
        return html
          ? send(res, 200, html)
          : send(res, 404, page("Not found", "<p>No such conversation.</p>"));
      }
      return send(res, 404, page("Not found", '<p><a href="/">All conversations</a></p>'));
    } catch {
      // No detail: the failure text can carry wrangler's own output.
      return send(
        res,
        502,
        page(
          "Error",
          "<p>The chat database could not be read. Is wrangler logged in (npx wrangler whoami)?</p>",
        ),
      );
    }
  })();
});

server.listen(PORT, HOST, () =>
  console.log(`Chat transcripts (read-only): http://${HOST}:${PORT}/`),
);

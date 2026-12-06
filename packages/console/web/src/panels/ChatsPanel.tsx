import { Fragment, useEffect, useState } from "react";
import { fetchChats, type ChatConversation, type ChatsResponse } from "../lib/chats.js";

/**
 * The chat assistant's conversations, transcripts included, and the funnel of MCP calls by listing (owner's request, 2026-12-02). Read-only: the
 * data comes from the console's own GET /api/chats, live on every open, behind the console's Cloudflare Access login. Nothing wallet- or
 * chain-related is imported here.
 */

/** Listings that are our own traffic, not outside demand. */
const OWN_LISTINGS: Record<string, string> = {
  touchstone: "our chat assistant's own calls (its health check and its answers)",
};

const time = (iso: string) => (iso ? iso.replace("T", " ").slice(0, 16) : "—");
const isError = <T extends object>(v: T | { error: string }): v is { error: string } => "error" in v;

function Transcript({ c }: { c: ChatConversation }): React.JSX.Element {
  if (c.messages.length === 0) return <p className="empty">No messages kept for this conversation.</p>;
  return (
    <div className="chat-transcript">
      {c.messages.map((m, i) => (
        <div key={i} className={`chat-msg ${m.role === "user" ? "chat-visitor" : "chat-assistant"}`}>
          <div className="muted chat-meta">
            {m.role === "user" ? "visitor" : "assistant"} · {time(m.created_at)}
            {m.kind !== "message" && <span className="badge warn chat-kind">{m.kind.replaceAll("_", " ")}</span>}
            {m.cost_usd && <span> · ${m.cost_usd}</span>}
          </div>
          <div className="chat-text">{m.content}</div>
        </div>
      ))}
    </div>
  );
}

export function ChatsPanel(): React.JSX.Element {
  const [data, setData] = useState<ChatsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    fetchChats()
      .then(setData)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const funnel = data?.funnel;
  const chats = data?.conversations;
  // Our own internal test chats are kept but hidden by default (owner's rule, 2026-12-03).
  const [showInternal, setShowInternal] = useState(false);

  return (
    <>
      <div className="panel">
        <h2>Who called the MCP server</h2>
        <p className="muted">
          Calls in the last 30 days by listing (<code>?via=</code>), counted since tracking began on 2026-11-30. A <em>payment request</em> is a paid
          tool answering 402 with its price; a buyer who goes ahead becomes a <em>paid</em> call. Live from the call log.
        </p>
        {error && <p className="bad">{error}</p>}
        {funnel && isError(funnel) && <p className="bad">{funnel.error}</p>}
        {funnel && !isError(funnel) && (
          <>
            <div className="stat-row">
              <div className="stat">
                <div className="value">{funnel.totals.free}</div>
                <div className="label">Free calls</div>
              </div>
              <div className="stat">
                <div className="value">{funnel.totals.challenge}</div>
                <div className="label">Payment requests (402)</div>
              </div>
              <div className="stat">
                <div className="value">{funnel.totals.paid}</div>
                <div className="label">Paid calls</div>
              </div>
              <div className="stat">
                <div className="value">{funnel.probes}</div>
                <div className="label">Registry probes (left out)</div>
              </div>
            </div>
            {funnel.by_via.length === 0 ? (
              <p className="empty">No calls in the last 30 days.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Listing</th>
                    <th>Free</th>
                    <th>Payment requests</th>
                    <th>Paid</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {funnel.by_via.map((r) => (
                    <tr key={r.via}>
                      <td>{r.via}</td>
                      <td>{r.free}</td>
                      <td>{r.challenge}</td>
                      <td>{r.paid}</td>
                      <td className="muted">{OWN_LISTINGS[r.via] ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="muted">
              Payment requests arriving in equal numbers for every paid tool look like a scanner indexing each endpoint, not a buyer. Who paid is on
              the Payments tab.
            </p>
          </>
        )}
      </div>

      <div className="panel">
        <h2>Chats</h2>
        {chats && isError(chats) && <p className="bad">{chats.error}</p>}
        {chats && !isError(chats) && (
          <>
            <p className="muted">
              The chat assistant's conversations, newest first (the latest {chats.limit}; visitors' chats are kept 90 days, our own test chats are kept). Emails and key-shaped strings
              were removed before anything was stored. "Agent" or "human" is a guess from the request, not a fact. Click a row for the transcript.
              Our own test chats are kept, labelled internal, hidden unless shown below, and never counted in these figures.
            </p>
            <div className="stat-row">
              <div className="stat">
                <div className="value">{chats.totals.conversations}</div>
                <div className="label">Conversations</div>
              </div>
              <div className="stat">
                <div className="value">
                  {chats.totals.agent} / {chats.totals.human} / {chats.totals.unknown}
                </div>
                <div className="label">Agent / human / unknown</div>
              </div>
              <div className="stat">
                <div className="value">{chats.totals.quote_offered}</div>
                <div className="label">Offered a paid quote</div>
              </div>
              <div className="stat">
                <div className="value">{chats.totals.closing_answered}</div>
                <div className="label">Answered "Would you pay?"</div>
              </div>
            </div>
            <label className="muted">
              <input type="checkbox" checked={showInternal} onChange={(e) => setShowInternal(e.target.checked)} /> Show internal ({chats.totals.internal})
            </label>
            {chats.conversations.filter((c) => showInternal || !c.internal).length === 0 ? (
              <p className="empty">No visitor conversations yet.</p>
            ) : (
              <table className="chat-table">
                <thead>
                  <tr>
                    <th>Started (UTC)</th>
                    <th>Visitor</th>
                    <th>Messages</th>
                    <th>Quote offered</th>
                    <th>Would you pay?</th>
                    <th>Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {chats.conversations.filter((c) => showInternal || !c.internal).map((c) => (
                    <Fragment key={c.session_id}>
                      <tr className="chat-row" onClick={() => setOpen(open === c.session_id ? null : c.session_id)}>
                        <td>
                          {open === c.session_id ? "▾" : "▸"} {time(c.started_at)}
                        </td>
                        <td title={c.internal_reason ?? undefined}>
                          {c.visitor_type}
                          {c.channel !== "widget" ? ` · ${c.channel === "mcp" ? "ask_touchstone" : "/v1/ask"}` : ""}
                          {c.internal ? " · internal" : ""}
                        </td>
                        <td>{c.messages.length}</td>
                        <td>{c.quote_offered ? "yes" : "—"}</td>
                        <td className="chat-answer">{c.closing_answer ?? (c.closing_asked ? "asked, no answer" : "—")}</td>
                        <td>${c.cost_usd}</td>
                      </tr>
                      {open === c.session_id && (
                        <tr>
                          <td colSpan={6} className="chat-detail">
                            <Transcript c={c} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
    </>
  );
}

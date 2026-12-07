import { useEffect, useState } from "react";
import { fetchChatDigest, type ChatDigestResponse } from "../lib/chat-digest.js";

/**
 * Read-only view into the chat widget's own analysis layer: aggregates only (GET /api/chat-digest
 * returns no transcripts). The transcripts are on the Chats tab (ChatsPanel, GET /api/chats).
 * Matches every other panel's read-only, no-write-capable-import discipline; this one additionally
 * never imports anything wallet- or chain-related, since it has nothing to do with settlement.
 */
export function ChatAnalyticsPanel(): React.JSX.Element {
  const [data, setData] = useState<ChatDigestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchChatDigest()
      .then(setData)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const digest = data?.latest_weekly_digest ?? null;

  return (
    <div className="panel">
      <h2>Chat analytics</h2>
      <p className="muted">
        Visitors only: our own test chats are left out of every figure. To read what visitors wrote, open the{" "}
        <strong>Chats</strong> tab and click a conversation for its full transcript.
      </p>
      {error && <p className="bad">{error}</p>}

      {data && (
        <div className="stat-row">
          <div className="stat">
            <div className="value">{data.today.conversations}</div>
            <div className="label">Conversations today</div>
          </div>
          <div className="stat">
            <div className="value">{data.today.messages}</div>
            <div className="label">Messages today</div>
          </div>
          <div className="stat">
            <div className="value">${data.today.spent_usd}</div>
            <div className="label">
              {`Model cost of today's visitor replies: website $${data.today.spent_widget_usd}, agents $${data.today.spent_agents_usd}, each against its own daily ceiling`}
            </div>
          </div>
          <div className="stat">
            <div className="value">
              {data.closing.answered} / {data.closing.asked}
            </div>
            <div className="label">Closing question answered / asked, website (90 days)</div>
          </div>
        </div>
      )}

      {data && data.closing_agents.asked > 0 && (
        <p className="muted">
          Agents were asked the closing question until 7 December 2026: {data.closing_agents.answered} answered of{" "}
          {data.closing_agents.asked} asked. Counted apart: a model's polite answer is not demand.
        </p>
      )}

      {data && (
        <>
          <h3>Quotes offered, last 7 days</h3>
          <div className="stat-row">
            <div className="stat">
              <div className={`value ${data.quotes_7d.mcp_declined > 0 ? "warn" : "muted"}`}>{data.quotes_7d.mcp_declined}</div>
              <div className="label">MCP agents: no paid call followed</div>
            </div>
            <div className="stat">
              <div className={`value ${data.quotes_7d.mcp_paid > 0 ? "ok" : "muted"}`}>{data.quotes_7d.mcp_paid}</div>
              <div className="label">MCP agents: a paid call followed in the same session</div>
            </div>
            <div className="stat">
              <div className="value muted">{data.quotes_7d.unmeasured}</div>
              <div className="label">Website and REST: quote offered, payment not measured</div>
            </div>
          </div>
          <p className="muted">
            Only an MCP conversation can be followed to a payment, so only there is a quote with no paid call a decline.
          </p>

          <h3>Questions from agents, per day</h3>
          <p className="muted">
            Through ask_touchstone and POST /v1/ask. Our own tests are left out. Agents the 402 list names as monitors
            (they say so in their User-Agent or link a published bot page) are counted apart and left out of the first
            two figures; unidentified bots are still counted.
          </p>
          {data.agent_questions.length === 0 ? (
            <p className="empty">No questions from agents yet.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Day (UTC)</th>
                  <th>Questions</th>
                  <th>Conversations</th>
                  <th>Asked, then paid (MCP)</th>
                  <th>From known monitors</th>
                </tr>
              </thead>
              <tbody>
                {data.agent_questions.map((d) => (
                  <tr key={d.day}>
                    <td>{d.day}</td>
                    <td>{d.questions}</td>
                    <td>{d.conversations}</td>
                    <td>{d.asked_then_paid}</td>
                    <td className="muted">{d.monitor_questions}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      {data && !digest && (
        <p className="empty">
          No weekly digest yet — the first one generates Sunday 02:00 UTC, once the widget has a
          week of real conversations behind it.
        </p>
      )}

      {digest && (
        <>
          <p className="muted">
            Week of {digest.week_start} · generated {digest.generated_at}
          </p>

          <div className="stat-row">
            <div className="stat">
              <div className={`value ${digest.unanswered_conversations > 0 ? "bad" : "ok"}`}>
                {digest.unanswered_conversations}
              </div>
              <div className="label">Conversations ended without an answer</div>
            </div>
          </div>

          <h3>Common questions this week</h3>
          {digest.common_questions.length === 0 ? (
            <p className="empty">None clustered — too few conversations, or the clustering step didn't run.</p>
          ) : (
            <ul>
              {digest.common_questions.map((q) => (
                <li key={q}>{q}</li>
              ))}
            </ul>
          )}

          <h3>Asked for, not offered</h3>
          {digest.unmet_asks.length === 0 ? (
            <p className="empty">
              None this week — matched against a fixed list (provider credits, a compute
              marketplace, a token).
            </p>
          ) : (
            <ul>
              {digest.unmet_asks.map((a) => (
                <li key={a} className="bad">
                  {a}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

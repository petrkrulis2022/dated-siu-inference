import { MAINNET_UNAVAILABLE_NOTES, paymentNetworksText, type PaidTool } from "@touchstone/print";
import { toolDescriptions } from "../server.js";
import type { ToolName } from "../tools/run.js";
import { ASK_TOOL, type AskAnswer, type AskFn } from "../tools/ask.js";
import { INVALID_ARGUMENTS } from "./rest.js";

/**
 * The payment server's half of `ask_touchstone` (../tools/ask.ts): it forwards the question to the
 * chat server's AgentAsk entrypoint over the `CHAT` service binding (wrangler.jsonc `services`). That
 * entrypoint has no URL, so the agent's User-Agent and IP forwarded here are the only ones it ever
 * sees, and its limits hold. With no binding, the tool and the route are simply not offered.
 */

/** The chat server's AgentAsk entrypoint, as this Worker sees it (an RPC stub). */
export interface ChatAskBinding {
  ask(request: unknown): Promise<unknown>;
}

/** The public address agents use; the MCP agent has no request URL when its tools are built. */
export const MCP_PUBLIC_ORIGIN = "https://mcp.touchstoneassay.com";

const REST_ROUTES: Record<ToolName, string> = {
  get_index: "GET /v1/index",
  get_quote: "GET or POST /v1/quote",
  convert: "GET or POST /v1/convert",
  verify_receipt: "POST /v1/verify-receipt",
  cost_per_correct_answer: "GET or POST /v1/cost-per-correct-answer",
};

/**
 * What the assistant is told about this server's tools when an agent asks: built from the same
 * sources every public page uses (@touchstone/print's price table and payment wording, the tools' own
 * descriptions and argument rules), so the assistant can state them exactly and cannot invent one.
 */
export function askCatalog(origin: string): string {
  const descriptions = toolDescriptions();
  // Each description already states the tool's price (or that it is free) in the shared wording.
  const tools = (Object.keys(REST_ROUTES) as ToolName[]).map((tool) => {
    const note = MAINNET_UNAVAILABLE_NOTES[tool as PaidTool];
    return `- ${tool} (MCP tool; REST ${REST_ROUTES[tool]}): ${descriptions[tool]} ${INVALID_ARGUMENTS[tool]}${note ? ` ${note}` : ""}`;
  });
  return [
    `MCP server: ${origin}/mcp (streamable HTTP). REST: the routes below on ${origin}; OpenAPI document at ${origin}/openapi.json.`,
    `Payment: x402 version 2. A paid call made without payment is answered 402 with a PAYMENT-REQUIRED header listing the payment offers; the client pays one and repeats the call with the PAYMENT-SIGNATURE header. Paid tools settle in real ${paymentNetworksText()}. Prices below are the Circle Gateway amounts.`,
    `If a payment went out but could not be confirmed in time, the result is not served and the reply says so with the payment's transaction; if it settled, it is refunded in full to the paying address, sent from the address it paid. Its status, free: GET ${origin}/v1/refunds/<transaction>, or GET ${origin}/v1/refunds?payer=<address>.`,
    "Tools:",
    ...tools,
    `- ${ASK_TOOL} (MCP tool; REST POST /v1/ask with {"question": "...", "session_id": "..."}): free. This assistant.`,
  ].join("\n");
}

/** A session id from the MCP session's, so one MCP session's questions continue one conversation. */
export async function sessionIdFromMcpSession(mcpSessionId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ask_touchstone:${mcpSessionId}`)),
  );
  const bytes = digest.slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const STATUSES = new Set(["answered", "limited", "unavailable", "invalid"]);

function asAnswer(value: unknown, sessionId: string | undefined): AskAnswer {
  const v = (value ?? {}) as Record<string, unknown>;
  const status = typeof v.status === "string" && STATUSES.has(v.status) ? (v.status as AskAnswer["status"]) : "unavailable";
  const answer =
    typeof v.answer === "string" && v.answer.trim() !== ""
      ? v.answer
      : "The assistant gave no answer. Please try again later.";
  const session = typeof v.session_id === "string" ? v.session_id : sessionId;
  return session === undefined ? { status, answer } : { status, answer, session_id: session };
}

/** The ask function both transports use, or undefined when this Worker has no CHAT binding. */
export function askViaChat(
  binding: ChatAskBinding | undefined,
  origin: string,
  channel: "mcp" | "rest",
): AskFn | undefined {
  if (!binding) return undefined;
  return async (input, headers) => {
    const mcpSession = headers["mcp-session-id"];
    const sessionId =
      input.session_id ??
      (channel === "mcp" && mcpSession ? await sessionIdFromMcpSession(mcpSession) : undefined);
    const request = {
      question: input.question,
      ...(sessionId ? { session_id: sessionId } : {}),
      channel,
      user_agent: headers["user-agent"],
      client_ip: headers["cf-connecting-ip"],
      internal_header: (headers["x-touchstone-internal"] ?? "").trim() === "1",
      catalog: askCatalog(origin),
    };
    try {
      return asAnswer(await binding.ask(request), sessionId);
    } catch (err) {
      console.error(`[ask_touchstone] the chat server did not answer: ${err instanceof Error ? err.message : String(err)}`);
      return {
        status: "unavailable",
        answer: "The assistant could not be reached. Please try again later.",
        ...(sessionId ? { session_id: sessionId } : {}),
      };
    }
  };
}

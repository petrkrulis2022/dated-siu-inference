import {
  type AnthropicContentBlock,
  type AnthropicMessage,
  type AnthropicResponse,
  type ToolDefinition,
  extractText,
  extractToolUses,
} from "./anthropic-client.js";
import { CHAT_TOOLS, buildSystemPrompt } from "./system-prompt.js";

export const MAX_TOOL_ROUNDS = 3;

export interface TurnDeps {
  callClaude(
    system: string,
    messages: AnthropicMessage[],
    tools: ToolDefinition[],
  ): Promise<AnthropicResponse>;
  /** The free get_index tool on the live MCP server (src/mcp-client.ts). */
  fetchIndex(): Promise<unknown>;
  siteUrl: string;
  mcpServerUrl: string;
  /** Set for a question from an AI agent (./agent-ask.ts): the payment server's catalog of its tools. */
  agentCatalog?: string;
}

/**
 * What the model sees of a print: only what a plain answer needs. The full print (5 KB of per-model
 * tables, signatures and anchors) led the model to misread fields, e.g. to call a model's cost "the
 * floor" (found live, 2026-11-30). Questions about per-model figures go to the prints pages and the
 * MCP tools, which state them exactly.
 */
export function indexForModel(index: unknown, siteUrl: string): Record<string, unknown> {
  const p = (index ?? {}) as Record<string, unknown>;
  const models = Array.isArray(p.weights && (p.weights as { values?: unknown }).values)
    ? (p.weights as { values: unknown[] }).values.length
    : undefined;
  return {
    date: p.date,
    dated_siu_usd: p.dated_siu,
    unit: "USD per SIU (one SIU = one basket of the benchmark tasks, completed to the quality bar)",
    basket: p.version,
    models_in_this_print: models,
    this_print: typeof p.print_id === "string" ? `${siteUrl}/prints/${p.print_id}` : siteUrl,
    method: `${siteUrl}/methodology`,
  };
}

export interface TurnResult {
  /** The model's own words; empty when it produced none. */
  text: string;
  /** The visitor asked for get_quote or convert this turn. */
  quoteOffered: boolean;
  inputTokens: number;
  outputTokens: number;
  /** What the model was given of every get_index result this turn (indexForModel): the only source a number may come from. */
  indexResults: unknown[];
}

/**
 * One visitor turn: the model, and up to MAX_TOOL_ROUNDS tool rounds. get_index runs for real;
 * get_quote and convert are never executed here, the model is told where to send the visitor.
 * An error from the model's API propagates to the caller, which sends the friendly reply.
 * Shared by the Worker and by the local reply checks, so both run exactly the same loop.
 */
export async function runTurn(history: AnthropicMessage[], deps: TurnDeps): Promise<TurnResult> {
  const system = buildSystemPrompt(deps.siteUrl, deps.mcpServerUrl, deps.agentCatalog);
  const messages: AnthropicMessage[] = [...history];
  const result: TurnResult = {
    text: "",
    quoteOffered: false,
    inputTokens: 0,
    outputTokens: 0,
    indexResults: [],
  };

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await deps.callClaude(system, messages, CHAT_TOOLS);
    result.inputTokens += response.usage.input_tokens;
    result.outputTokens += response.usage.output_tokens;
    result.text = extractText(response);

    const toolUses = extractToolUses(response);
    if (response.stop_reason !== "tool_use" || toolUses.length === 0) break;

    messages.push({ role: "assistant", content: response.content });
    const toolResults: AnthropicContentBlock[] = [];
    for (const use of toolUses) {
      if (use.name === "get_index") {
        try {
          const index = indexForModel(await deps.fetchIndex(), deps.siteUrl);
          result.indexResults.push(index);
          toolResults.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: JSON.stringify(index),
          });
        } catch {
          toolResults.push({
            type: "tool_result",
            tool_use_id: use.id,
            content:
              "The live get_index lookup failed. Tell the visitor the lookup failed right now rather than stating any value.",
          });
        }
      } else {
        result.quoteOffered = true;
        toolResults.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: deps.agentCatalog
            ? `${use.name} is a paid tool and cannot run in this chat. The agent can call it itself, on the MCP server ${deps.mcpServerUrl} or over REST: give its parameters, route and price exactly as the catalog states them.`
            : `${use.name} is a paid MCP tool and cannot run in this chat. Tell the visitor that agents call it on the MCP server ${deps.mcpServerUrl}, listed at ${deps.siteUrl}/for-agents. State no price.`,
        });
      }
    }
    messages.push({ role: "user", content: toolResults });
  }
  return result;
}

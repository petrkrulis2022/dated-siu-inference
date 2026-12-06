import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  PAID_TOOL_PRICES_USD,
  printsDir,
  priceLabel,
  type PaidTool,
  type SiuPrice,
} from "@touchstone/print";
import { runTool, type ToolDeps, type ToolName } from "./tools/run.js";
import { createToolPaywall, type PaywallOptions } from "./paywall.js";
import { TOOL_INPUT_SHAPES } from "./tools/schemas.js";
import { ASK_DESCRIPTION, ASK_INPUT_SHAPE, ASK_TOOL, flattenHeaders, type AskFn } from "./tools/ask.js";
import { StubSettlementReader, type SettlementReader } from "./settlement/reader.js";
import { defaultDataSource, type PrintDataSource } from "./print-data-source.js";

export type { PrintDataSource } from "./print-data-source.js";

function toolResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function toolError(err: unknown) {
  return {
    content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
    isError: true,
  };
}

export interface McpServerOptions {
  settlementReader: SettlementReader;
  attestationPrivateKeyHex: string;
  printsDirPath?: string;
  dataSource?: PrintDataSource;
  /** Each paid tool's price in mSIU at the latest Commodity print, stated in its description. */
  siuPrices?: Partial<Record<PaidTool, SiuPrice | undefined>>;
  /**
   * The free ask_touchstone tool's backend (./tools/ask.ts, ./workers/ask.ts). Absent, the tool is
   * not registered: only the Worker deployment, with its CHAT binding, offers it.
   */
  ask?: AskFn;
}

/**
 * The five tools' descriptions. A paid tool's states its price the way every other surface does
 * (@touchstone/print's priceLabel): USD, plus mSIU at the latest Commodity print when there is one.
 * The 402 a call receives is the authority on the amount (Kite's floor is higher).
 */
export function toolDescriptions(
  siuPrices: Partial<Record<PaidTool, SiuPrice | undefined>> = {},
): Record<ToolName, string> {
  const price = (tool: PaidTool) =>
    `Price: ${priceLabel(PAID_TOOL_PRICES_USD[tool], siuPrices[tool])}.`;
  return {
    get_index: "The signed Dated SIU print. Free — citation is the business.",
    get_quote: `The print's own cost for one task class on one model, in SIU and USD, with index refs. ${price("get_quote")}`,
    convert: `Convert a model call's token counts into SIU and USD: an estimate at the provider's list price; not a measured print figure. ${price("convert")}`,
    verify_receipt: `Reads an on-chain settlement and returns a signed attestation. ${price("verify_receipt")}`,
    cost_per_correct_answer:
      "Which model gives correct answers cheapest for one task class (T1 structured extraction, T2 long-context lookup, T3 code): " +
      "cost per correct answer, pass rate and latency per model, from the signed prints' executed runs over the last 7 printed days " +
      "(window_days 1 or 7). Results are on Touchstone Assay's own generated benchmark tasks of that class, not on your task; each model " +
      `runs 5 instances per class per day, so one day is noisy. ${price("cost_per_correct_answer")}`,
  };
}

/** The five tools — build1-spec.md §9. Pricing is enforced entirely outside this function, by
 * ../paywall.ts dispatching in front of the transport; a tool handler here never checks payment
 * itself, it only does the work the caller already paid (or didn't need to pay) for. Each
 * handler is thin I/O glue over the pure, independently-tested functions in ./tools/. */
export function createTouchstoneMcpServer(options: McpServerOptions): McpServer {
  const server = new McpServer({ name: "touchstone-assay", version: "1.0.0" });
  const printsDirPath = options.printsDirPath ?? printsDir();
  const dataSource = options.dataSource ?? defaultDataSource(printsDirPath);

  const toolDeps: ToolDeps = {
    dataSource,
    settlementReader: options.settlementReader,
    attestationPrivateKeyHex: options.attestationPrivateKeyHex,
  };
  const descriptions = toolDescriptions(options.siuPrices);
  // Where an agent gets stuck, it is told it can ask (the ask_touchstone tool, when offered).
  const askHint = options.ask ? ` Questions: call ${ASK_TOOL} (free).` : "";
  const handler = (name: ToolName) => async (args: unknown) => {
    try {
      return toolResult(await runTool(name, args, toolDeps));
    } catch (err) {
      return toolError(new Error(`${err instanceof Error ? err.message : String(err)}${askHint}`));
    }
  };

  server.registerTool(
    "get_index",
    {
      description: descriptions.get_index,
      inputSchema: TOOL_INPUT_SHAPES.get_index,
    },
    handler("get_index"),
  );

  server.registerTool(
    "get_quote",
    {
      description: descriptions.get_quote,
      inputSchema: TOOL_INPUT_SHAPES.get_quote,
    },
    handler("get_quote"),
  );

  server.registerTool(
    "convert",
    {
      description: descriptions.convert,
      inputSchema: TOOL_INPUT_SHAPES.convert,
    },
    handler("convert"),
  );

  server.registerTool(
    "verify_receipt",
    {
      description: descriptions.verify_receipt,
      inputSchema: TOOL_INPUT_SHAPES.verify_receipt,
    },
    handler("verify_receipt"),
  );

  server.registerTool(
    "cost_per_correct_answer",
    {
      description: descriptions.cost_per_correct_answer,
      inputSchema: TOOL_INPUT_SHAPES.cost_per_correct_answer,
    },
    handler("cost_per_correct_answer"),
  );

  if (options.ask) {
    const ask = options.ask;
    server.registerTool(
      ASK_TOOL,
      { description: ASK_DESCRIPTION, inputSchema: ASK_INPUT_SHAPE },
      async (args, extra) => {
        const answer = await ask(
          args,
          flattenHeaders(
            (extra as { requestInfo?: { headers?: Record<string, string | string[] | undefined> } })
              .requestInfo?.headers,
          ),
        );
        return answer.status === "invalid"
          ? { ...toolResult(answer), isError: true }
          : toolResult(answer);
      },
    );
  }

  return server;
}

export interface BuildAppOptions {
  attestationPrivateKeyHex: string;
  settlementReader?: SettlementReader;
  paywall?: PaywallOptions;
  printsDirPath?: string;
  /** Test-only escape hatch — never set in production. Lets paywall.test.ts and
   * server.test.ts exercise tool logic without a real Circle-configured seller address. */
  skipPaywall?: boolean;
}

const NO_PAYWALL = (_req: Request, _res: Response, next: NextFunction): void => next();

/**
 * Builds the Express app: one `POST /mcp` route carrying a Streamable HTTP MCP transport in
 * stateless mode (`sessionIdGenerator: undefined` — no session tracking, matching the SDK's own
 * documented stateless-server pattern), with the paywall dispatch running first so a `402` for a
 * paid tool never reaches the MCP layer at all.
 *
 * A fresh `StreamableHTTPServerTransport` is created and connected per request, rather than one
 * shared instance reused across requests. The SDK's own doc comment shows a single shared
 * `transport` in its usage snippet, but reusing one instance across separate requests corrupts
 * its internal per-connection state in the installed SDK version (@modelcontextprotocol/sdk
 * 1.30.0) — verified directly: a shared transport answers the first request fine and then
 * fails every subsequent one with a bare 500 and no thrown error to catch. The `McpServer`
 * itself (tool registrations) is built once and safely reused; only the transport is
 * per-request.
 */
export function buildApp(options: BuildAppOptions): Express {
  const app = express();
  app.use(express.json());

  const paywall = options.skipPaywall ? NO_PAYWALL : createToolPaywall(options.paywall);
  const mcpServer = createTouchstoneMcpServer({
    settlementReader: options.settlementReader ?? new StubSettlementReader(),
    attestationPrivateKeyHex: options.attestationPrivateKeyHex,
    printsDirPath: options.printsDirPath,
  });

  app.post("/mcp", paywall, async (req: Request, res: Response) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
    });
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      // Otherwise an internal transport error surfaces as a bare 500 with nothing in the
      // response body and nothing logged — impossible to debug from the outside.
      console.error("MCP transport error:", err);
      if (!res.headersSent) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  return app;
}

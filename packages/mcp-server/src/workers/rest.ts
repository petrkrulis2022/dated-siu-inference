import { Hono, type Context } from "hono";
import { TOOL_PRICES, type createToolPaywall } from "../paywall.js";
import { PROFILES, type NetworkProfile } from "../networks.js";
import { toolArgumentsAreValid } from "../tools/schemas.js";
import { TASK_CLASSES } from "../tools/get-quote.js";
import { SUPPORTED_VERIFY_RECEIPT_CHAINS } from "../tools/verify-receipt.js";
import { WINDOW_DAYS_ALLOWED } from "../tools/cost-per-correct-answer.js";
import { runTool, type ToolDeps, type ToolName } from "../tools/run.js";
import { createNodeShim } from "./node-shim.js";
import { buildOpenApi, wellKnownX402 } from "./openapi.js";
import { buildSkillMd } from "./skill.js";
import { channelFrom } from "./channel.js";
import { withBazaar } from "./bazaar.js";
import { paymentFrom, type PaymentInfo } from "./record-call.js";
import { siuPricedFrom } from "../siu-price-402.js";
import { ASK_INVALID, ASK_TOOL, askHelp, flattenHeaders, parseAskInput, type AskFn } from "../tools/ask.js";
import { isAddress, isTransactionHash, NOT_LISTED, REFUNDS_PATH, type RefundLookup } from "./refunds.js";
import { awaitPaywall, payerFrom, paywallTimeoutNotice } from "./paywall-deadline.js";
import type { LatePayment } from "./undelivered.js";

type Paywall = ReturnType<typeof createToolPaywall>;

/** Everything the routes need from the outside, so a test can hand in fakes and the Worker the real thing. */
export interface RestDeps<E> {
  profileFor(env: E): Promise<NetworkProfile>;
  paywallFor(profile: NetworkProfile, env: E): Paywall;
  toolDepsFor(env: E): ToolDeps;
  record(
    env: E,
    ctx: ExecutionContextLike,
    tool: string,
    payment: PaymentInfo | undefined,
    selfSettledNetworks: readonly string[],
    /** The listing that brought the call, from ?via= (./channel.ts). */
    channel: string,
  ): void;
  /** One 402 sent, and whether it carried an SIU price (./siu-measures.ts). Optional for tests. */
  recordChallenge?(
    env: E,
    ctx: ExecutionContextLike,
    tool: string,
    profile: NetworkProfile,
    siuPriced: boolean,
    channel: string,
    /** The client's User-Agent, for the weekly 402s-by-agent line. */
    userAgent?: string,
  ): void;
  /** The free ask_touchstone backend for POST /v1/ask (./ask.ts); undefined when not configured. */
  askFor?(env: E, origin: string): AskFn | undefined;
  /** The free refund lookup, GET /v1/refunds (./refunds.ts); undefined when not configured. */
  refundsFor?(env: E): RefundLookup | undefined;
  /**
   * Records a payment the paywall cleared after the route had already answered, and tells the owner
   * (./paywall-deadline.ts, ./undelivered.ts); undefined when not configured.
   */
  latePaymentFor?(env: E): ((late: LatePayment) => Promise<void>) | undefined;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

/** x402 v2: the signed payment rides in this header (Circle's middleware and ../self-settled.ts read the same one). */
const PAYMENT_HEADER = "payment-signature";

export const INVALID_ARGUMENTS: Record<ToolName, string> = {
  get_index: "get_index takes optional string parameters date and version.",
  get_quote: `get_quote needs task_class (one of ${[...TASK_CLASSES].join(", ")}) and model.`,
  convert: "convert needs model, and input_tokens and output_tokens as non-negative integers.",
  verify_receipt: `verify_receipt needs chain (one of ${SUPPORTED_VERIFY_RECEIPT_CHAINS.join(", ")}), tx_hash, and a valid touchstone-quote as quote.`,
  cost_per_correct_answer: `cost_per_correct_answer needs task_class (one of ${[...TASK_CLASSES].join(", ")}); window_days, if given, is one of ${WINDOW_DAYS_ALLOWED.join(", ")}; models, if given, is a list of model ids.`,
};

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The paywall's own refusal, from a 402 body such as `{"error": "..."}`; undefined when there is none. */
function refusalFrom(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) && typeof parsed.error === "string" && parsed.error !== "" ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

/** The named parameters that are present, as strings; a missing one stays missing so validation names it. */
function pick(query: Record<string, string>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = query[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** A query-string token count as the integer it spells; anything else stays text and fails validation. */
function tokenCount(text: string): number | string {
  return /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : text;
}

function queryArgs(tool: ToolName, query: Record<string, string>): Record<string, unknown> {
  switch (tool) {
    case "get_index":
      return pick(query, ["date", "version"]);
    case "get_quote":
      return pick(query, ["task_class", "model"]);
    case "convert": {
      const args = pick(query, ["model"]);
      for (const key of ["input_tokens", "output_tokens"]) {
        const value = query[key];
        if (value !== undefined) args[key] = tokenCount(value);
      }
      return args;
    }
    case "verify_receipt":
      return {};
    case "cost_per_correct_answer": {
      const args = pick(query, ["task_class"]);
      if (query.window_days !== undefined) args.window_days = tokenCount(query.window_days);
      if (query.models !== undefined)
        args.models = query.models
          .split(",")
          .map((m) => m.trim())
          .filter((m) => m !== "");
      return args;
    }
  }
}

/**
 * One tool over HTTP. The same tool glue (../tools/run.ts) and the same paywall as the MCP route, so
 * the prices, the networks, Kite's lane and the settlement log are all unchanged; only the door is
 * different: a plain HTTP route that answers 402 on its own URL, which is what an x402 marketplace
 * lists and probes.
 *
 * Order matters. With no payment attached a paid route always answers 402: a marketplace checker
 * calls it unpaid and with no arguments, and a challenge costs the caller nothing. Once a payment is
 * attached, everything that can be known beforehand is checked BEFORE the paywall settles it, so a
 * call that cannot succeed is refused uncharged (the same rule the MCP route keeps): the arguments
 * and, for get_quote, convert and cost_per_correct_answer, the answer itself, which is then served without computing it twice.
 * verify_receipt's chain read happens after payment, as on MCP.
 */
async function serve<E extends object>(
  d: RestDeps<E>,
  c: Context<{ Bindings: E }>,
  tool: ToolName,
  args: unknown,
): Promise<Response> {
  const profile = await d.profileFor(c.env);
  const config = PROFILES[profile];
  // Where an agent gets stuck (a refusal, an error, a 402), it is told it can ask, free (../tools/ask.ts).
  const origin = new URL(c.req.url).origin;
  const help = d.askFor?.(c.env, origin) ? { help: askHelp(origin) } : {};

  const unavailable = config.unavailableTools[tool];
  if (unavailable) return c.json({ error: unavailable, charged: false, ...help }, 501);

  const toolDeps = d.toolDepsFor(c.env);
  const selfSettled = config.selfSettled.map((n) => n.network);
  // REST calls carry no session: the listing comes from this request's own ?via= alone.
  const channel = channelFrom(c.req.url);

  if (!Object.hasOwn(TOOL_PRICES, tool)) {
    try {
      const value = await runTool(tool, args, toolDeps);
      d.record(c.env, c.executionCtx, tool, undefined, selfSettled, channel);
      return c.json(value as object);
    } catch (err) {
      return c.json({ error: message(err), charged: false, ...help }, 404);
    }
  }

  let precomputed: { value: unknown } | undefined;
  if (c.req.header(PAYMENT_HEADER) !== undefined) {
    if (!toolArgumentsAreValid(tool, args)) {
      return c.json({ error: INVALID_ARGUMENTS[tool], charged: false, ...help }, 400);
    }
    if (tool === "get_quote" || tool === "convert" || tool === "cost_per_correct_answer") {
      try {
        precomputed = { value: await runTool(tool, args, toolDeps) };
      } catch (err) {
        return c.json({ error: message(err), charged: false, ...help }, 422);
      }
    }
  }

  const shim = createNodeShim(c.req.raw, {
    jsonrpc: "2.0",
    id: null,
    method: "tools/call",
    params: { name: tool, arguments: args ?? {} },
  });
  d.paywallFor(profile, c.env)(shim.req, shim.res, shim.next);
  // At most 45 seconds; a payment that clears later is recorded and refunded (./paywall-deadline.ts).
  if (!(await awaitPaywall(shim, c.executionCtx, d.latePaymentFor?.(c.env)))) {
    return c.json(
      { error: paywallTimeoutNotice(origin, payerFrom(shim.req), Boolean(d.refundsFor?.(c.env))), ...help },
      504,
    );
  }

  if (!shim.nextCalled()) {
    const challenge = shim.getResult();
    const status = challenge?.status ?? 402;
    if (status === 402) {
      d.recordChallenge?.(
        c.env,
        c.executionCtx,
        tool,
        profile,
        siuPricedFrom(shim.req) ?? false,
        channel,
        c.req.header("user-agent"),
      );
    }
    // The Bazaar discovery block (./bazaar.ts), so Coinbase's Bazaar and agentic.market can list the route.
    const headers: Record<string, string> = { ...(challenge?.headers as Record<string, string> | undefined) };
    if (status === 402) {
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === "payment-required") {
          headers[name] = withBazaar(String(headers[name]), tool, c.req.method, c.req.url);
        }
      }
    }
    // The x402 terms are in the PAYMENT-REQUIRED header. The body repeats that challenge, decoded, for
    // clients that read it there (x402 Doctor's check, 2026-12-08), says in words where the terms are
    // for an agent reading the response itself, and where to ask (2026-12-06). When a payment was
    // attached and refused, `error` keeps the paywall's own reason instead: it may say the payment went
    // out without its result, and what happens next (./refunds.ts, 2026-12-07).
    const mirrored = status === 402 ? challengeFrom(headers) : undefined;
    const refusal =
      c.req.header(PAYMENT_HEADER) !== undefined
        ? (refusalFrom(challenge?.body) ??
          (typeof mirrored?.error === "string" && mirrored.error !== "" ? mirrored.error : undefined))
        : undefined;
    if (status === 402 && (help.help || mirrored)) {
      return new Response(
        JSON.stringify({
          ...mirrored,
          error:
            refusal ??
            (mirrored
              ? "Payment required: the PAYMENT-REQUIRED header (x402 version 2), repeated in this body as accepts, lists how to pay for this call."
              : "Payment required: the PAYMENT-REQUIRED header (x402 version 2) lists how to pay for this call."),
          ...help,
        }),
        {
          status,
          headers: {
            ...headers,
            "content-type": "application/json",
            "x-touchstone-network-profile": profile,
          },
        },
      );
    }
    return new Response(challenge?.body ?? "", {
      status,
      headers: { ...headers, "x-touchstone-network-profile": profile },
    });
  }

  // The payment has cleared: it is recorded whether or not the tool then succeeds, as on MCP.
  d.record(c.env, c.executionCtx, tool, paymentFrom(shim.req), selfSettled, channel);
  const receipt = shim.responseHeaders()["PAYMENT-RESPONSE"];
  if (receipt) c.header("PAYMENT-RESPONSE", receipt);
  c.header("Cache-Control", "no-store");

  try {
    const value = precomputed ? precomputed.value : await runTool(tool, args, toolDeps);
    return c.json(value as object);
  } catch (err) {
    return c.json({ error: message(err), charged: true, ...help }, 422);
  }
}

/**
 * The decoded PAYMENT-REQUIRED challenge (x402 v2 PaymentRequired: x402Version, resource, accepts,
 * extensions), for the 402 body; undefined when the header is absent or is not base64 JSON.
 */
function challengeFrom(headers: Record<string, string>): Record<string, unknown> | undefined {
  const name = Object.keys(headers).find((n) => n.toLowerCase() === "payment-required");
  if (!name) return undefined;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(String(headers[name]), "base64").toString("utf8"));
    return isRecord(decoded) && Array.isArray(decoded.accepts) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

async function bodyArgs<E extends object>(c: Context<{ Bindings: E }>): Promise<unknown> {
  const body: unknown = await c.req.json().catch(() => undefined);
  return isRecord(body) ? body : undefined;
}

/**
 * The REST door to the five tools, plus the OpenAPI document describing it. Mounted next to the MCP
 * route by ./index.ts; nothing here changes how /mcp behaves.
 */
export function createRestApp<E extends object>(d: RestDeps<E>): Hono<{ Bindings: E }> {
  const app = new Hono<{ Bindings: E }>();

  app.get("/v1/index", (c) => serve(d, c, "get_index", queryArgs("get_index", c.req.query())));

  app.get("/v1/quote", (c) => serve(d, c, "get_quote", queryArgs("get_quote", c.req.query())));
  app.post("/v1/quote", async (c) => serve(d, c, "get_quote", await bodyArgs(c)));

  app.get("/v1/convert", (c) => serve(d, c, "convert", queryArgs("convert", c.req.query())));
  app.post("/v1/convert", async (c) => serve(d, c, "convert", await bodyArgs(c)));

  app.post("/v1/verify-receipt", async (c) => serve(d, c, "verify_receipt", await bodyArgs(c)));

  app.get("/v1/cost-per-correct-answer", (c) =>
    serve(d, c, "cost_per_correct_answer", queryArgs("cost_per_correct_answer", c.req.query())),
  );
  app.post("/v1/cost-per-correct-answer", async (c) =>
    serve(d, c, "cost_per_correct_answer", await bodyArgs(c)),
  );

  // The free ask_touchstone tool over HTTP (../tools/ask.ts): an agent's question or feedback, answered
  // by the Touchstone Assay assistant and kept for the team. Not behind the paywall: it has no price.
  app.post("/v1/ask", async (c) => {
    const ask = d.askFor?.(c.env, new URL(c.req.url).origin);
    if (!ask) return c.json({ error: "Questions are not offered on this server." }, 503);
    const input = parseAskInput(await bodyArgs(c));
    if (!input) return c.json({ error: ASK_INVALID }, 400);
    const answer = await ask(input, flattenHeaders(Object.fromEntries(c.req.raw.headers.entries())));
    d.record(c.env, c.executionCtx, ASK_TOOL, undefined, [], channelFrom(c.req.url));
    c.header("Cache-Control", "no-store");
    const status =
      answer.status === "answered" ? 200 : answer.status === "invalid" ? 400 : answer.status === "limited" ? 429 : 503;
    return c.json(answer, status);
  });

  // The free refund lookup (./refunds.ts): where a payment that settled without its result stands, and
  // the refund's own transaction once sent. By transaction, or every such payment from one address.
  app.get(`${REFUNDS_PATH}/:transaction`, async (c) => {
    const lookup = d.refundsFor?.(c.env);
    if (!lookup) return c.json({ error: "The refund lookup is not offered on this server." }, 503);
    const transaction = c.req.param("transaction");
    if (!isTransactionHash(transaction)) {
      return c.json({ error: "transaction must be a 0x-prefixed 32-byte transaction hash." }, 400);
    }
    c.header("Cache-Control", "no-store");
    let found;
    try {
      found = await lookup.byTransaction(transaction);
    } catch {
      return c.json({ error: "The refund lookup cannot answer right now." }, 503);
    }
    return found ? c.json(found) : c.json({ error: NOT_LISTED }, 404);
  });
  app.get(REFUNDS_PATH, async (c) => {
    const lookup = d.refundsFor?.(c.env);
    if (!lookup) return c.json({ error: "The refund lookup is not offered on this server." }, 503);
    const payer = c.req.query("payer") ?? "";
    if (!isAddress(payer)) {
      return c.json({ error: "payer must be a 0x-prefixed 20-byte address." }, 400);
    }
    c.header("Cache-Control", "no-store");
    try {
      return c.json({ payments: await lookup.byPayer(payer) });
    } catch {
      return c.json({ error: "The refund lookup cannot answer right now." }, 503);
    }
  });

  // An icon at the API root, which x402 explorers show beside the listing: the prints site's own.
  app.get("/favicon.ico", (c) => c.redirect(FAVICON_URL, 301));

  const openApiFor = async (c: Context<{ Bindings: E }>) => {
    const profile = await d.profileFor(c.env);
    const origin = new URL(c.req.url).origin;
    return buildOpenApi({
      profile,
      origin,
      ask: Boolean(d.askFor?.(c.env, origin)),
      refunds: Boolean(d.refundsFor?.(c.env)),
    });
  };

  app.get("/openapi.json", async (c) => {
    c.header("Cache-Control", "public, max-age=60");
    return c.json(await openApiFor(c));
  });

  // The paid routes as a plain list, the fallback x402scan's discovery reads after /openapi.json.
  app.get("/.well-known/x402", async (c) => {
    c.header("Cache-Control", "public, max-age=60");
    return c.json(wellKnownX402(await openApiFor(c)));
  });

  // A Markdown page an agent can be pointed at to learn the routes, prices and how to pay (./skill.ts).
  const skill = async (c: Context<{ Bindings: E }>) => {
    c.header("Cache-Control", "public, max-age=60");
    c.header("Content-Type", "text/markdown; charset=utf-8");
    return c.body(buildSkillMd(await openApiFor(c)));
  };
  app.get("/skill.md", skill);
  app.get("/llms.txt", skill);

  return app;
}

/** Where /favicon.ico points: the prints site's icon (site/static/favicon.png). */
export const FAVICON_URL = "https://prints.touchstoneassay.com/favicon.png";

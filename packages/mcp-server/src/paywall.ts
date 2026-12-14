import { createGatewayMiddleware } from "@circle-fin/x402-batching/server";
import type { NextFunction, Request, Response } from "express";
import { loadSellerAddressFromEnv } from "./env.js";
import {
  withSelfSettledNetworks,
  type SelfSettledNetwork,
  type SelfSettler,
} from "./self-settled.js";
import { toolArgumentsAreValid } from "./tools/schemas.js";
import { DATED_SIU_PHRASE, PAID_TOOL_PRICES_USD } from "@touchstone/print";
import { withSiuPrice, type SiuPricing } from "./siu-price-402.js";

/**
 * build1-spec.md §9's three paid-tool prices, in the "$0.001" form Circle's middleware takes. The
 * one source is @touchstone/print's PAID_TOOL_PRICES_USD, shared with the site's mcp.json, llms.txt
 * and for-agents page. get_index is deliberately absent — it is never looked up here, which is what
 * keeps it free (see ../tools/get-index.ts's header comment).
 */
export const TOOL_PRICES: Record<string, string> = Object.fromEntries(
  Object.entries(PAID_TOOL_PRICES_USD).map(([tool, usd]) => [tool, `$${usd}`]),
);

export interface PaywallOptions {
  sellerAddress?: string;
  networks?: string | string[];
  facilitatorUrl?: string;
  /** Extra headers sent on every request to Circle's Gateway (e.g. an Authorization header). */
  headers?: Record<string, string>;
  /**
   * Networks Circle's Gateway does not cover (Kite), settled by this server itself — see
   * ./self-settled.ts. Absent means the paywall is exactly Circle's, unchanged.
   */
  selfSettled?: {
    networks: SelfSettledNetwork[];
    settlers: Record<string, SelfSettler>;
    /** Whether a 402 offers a network right now (the standard route's cost guard). */
    offered?: (network: string) => Promise<boolean>;
  };
  /**
   * States each 402's price in mSIU too, at the latest Commodity print (./siu-price-402.ts). Absent
   * means 402s carry the USDC amounts only.
   */
  siuPricing?: SiuPricing;
}

export type ToolMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
) => void | Promise<void>;

/** Reads the tool name out of a parsed JSON-RPC `tools/call` request body, or undefined for
 * anything else (a malformed body, a different method, a missing/non-string tool name). */
export function extractToolCallName(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  if (record.method !== "tools/call") {
    return undefined;
  }
  const params = record.params;
  if (typeof params !== "object" || params === null) {
    return undefined;
  }
  const name = (params as Record<string, unknown>).name;
  return typeof name === "string" ? name : undefined;
}

/** The `params.arguments` of a JSON-RPC `tools/call`, exactly as sent (undefined if absent). */
export function extractToolCallArguments(body: unknown): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  const params = (body as Record<string, unknown>).params;
  if (typeof params !== "object" || params === null) return undefined;
  return (params as Record<string, unknown>).arguments;
}

/**
 * Every MCP tool call is the same JSON-RPC shape hitting one POST /mcp route — the tool being
 * called is `params.name` inside the body, not the URL — so `gateway.require(price)` (Circle's
 * per-route Express middleware) can't be bound to a route per tool the way its own docs show.
 * Instead: build one priced middleware per paid tool up front, and dispatch to the right one (or
 * to neither) by inspecting the already-parsed JSON-RPC body before the MCP transport ever sees
 * the request. A `tools/call` for an unpriced tool (get_index) or any non-tools/call message
 * (initialize, tools/list, ...) skips payment checking entirely.
 *
 * Takes `requireFn` as a parameter — the dispatch *routing* logic (which tool needs which
 * middleware, and the free-tool bypass) is what's actually worth unit-testing precisely;
 * `paywall.test.ts` injects a fake `requireFn` so those tests never touch Circle's real gateway
 * client. `createToolPaywall` below is the thin production wiring that supplies the real one.
 *
 * `argumentsAreValid` (production: ./tools/schemas.ts) keeps a buyer from paying for a call the
 * MCP layer will reject: a paid tool whose arguments fail its schema goes through unpaid, and the
 * MCP layer answers with its own validation error — no tool work runs, so nothing is given away.
 */
export function createDispatcher(
  requireFn: (price: string) => ToolMiddleware,
  prices: Record<string, string> = TOOL_PRICES,
  argumentsAreValid: (tool: string, args: unknown) => boolean = () => true,
) {
  const middlewareByTool = new Map(
    Object.entries(prices).map(([tool, price]) => [tool, requireFn(price)] as const),
  );

  return function dispatchPaywall(req: Request, res: Response, next: NextFunction): void {
    const toolName = extractToolCallName(req.body);
    const middleware = toolName ? middlewareByTool.get(toolName) : undefined;
    if (!middleware || !argumentsAreValid(toolName as string, extractToolCallArguments(req.body))) {
      next();
      return;
    }
    void middleware(req, res, next);
  };
}

/**
 * The description every 402 challenge carries (x402 `resource.description`): what x402 explorers such
 * as x402scan show for each paid route, so it is public copy in the listings' own words. Until
 * 2026-11-30 it read "Touchstone Assay — Dated SIU pricing tools (build1-spec.md §9)", an internal
 * reference that x402scan displayed as is.
 */
export const PAYMENT_DESCRIPTION = `Touchstone Assay: Dated SIU, ${DATED_SIU_PHRASE}. Quotes, conversions and cost per correct answer by model, paid per call in USDC.`;

/**
 * `argumentsAreValid` defaults to the tools' own schemas (./tools/schemas.ts), so an MCP call that
 * would be rejected goes through unpaid. The REST routes (./workers/rest.ts) pass `() => true`: they
 * do that check themselves, and only once a payment is attached, because a marketplace's checker
 * calls a paid route unpaid and with no arguments and must still be shown the 402 challenge.
 */
export function createToolPaywall(
  options: PaywallOptions = {},
  argumentsAreValid: (tool: string, args: unknown) => boolean = toolArgumentsAreValid,
) {
  const sellerAddress = options.sellerAddress ?? loadSellerAddressFromEnv();
  const gateway = createGatewayMiddleware({
    sellerAddress,
    networks: options.networks,
    facilitatorUrl: options.facilitatorUrl,
    headers: options.headers,
    description: PAYMENT_DESCRIPTION,
  });

  const circle = (price: string) => gateway.require(price) as ToolMiddleware;
  const selfSettled = options.selfSettled;
  const offers =
    !selfSettled || selfSettled.networks.length === 0
      ? circle
      : (price: string) =>
          withSelfSettledNetworks(price, circle(price), {
            networks: selfSettled.networks,
            settlers: selfSettled.settlers,
            payTo: sellerAddress,
            ...(selfSettled.offered ? { offered: selfSettled.offered } : {}),
            description: PAYMENT_DESCRIPTION,
          });
  // The SIU price goes on last, so it prices every offer in the finished 402, Kite's included.
  const siuPricing = options.siuPricing;
  const priced = siuPricing ? (price: string) => withSiuPrice(offers(price), siuPricing) : offers;
  return createDispatcher(priced, TOOL_PRICES, argumentsAreValid);
}

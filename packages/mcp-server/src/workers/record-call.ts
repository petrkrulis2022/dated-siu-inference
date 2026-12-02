import { logToolCall } from "./analytics.js";
import { countCall, utcDay } from "./calls-daily.js";
import { logSettlement, routeFor, type SettlementRoute } from "./settlement-log.js";
import { logSettlementCost } from "./route-guard.js";
import type { WorkerEnv } from "./worker-env.js";

/** What a cleared payment leaves on the request: set by Circle's middleware, or by ../self-settled.ts. */
export interface PaymentInfo {
  payer?: string;
  amount?: string;
  network?: string;
  transaction?: string;
  /** Set by ../self-settled.ts for a payment it settled: by a facilitator or this server's own key. */
  route?: SettlementRoute;
  gasUsed?: string;
  effectiveGasPriceWei?: string;
}

/** The payment a paywall attached to the (shimmed) request, if any. */
export function paymentFrom(req: unknown): PaymentInfo | undefined {
  return (req as { payment?: PaymentInfo }).payment;
}

/**
 * Observability for one served call, shared by the MCP route and the REST routes: a usage data point
 * and a daily per-listing count (./calls-daily.ts, for the weekly report) for every call, and a
 * settlement-log row for every PAID one. It must never be able to break the actual service — a write
 * failure, or a binding being unavailable at all, is logged and swallowed, never thrown. The D1
 * writes happen after the response is on its way (waitUntil).
 */
export function recordCall(
  env: Pick<WorkerEnv, "USAGE" | "SETTLEMENTS">,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  tool: string,
  payment: PaymentInfo | undefined,
  selfSettledNetworks: readonly string[],
  /** The listing that brought the call, from ?via= (./channel.ts). */
  channel: string = "direct",
): void {
  try {
    logToolCall(env.USAGE, tool, payment?.payer, channel);
  } catch (err) {
    console.error("usage logging failed:", err);
  }

  ctx.waitUntil(
    countCall(
      env.SETTLEMENTS,
      { day: utcDay(new Date()), tool, via: channel, kind: payment?.network ? "paid" : "free" },
      (err) => console.error("call count write failed:", err),
    ),
  );

  if (payment?.network) {
    ctx.waitUntil(
      logSettlement(
        env.SETTLEMENTS,
        {
          tool,
          network: payment.network,
          route: payment.route ?? routeFor(payment.network, selfSettledNetworks),
          amount: payment.amount ?? "",
          payer: payment.payer ?? "",
          reference: payment.transaction ?? "",
          at: new Date().toISOString(),
          via: channel,
        },
        (err) => console.error("settlement log write failed:", err),
      ),
    );
    if (payment.route === "facilitator" || payment.route === "self-settled") {
      // The standard route's (and Kite's) cost per payment: gas and the facilitator fee (./route-guard.ts).
      ctx.waitUntil(
        logSettlementCost(
          env.SETTLEMENTS as never,
          {
            reference: payment.transaction ?? "",
            network: payment.network,
            settledBy: payment.route === "facilitator" ? "facilitator" : "self",
            ...(payment.gasUsed ? { gasUsed: payment.gasUsed } : {}),
            ...(payment.effectiveGasPriceWei ? { effectiveGasPriceWei: payment.effectiveGasPriceWei } : {}),
          },
          { onError: (err) => console.error("settlement cost write failed:", err) },
        ),
      );
    }
  }
}

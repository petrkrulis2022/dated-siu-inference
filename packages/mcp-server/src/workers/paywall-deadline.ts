import { authorizationOf } from "../payment-guards.js";
import type { PaymentPayload } from "../self-settled.js";
import { paymentFrom } from "./record-call.js";
import { REFUNDS_PATH } from "./refunds.js";
import type { LatePayment } from "./undelivered.js";

/**
 * How long a route waits for the paywall: room for the standard route's guard, which ends its own
 * work within 38 seconds (../payment-guards.ts GUARD_BUDGET_MS), and for recording what it could not
 * confirm. Circle's Gateway calls have no limit of their own, so this one is theirs.
 */
export const PAYWALL_TIMEOUT_MS = 45_000;

/** The part of ./node-shim.ts's shim this needs. */
export interface PaywallRun {
  req: unknown;
  settled: Promise<void>;
  nextCalled(): boolean;
}

interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * Waits for the paywall, at most `ms`; true when it finished in time (2026-12-14).
 *
 * When it did not, the paywall's work is not dropped. A settlement may already be under way (Circle's
 * Gateway settle has no time limit), and until now the route answered "nothing was delivered" while
 * that work was left to whatever the runtime allowed after the reply: a payment it then took was not
 * recorded anywhere. Now the work is kept alive after the reply (waitUntil), and a payment it clears
 * after all goes to `onLate`, which records it as paid without its result and tells the owner
 * (./undelivered.ts). A payment it refuses needs nothing: nothing was taken, or the standard route's
 * guard has already recorded the settlement it could not confirm.
 */
export async function awaitPaywall(
  run: PaywallRun,
  ctx: WaitUntil,
  onLate: ((late: LatePayment) => Promise<void>) | undefined,
  ms: number = PAYWALL_TIMEOUT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const inTime = await Promise.race([
    run.settled.then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]);
  clearTimeout(timer);
  if (inTime) return true;

  console.warn(
    `[paywall] no answer within ${ms} ms; the buyer was told, the payment is followed after the reply`,
  );
  ctx.waitUntil(
    run.settled
      .then(async () => {
        if (!run.nextCalled()) {
          console.warn("[paywall] answered after the time limit: the payment was not taken");
          return;
        }
        const late = latePaymentFrom(run.req);
        console.error(
          `[paywall] a payment cleared after the time limit, its result not served: ${late?.transaction ?? "no transaction on the request"}`,
        );
        if (late && onLate) await onLate(late);
      })
      .catch((err: unknown) => console.error("[paywall] following a late payment failed:", err)),
  );
  return false;
}

/** The buyer's signed payment (x402 v2 PAYMENT-SIGNATURE, base64 JSON), or undefined. */
function signedPayment(req: unknown): PaymentPayload | undefined {
  const header = (req as { headers?: Record<string, unknown> }).headers?.["payment-signature"];
  if (typeof header !== "string" || header === "") return undefined;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    return typeof decoded === "object" && decoded !== null
      ? (decoded as PaymentPayload)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The paying address from the buyer's signed authorization, when there is one. */
export function payerFrom(req: unknown): string | undefined {
  const signed = signedPayment(req);
  return signed ? authorizationOf(signed)?.from : undefined;
}

/**
 * What a cleared payment left on the request, completed from the buyer's own signed terms (the
 * asset, the address paid and the amount signed for). Undefined when no payment was attached.
 */
export function latePaymentFrom(req: unknown): LatePayment | undefined {
  const payment = paymentFrom(req);
  if (!payment?.transaction || !payment.network) return undefined;
  const accepted = ((signedPayment(req) as { accepted?: Record<string, unknown> } | undefined)
    ?.accepted ?? {}) as Record<string, unknown>;
  const text = (value: unknown) =>
    typeof value === "string" || typeof value === "number" ? String(value) : "";
  return {
    transaction: payment.transaction,
    payer: payment.payer || payerFrom(req) || "",
    network: payment.network,
    asset: text(accepted.asset),
    payTo: text(accepted.payTo),
    amount: text(accepted.amount) || payment.amount || "",
  };
}

/**
 * The reply when the paywall did not finish in time. It no longer says "nothing was delivered" as if
 * nothing was charged: a settlement may still complete, and if it does the buyer is refunded.
 */
export function paywallTimeoutNotice(
  origin: string,
  payer: string | undefined,
  refundsLookup: boolean,
): string {
  const status = refundsLookup
    ? ` Its status: GET ${origin}${REFUNDS_PATH}?payer=${payer ?? "<your paying address>"}.`
    : "";
  return (
    `The payment did not complete within ${PAYWALL_TIMEOUT_MS / 1000} seconds, so the result of this call was not served. ` +
    `If the payment goes through after all, it is recorded and refunded in full to the paying address.${status} ` +
    `A new payment for this call is a separate purchase.`
  );
}

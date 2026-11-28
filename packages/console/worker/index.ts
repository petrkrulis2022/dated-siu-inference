import { PAYMENTS_SQL, summarisePayments, type PaymentRow } from "../server/lib/payments.js";

/**
 * The console's one server-side piece: a Cloudflare Pages function ("advanced mode": this file is
 * built to dist/web/_worker.js) that answers GET /api/payments from the settlement log, a D1
 * database, so the Payments tab shows today's paid calls without any rebuild. Everything else is the
 * static console, which this function never touches (_routes.json sends only /api/payments here).
 *
 * Read-only by construction: the only statement it can run is PAYMENTS_SQL, a constant SELECT, and
 * nothing in the request reaches the database. The console sits behind Cloudflare Access on both its
 * addresses, and the database is bound to the PRODUCTION deployment only, so a preview deployment
 * cannot read payments even if its login were ever removed.
 */

interface D1Like {
  prepare(sql: string): { all(): Promise<{ results: unknown[] }> };
}

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** the settlement log (D1 "touchstone-settlements"); bound to production only */
  SETTLEMENTS?: D1Like;
}

const json = (body: unknown, status: number, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

async function payments(env: Env): Promise<Response> {
  if (!env.SETTLEMENTS) {
    return json({ error: "The payment log is not connected to this deployment." }, 503);
  }
  let rows: PaymentRow[];
  try {
    rows = (await env.SETTLEMENTS.prepare(PAYMENTS_SQL).all()).results as PaymentRow[];
  } catch {
    // No detail: the failure text can name the database and its tables.
    return json({ error: "The payment log could not be read just now." }, 502);
  }
  return json(summarisePayments(rows), 200);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/api/payments") return env.ASSETS.fetch(request);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "Method not allowed." }, 405, { allow: "GET, HEAD" });
    }
    return payments(env);
  },
};

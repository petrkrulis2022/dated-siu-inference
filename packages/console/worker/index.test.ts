import { describe, expect, it } from "vitest";
import { PAYMENTS_SQL, type PaymentRow } from "../server/lib/payments.js";
import worker from "./index.js";

const ROW: PaymentRow = {
  id: 1, at: "2026-11-26T17:04:53.812Z", tool: "get_quote", network: "eip155:8453", route: "gateway-batched",
  amount: "1000", payer: "0x22e2f3427ffbf5d453649824c7bfcb6c8f12d743", reference: "ref-1", batch_tx: null, traffic: "internal", via: null,
};

function fakeEnv(opts: { rows?: PaymentRow[]; fail?: boolean; noDb?: boolean } = {}) {
  const prepared: string[] = [];
  const assets: string[] = [];
  const env = {
    ASSETS: { fetch: async (req: Request) => (assets.push(new URL(req.url).pathname), new Response("static asset", { status: 200 })) },
    ...(opts.noDb
      ? {}
      : {
          SETTLEMENTS: {
            prepare: (sql: string) => (
              prepared.push(sql),
              { all: async () => { if (opts.fail) throw new Error("D1 exploded: secret internals"); return { results: opts.rows ?? [ROW] }; } }
            ),
          },
        }),
  };
  return { env, prepared, assets };
}

const call = (path: string, env: ReturnType<typeof fakeEnv>["env"], init?: RequestInit) =>
  worker.fetch(new Request(`https://console.example${path}`, init), env);

describe("the console's Payments function", () => {
  it("answers GET /api/payments with the figures from the settlement log, never cached", async () => {
    const { env } = fakeEnv();
    const res = await call("/api/payments", env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { mainnet: { calls: number; usdc: string }; latest: { payer: string }[] };
    expect(body.mainnet).toMatchObject({ calls: 1, usdc: "0.001000" });
    expect(body.latest[0]!.payer).toBe(ROW.payer);
  });

  it("runs exactly one fixed SELECT and nothing the request says reaches the database", async () => {
    const { env, prepared } = fakeEnv();
    await call("/api/payments?tool=x%27%3B%20DROP%20TABLE%20settlements&limit=999999", env);
    expect(prepared).toEqual([PAYMENTS_SQL]);
    expect(prepared[0]).toMatch(/^SELECT /);
  });

  it("refuses anything but GET, without touching the database", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const { env, prepared } = fakeEnv();
      const res = await call("/api/payments", env, { method, body: method === "DELETE" ? undefined : "{}" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(prepared).toEqual([]);
    }
  });

  it("says plainly when the database is not connected to this deployment, as on a preview", async () => {
    const { env } = fakeEnv({ noDb: true });
    const res = await call("/api/payments", env);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/not connected/i);
  });

  it("answers a failing database with a plain 502 that leaks nothing of the failure", async () => {
    const { env } = fakeEnv({ fail: true });
    const res = await call("/api/payments", env);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toMatch(/exploded|secret/);
    expect(JSON.parse(text).error).toMatch(/could not be read/i);
  });

  it("hands every other path to the static site untouched", async () => {
    const { env, assets, prepared } = fakeEnv();
    const res = await call("/api/prints", env);
    expect(await res.text()).toBe("static asset");
    await call("/", env);
    await call("/api/payments/extra", env);
    expect(assets).toEqual(["/api/prints", "/", "/api/payments/extra"]);
    expect(prepared).toEqual([]);
  });
});

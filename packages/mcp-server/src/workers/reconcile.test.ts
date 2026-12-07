import { describe, expect, it, vi } from "vitest";
import { UNDELIVERED_RECHECK_CRON } from "./undelivered.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DAILY_RECONCILE_CRON,
  FILL_BATCH_TX_SQL,
  GATEWAY_API_MAINNET,
  GATEWAY_API_TESTNET,
  UNRECONCILED_SQL,
  reconcileGatewayBatches,
} from "./reconcile.js";

const NOW = new Date("2026-12-03T03:37:00Z");
const TX = `0x${"38ae".repeat(16)}`;

function fakeDb(rows: { id: number; network: string; reference: string }[]) {
  const updates: unknown[][] = [];
  const selects: unknown[][] = [];
  return {
    updates,
    selects,
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        all: async <T>() => {
          selects.push([sql, ...args]);
          return { results: rows as T[] };
        },
        run: async () => {
          updates.push([sql, ...args]);
          return {};
        },
      }),
    }),
  };
}

describe("reconcileGatewayBatches", () => {
  it("fills batch_tx from Circle's transfer record once the batch completed, and only then", async () => {
    const db = fakeDb([
      { id: 1, network: "eip155:5042", reference: "arc-done" },
      { id: 2, network: "eip155:8453", reference: "base-batched" },
      { id: 3, network: "eip155:8453", reference: "base-failed" },
      { id: 4, network: "eip155:84532", reference: "sepolia-done" },
      { id: 5, network: "eip155:8453", reference: "base-404" },
    ]);
    const records: Record<string, { status: number; body: unknown }> = {
      "arc-done": { status: 200, body: { status: "completed", txHash: TX } },
      "base-batched": { status: 200, body: { status: "batched" } },
      "base-failed": { status: 200, body: { status: "failed" } },
      "sepolia-done": { status: 200, body: { status: "completed", txHash: TX } },
      "base-404": { status: 404, body: {} },
    };
    const urls: string[] = [];
    const fetch = vi.fn(async (url: string) => {
      urls.push(url);
      const id = decodeURIComponent(url.split("/").pop() as string);
      const r = records[id] as { status: number; body: unknown };
      return new Response(JSON.stringify(r.body), { status: r.status });
    });

    const result = await reconcileGatewayBatches(db, { fetch, now: NOW });

    expect(result).toEqual({ checked: 5, filled: 2, pending: 1, failed: ["base-failed"], errors: 1 });
    expect(db.updates).toEqual([
      [FILL_BATCH_TX_SQL, TX, 1],
      [FILL_BATCH_TX_SQL, TX, 4],
    ]);
    // Mainnet networks ask Circle's mainnet API; Base Sepolia the testnet one. No credential is sent.
    expect(urls[0]).toBe(`${GATEWAY_API_MAINNET}/x402/transfers/arc-done`);
    expect(urls[3]).toBe(`${GATEWAY_API_TESTNET}/x402/transfers/sepolia-done`);
    for (const call of fetch.mock.calls) expect(call).toHaveLength(1);
  });

  it("asks only for Gateway rows still empty and at least 15 minutes old", async () => {
    const db = fakeDb([]);
    await reconcileGatewayBatches(db, { fetch: vi.fn(), now: NOW });
    expect(db.selects[0]).toEqual([UNRECONCILED_SQL, "2026-12-03T03:22:00.000Z", 200]);
    expect(UNRECONCILED_SQL).toContain("route = 'gateway-batched'");
    expect(FILL_BATCH_TX_SQL).toContain("(batch_tx IS NULL OR batch_tx = '')");
  });

  it("refuses a txHash that is not a transaction hash, and never throws", async () => {
    const db = fakeDb([{ id: 1, network: "eip155:8453", reference: "x" }]);
    const odd = vi.fn(async () => new Response(JSON.stringify({ status: "completed", txHash: "pending" })));
    expect((await reconcileGatewayBatches(db, { fetch: odd, now: NOW })).pending).toBe(1);
    expect(db.updates).toEqual([]);

    const broken = vi.fn(async () => {
      throw new Error("network");
    });
    expect((await reconcileGatewayBatches(db, { fetch: broken, now: NOW })).errors).toBe(1);
    expect(await reconcileGatewayBatches(undefined)).toEqual({ checked: 0, filled: 0, pending: 0, failed: [], errors: 0 });
  });
});

describe("the schedule", () => {
  it("wrangler.jsonc runs the job daily, beside the Monday report and the 15-minute re-check", () => {
    const config = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../wrangler.jsonc"), "utf8");
    expect(config).toContain(`"crons": ["7 7 * * 1", "${DAILY_RECONCILE_CRON}", "${UNDELIVERED_RECHECK_CRON}"]`);
  });
});

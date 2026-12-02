import { describe, expect, it } from "vitest";
import type { Print } from "@touchstone/sdk";
import { cachedPublisherReader, mapWithConcurrency, verifyPrintOnChain, withRetry } from "./verify-print.js";

function fakePrint(overrides: Partial<Print> = {}): Print {
  return {
    version: "SIU-2026a",
    print_id: "2026-08-17",
    date: "2026-08-17",
    status: "provisional",
    basket_costs: [{ model_id: "m1", cost_usd: "0.01" }],
    weights: { source: "equal", values: [{ model_id: "m1", weight: "1" }] },
    dated_siu: "0.01",
    exchange_rate_table: [
      { model_id: "m1", usd_per_siu: "0.01", spread_to_index: "0", siu_per_usd: "100" },
    ],
    sensitivity_block: [{ policy_variant: "baseline", dated_siu: "0.01", delta: "0" }],
    rounding: {
      dated_siu_dp: 4,
      basket_cost_dp: 6,
      usd_per_siu_dp: 4,
      spread_dp: 4,
      siu_per_usd_dp: 1,
      mode: "ROUND_HALF_UP",
      siu_per_usd_mode: "ROUND_DOWN",
    },
    cost_of_production_usd: "3.00",
    price_snapshot_ref: "price-snapshot-openrouter-x.json",
    methodology_version: "v0",
    signature: `0x${"1".repeat(128)}`,
    public_key: `0x${"2".repeat(66)}`,
    ...overrides,
  } as Print;
}

describe("verifyPrintOnChain", () => {
  it("reports a resolveOptions failure the same honest way a chain-read failure already is — never throws past the caller", async () => {
    const print = fakePrint();
    const result = await verifyPrintOnChain(print, () => {
      throw new Error("ARC_TESTNET_RPC_URL is not set — source .env before starting the console.");
    });
    expect(result.verified).toBe(false);
    expect(result.anchored).toBe(false);
    expect(result.error).toMatch(/ARC_TESTNET_RPC_URL/);
    // The print's own self-check (schema/signature) still runs — resolveOptions failing only
    // means the chain-side half of verification couldn't happen, not that nothing was checked.
    expect(result.schemaValid).toBe(true);
  });
});

describe("withRetry", () => {
  it("waits out a few failures and returns the read", async () => {
    let calls = 0;
    const value = await withRetry(async () => {
      calls += 1;
      if (calls < 4) throw new Error("429 Too Many Requests");
      return "ok";
    }, 5, 1);
    expect(value).toBe("ok");
    expect(calls).toBe(4);
  });

  it("gives up after its attempts with the last error", async () => {
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls += 1;
        throw new Error(`fail ${calls}`);
      }, 3, 1),
    ).rejects.toThrow("fail 3");
    expect(calls).toBe(3);
  });
});

describe("cachedPublisherReader", () => {
  it("reads the publisher once per chain and contract, however many prints ask", async () => {
    const reads: string[] = [];
    const read = cachedPublisherReader(async (rpc, address) => (reads.push(`${rpc}|${address}`), "0xpublisher"));
    await Promise.all([read("rpc-a", "0xAbC"), read("rpc-a", "0xabc"), read("rpc-a", "0xabc"), read("rpc-b", "0xabc")]);
    expect(reads).toEqual(["rpc-a|0xAbC", "rpc-b|0xabc"]);
  });

  it("does not keep a failed read, so the next print tries again", async () => {
    let calls = 0;
    const read = cachedPublisherReader(async () => {
      calls += 1;
      if (calls === 1) throw new Error("timeout");
      return "0xpublisher";
    });
    await expect(read("rpc", "0x1")).rejects.toThrow("timeout");
    await new Promise((r) => setTimeout(r, 0));
    await expect(read("rpc", "0x1")).resolves.toBe("0xpublisher");
    expect(calls).toBe(2);
  });
});

describe("mapWithConcurrency", () => {
  it("keeps the items' order and never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapWithConcurrency([5, 1, 4, 2, 3, 0], 2, async (n) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, n));
      running -= 1;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 0]);
    expect(peak).toBe(2);
  });

  it("handles no items", async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  affordable,
  cdpFeeUsd,
  createRouteGuard,
  emailAlerts,
  logSettlementCost,
  monthStart,
  weiToUsd,
  type AlertSink,
} from "./route-guard.js";

const NOW = new Date("2026-12-02T12:00:00Z");

function fakeDb(opts: { facilitatorCount?: number; gas?: string[] } = {}) {
  const runs: { sql: string; args: unknown[] }[] = [];
  return {
    runs,
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async <T>() => ({ n: opts.facilitatorCount ?? 0 }) as T,
        all: async <T>() => ({ results: (opts.gas ?? []).map((g) => ({ gas_used: g })) as T[] }),
        run: async () => {
          runs.push({ sql, args });
          return {};
        },
      }),
    }),
  };
}

const alerts = () => {
  const sent: string[] = [];
  const sink: AlertSink = {
    alert: async (key, subject) => {
      sent.push(`${key}: ${subject}`);
    },
  };
  return { sent, sink };
};

describe("the cost arithmetic", () => {
  it("Coinbase's fee: free for the month's first 1,000 settlements, then $0.001", () => {
    expect(cdpFeeUsd(1)).toBe("0");
    expect(cdpFeeUsd(1000)).toBe("0");
    expect(cdpFeeUsd(1001)).toBe("0.001");
  });

  it("converts wei to dollars exactly and compares against half the price", () => {
    // 80,000 gas at 0.006 gwei = 480,000,000,000 wei; at $1,662.965 that is $0.0007982232
    expect(weiToUsd(480_000_000_000n, "1662.965")).toBe("0.0007982232");
    expect(affordable("0.001", "0.002")).toBe(true); // the facilitator's paid tier: exactly 50%, allowed
    expect(affordable("0.0010000001", "0.002")).toBe(false);
  });

  it("months start at UTC midnight on the 1st", () => {
    expect(monthStart(NOW)).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("createRouteGuard", () => {
  it("facilitator mode leaves the route out, without an alert, when Coinbase refuses this data centre's location", async () => {
    const { sink, sent } = alerts();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const g = createRouteGuard({
      settler: "cdp",
      network: "eip155:8453",
      priceUsd: "0.002",
      rpcUrl: "x",
      alerts: sink,
      credentials: async () => ({
        ok: false,
        status: 403,
        locationBlocked: true,
        reason: "Coinbase refuses requests from this data centre's location (Cloudflare 1009)",
      }),
    });
    expect(await g.offered()).toBe(false);
    expect(sent).toEqual([]);
    expect(warn.mock.calls.flat().join(" ")).toContain("Cloudflare 1009");
    warn.mockRestore();
  });

  it("facilitator mode keeps the route on at $0.002, free tier or paid", async () => {
    for (const n of [0, 5000]) {
      const { sink, sent } = alerts();
      const g = createRouteGuard({
        settler: "cdp",
        priceUsd: "0.002",
        db: fakeDb({ facilitatorCount: n }),
        rpcUrl: "x",
        alerts: sink,
        now: () => NOW,
      });
      expect(await g.offered()).toBe(true);
      expect(sent).toEqual([]);
    }
  });

  it("facilitator mode withdraws the route when Coinbase refuses our credentials or lacks the network", async () => {
    const refused = alerts();
    const g1 = createRouteGuard({
      settler: "cdp",
      network: "eip155:8453",
      priceUsd: "0.002",
      rpcUrl: "x",
      alerts: refused.sink,
      credentials: async () => ({ ok: false, status: 401, reason: "Coinbase refused our credentials (401)" }),
    });
    expect(await g1.offered()).toBe(false);
    expect(refused.sent).toEqual(["cdp-credentials: Touchstone: Coinbase refused the facilitator credentials"]);

    const missing = alerts();
    const g2 = createRouteGuard({
      settler: "cdp",
      network: "eip155:8453",
      priceUsd: "0.002",
      rpcUrl: "x",
      alerts: missing.sink,
      credentials: async () => ({ ok: true, exactOn: ["eip155:84532"] }),
    });
    expect(await g2.offered()).toBe(false);

    const unreachable = createRouteGuard({
      settler: "cdp",
      network: "eip155:8453",
      priceUsd: "0.002",
      rpcUrl: "x",
      alerts: alerts().sink,
      credentials: async () => {
        throw new Error("network");
      },
    });
    expect(await unreachable.offered()).toBe(true);

    const fine = createRouteGuard({
      settler: "cdp",
      network: "eip155:8453",
      priceUsd: "0.002",
      rpcUrl: "x",
      alerts: alerts().sink,
      credentials: async () => ({ ok: true, exactOn: ["eip155:8453"] }),
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await fine.offered()).toBe(true);
  });

  it("facilitator mode withdraws a route priced below twice the fee, and alerts", async () => {
    const { sink, sent } = alerts();
    const g = createRouteGuard({
      settler: "cdp",
      priceUsd: "0.001",
      db: fakeDb({ facilitatorCount: 5000 }),
      rpcUrl: "x",
      alerts: sink,
      now: () => NOW,
    });
    expect(await g.offered()).toBe(false);
    expect(sent).toEqual(["route-guard: Touchstone: standard x402 route withdrawn (facilitator fee)"]);
  });

  it("self mode withdraws the route in a gas spike, alerts, and remembers the decision for its lifetime", async () => {
    const { sink, sent } = alerts();
    let t = NOW.getTime();
    const gasPrice = vi.fn(async () => 100_000_000n); // 0.1 gwei × 80,000 gas × $1,663 ≈ $0.0133
    const g = createRouteGuard({
      settler: "self",
      priceUsd: "0.002",
      rpcUrl: "x",
      alerts: sink,
      ethUsd: async () => "1663",
      gasPriceWei: gasPrice,
      now: () => new Date(t),
      ttlMs: 60_000,
    });
    expect(await g.offered()).toBe(false);
    expect(sent).toEqual(["route-guard: Touchstone: standard x402 route withdrawn (gas spike)"]);
    expect(await g.offered()).toBe(false);
    expect(gasPrice).toHaveBeenCalledTimes(1);
    gasPrice.mockResolvedValue(6_000_000n); // back to 0.006 gwei: ≈ $0.0008
    t += 60_000;
    expect(await g.offered()).toBe(true);
  });

  it("self mode uses the measured gas once payments exist", async () => {
    const { sink } = alerts();
    // 0.01 gwei: with the 80,000 assumption ≈ $0.00133 (withdrawn); measured 40,000 ≈ $0.00067 (kept)
    const g = createRouteGuard({
      settler: "self",
      priceUsd: "0.002",
      db: fakeDb({ gas: ["40000", "39000", "41000"] }),
      rpcUrl: "x",
      alerts: sink,
      ethUsd: async () => "1663",
      gasPriceWei: async () => 10_000_000n,
    });
    expect(await g.offered()).toBe(true);
  });

  it("self mode emails when the gas key holds under $0.50, and withdraws when the ETH price is unknown", async () => {
    const low = alerts();
    const g = createRouteGuard({
      settler: "self",
      priceUsd: "0.002",
      rpcUrl: "x",
      gasKeyAddress: "0xDD4C2b4f0B5385E73Ca5F6D2cf77a4d57159661a",
      alerts: low.sink,
      ethUsd: async () => "1663",
      gasPriceWei: async () => 6_000_000n,
      balanceWei: async () => 200_000_000_000_000n, // 0.0002 ETH ≈ $0.33
    });
    expect(await g.offered()).toBe(true);
    expect(low.sent).toEqual(["gas-key-low: Touchstone: the standard route's gas key is low"]);

    const blind = createRouteGuard({
      settler: "self",
      priceUsd: "0.002",
      rpcUrl: "x",
      alerts: alerts().sink,
      ethUsd: async () => undefined,
    });
    expect(await blind.offered()).toBe(false);
  });
});

describe("logSettlementCost", () => {
  it("records gas used, its cost in wei and dollars, and the facilitator fee", async () => {
    const db = fakeDb({ facilitatorCount: 1000 });
    await logSettlementCost(
      db,
      { reference: "0xtx", network: "eip155:8453", settledBy: "facilitator", gasUsed: "80000", effectiveGasPriceWei: "6000000" },
      { now: NOW, ethUsd: async () => "1662.965" },
    );
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0]?.sql).toMatch(/^INSERT OR IGNORE INTO settlement_costs/);
    expect(db.runs[0]?.args).toEqual([
      "0xtx",
      NOW.toISOString(),
      "eip155:8453",
      "facilitator",
      "80000",
      "6000000",
      "480000000000",
      "1662.965",
      "0.0007982232",
      "0.001", // the 1,001st facilitator settlement this month
    ]);
  });

  it("never throws", async () => {
    const onError = vi.fn();
    const db = {
      prepare: () => {
        throw new Error("D1 down");
      },
    };
    await logSettlementCost(db as never, { reference: "r", network: "n", settledBy: "facilitator" }, { onError });
    expect(onError).toHaveBeenCalled();
  });
});

describe("emailAlerts", () => {
  it("sends one email per key per day, and nothing without a recipient", async () => {
    const send = vi.fn(async () => ({ messageId: "m" }));
    const store = new Map<string, string>();
    const kv = { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v) };
    const sink = emailAlerts({ REPORT_EMAIL: { send }, REPORT_TO: "owner@example.com", kv, now: () => NOW });
    await sink.alert("route-guard", "s", "t");
    await sink.alert("route-guard", "s", "t");
    await sink.alert("gas-key-low", "s2", "t2");
    expect(send).toHaveBeenCalledTimes(2);
    expect(store.has("alert:route-guard:2026-12-02")).toBe(true);

    const none = vi.fn();
    await emailAlerts({ REPORT_EMAIL: { send: none }, kv }).alert("x", "s", "t");
    expect(none).not.toHaveBeenCalled();
  });
});

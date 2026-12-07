import { describe, expect, it, vi } from "vitest";
import {
  paywallOptionsFor,
  remembered,
  siuDecimalsFor,
  standardSettlerKind,
} from "./paywall-factory.js";
import type { SelfSettler } from "../self-settled.js";

describe("siuDecimalsFor", () => {
  it("knows every network each profile offers: USDC's 6 on Circle's, the token's own on Kite", () => {
    const mainnet = siuDecimalsFor("mainnet");
    expect(["eip155:8453", "eip155:5042"].map(mainnet)).toEqual([6, 6]);
    expect(mainnet("eip155:2366")).toBeUndefined(); // Kite mainnet is not offered yet
    const testnet = siuDecimalsFor("testnet");
    expect(["eip155:84532", "eip155:5042002", "eip155:2368"].map(testnet)).toEqual([6, 6, 18]);
    expect(mainnet("eip155:84532")).toBeUndefined();
  });
});

describe("remembered", () => {
  it("reuses a loaded value within its lifetime, reloads after it, and never keeps a failure", async () => {
    let now = 0;
    let loads = 0;
    let fail = true;
    const load = remembered(
      1000,
      async () => {
        loads++;
        if (fail) throw new Error("KV down");
        return loads;
      },
      () => now,
    );
    await expect(load()).rejects.toThrow("KV down");
    fail = false;
    expect(await load()).toBe(2);
    now = 999;
    expect(await load()).toBe(2);
    now = 1000;
    expect(await load()).toBe(3);
  });
});

const TREASURY = "0xB514882859f43DbF3df664C899D707f649E0CF4A";
const fakeSettler: SelfSettler = { verifyAndSettle: async () => ({ ok: false, reason: "test" }) };
const env = (extra: Record<string, string> = {}) => ({
  TOUCHSTONE_SELLER_ADDRESS: TREASURY,
  KITE_SETTLER_PRIVATE_KEY: undefined as string | undefined,
  CIRCLE_LIVE_API_KEY: undefined as string | undefined,
  ...extra,
});

describe("paywallOptionsFor", () => {
  it("every profile pays the treasury", () => {
    for (const p of ["mainnet", "testnet", "base-sepolia"] as const) {
      expect(paywallOptionsFor(p, env(), () => fakeSettler).sellerAddress).toBe(TREASURY);
    }
  });

  it("mainnet asks Circle's live Gateway about Base and Arc, and offers no Kite even with the settler key set", () => {
    const makeSettler = vi.fn(() => fakeSettler);
    const o = paywallOptionsFor("mainnet", env({ KITE_SETTLER_PRIVATE_KEY: "0xkey" }), makeSettler);
    expect(o.networks).toEqual(["eip155:8453", "eip155:5042"]);
    expect(o.facilitatorUrl).toBe("https://gateway-api.circle.com");
    expect(o.selfSettled).toBeUndefined();
    expect(makeSettler).not.toHaveBeenCalled();
  });

  it("testnet still settles Kite Testnet itself with the configured key", () => {
    const made: [string, string][] = [];
    const o = paywallOptionsFor("testnet", env({ KITE_SETTLER_PRIVATE_KEY: "0xkey" }), (n, k) => {
      made.push([n.network, k]);
      return fakeSettler;
    });
    expect(o.selfSettled?.networks.map((n) => n.network)).toEqual(["eip155:2368"]);
    expect(made).toEqual([["eip155:2368", "0xkey"]]);
  });

  it("without a settler key Kite is left OUT rather than advertised and then refused, and the caller is told", () => {
    const skipped: string[] = [];
    const makeSettler = vi.fn(() => fakeSettler);
    const o = paywallOptionsFor("testnet", env(), makeSettler, (n) => skipped.push(n));
    expect(o.selfSettled).toBeUndefined();
    expect(makeSettler).not.toHaveBeenCalled();
    // Kite has no key, and the standard route on Base Sepolia has no settler configured either.
    expect(skipped).toEqual(["eip155:2368", "eip155:84532"]);
    expect(o.networks).toEqual(["eip155:84532", "eip155:5042002"]); // Circle's networks unaffected
  });

  it("base-sepolia never involves a settler, even when the key is set", () => {
    const makeSettler = vi.fn(() => fakeSettler);
    const o = paywallOptionsFor(
      "base-sepolia",
      env({ KITE_SETTLER_PRIVATE_KEY: "0xkey" }),
      makeSettler,
    );
    expect(o.selfSettled).toBeUndefined();
    expect(makeSettler).not.toHaveBeenCalled();
    expect(o.networks).toEqual(["eip155:84532"]);
  });

  it("sends Circle's key as a bearer token only when one is configured", () => {
    expect(paywallOptionsFor("mainnet", env(), () => fakeSettler).headers).toBeUndefined();
    expect(
      paywallOptionsFor("mainnet", env({ CIRCLE_LIVE_API_KEY: "sk_test_abc" }), () => fakeSettler)
        .headers,
    ).toEqual({ Authorization: "Bearer sk_test_abc" });
  });
});

describe("the standard x402 route", () => {
  it("runs only with a named settler whose credentials are present; anything else is off", () => {
    expect(standardSettlerKind(env())).toBeUndefined();
    expect(standardSettlerKind(env({ STANDARD_ROUTE_SETTLER: "cdp" }))).toBeUndefined();
    expect(
      standardSettlerKind(
        env({ STANDARD_ROUTE_SETTLER: " CDP ", CDP_API_KEY_ID: "id", CDP_API_KEY_SECRET: "s" }),
      ),
    ).toBe("cdp");
    expect(standardSettlerKind(env({ STANDARD_ROUTE_SETTLER: "self" }))).toBeUndefined();
    expect(
      standardSettlerKind(env({ STANDARD_ROUTE_SETTLER: "self", BASE_GAS_SETTLER_PRIVATE_KEY: "0xk" })),
    ).toBe("self");
    expect(
      standardSettlerKind(
        env({ STANDARD_ROUTE_SETTLER: "off", CDP_API_KEY_ID: "id", CDP_API_KEY_SECRET: "s" }),
      ),
    ).toBeUndefined();
    expect(
      standardSettlerKind(
        env({ STANDARD_ROUTE_SETTLER: "coinbase", CDP_API_KEY_ID: "id", CDP_API_KEY_SECRET: "s" }),
      ),
    ).toBeUndefined();
  });

  it("mainnet offers plain USDC on Base beside Circle's Gateway when the facilitator is configured", () => {
    const makeStandard = vi.fn(() => fakeSettler);
    const o = paywallOptionsFor(
      "mainnet",
      env({ STANDARD_ROUTE_SETTLER: "cdp", CDP_API_KEY_ID: "id", CDP_API_KEY_SECRET: "s" }),
      () => fakeSettler,
      () => undefined,
      makeStandard,
    );
    expect(o.networks).toEqual(["eip155:8453", "eip155:5042"]); // Circle's offers stay
    const base = o.selfSettled?.networks[0];
    expect(base).toMatchObject({
      network: "eip155:8453",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      eip712: { name: "USD Coin", version: "2" },
      minimumPriceUsd: "0.002",
      listFirst: true,
    });
    expect(makeStandard).toHaveBeenCalledWith(expect.objectContaining({ network: "eip155:8453" }), "cdp");
    expect(o.selfSettled?.settlers["eip155:8453"]).toBe(fakeSettler);
  });

  it("a settler that cannot be built (no settlement database for the nonce check) leaves the route out", () => {
    const skipped: string[] = [];
    const o = paywallOptionsFor(
      "mainnet",
      env({ STANDARD_ROUTE_SETTLER: "cdp", CDP_API_KEY_ID: "id", CDP_API_KEY_SECRET: "s" }),
      () => fakeSettler,
      (n) => skipped.push(n),
      () => undefined,
    );
    expect(o.selfSettled).toBeUndefined();
    expect(skipped).toEqual(["eip155:8453"]);
  });
});

describe("settlementRpcUrls (2026-12-07)", () => {
  it("reads a Base settlement back from BASE_RPC_URL and a public backup, and Base Sepolia from its own pair", async () => {
    const { settlementRpcUrls, settlementRpcUrlsFor } = await import("./paywall-factory.js");
    const { BASE_MAINNET_USDC, BASE_SEPOLIA_USDC } = await import("../self-settled.js");
    expect(settlementRpcUrls(BASE_MAINNET_USDC, { BASE_RPC_URL: "https://mainnet.base.org" })).toEqual([
      "https://mainnet.base.org",
      "https://base-rpc.publicnode.com",
    ]);
    expect(settlementRpcUrls(BASE_SEPOLIA_USDC, {})).toEqual(["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"]);
    expect(settlementRpcUrlsFor("eip155:8453", {})).toEqual(["https://mainnet.base.org", "https://base-rpc.publicnode.com"]);
    expect(settlementRpcUrlsFor("eip155:1", {})).toEqual([]);
  });
});

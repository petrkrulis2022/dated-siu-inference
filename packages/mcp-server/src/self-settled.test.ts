import { describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import {
  BASE_SEPOLIA_USDC,
  GATEWAY_BATCHED_NAME,
  KITE_MAINNET,
  KITE_TESTNET,
  NO_PAYMENT_OPTION,
  exactRequirementsFor,
  withSelfSettledNetworks,
  type SelfSettler,
} from "./self-settled.js";
import type { ToolMiddleware } from "./paywall.js";

const TREASURY = "0xB514882859f43DbF3df664C899D707f649E0CF4A";
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
const decode = (h: string) => JSON.parse(Buffer.from(h, "base64").toString("utf-8"));

/** What Circle's middleware sets on an unpaid request — two Gateway networks. */
const CIRCLE_402 = {
  x402Version: 2,
  resource: { url: "/mcp", description: "paid", mimeType: "application/json" },
  accepts: [
    {
      scheme: "exact",
      network: "eip155:84532",
      payTo: TREASURY,
      amount: "1000",
      extra: { name: "GatewayWalletBatched" },
    },
    {
      scheme: "exact",
      network: "eip155:5042002",
      payTo: TREASURY,
      amount: "1000",
      extra: { name: "GatewayWalletBatched" },
    },
  ],
};

function fakeCircle() {
  return vi.fn<ToolMiddleware>((_req: Request, res: Response) => {
    res.statusCode = 402;
    res.setHeader("PAYMENT-REQUIRED", encode(CIRCLE_402));
    res.end("{}");
  });
}

function fakeRes() {
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200,
    body: "",
    setHeader(name: string, value: string) {
      headers[name] = String(value);
      return res;
    },
    end(chunk?: string) {
      res.body = chunk ?? "";
    },
  };
  return { res: res as unknown as Response & { body: string }, headers };
}

function paidReq(accepted: Record<string, unknown>): Request {
  const payload = { x402Version: 2, accepted, payload: { signature: "0xsig", authorization: {} } };
  return { headers: { "payment-signature": encode(payload) } } as unknown as Request;
}

function settlerReturning(outcome: Awaited<ReturnType<SelfSettler["verifyAndSettle"]>>) {
  const verifyAndSettle = vi.fn<SelfSettler["verifyAndSettle"]>(async () => outcome);
  return { settler: { verifyAndSettle } as SelfSettler, verifyAndSettle };
}

describe("exactRequirementsFor", () => {
  // a network with no floor above any price, so the conversion itself is what's under test here
  const NO_FLOOR_6DP = { ...KITE_MAINNET, minimumPriceUsd: "0" };
  const NO_FLOOR_18DP = { ...KITE_TESTNET, minimumPriceUsd: "0" };

  it("converts dollar prices to atomic units with no floating point, per token decimals", () => {
    expect(exactRequirementsFor(NO_FLOOR_18DP, "$0.001", TREASURY).amount).toBe("1000000000000000"); // 18 dp
    expect(exactRequirementsFor(NO_FLOOR_18DP, "$0.01", TREASURY).amount).toBe("10000000000000000");
    expect(exactRequirementsFor(NO_FLOOR_6DP, "$0.001", TREASURY).amount).toBe("1000"); // 6 dp
    expect(exactRequirementsFor(NO_FLOOR_6DP, "$0.01", TREASURY).amount).toBe("10000");
    // a value that is not exactly representable as a binary float still converts exactly
    expect(exactRequirementsFor(NO_FLOOR_6DP, "$0.000003", TREASURY).amount).toBe("3");
  });

  it("asks at least the network's floor, because each payment here is a paid-for transaction", () => {
    // Kite floor $0.005: the two $0.001 tools are lifted to it, the $0.01 tool keeps its own price
    expect(exactRequirementsFor(KITE_MAINNET, "$0.001", TREASURY).amount).toBe("5000"); // 6 dp
    expect(exactRequirementsFor(KITE_MAINNET, "$0.01", TREASURY).amount).toBe("10000");
    expect(exactRequirementsFor(KITE_TESTNET, "$0.001", TREASURY).amount).toBe("5000000000000000"); // 18 dp
    expect(exactRequirementsFor(KITE_TESTNET, "$0.01", TREASURY).amount).toBe("10000000000000000");
    // a price exactly at the floor is neither lifted nor lowered
    expect(exactRequirementsFor(KITE_MAINNET, "$0.005", TREASURY).amount).toBe("5000");
  });

  it("the floor is on both Kite networks, so the testnet rehearses the mainnet price", () => {
    expect(KITE_MAINNET.minimumPriceUsd).toBe("0.005");
    expect(KITE_TESTNET.minimumPriceUsd).toBe("0.005");
  });

  it("carries the token's own EIP-712 domain and the treasury as payTo", () => {
    const r = exactRequirementsFor(KITE_MAINNET, "$0.001", TREASURY);
    expect(r).toMatchObject({
      scheme: "exact",
      network: "eip155:2366",
      asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
      payTo: TREASURY,
      extra: { name: "Bridged USDC (Kite AI)", version: "2" },
    });
    expect(exactRequirementsFor(KITE_TESTNET, "$0.001", TREASURY).extra).toEqual({
      name: "PYUSD",
      version: "1",
    });
  });

  it("refuses a price it cannot parse rather than guessing", () => {
    expect(() => exactRequirementsFor(KITE_TESTNET, "$abc", TREASURY)).toThrow(/Unparseable/);
  });
});

describe("withSelfSettledNetworks", () => {
  const opts = (settlers: Record<string, SelfSettler> = {}) => ({
    networks: [KITE_TESTNET],
    payTo: TREASURY,
    settlers,
  });

  it("an unpaid call gets ONE 402 listing Circle's networks AND Kite, every payTo the treasury", async () => {
    const circle = fakeCircle();
    const { res, headers } = fakeRes();
    const next = vi.fn() as unknown as NextFunction;
    await withSelfSettledNetworks("$0.001", circle, opts())({ headers: {} } as Request, res, next);

    const offered = decode(headers["PAYMENT-REQUIRED"] as string);
    expect(offered.accepts.map((a: { network: string }) => a.network)).toEqual([
      "eip155:84532",
      "eip155:5042002",
      "eip155:2368",
    ]);
    expect(offered.accepts.slice(0, 2)).toEqual(CIRCLE_402.accepts); // Circle's entries untouched
    expect(offered.resource).toEqual(CIRCLE_402.resource);
    expect(
      offered.accepts.every(
        (a: { payTo: string }) => a.payTo.toLowerCase() === TREASURY.toLowerCase(),
      ),
    ).toBe(true);
    expect(res.statusCode).toBe(402);
    expect(next).not.toHaveBeenCalled();
  });

  it("a payment on Kite is settled here, with the SERVER's terms, and never reaches Circle", async () => {
    const circle = fakeCircle();
    const { settler, verifyAndSettle } = settlerReturning({
      ok: true,
      payer: "0xbuyer",
      transaction: "0xtx",
      network: "eip155:2368",
    });
    const ours = exactRequirementsFor(KITE_TESTNET, "$0.001", TREASURY);
    // Same price/payee/token, but a client-chosen signing domain and timeout: the settler must
    // still receive the server's own terms, never anything the client wrote.
    const req = paidReq({
      ...ours,
      extra: { name: "Not The Token", version: "9" },
      maxTimeoutSeconds: 1,
    });
    const { res, headers } = fakeRes();
    const next = vi.fn() as unknown as NextFunction;

    await withSelfSettledNetworks("$0.001", circle, opts({ [KITE_TESTNET.network]: settler }))(
      req,
      res,
      next,
    );

    expect(circle).not.toHaveBeenCalled();
    expect(verifyAndSettle).toHaveBeenCalledTimes(1);
    expect(verifyAndSettle.mock.calls[0]?.[1]).toEqual(ours);
    expect(next).toHaveBeenCalledTimes(1);
    expect(decode(headers["PAYMENT-RESPONSE"] as string)).toMatchObject({
      success: true,
      transaction: "0xtx",
      payer: "0xbuyer",
    });
    expect((req as unknown as { payment: unknown }).payment).toMatchObject({
      payer: "0xbuyer",
      amount: ours.amount,
      transaction: "0xtx",
    });
  });

  it.each([
    ["a lower amount", { amount: "1" }],
    ["a different payee", { payTo: "0x000000000000000000000000000000000000dEaD" }],
    ["a different token", { asset: "0x0309764915AFC7a2a7CDd1E64c58a57c1F1705E3" }],
  ])(
    "refuses a Kite payment whose client-chosen terms carry %s — nothing settles",
    async (_label, change) => {
      const circle = fakeCircle();
      const { settler, verifyAndSettle } = settlerReturning({
        ok: true,
        payer: "x",
        transaction: "x",
        network: "x",
      });
      const req = paidReq({ ...exactRequirementsFor(KITE_TESTNET, "$0.001", TREASURY), ...change });
      const { res } = fakeRes();
      const next = vi.fn() as unknown as NextFunction;

      await withSelfSettledNetworks("$0.001", circle, opts({ [KITE_TESTNET.network]: settler }))(
        req,
        res,
        next,
      );

      expect(verifyAndSettle).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(402);
    },
  );

  it("a payment the settler rejects (bad signature, spent nonce, failed transfer) is a 402, never next()", async () => {
    const { settler } = settlerReturning({
      ok: false,
      reason: "invalid_exact_evm_payload_signature",
    });
    const req = paidReq({ ...exactRequirementsFor(KITE_TESTNET, "$0.001", TREASURY) });
    const { res } = fakeRes();
    const next = vi.fn() as unknown as NextFunction;

    await withSelfSettledNetworks(
      "$0.001",
      fakeCircle(),
      opts({ [KITE_TESTNET.network]: settler }),
    )(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(402);
    expect(res.body).toContain("invalid_exact_evm_payload_signature");
  });

  it("a payment on a Circle network goes to Circle, untouched", async () => {
    const circle = vi.fn((_req: Request, _res: Response, next: NextFunction) => next());
    const { settler, verifyAndSettle } = settlerReturning({
      ok: true,
      payer: "x",
      transaction: "x",
      network: "x",
    });
    const req = paidReq({
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000",
      payTo: TREASURY,
    });
    const { res } = fakeRes();
    const next = vi.fn() as unknown as NextFunction;

    await withSelfSettledNetworks("$0.001", circle, opts({ [KITE_TESTNET.network]: settler }))(
      req,
      res,
      next,
    );

    expect(circle).toHaveBeenCalledTimes(1);
    expect(verifyAndSettle).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("the standard route beside Circle's on the same network", () => {
  // Base Sepolia carries both Circle's batched offer (in CIRCLE_402) and the standard one.
  const opts = (settlers: Record<string, SelfSettler> = {}, offered?: (n: string) => Promise<boolean>) => ({
    networks: [BASE_SEPOLIA_USDC, KITE_TESTNET],
    payTo: TREASURY,
    settlers,
    ...(offered ? { offered } : {}),
  });
  const networksOf = (h: string) =>
    decode(h).accepts.map((a: { network: string; extra?: { name?: string } }) => `${a.network} ${a.extra?.name}`);

  it("lists the standard offer FIRST, Circle's next, Kite last", async () => {
    const { res, headers } = fakeRes();
    await withSelfSettledNetworks("$0.001", fakeCircle(), opts())({ headers: {} } as Request, res, vi.fn());
    expect(networksOf(headers["PAYMENT-REQUIRED"] as string)).toEqual([
      "eip155:84532 USDC",
      "eip155:84532 GatewayWalletBatched",
      "eip155:5042002 GatewayWalletBatched",
      "eip155:2368 PYUSD",
    ]);
    const standard = decode(headers["PAYMENT-REQUIRED"] as string).accepts[0];
    expect(standard).toMatchObject({ scheme: "exact", amount: "2000", maxTimeoutSeconds: 300 });
  });

  it("leaves an offer out when the cost guard says so, and keeps it when the guard itself fails", async () => {
    const a = fakeRes();
    await withSelfSettledNetworks(
      "$0.001",
      fakeCircle(),
      opts({}, async (n) => n !== BASE_SEPOLIA_USDC.network),
    )({ headers: {} } as Request, a.res, vi.fn());
    expect(networksOf(a.headers["PAYMENT-REQUIRED"] as string)[0]).toBe("eip155:84532 GatewayWalletBatched");

    const b = fakeRes();
    await withSelfSettledNetworks(
      "$0.001",
      fakeCircle(),
      opts({}, async () => {
        throw new Error("RPC down");
      }),
    )({ headers: {} } as Request, b.res, vi.fn());
    expect(networksOf(b.headers["PAYMENT-REQUIRED"] as string)[0]).toBe("eip155:84532 USDC");
  });

  it("a payment on Circle's batched offer goes to Circle, though the network is ours too", async () => {
    const circle = fakeCircle();
    const { settler, verifyAndSettle } = settlerReturning({ ok: true, payer: "x", transaction: "x", network: "x" });
    const req = paidReq({ ...CIRCLE_402.accepts[0], extra: { name: GATEWAY_BATCHED_NAME, version: "1" } });
    await withSelfSettledNetworks("$0.001", circle, opts({ [BASE_SEPOLIA_USDC.network]: settler }))(
      req,
      fakeRes().res,
      vi.fn(),
    );
    expect(circle).toHaveBeenCalledTimes(1);
    expect(verifyAndSettle).not.toHaveBeenCalled();
  });

  it("a payment on the standard offer is settled by its settler, and the route and gas ride on the request", async () => {
    const circle = fakeCircle();
    const { settler, verifyAndSettle } = settlerReturning({
      ok: true,
      payer: "0xbuyer",
      transaction: "0xtx",
      network: "eip155:84532",
      settledBy: "facilitator",
      gasUsed: "61000",
      effectiveGasPriceWei: "6000000",
    });
    const ours = exactRequirementsFor(BASE_SEPOLIA_USDC, "$0.001", TREASURY);
    const req = paidReq({ ...ours, extra: { ...ours.extra, touchstone: { price_msiu: "2118" } } });
    const next = vi.fn() as unknown as NextFunction;
    await withSelfSettledNetworks("$0.001", circle, opts({ [BASE_SEPOLIA_USDC.network]: settler }))(
      req,
      fakeRes().res,
      next,
    );
    expect(circle).not.toHaveBeenCalled();
    expect(verifyAndSettle.mock.calls[0]?.[1]).toEqual(ours);
    expect(next).toHaveBeenCalledTimes(1);
    expect((req as unknown as { payment: unknown }).payment).toMatchObject({
      route: "facilitator",
      amount: "2000",
      gasUsed: "61000",
      effectiveGasPriceWei: "6000000",
    });
  });
});

describe("the standard route's minimum", () => {
  it("comes from the shared public facts, so the 402 and the pages cannot disagree", async () => {
    const { STANDARD_ROUTE } = await import("@touchstone/print");
    const { BASE_MAINNET_USDC: base, BASE_SEPOLIA_USDC: sepolia } = await import("./self-settled.js");
    expect(base.minimumPriceUsd).toBe(STANDARD_ROUTE.minimumUsd);
    expect(sepolia.minimumPriceUsd).toBe(STANDARD_ROUTE.minimumUsd);
    expect(base.asset).toBe(STANDARD_ROUTE.assetAddress);
  });
});

describe("an unpaid call when Circle's middleware cannot build its 402", () => {
  // What Circle's middleware (@circle-fin/x402-batching 3.3.0) does when Circle's list of networks
  // cannot be fetched: a 500 with the error, no PAYMENT-REQUIRED (2026-12-12: "error code: 1009").
  const circleFailing = (status: number, message: string) =>
    vi.fn<ToolMiddleware>((_req: Request, res: Response) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Payment processing error", message }));
    });
  const opts = (offered?: (n: string) => Promise<boolean>) => ({
    networks: [BASE_SEPOLIA_USDC, KITE_TESTNET],
    payTo: TREASURY,
    settlers: {},
    description: "Touchstone Assay: paid",
    timeoutMs: 20,
    ...(offered ? { offered } : {}),
  });
  const networksOf = (h: string) => decode(h).accepts.map((a: { network: string }) => a.network);
  const req = { headers: {}, url: "/v1/quote" } as unknown as Request;

  it("still answers 402 with our own offers, standard route first, and logs why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { res, headers } = fakeRes();
    await withSelfSettledNetworks(
      "$0.001",
      circleFailing(500, "Circle Gateway getSupported failed (403): error code: 1009"),
      opts(),
    )(req, res, vi.fn());
    expect(res.statusCode).toBe(402);
    expect(networksOf(headers["PAYMENT-REQUIRED"] as string)).toEqual(["eip155:84532", "eip155:2368"]);
    expect(decode(headers["PAYMENT-REQUIRED"] as string)).toMatchObject({
      x402Version: 2,
      resource: { url: "/v1/quote", description: "Touchstone Assay: paid", mimeType: "application/json" },
    });
    expect(res.body).toBe("{}");
    expect(warn.mock.calls.flat().join(" ")).toContain("error code: 1009");
    warn.mockRestore();
  });

  it("does the same when Circle lists no usable network (its 503)", async () => {
    const { res, headers } = fakeRes();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await withSelfSettledNetworks("$0.001", circleFailing(503, "No payment networks available"), opts())(
      req,
      res,
      vi.fn(),
    );
    expect(res.statusCode).toBe(402);
    expect(networksOf(headers["PAYMENT-REQUIRED"] as string)).toEqual(["eip155:84532", "eip155:2368"]);
    vi.mocked(console.warn).mockRestore();
  });

  it("answers 503 saying nothing was charged when no offer of ours is left either", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { res, headers } = fakeRes();
    await withSelfSettledNetworks(
      "$0.001",
      circleFailing(500, "Circle Gateway getSupported failed (403): error code: 1009"),
      opts(async () => false),
    )(req, res, vi.fn());
    expect(res.statusCode).toBe(503);
    expect(headers["PAYMENT-REQUIRED"]).toBeUndefined();
    expect(JSON.parse(res.body)).toEqual({ error: NO_PAYMENT_OPTION });
    vi.mocked(console.warn).mockRestore();
  });

  it("does not wait on a Circle that never answers, and ignores it if it answers late", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let late: ((res: Response) => void) | undefined;
    const hanging = vi.fn<ToolMiddleware>(
      (_req: Request, res: Response) =>
        new Promise<void>((resolve) => {
          late = (r) => {
            r.statusCode = 500;
            r.setHeader("Content-Type", "text/plain");
            r.end("late");
            resolve();
          };
          void res;
        }),
    );
    const { res, headers } = fakeRes();
    const ended = vi.spyOn(res, "end");
    const run = withSelfSettledNetworks("$0.001", hanging, opts())(req, res, vi.fn());
    await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(res.statusCode).toBe(402);
    expect(networksOf(headers["PAYMENT-REQUIRED"] as string)).toEqual(["eip155:84532", "eip155:2368"]);
    late?.(res);
    await run;
    expect(ended).toHaveBeenCalledTimes(1);
    expect(headers["Content-Type"]).toBe("application/json");
    vi.mocked(console.warn).mockRestore();
  });

  it("keeps an offer whose cost check does not answer in time", async () => {
    const { res, headers } = fakeRes();
    await withSelfSettledNetworks("$0.001", fakeCircle(), opts(() => new Promise<boolean>(() => undefined)))(
      req,
      res,
      vi.fn(),
    );
    expect(networksOf(headers["PAYMENT-REQUIRED"] as string)).toContain("eip155:84532");
  });

  it("leaves Circle's own 402 as it was when Circle answers, and never answers twice", async () => {
    const { res, headers } = fakeRes();
    const ended = vi.spyOn(res, "end");
    await withSelfSettledNetworks("$0.001", fakeCircle(), opts())(req, res, vi.fn());
    await new Promise((r) => setTimeout(r, 40)); // past timeoutMs
    expect(ended).toHaveBeenCalledTimes(1);
    expect(networksOf(headers["PAYMENT-REQUIRED"] as string)).toEqual([
      "eip155:84532",
      "eip155:84532",
      "eip155:5042002",
      "eip155:2368",
    ]);
  });

  it("sets its 402 through the header hook it was given, so an outer wrapper (the SIU price) still sees it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { res } = fakeRes();
    const seen: string[] = [];
    const original = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: string) => {
      seen.push(name);
      return original(name, value);
    }) as typeof res.setHeader;
    await withSelfSettledNetworks("$0.001", circleFailing(500, "down"), opts())(req, res, vi.fn());
    expect(seen).toContain("PAYMENT-REQUIRED");
    vi.mocked(console.warn).mockRestore();
  });
});

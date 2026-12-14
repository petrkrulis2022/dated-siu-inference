import { afterEach, describe, expect, it, vi } from "vitest";
import type { PriceSnapshot, Print, RunRecord } from "@touchstone/sdk";
import { printBodyHashHex, type ClassCostsFile } from "@touchstone/print";
import { buildQuoteBody, signQuote } from "@touchstone/sdk";
import type { createToolPaywall } from "../paywall.js";
import type { NetworkProfile } from "../networks.js";
import type { PrintDataSource } from "../print-data-source.js";
import {
  StubSettlementReader,
  type OnChainSettlement,
  type SettlementReader,
} from "../settlement/reader.js";
import { createRestApp, type RestDeps, FAVICON_URL } from "./rest.js";
import type { PaymentInfo } from "./record-call.js";
import type { AskFn } from "../tools/ask.js";
import type { RefundLookup, RefundRecord } from "./refunds.js";

// ---- fixtures: the same shapes ../tools/get-quote.test.ts builds ----------------------------------

const print = {
  version: "SIU-2026a",
  print_id: "2026-08-14",
  date: "2026-08-14",
  status: "provisional",
  basket_costs: [{ model_id: "A", cost_usd: "0.001" }],
  weights: { source: "equal", values: [{ model_id: "A", weight: "1" }] },
  dated_siu: "0.0019",
  exchange_rate_table: [
    { model_id: "A", usd_per_siu: "0.10", spread_to_index: "0", siu_per_usd: "10" },
  ],
  sensitivity_block: [{ policy_variant: "none", dated_siu: "0.0019", delta: "0" }],
  rounding: {
    dated_siu_dp: 4,
    basket_cost_dp: 6,
    usd_per_siu_dp: 4,
    spread_dp: 4,
    siu_per_usd_dp: 1,
    mode: "ROUND_HALF_UP",
    siu_per_usd_mode: "ROUND_DOWN",
  },
  cost_of_production_usd: "0.06",
  price_snapshot_ref: "snap-1.json",
  methodology_version: "v0-draft",
  signature: `0x${"ab".repeat(64)}`,
  public_key: `0x${"cd".repeat(33)}`,
} as unknown as Print;

const snapshot: PriceSnapshot = {
  snapshot_id: "snap-1",
  timestamp: "2026-08-14T00:00:00Z",
  source: "openrouter",
  entries: [{ model_id: "A", price_in_usd_per_1m: "1.00", price_out_usd_per_1m: "2.00" }],
};

const runRecord: RunRecord = {
  run_id: "r1",
  model_id: "A",
  task_class: "T1",
  instance_id: "i1",
  seed: 1,
  attempt: 1,
  usage: { input: 1000, output: 500, cached_input: 0, reasoning: 0 },
  latency_ms: 100,
  gate_passed: true,
  raw_response_ref: "raw/r1",
  deviations: [],
};

const classEntry = { instances: 5, passing_instances: 4, attempts: 5, class_cost_usd: "0.002", spend_usd: "0.01", all_in_cost_per_pass_usd: "0.0025", median_latency_ms: "100" };
const classCosts = {
  version: 1,
  print_id: "2026-08-14",
  date: "2026-08-14",
  print_body_hash: printBodyHashHex(print),
  price_snapshot_ref: "snap-1.json",
  class_weights: { T1: "0.50", T2: "0.30", T3: "0.20" },
  task_classes: { T1: "structured extraction", T2: "long-context lookup", T3: "code" },
  notes: [],
  models: [{ model_id: "A", print: { status: "measured", cost_usd: "0.001" }, classes: { T1: classEntry, T2: classEntry, T3: classEntry } }],
} as ClassCostsFile;

const dataSource: PrintDataSource = {
  loadLatestPrint: async () => ({ print, cached: false, fetchedAt: "2026-08-14T00:00:00Z" }),
  loadPrintByDate: async (date) => {
    if (date !== print.date) throw new Error("not found");
    return print;
  },
  listPrintIds: async () => [print.print_id],
  loadPriceSnapshot: async () => snapshot,
  loadRunRecords: async () => [runRecord],
  loadClassCosts: async (printId) => (printId === print.print_id ? classCosts : undefined),
};

const VALID_QUOTE = signQuote(
  buildQuoteBody({
    siu: "0.0676",
    pattern: "fixed",
    model: "A",
    rateUsdPerSiu: "1.0000",
    indexVersion: "SIU-2026a",
    printId: "2026-08-14",
    printHash: `0x${"cc".repeat(32)}`,
    sellerId: "erc8004:0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    chain: "base-sepolia",
    expiresInSeconds: 3600,
  }),
  `0x${"33".repeat(32)}`,
);

// ---- a paywall that behaves like the real one: a 402 until a payment header is attached ------------

const UNCONFIRMED_REFUSAL =
  "the settlement was not confirmed in time (WaitForTransactionReceiptTimeoutError); the result was not served " +
  "(transaction 0xabc). If it settled, it will be refunded in full to the paying address 0xPayer, sent from 0xTreasury, " +
  "the address it paid. Its status: GET https://mcp.example/v1/refunds/0xabc. A new payment for this call is a separate purchase.";

const PAYMENT: PaymentInfo = {
  payer: "0xPayer",
  amount: "1000",
  network: "eip155:84532",
  transaction: "0xTx",
};

function harness(
  profile: NetworkProfile = "testnet",
  reader: SettlementReader = new StubSettlementReader(),
  ask?: AskFn,
  refunds?: RefundLookup,
  challenge = "challenge-b64",
) {
  const paywallCalls: { name: unknown; arguments: unknown; url: unknown }[] = [];
  const recorded: {
    tool: string;
    payment: PaymentInfo | undefined;
    selfSettled: readonly string[];
  }[] = [];

  interface FakeReq {
    url?: string;
    headers: Record<string, string>;
    body?: { params?: { name?: unknown; arguments?: unknown } };
    payment?: PaymentInfo;
  }
  interface FakeRes {
    statusCode: number;
    setHeader(name: string, value: string): void;
    end(body?: string): void;
  }
  const paywall = ((req: FakeReq, res: FakeRes, next: () => void) => {
    paywallCalls.push({
      name: req.body?.params?.name,
      arguments: req.body?.params?.arguments,
      url: req.url,
    });
    if (req.headers["payment-signature"] === "good") {
      req.payment = PAYMENT;
      res.setHeader("PAYMENT-RESPONSE", "receipt-b64");
      next();
      return;
    }
    if (req.headers["payment-signature"] === "refused-in-header") {
      // Circle's middleware: the reason sits in the challenge's own `error`, the body is empty.
      res.statusCode = 402;
      res.setHeader(
        "PAYMENT-REQUIRED",
        Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(challenge, "base64").toString("utf8")), error: "invalid_signature" })).toString("base64"),
      );
      res.end("{}");
      return;
    }
    if (req.headers["payment-signature"] === "unconfirmed") {
      // What ../self-settled.ts writes when the guard could not confirm a settlement in time.
      res.statusCode = 402;
      res.setHeader("PAYMENT-REQUIRED", challenge);
      res.end(JSON.stringify({ error: UNCONFIRMED_REFUSAL }));
      return;
    }
    res.statusCode = 402;
    res.setHeader("PAYMENT-REQUIRED", challenge);
    // What ../siu-price-402.ts's wrapper leaves on the request after pricing a 402.
    (req as unknown as Record<string, boolean>).touchstoneSiuPriced = true;
    res.end("{}");
  }) as unknown as ReturnType<typeof createToolPaywall>;
  const challenges: { tool: string; profile: NetworkProfile; siuPriced: boolean }[] = [];
  // The ?via= listing each recorded call and each 402 carried (./channel.ts).
  const recordChannels: (string | undefined)[] = [];
  const challengeChannels: (string | undefined)[] = [];

  const deps: RestDeps<Record<string, never>> = {
    profileFor: async () => profile,
    paywallFor: () => paywall,
    toolDepsFor: () => ({
      dataSource,
      settlementReader: reader,
      attestationPrivateKeyHex: `0x${"11".repeat(32)}`,
    }),
    record: (_env, _ctx, tool, payment, selfSettled, channel) => {
      recorded.push({ tool, payment, selfSettled });
      recordChannels.push(channel);
    },
    recordChallenge: (_env, _ctx, tool, profileSeen, siuPriced, channel) => {
      challenges.push({ tool, profile: profileSeen, siuPriced });
      challengeChannels.push(channel);
    },
    ...(ask ? { askFor: () => ask } : {}),
    ...(refunds ? { refundsFor: () => refunds } : {}),
  };
  const app = createRestApp(deps);
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };
  const call = (path: string, init: RequestInit = {}, origin = "https://mcp.example") =>
    app.request(`${origin}${path}`, init, {}, ctx as never);
  const paid = (extra: RequestInit = {}): RequestInit => ({
    ...extra,
    headers: { ...(extra.headers as Record<string, string>), "payment-signature": "good" },
  });
  const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { call, paid, post, paywallCalls, recorded, challenges, recordChannels, challengeChannels };
}

afterEach(() => vi.useRealTimers());

describe("GET /favicon.ico", () => {
  it("points to the prints site's icon, which x402 explorers show beside the listing", async () => {
    const res = await harness().call("/favicon.ico");
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe(FAVICON_URL);
  });
});

describe("GET /v1/index (free)", () => {
  it("returns the latest print without touching the paywall, and records the call unpaid", async () => {
    const h = harness();
    const res = await h.call("/v1/index");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Print & { _meta?: unknown };
    expect(body.print_id).toBe("2026-08-14");
    expect(body._meta).toBeDefined();
    expect(h.paywallCalls).toHaveLength(0);
    expect(h.recorded).toEqual([
      { tool: "get_index", payment: undefined, selfSettled: ["eip155:2368"] },
    ]);
  });

  it("answers a date that has no print with a 404 that says so", async () => {
    const res = await harness().call("/v1/index?date=1999-01-01");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: 'No print for date "1999-01-01".',
      charged: false,
    });
  });
});

describe("a paid route with no payment attached", () => {
  it("answers 402 with the challenge even when called with no arguments at all (a marketplace probe)", async () => {
    const h = harness();
    const res = await h.call("/v1/quote");
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBe("challenge-b64");
    expect(res.headers.get("x-touchstone-network-profile")).toBe("testnet");
    expect(h.recorded).toHaveLength(0);
  });

  it("logs each 402 it sends, with whether it carried an SIU price; a paid call logs none", async () => {
    const h = harness();
    await h.call("/v1/quote");
    expect(h.challenges).toEqual([{ tool: "get_quote", profile: "testnet", siuPriced: true }]);
    await h.call("/v1/quote?task_class=extract&model=claude-haiku-4-5", h.paid());
    expect(h.challenges).toHaveLength(1);
  });

  it("builds the tool call the paywall sees from the route, with the route's own URL", async () => {
    const h = harness();
    await h.call("/v1/quote?task_class=T1&model=A");
    expect(h.paywallCalls).toEqual([
      {
        name: "get_quote",
        arguments: { task_class: "T1", model: "A" },
        url: "/v1/quote?task_class=T1&model=A",
      },
    ]);
  });

  it.each([
    ["GET", "/v1/quote"],
    ["POST", "/v1/quote"],
    ["GET", "/v1/convert"],
    ["POST", "/v1/convert"],
    ["POST", "/v1/verify-receipt"],
    ["GET", "/v1/cost-per-correct-answer"],
    ["POST", "/v1/cost-per-correct-answer"],
  ])("%s %s is challenged, never refused, when unpaid and empty", async (method, path) => {
    const res = await harness().call(path, { method });
    expect(res.status).toBe(402);
  });

  it("does not accept a payment header the paywall rejects: still a 402, nothing served", async () => {
    const h = harness();
    const res = await h.call("/v1/quote?task_class=T1&model=A", {
      headers: { "payment-signature": "forged" },
    });
    expect(res.status).toBe(402);
    expect(h.recorded).toHaveLength(0);
  });
});

describe("get_quote and convert with a payment attached", () => {
  it("tags each 402 and each paid call with the listing named in ?via=, and calls an untagged one direct", async () => {
    const h = harness();
    await h.call("/v1/quote?via=circle");
    await h.call("/v1/quote?task_class=T1&model=A&via=circle", h.paid());
    await h.call("/v1/quote?task_class=T1&model=A", h.paid());
    expect(h.challengeChannels).toEqual(["circle"]);
    expect(h.recordChannels).toEqual(["circle", "direct"]);
  });

  it("serves the quote, with the receipt header, uncached, and records the settlement", async () => {
    const h = harness();
    const res = await h.call("/v1/quote?task_class=T1&model=A", h.paid());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      siu_per_call: "0.02",
      usd_per_call: "0.002",
      usd_per_siu: "0.10",
      index_version: "SIU-2026a",
      print_id: "2026-08-14",
    });
    expect(res.headers.get("PAYMENT-RESPONSE")).toBe("receipt-b64");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(h.recorded).toEqual([
      { tool: "get_quote", payment: PAYMENT, selfSettled: ["eip155:2368"] },
    ]);
  });

  it("serves the identical quote over POST with a JSON body", async () => {
    const h = harness();
    const viaGet = await (await h.call("/v1/quote?task_class=T1&model=A", h.paid())).json();
    const viaPost = await (
      await h.call(
        "/v1/quote",
        h.post({ task_class: "T1", model: "A" }, { "payment-signature": "good" }),
      )
    ).json();
    expect(viaPost).toEqual(viaGet);
  });

  it("converts token counts parsed from the query string", async () => {
    const res = await harness().call("/v1/convert?model=A&input_tokens=1000&output_tokens=500", {
      headers: { "payment-signature": "good" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ siu: "0.02", usd: "0.002" });
  });

  it.each([
    ["a missing task_class", "/v1/quote?model=A"],
    ["an unknown task class", "/v1/quote?task_class=T9&model=A"],
    ["a missing model", "/v1/quote?task_class=T1"],
    ["a fractional token count", "/v1/convert?model=A&input_tokens=1.5&output_tokens=1"],
    ["a negative token count", "/v1/convert?model=A&input_tokens=-1&output_tokens=1"],
    ["an exponent token count", "/v1/convert?model=A&input_tokens=1e3&output_tokens=1"],
    ["an empty token count", "/v1/convert?model=A&input_tokens=&output_tokens=1"],
    [
      "a token count beyond safe integers",
      "/v1/convert?model=A&input_tokens=99999999999999999999&output_tokens=1",
    ],
  ])("refuses %s with a 400, uncharged, before the paywall runs", async (_label, path) => {
    const h = harness();
    const res = await h.call(path, h.paid());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ charged: false });
    expect(h.paywallCalls).toHaveLength(0);
    expect(h.recorded).toHaveLength(0);
  });

  it("refuses a model the print does not carry with a 422, uncharged, before the paywall runs", async () => {
    const h = harness();
    for (const path of [
      "/v1/quote?task_class=T1&model=ghost",
      "/v1/convert?model=ghost&input_tokens=1&output_tokens=1",
    ]) {
      const res = await h.call(path, h.paid());
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ charged: false });
    }
    expect(h.paywallCalls).toHaveLength(0);
    expect(h.recorded).toHaveLength(0);
  });

  it("treats a body that is not a JSON object as missing arguments", async () => {
    const h = harness();
    for (const body of ["[]", "null", "not json", ""]) {
      const res = await h.call("/v1/quote", {
        method: "POST",
        headers: { "payment-signature": "good", "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(400);
    }
    expect(h.paywallCalls).toHaveLength(0);
  });
});

describe("verify-receipt", () => {
  it("refuses invalid arguments with a 400, uncharged, before the paywall runs", async () => {
    const h = harness();
    for (const body of [
      {},
      { chain: "base-sepolia", tx_hash: "0x1", quote: {} },
      { chain: "solana", tx_hash: "0x1", quote: VALID_QUOTE },
    ]) {
      const res = await h.call("/v1/verify-receipt", h.post(body, { "payment-signature": "good" }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ charged: false });
    }
    expect(h.paywallCalls).toHaveLength(0);
  });

  it("returns the signed receipt with the settlement receipt header once payment clears", async () => {
    const settled: OnChainSettlement = {
      quoteHash: `0x${"a".repeat(64)}`,
      actualAmountMinorUnits: "67600",
      maxAmountMinorUnits: "67600",
      receiptRef: `0x${"b".repeat(64)}`,
      printRef: "2026-08-14",
    };
    const reader: SettlementReader = { read: async () => settled };
    const h = harness("testnet", reader);
    const res = await h.call(
      "/v1/verify-receipt",
      h.post(
        { chain: "base-sepolia", tx_hash: `0x${"ab".repeat(32)}`, quote: VALID_QUOTE },
        { "payment-signature": "good" },
      ),
    );
    expect(res.status).toBe(200);
    const receipt = (await res.json()) as Record<string, unknown>;
    expect(receipt).toMatchObject({
      matched: true,
      quote_hash: settled.quoteHash,
      chain: "base-sepolia",
    });
    expect(typeof receipt.signature).toBe("string");
    expect(res.headers.get("PAYMENT-RESPONSE")).toBe("receipt-b64");
    expect(h.recorded).toEqual([
      { tool: "verify_receipt", payment: PAYMENT, selfSettled: ["eip155:2368"] },
    ]);
  });

  it("runs after payment, so a settlement it cannot read is a 422 that says it WAS charged", async () => {
    const h = harness();
    const res = await h.call(
      "/v1/verify-receipt",
      h.post(
        { chain: "base-sepolia", tx_hash: `0x${"ab".repeat(32)}`, quote: VALID_QUOTE },
        { "payment-signature": "good" },
      ),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ charged: true });
    expect(res.headers.get("PAYMENT-RESPONSE")).toBe("receipt-b64");
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]?.tool).toBe("verify_receipt");
  });
});

describe("a tool the profile holds back", () => {
  it("answers 501 uncharged, paid or not, and never offers a payment for it", async () => {
    const h = harness("mainnet");
    const attempts: Record<string, string>[] = [{}, { "payment-signature": "good" }];
    for (const headers of attempts) {
      const res = await h.call(
        "/v1/verify-receipt",
        h.post({ chain: "base", tx_hash: "0x1", quote: VALID_QUOTE }, headers),
      );
      expect(res.status).toBe(501);
      expect(await res.json()).toMatchObject({ charged: false });
    }
    expect(h.paywallCalls).toHaveLength(0);
    expect(h.recorded).toHaveLength(0);
  });

  it("still challenges the tools that profile does serve", async () => {
    const res = await harness("mainnet").call("/v1/quote?task_class=T1&model=A");
    expect(res.status).toBe(402);
    expect(res.headers.get("x-touchstone-network-profile")).toBe("mainnet");
  });
});

describe("a payment service that does not answer", () => {
  function hungApp(paywall: ReturnType<typeof createToolPaywall>, latePaymentFor?: RestDeps<Record<string, never>>["latePaymentFor"]) {
    const recorded: string[] = [];
    const kept: Promise<unknown>[] = [];
    const app = createRestApp<Record<string, never>>({
      profileFor: async () => "testnet",
      paywallFor: () => paywall,
      toolDepsFor: () => ({
        dataSource,
        settlementReader: new StubSettlementReader(),
        attestationPrivateKeyHex: `0x${"11".repeat(32)}`,
      }),
      record: (_env, _ctx, tool) => {
        recorded.push(tool);
      },
      refundsFor: () => ({ byTransaction: async () => undefined, byPayer: async () => [] }),
      ...(latePaymentFor ? { latePaymentFor } : {}),
    });
    const request = (init: RequestInit = {}) =>
      app.request("https://mcp.example/v1/quote?task_class=T1&model=A", init, {}, {
        waitUntil: (p: Promise<unknown>) => void kept.push(p),
        passThroughOnException: () => undefined,
      } as never);
    return { request, recorded, kept };
  }

  it("gives up after 45 seconds with a 504 that no longer claims nothing was charged, and says where a refund would show", async () => {
    vi.useFakeTimers();
    const hung = (() => undefined) as unknown as ReturnType<typeof createToolPaywall>;
    const { request, recorded } = hungApp(hung);
    const pending = request();
    await vi.advanceTimersByTimeAsync(45_000);
    const res = await pending;
    expect(res.status).toBe(504);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("did not complete within 45 seconds");
    expect(body.error).toContain("GET https://mcp.example/v1/refunds?payer=");
    expect(body.error).not.toContain("Nothing was delivered");
    expect(recorded).toEqual([]);
  });

  it("a payment that clears after the 504 is recorded as paid without its result, not served", async () => {
    vi.useFakeTimers();
    let clearLate!: () => void;
    const slow = ((req: { payment?: PaymentInfo }, _res: unknown, next: () => void) => {
      clearLate = () => {
        req.payment = PAYMENT;
        next();
      };
    }) as unknown as ReturnType<typeof createToolPaywall>;
    const late: unknown[] = [];
    const { request, recorded, kept } = hungApp(slow, () => async (l) => void late.push(l));
    const pending = request({ headers: { "payment-signature": "good" } });
    await vi.advanceTimersByTimeAsync(45_000);
    expect((await pending).status).toBe(504);

    clearLate();
    await Promise.all(kept);
    expect(late).toEqual([expect.objectContaining({ transaction: "0xTx", payer: "0xPayer", network: "eip155:84532" })]);
    // Not a served call: the settlement log keeps served calls only.
    expect(recorded).toEqual([]);
  });
});

describe("GET /openapi.json", () => {
  it("describes the profile the service is on", async () => {
    const testnet = (await (await harness("testnet").call("/openapi.json")).json()) as {
      info: Record<string, unknown>;
    };
    const mainnet = (await (await harness("mainnet").call("/openapi.json")).json()) as {
      info: Record<string, unknown>;
    };
    expect(testnet.info["x-touchstone-network-profile"]).toBe("testnet");
    expect(mainnet.info["x-touchstone-network-profile"]).toBe("mainnet");
  });

  it("names the origin the request came in on as its server, whatever that is", async () => {
    const h = harness();
    for (const origin of ["https://mcp.example", "https://staging.example:8443"]) {
      const res = await h.call("/openapi.json", {}, origin);
      const doc = (await res.json()) as { servers: { url: string }[] };
      expect(doc.servers).toEqual([{ url: origin }]);
    }
  });

  it("is cached for no more than a minute, so a switch of profile shows quickly", async () => {
    const res = await harness().call("/openapi.json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
  });
});

describe("cost_per_correct_answer with a payment attached", () => {
  it("ranks the models of a task class from the class-cost files, in USD and SIU, and records the settlement", async () => {
    const h = harness();
    const res = await h.call("/v1/cost-per-correct-answer?task_class=T3&window_days=1", h.paid());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      task_class: "T3",
      task_class_name: "code",
      window_days: 1,
      siu_rate: { print_id: "2026-08-14", usd_per_siu: "0.0019" },
      rows: [
        {
          model_id: "A",
          pass_rate: "4/5",
          class_cost_usd: "0.002",
          all_in_cost_per_pass_usd: "0.0025",
          all_in_cost_per_pass_siu: "1.31579",
          median_latency_ms: "100",
        },
      ],
      prints: [{ print_id: "2026-08-14", class_costs_file: "data/runs/2026-08-14/class-costs.json" }],
    });
    expect((body.caveats as string[]).join(" ")).toMatch(/not on your task/);
    expect(h.recorded).toEqual([{ tool: "cost_per_correct_answer", payment: PAYMENT, selfSettled: ["eip155:2368"] }]);
  });

  it("serves the identical answer over POST with a JSON body, and parses a comma-separated models filter", async () => {
    const h = harness();
    const viaGet = await (await h.call("/v1/cost-per-correct-answer?task_class=T1&models=A", h.paid())).json();
    const viaPost = await (
      await h.call("/v1/cost-per-correct-answer", h.post({ task_class: "T1", models: ["A"] }, { "payment-signature": "good" }))
    ).json();
    expect(viaPost).toEqual(viaGet);
  });

  it.each([
    ["a missing task_class", "/v1/cost-per-correct-answer"],
    ["an unknown task class", "/v1/cost-per-correct-answer?task_class=T9"],
    ["a window other than 1 or 7", "/v1/cost-per-correct-answer?task_class=T1&window_days=3"],
    ["a non-numeric window", "/v1/cost-per-correct-answer?task_class=T1&window_days=week"],
  ])("refuses %s with a 400, uncharged, before the paywall runs", async (_label, path) => {
    const h = harness();
    const res = await h.call(path, h.paid());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ charged: false });
    expect(h.paywallCalls).toHaveLength(0);
  });

  it("refuses a model the window holds no data for with a 422, uncharged, before the paywall runs", async () => {
    const h = harness();
    const res = await h.call("/v1/cost-per-correct-answer?task_class=T1&models=ghost", h.paid());
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ charged: false });
    expect(h.paywallCalls).toHaveLength(0);
    expect(h.recorded).toHaveLength(0);
  });
});

describe("POST /v1/ask (the free ask_touchstone route)", () => {
  const answered: AskFn = async (input) => ({
    status: "answered",
    answer: `You asked: ${input.question}`,
    session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f",
  });

  it("is not offered without a backend", async () => {
    const h = harness();
    const res = await h.call("/v1/ask", h.post({ question: "Which tool for code?" }));
    expect(res.status).toBe(503);
  });

  it("answers free, with no paywall, forwarding the agent's own headers, and records the call", async () => {
    const seen: Record<string, string | undefined>[] = [];
    const h = harness("mainnet", new StubSettlementReader(), async (input, headers) => {
      seen.push(headers);
      return answered(input, headers);
    });
    const res = await h.call("/v1/ask", h.post({ question: "Which tool for code?" }, { "user-agent": "my-buyer-agent/1.0" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "answered",
      answer: "You asked: Which tool for code?",
      session_id: "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f",
    });
    expect(seen[0]?.["user-agent"]).toBe("my-buyer-agent/1.0");
    expect(h.paywallCalls).toEqual([]);
    expect(h.recorded).toEqual([{ tool: "ask_touchstone", payment: undefined, selfSettled: [] }]);
  });

  it("refuses a bad question with 400 and a reached limit with 429", async () => {
    const h = harness("mainnet", new StubSettlementReader(), answered);
    expect((await h.call("/v1/ask", h.post({ question: "?" }))).status).toBe(400);
    const limited = harness("mainnet", new StubSettlementReader(), async () => ({ status: "limited", answer: "Today's limit is reached." }));
    expect((await limited.call("/v1/ask", limited.post({ question: "Which tool for code?" }))).status).toBe(429);
  });
});

describe("where an agent gets stuck, it is told it can ask", () => {
  const ask: AskFn = async () => ({ status: "answered", answer: "ok" });

  it("an unpaid call's 402 keeps its x402 header and says, in the body, how to pay and where to ask", async () => {
    const h = harness("testnet", new StubSettlementReader(), ask);
    const res = await h.call("/v1/convert?model=A&input_tokens=10&output_tokens=10");
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBe("challenge-b64");
    const body = (await res.json()) as { error: string; help: { ask: string; mcp_tool: string } };
    expect(body.error).toContain("PAYMENT-REQUIRED");
    expect(body.help.ask).toContain("POST https://mcp.example/v1/ask");
  });

  it("without the backend, the 402 body is left as the paywall wrote it", async () => {
    const h = harness();
    const res = await h.call("/v1/convert?model=A&input_tokens=10&output_tokens=10");
    expect(res.status).toBe(402);
    expect(await res.text()).toBe("{}");
  });

  it("a refused paid call carries the pointer too", async () => {
    const h = harness("testnet", new StubSettlementReader(), ask);
    const res = await h.call("/v1/convert?model=A", h.paid());
    expect(res.status).toBe(400);
    expect(((await res.json()) as { help?: { mcp_tool: string } }).help?.mcp_tool).toBe("ask_touchstone");
  });
});

describe("a paid call whose payment went out but was not confirmed", () => {
  const ask: AskFn = async () => ({ status: "answered", answer: "ok" });

  it("keeps the paywall's own reason in the body, so the buyer learns its payment and the refund that follows", async () => {
    const h = harness("testnet", new StubSettlementReader(), ask);
    const res = await h.call("/v1/quote?task_class=T1&model=A", {
      headers: { "payment-signature": "unconfirmed" },
    });
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBe("challenge-b64");
    const body = (await res.json()) as { error: string; help: { mcp_tool: string } };
    expect(body.error).toBe(UNCONFIRMED_REFUSAL);
    expect(body.help.mcp_tool).toBe("ask_touchstone");
    expect(h.recorded).toEqual([]);
  });

  it("an unpaid call still gets the words on how to pay, not a stale refusal", async () => {
    const h = harness("testnet", new StubSettlementReader(), ask);
    const res = await h.call("/v1/quote?task_class=T1&model=A");
    expect(((await res.json()) as { error: string }).error).toContain("PAYMENT-REQUIRED");
  });
});

describe("GET /v1/refunds (the free refund lookup)", () => {
  const TX = `0x${"ab".repeat(32)}`;
  const PAYER = `0x${"aa".repeat(20)}`;
  const record: RefundRecord = {
    transaction: TX,
    network: "eip155:8453",
    payer: PAYER,
    paid_to: `0x${"b5".repeat(20)}`,
    amount: "2000",
    usdc: "0.002",
    status: "refunded",
    meaning: "Refunded in full to the paying address; refund_transaction is the refund.",
    noticed_at: "2026-12-07T00:45:23.000Z",
    refund_transaction: `0x${"cd".repeat(32)}`,
  };
  const asked: string[] = [];
  const lookup: RefundLookup = {
    byTransaction: async (tx) => {
      asked.push(tx);
      return tx.toLowerCase() === TX ? record : undefined;
    },
    byPayer: async (payer) => (payer.toLowerCase() === PAYER ? [record] : []),
  };

  it("is not offered without the database", async () => {
    const h = harness();
    expect((await h.call(`/v1/refunds/${TX}`)).status).toBe(503);
    expect((await h.call(`/v1/refunds?payer=${PAYER}`)).status).toBe(503);
  });

  it("answers by transaction, free, uncached, with the refund's own transaction", async () => {
    const h = harness("mainnet", new StubSettlementReader(), undefined, lookup);
    const res = await h.call(`/v1/refunds/${TX.toUpperCase().replace("0X", "0x")}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(record);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(h.paywallCalls).toEqual([]);
  });

  it("a payment not listed is 404 with words; a malformed hash is 400 and never reaches the database", async () => {
    asked.length = 0;
    const h = harness("mainnet", new StubSettlementReader(), undefined, lookup);
    const missing = await h.call(`/v1/refunds/0x${"00".repeat(32)}`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toMatch(/not listed here/);
    expect((await h.call("/v1/refunds/0x1234")).status).toBe(400);
    expect((await h.call("/v1/refunds/x'%3B%20DROP%20TABLE%20settlements")).status).toBe(400);
    expect(asked).toEqual([`0x${"00".repeat(32)}`]);
  });

  it("answers by payer, and refuses anything that is not an address", async () => {
    const h = harness("mainnet", new StubSettlementReader(), undefined, lookup);
    const res = await h.call(`/v1/refunds?payer=${PAYER}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ payments: [record] });
    const none = await h.call(`/v1/refunds?payer=0x${"11".repeat(20)}`);
    expect(await none.json()).toEqual({ payments: [] });
    expect((await h.call("/v1/refunds")).status).toBe(400);
    expect((await h.call("/v1/refunds?payer=0xabc")).status).toBe(400);
  });

  it("a database that fails answers 503, never a stack trace", async () => {
    const broken: RefundLookup = {
      byTransaction: async () => {
        throw new Error("D1_ERROR: no such table");
      },
      byPayer: async () => {
        throw new Error("D1_ERROR: no such table");
      },
    };
    const h = harness("mainnet", new StubSettlementReader(), undefined, broken);
    const res = await h.call(`/v1/refunds/${TX}`);
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/D1_ERROR/);
    expect((await h.call(`/v1/refunds?payer=${PAYER}`)).status).toBe(503);
  });

  it("is listed in /openapi.json, free, only when offered", async () => {
    const without = (await (await harness("mainnet").call("/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(without.paths["/v1/refunds/{transaction}"]).toBeUndefined();
    const h = harness("mainnet", new StubSettlementReader(), undefined, lookup);
    const doc = (await (await h.call("/openapi.json")).json()) as {
      paths: Record<string, { get?: { security?: unknown[]; "x-price-usd"?: unknown } }>;
    };
    expect(doc.paths["/v1/refunds/{transaction}"]?.get?.security).toEqual([]);
    expect(doc.paths["/v1/refunds"]?.get?.security).toEqual([]);
    expect(doc.paths["/v1/refunds/{transaction}"]?.get?.["x-price-usd"]).toBeUndefined();
  });
});

// A real x402 v2 challenge as Circle's middleware writes it: a relative resource URL, no extensions.
const REAL_CHALLENGE = Buffer.from(
  JSON.stringify({
    x402Version: 2,
    resource: { url: "/v1/quote", description: "Touchstone Assay", mimeType: "application/json" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        amount: "2000",
        payTo: "0x0000000000000000000000000000000000000001",
        maxTimeoutSeconds: 300,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  }),
).toString("base64");
const decodeHeader = (value: string | null) =>
  JSON.parse(Buffer.from(value ?? "", "base64").toString("utf8")) as Record<string, unknown>;

describe("the 402 body repeats the x402 challenge, for clients that read it there", () => {
  const ask: AskFn = async () => ({ status: "answered", answer: "ok" });

  it("carries the header's challenge, decoded (Bazaar block and absolute URL included), beside the words and where to ask", async () => {
    const h = harness("mainnet", new StubSettlementReader(), ask, undefined, REAL_CHALLENGE);
    const res = await h.call("/v1/quote");
    expect(res.status).toBe(402);
    expect(res.headers.get("content-type")).toContain("application/json");
    const header = decodeHeader(res.headers.get("PAYMENT-REQUIRED"));
    const body = (await res.json()) as Record<string, unknown> & { error: string; help: { mcp_tool: string } };
    expect(body.x402Version).toBe(2);
    expect(body.accepts).toEqual(header.accepts);
    expect(body.resource).toEqual(header.resource);
    expect(body.extensions).toEqual(header.extensions);
    expect((body.resource as { url: string }).url).toBe("https://mcp.example/v1/quote");
    expect(body.extensions).toHaveProperty("bazaar");
    expect(body.error).toContain("PAYMENT-REQUIRED");
    expect(body.help.mcp_tool).toBe("ask_touchstone");
  });

  it("carries it without the ask backend too", async () => {
    const h = harness("mainnet", new StubSettlementReader(), undefined, undefined, REAL_CHALLENGE);
    const body = (await (await h.call("/v1/quote")).json()) as Record<string, unknown>;
    expect(body.accepts).toEqual(decodeHeader(REAL_CHALLENGE).accepts);
    expect(body).not.toHaveProperty("help");
  });

  it("keeps a refused payment's reason when only the challenge carries it", async () => {
    const h = harness("mainnet", new StubSettlementReader(), ask, undefined, REAL_CHALLENGE);
    const res = await h.call("/v1/quote?task_class=T1&model=A", {
      headers: { "payment-signature": "refused-in-header" },
    });
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_signature");
  });
});

describe("GET /.well-known/x402", () => {
  it("lists the profile's paid routes on the origin the request came in on, cached for a minute", async () => {
    const h = harness("mainnet");
    const res = await h.call("/.well-known/x402", {}, "https://api.other.example");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const body = (await res.json()) as {
      version: number;
      resources: { url: string; name: string; description: string }[];
      instructions: string;
    };
    expect(body.version).toBe(1);
    expect(body.resources.map((r) => r.url)).toEqual([
      "https://api.other.example/v1/quote",
      "https://api.other.example/v1/convert",
      "https://api.other.example/v1/cost-per-correct-answer",
    ]);
    expect(body.resources.every((r) => r.name !== "" && r.description !== "")).toBe(true);
    expect(body.instructions).toContain("Paid per call in USDC over x402");
  });
});

describe("GET /skill.md and /llms.txt", () => {
  it("serve the same Markdown page, for the origin the request came in on, cached for a minute", async () => {
    const h = harness("mainnet");
    const skill = await h.call("/skill.md", {}, "https://api.other.example");
    const llms = await h.call("/llms.txt", {}, "https://api.other.example");
    expect(skill.status).toBe(200);
    expect(skill.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(skill.headers.get("cache-control")).toBe("public, max-age=60");
    const text = await skill.text();
    expect(await llms.text()).toBe(text);
    expect(text).toContain("`GET https://api.other.example/v1/quote`");
  });
});

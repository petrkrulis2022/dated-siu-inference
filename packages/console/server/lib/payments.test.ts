import { describe, expect, it } from "vitest";
import {
  PAYMENTS_ROW_LIMIT,
  PAYMENTS_SQL,
  atomicToDecimal,
  classOf,
  summarisePayments,
  txOf,
  type PaymentRow,
} from "./payments.js";

const NOW = new Date("2026-11-28T15:00:00.000Z");
const INTERNAL = "0x22e2f3427ffbf5d453649824c7bfcb6c8f12d743";
const OUTSIDE = "0x1111111111111111111111111111111111111111";

let id = 0;
const row = (over: Partial<PaymentRow> = {}): PaymentRow => ({
  id: ++id,
  at: "2026-11-26T17:04:53.812Z",
  tool: "get_quote",
  network: "eip155:8453",
  route: "gateway-batched",
  amount: "1000",
  payer: INTERNAL,
  reference: `ref-${id}`,
  batch_tx: null,
  traffic: "internal",
  via: null,
  ...over,
});

describe("PAYMENTS_SQL", () => {
  it("is one fixed read of the classified view, newest first, with a limit", () => {
    expect(PAYMENTS_SQL).toMatch(/^SELECT [a-z_, ]+ FROM settlements_classified ORDER BY at DESC, id DESC LIMIT \d+$/);
    expect(PAYMENTS_SQL).not.toMatch(/;|INSERT|UPDATE|DELETE|DROP|ALTER/i);
  });
});

describe("atomicToDecimal", () => {
  it("shifts the point exactly and keeps every decimal place", () => {
    expect(atomicToDecimal("1000", 6)).toBe("0.001000");
    expect(atomicToDecimal("0", 6)).toBe("0.000000");
    expect(atomicToDecimal("1234567", 6)).toBe("1.234567");
    expect(atomicToDecimal("10000000000000000", 18)).toBe("0.010000000000000000");
  });

  it("returns undefined for anything that is not a whole number of atomic units", () => {
    for (const bad of ["", "-1", "1.5", "1e6", " 1", "01"]) expect(atomicToDecimal(bad, 6)).toBeUndefined();
  });
});

describe("summarisePayments: mainnet", () => {
  const rows = [
    row({ at: "2026-11-26T17:04:53.812Z", network: "eip155:8453", tool: "get_quote", amount: "1000", traffic: "internal", via: null }),
    row({ at: "2026-11-26T17:05:00.000Z", network: "eip155:5042", tool: "convert", amount: "1000", traffic: "internal", via: null }),
    row({ at: "2026-11-27T09:00:00.000Z", network: "eip155:8453", tool: "get_quote", amount: "1000", traffic: "organic", payer: OUTSIDE, via: "mcprush" }),
    row({ at: "2026-11-28T10:00:00.000Z", network: "eip155:5042", tool: "convert", amount: "2500", traffic: "campaign", payer: OUTSIDE, via: "registry" }),
    row({ at: "2026-11-27T12:00:00.000Z", network: "eip155:8453", tool: "get_quote", amount: "1000", traffic: "organic", payer: OUTSIDE, via: "mcprush" }),
  ];
  const r = summarisePayments(rows, NOW);

  it("totals the mainnet payments exactly, in USDC", () => {
    expect(r.mainnet.calls).toBe(5);
    expect(r.mainnet.usdc).toBe("0.006500");
    expect(r.mainnet.firstAt).toBe("2026-11-26T17:04:53.812Z");
    expect(r.mainnet.lastAt).toBe("2026-11-28T10:00:00.000Z");
  });

  it("splits by who paid: a wallet off the label list is unlabelled, never a sale, and own tests are never traction", () => {
    expect(r.mainnet.byTraffic.map((g) => [g.key, g.calls, g.usdc])).toEqual([
      ["unlabelled", 2, "0.002000"],
      ["campaign", 1, "0.002500"],
      ["internal", 2, "0.002000"],
    ]);
    expect(r.latest.every((l) => l.class !== "sale")).toBe(true);
  });

  it("splits by the listing that brought the payment, and names the ones from before tracking", () => {
    const byVia = Object.fromEntries(r.mainnet.byVia.map((g) => [g.key, [g.calls, g.usdc]]));
    expect(byVia).toEqual({
      "(before tracking)": [2, "0.002000"],
      mcprush: [2, "0.002000"],
      registry: [1, "0.002500"],
    });
  });

  it("splits by tool and by network, naming each chain", () => {
    expect(Object.fromEntries(r.mainnet.byTool.map((g) => [g.key, g.calls]))).toEqual({ get_quote: 3, convert: 2 });
    expect(r.mainnet.byNetwork.map((g) => [g.label, g.calls, g.usdc]).sort()).toEqual([
      ["Arc", 2, "0.003500"],
      ["Base", 3, "0.003000"],
    ]);
  });

  it("gives the last 30 UTC days, oldest first, with quiet days as zero", () => {
    expect(r.mainnet.byDay).toHaveLength(30);
    expect(r.mainnet.byDay[0]!.key).toBe("2026-10-30");
    expect(r.mainnet.byDay.at(-1)!.key).toBe("2026-11-28");
    const byKey = Object.fromEntries(r.mainnet.byDay.map((d) => [d.key, [d.calls, d.usdc]]));
    expect(byKey["2026-11-26"]).toEqual([2, "0.002000"]);
    expect(byKey["2026-11-27"]).toEqual([2, "0.002000"]);
    expect(byKey["2026-11-28"]).toEqual([1, "0.002500"]);
    expect(byKey["2026-11-25"]).toEqual([0, "0.000000"]);
  });
});

describe("summarisePayments: exactness", () => {
  it("sums with whole numbers, never floats: a total above 2^53 micro-USDC keeps every digit", () => {
    const r = summarisePayments([row({ amount: "9007199254740993" }), row({ amount: "1" })], NOW);
    expect(r.mainnet.usdc).toBe("9007199254.740994");
  });
});

describe("summarisePayments: testnet and the rest", () => {
  it("keeps testnet payments out of the mainnet figures and lists them by network", () => {
    const r = summarisePayments(
      [
        row({ network: "eip155:84532", amount: "1000" }),
        row({ network: "eip155:5042002", amount: "10000" }),
        row({ network: "eip155:2368", amount: "5000000000000000" }),
        row({ network: "eip155:8453", amount: "1000" }),
      ],
      NOW,
    );
    expect(r.mainnet.calls).toBe(1);
    expect(r.mainnet.usdc).toBe("0.001000");
    expect(r.testnet.calls).toBe(3);
    expect(r.testnet.byNetwork.map((n) => [n.chain, n.asset, n.calls, n.amount]).sort()).toEqual([
      ["Arc Testnet", "USDC", 1, "0.010000"],
      ["Base Sepolia", "USDC", 1, "0.001000"],
      ["KiteAI Testnet", "PYUSD", 1, "0.005000000000000000"],
    ]);
  });

  it("lists the latest payments newest first, all networks, each with its exact amount and payer", () => {
    const rows = Array.from({ length: 130 }, (_, i) =>
      row({ at: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(), amount: String(1000 + i) }),
    );
    const r = summarisePayments(rows, NOW);
    expect(r.latest).toHaveLength(100);
    expect(r.latest[0]!.at > r.latest[1]!.at).toBe(true);
    expect(r.latest[0]).toMatchObject({ chain: "Base", mainnet: true, asset: "USDC", amountAtomic: "1129", amount: "0.001129", payer: INTERNAL, traffic: "internal" });
  });

  it("skips a payment on a network it does not know, and says so rather than guess its decimals", () => {
    const r = summarisePayments([row({ network: "eip155:1" }), row({ network: "eip155:1" }), row()], NOW);
    expect(r.mainnet.calls).toBe(1);
    expect(r.skipped).toEqual({ unknownNetwork: 2, badAmount: 0, networks: ["eip155:1"] });
  });

  it("skips a payment whose amount is not a whole number, and counts it", () => {
    const r = summarisePayments([row({ amount: "1.5" }), row()], NOW);
    expect(r.mainnet.calls).toBe(1);
    expect(r.skipped.badAmount).toBe(1);
  });

  it("says when the log is longer than what was read, so the totals are not mistaken for complete", () => {
    const rows = Array.from({ length: PAYMENTS_ROW_LIMIT + 1 }, () => row());
    expect(summarisePayments(rows, NOW).truncated).toBe(true);
    expect(summarisePayments(rows.slice(0, PAYMENTS_ROW_LIMIT), NOW).truncated).toBe(false);
  });

  it("is an honest empty report with no payments", () => {
    const r = summarisePayments([], NOW);
    expect(r.mainnet).toMatchObject({ calls: 0, usdc: "0.000000", firstAt: null, lastAt: null });
    expect(r.latest).toEqual([]);
    expect(r.generatedAt).toBe(NOW.toISOString());
  });
});

describe("the class and the chain transaction each payment shows", () => {
  it("only a confirmed wallet reads as a sale; anything not labelled internal or campaign is unlabelled", () => {
    expect(classOf("internal")).toBe("internal");
    expect(classOf("campaign")).toBe("campaign");
    expect(classOf("confirmed")).toBe("sale");
    expect(classOf("verifier")).toBe("verifier"); // a paid delivery check, never a sale
    expect(classOf("organic")).toBe("unlabelled");
    expect(classOf("")).toBe("unlabelled");
  });

  it("a Gateway payment shows its batch once reconciled; the others show their own transaction", () => {
    const tx = `0x${"ab".repeat(32)}`;
    expect(txOf("gateway-batched", "7c576ae4-c5b8-4223-a6db-ea9150676696", tx)).toBe(tx);
    expect(txOf("gateway-batched", "7c576ae4-c5b8-4223-a6db-ea9150676696", null)).toBeNull();
    expect(txOf("facilitator", tx, null)).toBe(tx);
    expect(txOf("self-settled", "not-a-hash", null)).toBeNull();
  });
});

describe("payments settled without a result (2026-12-07)", () => {
  it("are listed with their amount in USDC and their status, newest first as read", async () => {
    const { summarisePayments: summarise } = await import("./payments.js");
    const r = summarise([], new Date("2026-12-07T09:00:00Z"), [
      { tx: "0xb85b", network: "eip155:8453", payer: "0xaa34", amount: "2000", status: "refunded", noticed_at: "2026-12-07T00:45:40.000Z", refund_tx: "0xrefund" },
      { tx: "0xc0de", network: "eip155:8453", payer: "0xbb", amount: "2000", status: "unconfirmed", noticed_at: "2026-12-06T10:00:00.000Z", refund_tx: null },
    ]);
    expect(r.undelivered).toEqual([
      { tx: "0xb85b", network: "eip155:8453", payer: "0xaa34", usdc: "0.002000", status: "refunded", noticedAt: "2026-12-07T00:45:40.000Z", refundTx: "0xrefund" },
      { tx: "0xc0de", network: "eip155:8453", payer: "0xbb", usdc: "0.002000", status: "unconfirmed", noticedAt: "2026-12-06T10:00:00.000Z", refundTx: null },
    ]);
    expect(summarise([]).undelivered).toEqual([]);
  });
});

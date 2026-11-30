import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { printBodyHashHex, printBodyOf } from "@touchstone/print";
import type { Print } from "@touchstone/sdk";
// @ts-expect-error: a plain JavaScript file, published as a script people download and run; it has no type declarations on purpose.
import {
  CHAINS,
  EXCLUDED_FIELDS,
  POSTED_AT_SELECTOR,
  PRINT_POSTED_V2_TOPIC,
  bodyHashOf,
  canonicalJson,
  checkAnchors,
  decodePrintPostedV2,
  findPrintPosted,
  findPrintPostedInReceipt,
  keccak256Hex,
} from "../static/verify-print.mjs";
import { EXCLUDED_FIELDS as RECIPE_FIELDS } from "./verify-recipe.js";

const REPO = resolve(process.cwd(), "..");
const PRINTS = join(REPO, "data/prints");
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("verify-print.mjs: the script anyone downloads and runs", () => {
  it("is keccak256 (the original padding), not SHA3-256: it matches the published test vectors", () => {
    expect(keccak256Hex(utf8(""))).toBe("0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    expect(keccak256Hex(utf8("abc"))).toBe("0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
    // Longer than one 136-byte block, and exactly one block, so the multi-block and padding-edge paths run.
    expect(keccak256Hex(utf8("a".repeat(136)))).toMatch(/^0x[0-9a-f]{64}$/);
    expect(keccak256Hex(utf8("a".repeat(200)))).not.toBe(keccak256Hex(utf8("a".repeat(201))));
  });

  it("canonicalises like RFC 8785 for what a print holds: keys sorted, no whitespace, nested", () => {
    expect(canonicalJson({ b: 1, a: [true, null, "x"], c: { z: 0.5, y: "é" } })).toBe('{"a":[true,null,"x"],"b":1,"c":{"y":"é","z":0.5}}');
  });

  // Every print, hashed by the downloadable script's own pure-JS keccak: about 12 ms each, and three
  // more prints a day. At 417 prints it took 5.1 s and hit vitest's 5 s default on CI (2026-11-28),
  // so it gets a budget sized for years of prints instead of the default.
  it("reproduces the body hash of EVERY published print exactly as packages/print computes it", { timeout: 120_000 }, () => {
    const files = readdirSync(PRINTS).filter((f) => /^\d{4}-\d{2}-\d{2}.*\.json$/.test(f));
    expect(files.length).toBeGreaterThan(100);
    for (const f of files) {
      const print = JSON.parse(readFileSync(join(PRINTS, f), "utf-8")) as Print;
      expect(bodyHashOf(print), f).toBe(printBodyHashHex(print));
    }
  });

  it("removes exactly the five fields the code removes, and the page and verify.json list the same five", () => {
    const marked = Object.fromEntries(EXCLUDED_FIELDS.map((f: string) => [f, "x"]));
    const body = printBodyOf({ ...marked, keep: 1 } as unknown as Print) as unknown as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["keep"]);
    expect([...EXCLUDED_FIELDS].sort()).toEqual([...RECIPE_FIELDS].sort());
  });

  it("carries the same contract table as the deployment records", () => {
    for (const slug of ["base-sepolia", "arc-testnet"]) {
      const d = JSON.parse(readFileSync(join(REPO, "data/deployments", `${slug}.json`), "utf-8"));
      const c = CHAINS[slug];
      expect(c.contract).toBe(d.contracts.TouchstoneAttestation.address);
      expect(c.publisher).toBe(d.contracts.TouchstoneAttestation.constructorArgs.publisher_);
      expect(c.explorer).toBe(d.network.explorer);
      expect(c.chainId).toBe(d.network.chainId);
    }
  });

  it("finds a PrintPosted event for the hash in an explorer's logs, and only from the contract", () => {
    const hash = "0x1bc31661ace7ee155ae5e2fd4d1a7e4a6a47c844457abea9c5ee1f3ff0bcaa5a";
    const logs = {
      items: [
        { address: { hash: "0xAAAA" }, block_number: 1, decoded: { parameters: [{ name: "bodyHash", value: hash }] } },
        { address: { hash: "0xf60701793ed168ffd6e818e1dccb600393297190" }, block_number: 48085622, decoded: { parameters: [{ name: "bodyHash", value: hash.toUpperCase().replace("0X", "0x") }, { name: "version", value: "SIU-2026a" }, { name: "timestamp", value: "1791939532" }] } },
      ],
    };
    expect(findPrintPosted(logs, CHAINS["base-sepolia"].contract, hash)).toEqual({ block: 48085622, version: "SIU-2026a", timestamp: 1791939532 });
    expect(findPrintPosted(logs, CHAINS["arc-testnet"].contract, hash)).toBeUndefined();
    expect(findPrintPosted(logs, CHAINS["base-sepolia"].contract, "0x" + "00".repeat(32))).toBeUndefined();
    expect(findPrintPosted({}, CHAINS["base-sepolia"].contract, hash)).toBeUndefined();
  });

  describe("checkAnchors: every chain the print carries", () => {
    const hash = "0x1bc31661ace7ee155ae5e2fd4d1a7e4a6a47c844457abea9c5ee1f3ff0bcaa5a";
    const BASE_TX = "0x" + "ba".repeat(32);
    const ARC_TX = "0x" + "ac".repeat(32);
    const logsFor = (contract: string, bodyHash: string) => ({
      items: [{ address: { hash: contract }, block_number: 7, decoded: { parameters: [{ name: "bodyHash", value: bodyHash }, { name: "version", value: "SIU-2026a" }, { name: "timestamp", value: "1791939532" }] } }],
    });
    /** A fake explorer: answers by host and transaction, and records which URLs were asked for. */
    const fakeFetch = (answers: Record<string, unknown>) => {
      const asked: string[] = [];
      const fn = async (url: string) => {
        asked.push(url);
        const hit = Object.entries(answers).find(([k]) => url.includes(k));
        if (!hit) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => hit[1] };
      };
      return { fn, asked };
    };
    const base = (extra: Record<string, unknown> = {}) => ({ chain: "base-sepolia", status: "anchored", tx_hash: BASE_TX, ...extra });
    const arcAnchored = { chain: "arc-testnet", status: "anchored", tx_hash: ARC_TX };

    it("checks both chains, each against its own explorer and contract, and passes when both carry the hash", async () => {
      const { fn, asked } = fakeFetch({
        [`${CHAINS["base-sepolia"].explorer}/api/v2/transactions/${BASE_TX}`]: logsFor(CHAINS["base-sepolia"].contract, hash),
        [`${CHAINS["arc-testnet"].explorer}/api/v2/transactions/${ARC_TX}`]: logsFor(CHAINS["arc-testnet"].contract, hash),
      });
      const r = await checkAnchors({ anchor: base({ additional_anchors: [arcAnchored] }) }, hash, fn);
      expect(r.verified).toBe(2);
      expect(r.problems).toEqual([]);
      expect(asked).toHaveLength(2);
      expect(r.lines.join("\n")).toContain("ANCHORED on Base Sepolia");
      expect(r.lines.join("\n")).toContain("ANCHORED on Arc Testnet");
    });

    it("does not accept an Arc event emitted by the wrong contract, or carrying another hash", async () => {
      const wrongContract = fakeFetch({ [ARC_TX]: logsFor(CHAINS["base-sepolia"].contract, hash), [BASE_TX]: logsFor(CHAINS["base-sepolia"].contract, hash) });
      const a = await checkAnchors({ anchor: base({ additional_anchors: [arcAnchored] }) }, hash, wrongContract.fn);
      expect(a.verified).toBe(1);
      expect(a.problems).toEqual(["Arc Testnet: not found"]);
      const otherHash = fakeFetch({ [ARC_TX]: logsFor(CHAINS["arc-testnet"].contract, "0x" + "00".repeat(32)), [BASE_TX]: logsFor(CHAINS["base-sepolia"].contract, hash) });
      const b = await checkAnchors({ anchor: base({ additional_anchors: [arcAnchored] }) }, hash, otherHash.fn);
      expect(b.problems).toEqual(["Arc Testnet: not found"]);
    });

    it("prints a further chain recorded as failed or skipped as recorded, and is not an error: that chain is best-effort", async () => {
      const { fn } = fakeFetch({ [BASE_TX]: logsFor(CHAINS["base-sepolia"].contract, hash) });
      for (const status of ["failed", "skipped"]) {
        const r = await checkAnchors({ anchor: base({ additional_anchors: [{ chain: "arc-testnet", status, notes: "rpc down" }] }) }, hash, fn);
        expect(r.verified).toBe(1);
        expect(r.problems).toEqual([]);
        expect(r.lines.join("\n")).toContain(`recorded as ${status} (rpc down)`);
      }
    });

    it("does not pass on an unchecked claim alone: 'already-anchored' with no transaction is printed, never counted as verified", async () => {
      const r = await checkAnchors({ anchor: { chain: "arc-testnet", status: "already-anchored" } }, hash, fakeFetch({}).fn);
      expect(r.verified).toBe(0);
      expect(r.lines.join("\n")).toContain("postedAt(bodyHash)");
    });

    it("fails when the print's own (first) anchor is missing or not anchored, even if a further chain verified", async () => {
      const { fn } = fakeFetch({ [ARC_TX]: logsFor(CHAINS["arc-testnet"].contract, hash) });
      const none = await checkAnchors({}, hash, fn);
      expect(none.problems).toEqual(["no anchor"]);
      const pending = await checkAnchors({ anchor: { chain: "base-sepolia", status: "failed", notes: "x", additional_anchors: [arcAnchored] } }, hash, fn);
      expect(pending.verified).toBe(1);
      expect(pending.problems).toEqual(["Base Sepolia: not anchored"]);
    });

    it("reports an explorer outage, whether it answers with an error or throws, as a problem rather than a pass", async () => {
      const down = async () => ({ ok: false, status: 503, json: async () => ({}) });
      const a = await checkAnchors({ anchor: base() }, hash, down);
      expect(a.problems).toEqual(["Base Sepolia: lookup failed"]);
      const throws = async () => {
        throw new Error("getaddrinfo ENOTFOUND");
      };
      const b = await checkAnchors({ anchor: base() }, hash, throws);
      expect(b.problems).toEqual(["Base Sepolia: lookup failed"]);
      expect(b.lines.join("\n")).toContain("ENOTFOUND");
    });

    it("an older print with no additional_anchors is checked on its one chain exactly as before", async () => {
      const { fn, asked } = fakeFetch({ [BASE_TX]: logsFor(CHAINS["base-sepolia"].contract, hash) });
      const r = await checkAnchors({ anchor: base() }, hash, fn);
      expect(r.verified).toBe(1);
      expect(r.problems).toEqual([]);
      expect(asked).toHaveLength(1);
    });
  });
});


// ---- TouchstoneAttestationV2 (Base and Arc mainnet): looked up over the chain's own JSON-RPC, not an explorer ------------------------------------------
// The log below is REAL: the PrintPosted event of the rehearsal transaction 0x0732eb65…3deb on Base Sepolia's V2 contract, as eth_getTransactionReceipt returned it.
// Its first topic is what the compiler gives for the event (checked with `forge inspect`), and its data carries the three strings and the block time.
const REAL_V2_LOG = {
  address: "0x255303f570d0874b4d512a7d46cd4e82a2875774",
  topics: ["0x3d67f95ea61017591083df6c5ad026a27aaabd82d3b2170c439f6feb663a3e7e", "0x243961a243ef57b4d2509339ec592304fe0c9fcedca64e30ba4a3def2f8fa20a"],
  data: "0x000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000006b0af96e00000000000000000000000000000000000000000000000000000000000000095349552d32303236610000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a323032362d31312d323800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000876302d6472616674000000000000000000000000000000000000000000000000",
  blockNumber: "0x3dcba66",
};
const REAL_V2_FIELDS = { version: "SIU-2026a", printDate: "2026-11-28", methodologyVersion: "v0-draft", timestamp: 1795881326 };

describe("verify-print.mjs: TouchstoneAttestationV2 on the mainnets", () => {
  it("knows the event's first topic and postedAt's selector exactly as the compiler gives them", () => {
    expect(PRINT_POSTED_V2_TOPIC).toBe(REAL_V2_LOG.topics[0]);
    expect(PRINT_POSTED_V2_TOPIC).toBe("0x3d67f95ea61017591083df6c5ad026a27aaabd82d3b2170c439f6feb663a3e7e");
    expect(POSTED_AT_SELECTOR).toBe("0x0ff2ee35");
  });

  it("carries the mainnet contract table of the deployment records, marked as the second contract and with a public RPC", () => {
    for (const slug of ["base-mainnet", "arc-mainnet"]) {
      const d = JSON.parse(readFileSync(join(REPO, "data/deployments", `${slug}.json`), "utf-8"));
      const c = CHAINS[slug];
      expect(c.version, slug).toBe(2);
      expect(c.contract).toBe(d.contracts.TouchstoneAttestationV2.address);
      expect(c.publisher).toBe(d.contracts.TouchstoneAttestationV2.constructorArgs.publisher_);
      expect(c.admin).toBe(d.contracts.TouchstoneAttestationV2.constructorArgs.admin_);
      expect(c.explorer).toBe(d.network.explorer);
      expect(c.chainId).toBe(d.network.chainId);
      expect(c.rpc).toBe(d.network.rpcUrl);
    }
  });

  it("decodes the version, print date, methodology version and block time from a real log's data", () => {
    expect(decodePrintPostedV2(REAL_V2_LOG.data)).toEqual(REAL_V2_FIELDS);
  });

  it("returns nothing, and does not throw, for data that is too short, has an offset outside it, or a string longer than it", () => {
    expect(decodePrintPostedV2("0x")).toBeUndefined();
    expect(decodePrintPostedV2(REAL_V2_LOG.data.slice(0, 200))).toBeUndefined();
    const badOffset = "0x" + "00".repeat(31) + "ff" + REAL_V2_LOG.data.slice(2 + 64);
    expect(decodePrintPostedV2(badOffset)).toBeUndefined();
    // An offset that is in range but not 32-byte aligned, or that points back into the four head words, is not a layout the ABI produces.
    const misaligned = REAL_V2_LOG.data.slice(0, 2 + 60) + "0081" + REAL_V2_LOG.data.slice(2 + 64);
    const insideHead = REAL_V2_LOG.data.slice(0, 2 + 60) + "0020" + REAL_V2_LOG.data.slice(2 + 64);
    expect(misaligned).toHaveLength(REAL_V2_LOG.data.length);
    expect(insideHead).toHaveLength(REAL_V2_LOG.data.length);
    expect(decodePrintPostedV2(misaligned)).toBeUndefined();
    expect(decodePrintPostedV2(insideHead)).toBeUndefined();
    const hugeLength = REAL_V2_LOG.data.slice(0, 2 + 64 * 4) + "00".repeat(28) + "ffffffff" + REAL_V2_LOG.data.slice(2 + 64 * 5);
    expect(decodePrintPostedV2(hugeLength)).toBeUndefined();
    expect(decodePrintPostedV2(undefined)).toBeUndefined();
  });

  describe("findPrintPostedInReceipt", () => {
    const receipt = { status: "0x1", logs: [REAL_V2_LOG] };
    const hash = REAL_V2_LOG.topics[1];

    it("finds the event for the hash, from the contract, and gives the block and the fields", () => {
      expect(findPrintPostedInReceipt(receipt, REAL_V2_LOG.address, hash)).toEqual({ block: 0x3dcba66, ...REAL_V2_FIELDS });
    });

    it("ignores the letter case of the contract address and of the hash", () => {
      expect(findPrintPostedInReceipt(receipt, REAL_V2_LOG.address.toUpperCase().replace("0X", "0x"), hash.toUpperCase().replace("0X", "0x"))).toBeDefined();
    });

    it("finds nothing for another contract, another hash, another event, a reverted transaction or no receipt", () => {
      expect(findPrintPostedInReceipt(receipt, "0x" + "11".repeat(20), hash)).toBeUndefined();
      expect(findPrintPostedInReceipt(receipt, REAL_V2_LOG.address, "0x" + "00".repeat(32))).toBeUndefined();
      const otherEvent = { status: "0x1", logs: [{ ...REAL_V2_LOG, topics: ["0x" + "22".repeat(32), hash] }] };
      expect(findPrintPostedInReceipt(otherEvent, REAL_V2_LOG.address, hash)).toBeUndefined();
      expect(findPrintPostedInReceipt({ status: "0x0", logs: [REAL_V2_LOG] }, REAL_V2_LOG.address, hash)).toBeUndefined();
      expect(findPrintPostedInReceipt(null, REAL_V2_LOG.address, hash)).toBeUndefined();
      expect(findPrintPostedInReceipt({ status: "0x1" }, REAL_V2_LOG.address, hash)).toBeUndefined();
    });
  });

  describe("checkAnchors over JSON-RPC", () => {
    const hash = "0x1bc31661ace7ee155ae5e2fd4d1a7e4a6a47c844457abea9c5ee1f3ff0bcaa5a";
    const SEPOLIA_TX = "0x" + "5e".repeat(32);
    const BASE_TX = "0x" + "ba".repeat(32);
    const ARC_TX = "0x" + "ac".repeat(32);
    const base = CHAINS["base-mainnet"];
    const arc = CHAINS["arc-mainnet"];
    // The real log, moved to a mainnet contract and to this print's hash: the shape is the chain's, the addresses are the table's.
    const logOn = (contract: string, bodyHash = hash) => ({ ...REAL_V2_LOG, address: contract.toLowerCase(), topics: [REAL_V2_LOG.topics[0], bodyHash] });
    const printWith = (additional: unknown[]) => ({
      print_id: "2026-11-29",
      anchor: { chain: "base-sepolia", status: "anchored", tx_hash: SEPOLIA_TX, additional_anchors: additional },
    });

    /** A fake network: the Base Sepolia explorer (for the print's first anchor) and each mainnet's JSON-RPC. Records every request. */
    function network(opts: { receipts?: Record<string, unknown>; postedAt?: Record<string, bigint>; rpcStatus?: number; rpcError?: string } = {}) {
      const asked: string[] = [];
      const fetchFn = async (url: string, init?: { method?: string; body?: string }) => {
        if (url.includes("base-sepolia.blockscout.com")) {
          asked.push(`GET ${url}`);
          const items = [{ address: { hash: CHAINS["base-sepolia"].contract }, block_number: 1, decoded: { parameters: [{ name: "bodyHash", value: hash }, { name: "version", value: "SIU-2026a" }, { name: "timestamp", value: "1791939532" }] } }];
          return { ok: true, status: 200, json: async () => ({ items }) };
        }
        const body = JSON.parse(init?.body ?? "{}");
        asked.push(`${init?.method ?? "GET"} ${url} ${body.method}`);
        if (opts.rpcStatus) return { ok: false, status: opts.rpcStatus, json: async () => ({}) };
        if (opts.rpcError) return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: opts.rpcError } }) };
        let result: unknown = null;
        if (body.method === "eth_getTransactionReceipt") result = opts.receipts?.[body.params[0]] ?? null;
        if (body.method === "eth_call") {
          const data: string = body.params[0].data;
          expect(data.slice(0, 10)).toBe(POSTED_AT_SELECTOR);
          const key = `${body.params[0].to.toLowerCase()}:${"0x" + data.slice(10)}`;
          result = "0x" + (opts.postedAt?.[key] ?? 0n).toString(16).padStart(64, "0");
        }
        return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: body.id, result }) };
      };
      return { fetchFn, asked };
    }
    const receiptFor = (log: unknown) => ({ status: "0x1", logs: [log] });

    it("verifies a mainnet anchor from the transaction's receipt on that chain's own RPC, never through an explorer", async () => {
      const net = network({ receipts: { [BASE_TX]: receiptFor(logOn(base.contract)), [ARC_TX]: receiptFor(logOn(arc.contract)) } });
      const print = printWith([{ chain: "base-mainnet", status: "anchored", tx_hash: BASE_TX }, { chain: "arc-mainnet", status: "anchored", tx_hash: ARC_TX }]);
      const r = await checkAnchors(print, hash, net.fetchFn);
      expect(r.problems).toEqual([]);
      expect(r.verified).toBe(3);
      expect(net.asked).toContain(`POST ${base.rpc} eth_getTransactionReceipt`);
      expect(net.asked).toContain(`POST ${arc.rpc} eth_getTransactionReceipt`);
      expect(net.asked.filter((a) => a.includes("basescan") || a.includes("explorer.arc.io"))).toEqual([]);
      const text = r.lines.join("\n");
      expect(text).toContain("ANCHORED on Base: tx " + BASE_TX);
      expect(text).toContain("ANCHORED on Arc: tx " + ARC_TX);
      expect(text).toContain(new Date(REAL_V2_FIELDS.timestamp * 1000).toISOString());
      expect(text).toContain(`print date ${REAL_V2_FIELDS.printDate}`);
      expect(text).toContain(base.contract);
    });

    it("says NOT FOUND, and counts a problem, when the receipt has no event carrying this hash from this contract", async () => {
      const wrongHash = "0x" + "00".repeat(32);
      const net = network({ receipts: { [BASE_TX]: receiptFor(logOn(base.contract, wrongHash)), [ARC_TX]: receiptFor(logOn("0x" + "11".repeat(20))) } });
      const r = await checkAnchors(printWith([{ chain: "base-mainnet", status: "anchored", tx_hash: BASE_TX }, { chain: "arc-mainnet", status: "anchored", tx_hash: ARC_TX }]), hash, net.fetchFn);
      expect(r.problems).toEqual(["Base: not found", "Arc: not found"]);
      expect(r.lines.join("\n")).toContain("NOT FOUND");
    });

    it("reports a failed lookup (HTTP error, RPC error, or a transaction the chain does not know) as a problem, not as proof either way", async () => {
      const print = printWith([{ chain: "base-mainnet", status: "anchored", tx_hash: BASE_TX }]);
      const cases: [Parameters<typeof network>[0], string][] = [
        [{ rpcStatus: 503 }, "HTTP 503"],
        [{ rpcError: "rate limited" }, "rate limited"],
        [{}, "does not know transaction"],
      ];
      for (const [opts, why] of cases) {
        const r = await checkAnchors(print, hash, network(opts).fetchFn);
        expect(r.problems, JSON.stringify(opts)).toEqual(["Base: lookup failed"]);
        expect(r.verified).toBe(1);
        expect(r.lines.join("\n"), JSON.stringify(opts)).toContain(why);
      }
    });

    it("checks an already-anchored mainnet entry with postedAt on the contract: non-zero verifies it, zero is a problem", async () => {
      const print = printWith([{ chain: "base-mainnet", status: "already-anchored" }]);
      const key = `${base.contract.toLowerCase()}:${hash}`;
      const ok = await checkAnchors(print, hash, network({ postedAt: { [key]: BigInt(REAL_V2_FIELDS.timestamp) } }).fetchFn);
      expect(ok.problems).toEqual([]);
      expect(ok.verified).toBe(2);
      expect(ok.lines.join("\n")).toContain(new Date(REAL_V2_FIELDS.timestamp * 1000).toISOString());
      const zero = await checkAnchors(print, hash, network().fetchFn);
      expect(zero.problems).toEqual(["Base: not found"]);
      expect(zero.lines.join("\n")).toMatch(/already anchored.*never anchored|never anchored.*already anchored/i);
    });

    it("leaves a mainnet entry recorded as failed or skipped alone: printed as recorded, no request, not an error", async () => {
      const net = network();
      const r = await checkAnchors(printWith([{ chain: "base-mainnet", status: "failed", notes: "rpc timeout" }, { chain: "arc-mainnet", status: "skipped", notes: "relayer low" }]), hash, net.fetchFn);
      expect(r.problems).toEqual([]);
      expect(net.asked.filter((a) => a.includes("mainnet.base.org") || a.includes("rpc.mainnet.arc.io"))).toEqual([]);
      expect(r.lines.join("\n")).toContain("recorded as failed (rpc timeout)");
      expect(r.lines.join("\n")).toContain("recorded as skipped (relayer low)");
    });
  });
});

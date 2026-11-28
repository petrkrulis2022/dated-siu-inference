import { describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { fetchBlockscoutLogs } from "./blockscout.js";
import { TOUCHSTONE_ATTESTATION_EVENTS_ABI, TOUCHSTONE_ESCROW_EVENTS_ABI } from "./index.js";

const BASE = "https://explorer.example";
const ESCROW = "0x3eC06FFe8d5250d5Edf8Fff26b163aaaD65c8a00";
const QUOTE = `0x${"11".repeat(32)}` as Hex;
const BUYER = "0x22e2F3427FfBf5d453649824C7bfCB6c8F12d743";
const SELLER = "0x5a26f55FA55D17C8E7B9277Bd41AD1Ba1C04ceA3";
const SETTLER = "0x0000000000000000000000000000000000000000";

const escrowEvents = TOUCHSTONE_ESCROW_EVENTS_ABI.filter((i) => i.type === "event");
const eventAbi = (name: string) => escrowEvents.find((e) => e.name === name)!;

/** A log as Blockscout returns it: raw topics and data, plus block and time. */
function opened(block: number, index = 0, timestamp = "2026-10-06T18:03:48.000000Z") {
  return {
    block_number: block,
    block_timestamp: timestamp,
    transaction_hash: `0x${block.toString(16).padStart(64, "0")}`,
    index,
    topics: encodeEventTopics({ abi: [eventAbi("Opened")], eventName: "Opened", args: { quoteHash: QUOTE, buyer: BUYER, seller: SELLER } }),
    data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint64" }], [SETTLER, 5000n, 1_800_000_000n]),
  };
}

function settled(block: number) {
  return {
    block_number: block,
    block_timestamp: "2026-10-06T18:05:00.000000Z",
    transaction_hash: `0x${block.toString(16).padStart(64, "0")}`,
    index: 0,
    topics: encodeEventTopics({ abi: [eventAbi("Settled")], eventName: "Settled", args: { quoteHash: QUOTE } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }], [4000n, `0x${"22".repeat(32)}`]),
  };
}

/** A fake explorer: pages of logs, newest first, linked by next_page_params like the real one. */
function fakeExplorer(pages: object[][], failFirst?: { status: number; times: number }) {
  const urls: string[] = [];
  let failures = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (failFirst && failures < failFirst.times) {
      failures++;
      return new Response("busy", { status: failFirst.status });
    }
    const page = Number(new URL(url).searchParams.get("page") ?? "0");
    const items = pages[page] ?? [];
    return new Response(
      JSON.stringify({ items, next_page_params: page + 1 < pages.length ? { page: page + 1, items_count: 50 } : null }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { fetchImpl, urls };
}

const run = (pages: object[][], over: Partial<Parameters<typeof fetchBlockscoutLogs>[0]> = {}) => {
  const ex = fakeExplorer(pages);
  return fetchBlockscoutLogs({
    baseUrl: BASE,
    address: ESCROW,
    events: escrowEvents,
    fromBlock: 0n,
    toBlock: 100_000_000n,
    fetchImpl: ex.fetchImpl,
    sleep: async () => {},
    ...over,
  }).then((logs) => ({ logs, urls: ex.urls }));
};

describe("fetchBlockscoutLogs", () => {
  it("decodes each log with the contract's own event definitions and keeps the explorer's block time", async () => {
    const { logs } = await run([[opened(47_770_770)]]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      eventName: "Opened",
      blockNumber: 47_770_770n,
      transactionHash: `0x${(47_770_770).toString(16).padStart(64, "0")}`,
      timestamp: "2026-10-06T18:03:48.000Z",
    });
    expect(logs[0]!.args).toMatchObject({ quoteHash: QUOTE, maxAmount: 5000n, expiry: 1_800_000_000n });
    expect((logs[0]!.args.buyer as string).toLowerCase()).toBe(BUYER.toLowerCase());
  });

  it("follows the explorer's pages to the end and returns the logs oldest first", async () => {
    const { logs, urls } = await run([[opened(30), settled(20)], [opened(10)]]);
    expect(logs.map((l) => [l.eventName, l.blockNumber])).toEqual([["Opened", 10n], ["Settled", 20n], ["Opened", 30n]]);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe(`${BASE}/api/v2/addresses/${ESCROW}/logs`);
    expect(urls[1]).toContain("page=1");
  });

  it("keeps only blocks inside the requested range, and stops paging once the logs are older than it", async () => {
    const { logs, urls } = await run([[opened(90), opened(60), opened(40)], [opened(30)], [opened(5)]], { fromBlock: 50n, toBlock: 80n });
    expect(logs.map((l) => l.blockNumber)).toEqual([60n]);
    expect(urls).toHaveLength(1); // the first page already reached block 40, so older pages are not fetched
  });

  it("skips a log of an event it does not know, and decodes the ones it does", async () => {
    const stray = { ...opened(15), topics: [`0x${"ab".repeat(32)}`] as Hex[], data: "0x" as Hex };
    const { logs } = await run([[opened(20), stray]]);
    expect(logs.map((l) => l.blockNumber)).toEqual([20n]);
  });

  it("orders logs of the same block by their position in the block", async () => {
    const { logs } = await run([[opened(7, 2), opened(7, 1)]]);
    expect(logs.map((l) => l.blockNumber)).toEqual([7n, 7n]);
    expect(logs.map((l) => l.args.maxAmount)).toEqual([5000n, 5000n]);
  });

  it("decodes the attestation contract's PrintPosted too", async () => {
    const posted = {
      block_number: 64_522_734,
      block_timestamp: "2026-11-28T00:20:00.000000Z",
      transaction_hash: `0x${"cd".repeat(32)}`,
      index: 3,
      topics: encodeEventTopics({ abi: TOUCHSTONE_ATTESTATION_EVENTS_ABI, eventName: "PrintPosted", args: { bodyHash: QUOTE } }),
      data: encodeAbiParameters([{ type: "string" }, { type: "uint64" }], ["SIU-2026a", 1_795_000_000n]),
    };
    const { logs } = await run([[posted]], { events: TOUCHSTONE_ATTESTATION_EVENTS_ABI });
    expect(logs[0]).toMatchObject({ eventName: "PrintPosted", blockNumber: 64_522_734n });
    expect(logs[0]!.args).toMatchObject({ bodyHash: QUOTE, version: "SIU-2026a", timestamp: 1_795_000_000n });
  });

  it("retries a busy explorer (429 or 5xx) with a pause, then succeeds", async () => {
    const ex = fakeExplorer([[opened(5)]], { status: 429, times: 2 });
    const pauses: number[] = [];
    const logs = await fetchBlockscoutLogs({ baseUrl: BASE, address: ESCROW, events: escrowEvents, fromBlock: 0n, toBlock: 100n, fetchImpl: ex.fetchImpl, sleep: async (ms) => void pauses.push(ms) });
    expect(logs).toHaveLength(1);
    expect(pauses).toHaveLength(2);
    expect(pauses[1]!).toBeGreaterThan(pauses[0]!);
  });

  it("fails loudly when the explorer keeps refusing, instead of returning an empty history", async () => {
    const ex = fakeExplorer([[opened(5)]], { status: 503, times: 99 });
    await expect(
      fetchBlockscoutLogs({ baseUrl: BASE, address: ESCROW, events: escrowEvents, fromBlock: 0n, toBlock: 100n, fetchImpl: ex.fetchImpl, sleep: async () => {} }),
    ).rejects.toThrow(/503/);
  });

  it("fails on a client error at once, since retrying cannot help", async () => {
    const ex = fakeExplorer([[]], { status: 404, times: 99 });
    await expect(
      fetchBlockscoutLogs({ baseUrl: BASE, address: ESCROW, events: escrowEvents, fromBlock: 0n, toBlock: 100n, fetchImpl: ex.fetchImpl, sleep: async () => {} }),
    ).rejects.toThrow(/404/);
    expect(ex.urls).toHaveLength(1);
  });

  it("refuses a log it can decode but that has no block time, rather than inventing one", async () => {
    const noTime = { ...opened(9), block_timestamp: null };
    await expect(run([[noTime]])).rejects.toThrow(/timestamp/);
  });

  it("refuses an answer that is not a page of logs", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ message: "nope" }), { status: 200 })) as unknown as typeof fetch;
    await expect(
      fetchBlockscoutLogs({ baseUrl: BASE, address: ESCROW, events: escrowEvents, fromBlock: 0n, toBlock: 100n, fetchImpl, sleep: async () => {} }),
    ).rejects.toThrow(/items/);
  });

  it("gives up rather than page forever", async () => {
    const endless = (async () =>
      new Response(JSON.stringify({ items: [opened(5)], next_page_params: { page: 1 } }), { status: 200 })) as unknown as typeof fetch;
    await expect(
      fetchBlockscoutLogs({ baseUrl: BASE, address: ESCROW, events: escrowEvents, fromBlock: 0n, toBlock: 100n, fetchImpl: endless, sleep: async () => {}, maxPages: 5 }),
    ).rejects.toThrow(/pages/);
  });
});

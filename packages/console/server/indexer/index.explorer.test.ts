import { describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { emptyCache } from "./cache.js";
import { TOUCHSTONE_ATTESTATION_EVENTS_ABI, TOUCHSTONE_ESCROW_EVENTS_ABI, indexNewEvents } from "./index.js";

const ESCROW = "0x3eC06FFe8d5250d5Edf8Fff26b163aaaD65c8a00";
const ATTEST = "0xF60701793eD168ffd6e818e1DCcb600393297190";
const QUOTE = `0x${"11".repeat(32)}` as Hex;
const BUYER = "0x22e2F3427FfBf5d453649824C7bfCB6c8F12d743";
const SELLER = "0x5a26f55FA55D17C8E7B9277Bd41AD1Ba1C04ceA3";
const ZERO = "0x0000000000000000000000000000000000000000";
const escrowEvents = TOUCHSTONE_ESCROW_EVENTS_ABI.filter((i) => i.type === "event");
const eventOf = (name: string) => escrowEvents.find((e) => e.name === name)!;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

const openedLog = (block: number) => ({
  block_number: block, block_timestamp: "2026-10-06T18:03:48.000000Z", transaction_hash: hash(block), index: 0,
  topics: encodeEventTopics({ abi: [eventOf("Opened")], eventName: "Opened", args: { quoteHash: QUOTE, buyer: BUYER, seller: SELLER } }),
  data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint64" }], [ZERO, 5000n, 1_800_000_000n]),
});
const settledLog = (block: number) => ({
  block_number: block, block_timestamp: "2026-10-06T18:05:00.000000Z", transaction_hash: hash(block), index: 0,
  topics: encodeEventTopics({ abi: [eventOf("Settled")], eventName: "Settled", args: { quoteHash: QUOTE } }),
  data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }], [4000n, `0x${"22".repeat(32)}`]),
});
const postedLog = (block: number) => ({
  block_number: block, block_timestamp: "2026-11-28T00:20:00.000000Z", transaction_hash: hash(block), index: 1,
  topics: encodeEventTopics({ abi: TOUCHSTONE_ATTESTATION_EVENTS_ABI, eventName: "PrintPosted", args: { bodyHash: QUOTE } }),
  data: encodeAbiParameters([{ type: "string" }, { type: "uint64" }], ["SIU-2026a", 1_795_000_000n]),
});

/** An explorer with one contract's logs each, newest first. */
function explorer() {
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    const items = url.includes(ESCROW) ? [settledLog(300), openedLog(200)] : url.includes(ATTEST) ? [postedLog(400)] : [];
    return new Response(JSON.stringify({ items, next_page_params: null }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, asked };
}

// A cache that already knows the escrow's fee and treasury, so no RPC read is needed; toBlockOverride
// stands in for the chain head. Nothing here touches the network except the fake explorer.
const withKnownEscrow = () => ({ ...emptyCache(), escrow: { feeBps: "50", treasury: BUYER } });
const config = (fetchImpl: typeof fetch, over = {}) => ({
  rpcUrl: "http://127.0.0.1:1", explorerApiUrl: "https://explorer.example", fetchImpl,
  escrowAddress: ESCROW, escrowDeployBlock: 100n, attestationAddress: ATTEST, attestationDeployBlock: 100n,
  toBlockOverride: 500n, ...over,
});

describe("indexNewEvents reading from an explorer", () => {
  it("fills the cache with each contract's events, with the explorer's block times and no RPC archive node", async () => {
    const ex = explorer();
    const cache = await indexNewEvents(config(ex.fetchImpl), withKnownEscrow());
    expect(cache.events.opened).toHaveLength(1);
    expect(cache.events.opened[0]).toMatchObject({ quoteHash: QUOTE, maxAmount: "5000", blockNumber: "200", timestamp: "2026-10-06T18:03:48.000Z" });
    expect(cache.events.settled[0]).toMatchObject({ actualAmount: "4000", blockNumber: "300", timestamp: "2026-10-06T18:05:00.000Z" });
    expect(cache.events.printPosted[0]).toMatchObject({ bodyHash: QUOTE, version: "SIU-2026a", blockNumber: "400" });
    expect(cache.lastIndexedBlock).toEqual({ escrow: "500", attestation: "500" });
    expect(ex.asked).toHaveLength(2);
  });

  it("only asks for what is new: events at or before the cache's last block are left alone", async () => {
    const ex = explorer();
    const before = withKnownEscrow();
    before.lastIndexedBlock = { escrow: "250", attestation: "450" };
    const cache = await indexNewEvents(config(ex.fetchImpl), before);
    expect(cache.events.opened).toHaveLength(0); // block 200 is already covered
    expect(cache.events.settled.map((e) => e.blockNumber)).toEqual(["300"]);
    expect(cache.events.printPosted).toHaveLength(0); // block 400 is already covered
  });

  it("asks the explorer for nothing when the cache is already up to date", async () => {
    const ex = explorer();
    const before = withKnownEscrow();
    before.lastIndexedBlock = { escrow: "500", attestation: "500" };
    await indexNewEvents(config(ex.fetchImpl), before);
    expect(ex.asked).toHaveLength(0);
  });

  it("needs an explorer or an archive RPC, and says so", async () => {
    await expect(
      indexNewEvents({ ...config(explorer().fetchImpl), explorerApiUrl: undefined }, withKnownEscrow()),
    ).rejects.toThrow(/explorerApiUrl.*archiveRpcUrl/);
  });
});

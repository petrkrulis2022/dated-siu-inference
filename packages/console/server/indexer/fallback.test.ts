import { describe, expect, it } from "vitest";
import { emptyCache, type EventCache } from "./cache.js";
import { indexOrKeepCached } from "./fallback.js";

const NOW = () => new Date("2026-11-30T17:30:00.000Z");

function cacheWith(printPosted: number, attestationBlock: string): EventCache {
  const c = emptyCache();
  c.lastIndexedBlock.attestation = attestationBlock;
  c.events.printPosted = Array.from({ length: printPosted }, (_, i) => ({
    bodyHash: `0x${String(i).padStart(64, "0")}`,
    version: "SIU-2026a",
    timestamp: "1764460000",
    blockNumber: String(100 + i),
    txHash: `0x${String(i).padStart(64, "a")}`,
  }));
  return c;
}

describe("indexOrKeepCached", () => {
  it("uses the freshly indexed events when the explorer answers", async () => {
    const fresh = cacheWith(3, "120");
    const r = await indexOrKeepCached(async () => fresh, cacheWith(1, "100"), NOW);
    expect(r.cache).toBe(fresh);
    expect(r.status).toEqual({
      status: "fresh",
      built_at: "2026-11-30T17:30:00.000Z",
      last_indexed_block: { escrow: "0", attestation: "120" },
      events: { opened: 0, settled: 0, expired: 0, print_posted: 3 },
    });
  });

  it("keeps the cached events, never fails, and says why when the explorer does not answer", async () => {
    const cached = cacheWith(1, "100");
    const r = await indexOrKeepCached(
      async () => {
        throw new Error(
          "explorer https://base-sepolia.blockscout.com/api/v2/addresses/0x3eC0/logs answered 524",
        );
      },
      cached,
      NOW,
    );
    expect(r.cache).toBe(cached);
    expect(r.status.status).toBe("explorer_unavailable");
    expect(r.status.reason).toMatch(/answered 524/);
    expect(r.status.last_indexed_block.attestation).toBe("100");
    expect(r.status.events.print_posted).toBe(1);
  });

  it("works with no cache at all, as on a fresh Cloudflare Pages build", async () => {
    const r = await indexOrKeepCached(
      async () => Promise.reject(new Error("fetch failed")),
      emptyCache(),
      NOW,
    );
    expect(r.status).toMatchObject({
      status: "explorer_unavailable",
      events: { opened: 0, settled: 0, expired: 0, print_posted: 0 },
    });
  });

  it("stops waiting at the deadline and keeps the cached events (an explorer that never answers)", async () => {
    const cached = cacheWith(2, "110");
    const never = () => new Promise<EventCache>(() => undefined);
    const r = await indexOrKeepCached(never, cached, NOW, 20);
    expect(r.cache).toBe(cached);
    expect(r.status.status).toBe("explorer_unavailable");
    expect(r.status.reason).toMatch(/did not finish within/);
  });

  it("keeps the reason to one short line", async () => {
    const r = await indexOrKeepCached(
      async () => Promise.reject(new Error(`a\n${"x".repeat(500)}`)),
      emptyCache(),
      NOW,
    );
    expect(r.status.reason).not.toContain("\n");
    expect(r.status.reason!.length).toBeLessThanOrEqual(200);
  });
});

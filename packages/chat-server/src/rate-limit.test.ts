import { describe, expect, it } from "vitest";
import {
  AGENT_ASKS_PER_IP_PER_DAY,
  bumpSessionUsage,
  checkAndBumpDailyAskLimit,
  checkAndBumpIpNewSessionLimit,
  checkSessionCap,
  hashIp,
  IpHashKeyMissing,
} from "./rate-limit.js";

/** A real Workers KV `get(key)` returns a raw string; `get(key, "json")` returns it parsed —
 * unlike mcp-server's own fakeKv() (which always JSON-parses), this fake respects that
 * distinction since rate-limit.ts genuinely uses both forms. */
function fakeKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string, type?: string) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  } as unknown as KVNamespace;
}

describe("checkSessionCap / bumpSessionUsage", () => {
  it("allows a session with no recorded usage yet", async () => {
    const kv = fakeKv();
    expect((await checkSessionCap(kv, "s1")).allowed).toBe(true);
  });

  it("refuses once the session hits 20 messages", async () => {
    const kv = fakeKv();
    for (let i = 0; i < 20; i++) await bumpSessionUsage(kv, "s1", "0.001");
    expect((await checkSessionCap(kv, "s1")).allowed).toBe(false);
  });

  it("refuses once the session's spend reaches $0.05, even under 20 messages", async () => {
    const kv = fakeKv();
    await bumpSessionUsage(kv, "s1", "0.03");
    await bumpSessionUsage(kv, "s1", "0.03");
    expect((await checkSessionCap(kv, "s1")).allowed).toBe(false);
  });

  it("keeps separate sessions independent", async () => {
    const kv = fakeKv();
    for (let i = 0; i < 20; i++) await bumpSessionUsage(kv, "s1", "0.001");
    expect((await checkSessionCap(kv, "s2")).allowed).toBe(true);
  });
});

describe("checkAndBumpIpNewSessionLimit", () => {
  it("allows the first five new sessions from an IP within the hour, then refuses the sixth", async () => {
    const kv = fakeKv();
    const now = new Date("2026-09-03T12:00:00Z");
    for (let i = 0; i < 5; i++) {
      expect((await checkAndBumpIpNewSessionLimit(kv, "abc", now)).allowed).toBe(true);
    }
    expect((await checkAndBumpIpNewSessionLimit(kv, "abc", now)).allowed).toBe(false);
  });

  it("keeps separate IP hashes independent", async () => {
    const kv = fakeKv();
    const now = new Date("2026-09-03T12:00:00Z");
    for (let i = 0; i < 5; i++) await checkAndBumpIpNewSessionLimit(kv, "abc", now);
    expect((await checkAndBumpIpNewSessionLimit(kv, "xyz", now)).allowed).toBe(true);
  });
});

describe("hashIp (keyed, 2026-12-07)", () => {
  const KEY = "test-key-not-a-real-secret";
  const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const enc = new TextEncoder();
  const hmac = async (key: string, data: string) =>
    hex(
      await crypto.subtle.sign(
        "HMAC",
        await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
        enc.encode(data),
      ),
    );
  const sha256 = async (data: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(data)));

  it("is HMAC-SHA-256 under the key: stable for one key, different under another", async () => {
    const hash = await hashIp("203.0.113.7", KEY);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(await hmac(KEY, "203.0.113.7"));
    expect(hash).toBe(await hashIp("203.0.113.7", KEY));
    expect(hash).not.toBe(await hashIp("203.0.113.7", "another-key"));
  });

  it("is no longer the plain SHA-256 anyone could reverse by trying every IPv4 address", async () => {
    expect(await hashIp("203.0.113.7", KEY)).not.toBe(await sha256("203.0.113.7"));
  });

  it("hashes different IPs to different digests", async () => {
    expect(await hashIp("203.0.113.7", KEY)).not.toBe(await hashIp("203.0.113.8", KEY));
  });

  it("fails closed without the key, never falling back to an unkeyed hash", async () => {
    await expect(hashIp("203.0.113.7", undefined)).rejects.toBeInstanceOf(IpHashKeyMissing);
    await expect(hashIp("203.0.113.7", "")).rejects.toBeInstanceOf(IpHashKeyMissing);
  });
});

describe("checkAndBumpDailyAskLimit", () => {
  it("allows an address its daily number of agent questions, then refuses until the next UTC day", async () => {
    const kv = fakeKv();
    const day = new Date("2026-12-06T10:00:00Z");
    for (let i = 0; i < AGENT_ASKS_PER_IP_PER_DAY; i++) {
      expect((await checkAndBumpDailyAskLimit(kv, "ip-a", day)).allowed).toBe(true);
    }
    expect((await checkAndBumpDailyAskLimit(kv, "ip-a", day)).allowed).toBe(false);
    expect((await checkAndBumpDailyAskLimit(kv, "ip-b", day)).allowed).toBe(true);
    expect((await checkAndBumpDailyAskLimit(kv, "ip-a", new Date("2026-12-07T00:00:01Z"))).allowed).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import {
  checkAnchors,
  cleanStreak,
  formatAnchorReport,
  readersFor,
  runAnchorCheck,
  selectPrintFiles,
  summariseDays,
  type CheckRow,
  type PostedAtReader,
  type PrintForCheck,
} from "./check.js";

const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const print = (printId: string, date: string, n: number, claimed: PrintForCheck["claimed"] = []): PrintForCheck => ({ printId, date, bodyHash: hash(n), claimed });
/** A chain that has anchored exactly the given hashes. */
const chain = (anchored: number[]): PostedAtReader => async (h) => (anchored.some((n) => hash(n) === h) ? 1_795_000_000n : 0n);
const broken: PostedAtReader = async () => {
  throw new Error("rpc down");
};

describe("checkAnchors", () => {
  it("reads every chain for every print from the chain itself, in print-then-chain order", async () => {
    const rows = await checkAnchors(
      [print("a", "2026-11-28", 1), print("b", "2026-11-28", 2)],
      new Map([["base-mainnet", chain([1])], ["arc-mainnet", chain([1, 2])]]),
    );
    expect(rows.map((r) => [r.printId, r.chain, r.state])).toEqual([
      ["a", "base-mainnet", "anchored"],
      ["a", "arc-mainnet", "anchored"],
      ["b", "base-mainnet", "not-anchored"],
      ["b", "arc-mainnet", "anchored"],
    ]);
  });

  it("calls a chain it could not read 'unreadable', not 'not anchored'", async () => {
    const rows = await checkAnchors([print("a", "2026-11-28", 1)], new Map([["base-mainnet", broken]]));
    expect(rows[0]).toMatchObject({ state: "unreadable", mismatch: false });
  });

  it("flags a mismatch when the print claims an anchor the chain does not have", async () => {
    const rows = await checkAnchors(
      [print("a", "2026-11-28", 1, [{ chain: "base-mainnet", status: "anchored" }, { chain: "arc-mainnet", status: "already-anchored" }])],
      new Map([["base-mainnet", chain([])], ["arc-mainnet", chain([])]]),
    );
    expect(rows.map((r) => r.mismatch)).toEqual([true, true]);
  });

  it("does not flag a claim of 'skipped' or 'failed', or no claim, as a mismatch", async () => {
    const rows = await checkAnchors(
      [print("a", "2026-11-28", 1, [{ chain: "base-mainnet", status: "skipped" }, { chain: "arc-mainnet", status: "failed" }])],
      new Map([["base-mainnet", chain([])], ["arc-mainnet", chain([])], ["other", chain([])]]),
    );
    expect(rows.map((r) => r.mismatch)).toEqual([false, false, false]);
  });

  it("does not flag an anchored hash the print never claimed (a later backfill is fine)", async () => {
    const [row] = await checkAnchors([print("a", "2026-11-28", 1)], new Map([["base-mainnet", chain([1])]]));
    expect(row).toMatchObject({ state: "anchored", mismatch: false });
  });

  it("does not flag an unreadable chain as a mismatch even when the print claims it", async () => {
    const [row] = await checkAnchors([print("a", "2026-11-28", 1, [{ chain: "base-mainnet", status: "anchored" }])], new Map([["base-mainnet", broken]]));
    expect(row!.mismatch).toBe(false);
  });

  it("returns nothing for no prints", async () => {
    expect(await checkAnchors([], new Map([["base-mainnet", chain([])]]))).toEqual([]);
  });
});

const row = (printId: string, date: string, c: string, state: CheckRow["state"], mismatch = false): CheckRow => ({ printId, date, chain: c, state, mismatch });
const day = (date: string, ids: string[], states: Record<string, CheckRow["state"]>) =>
  ids.flatMap((id) => Object.entries(states).map(([c, s]) => row(id, date, c, s)));
const REQUIRED = ["base-mainnet", "arc-mainnet"];

describe("summariseDays", () => {
  it("calls a day clean only when every print is anchored on every required chain, newest day first", () => {
    const rows = [
      ...day("2026-11-27", ["a"], { "base-mainnet": "anchored", "arc-mainnet": "anchored" }),
      ...day("2026-11-28", ["b", "c", "d"], { "base-mainnet": "anchored", "arc-mainnet": "anchored" }),
    ];
    const days = summariseDays(rows, REQUIRED);
    expect(days.map((d) => [d.date, d.verdict, d.prints])).toEqual([["2026-11-28", "clean", 3], ["2026-11-27", "clean", 1]]);
  });

  it("calls a day broken when one print is missing from one required chain, and says which", () => {
    const rows = [
      ...day("2026-11-28", ["b", "c"], { "base-mainnet": "anchored", "arc-mainnet": "anchored" }).map((r) =>
        r.printId === "c" && r.chain === "arc-mainnet" ? { ...r, state: "not-anchored" as const } : r),
    ];
    const [d] = summariseDays(rows, REQUIRED);
    expect(d).toMatchObject({ verdict: "broken" });
    expect(d!.problems).toEqual(["c is not anchored on arc-mainnet"]);
  });

  it("calls a day broken when a required chain has no row for a print at all", () => {
    const [d] = summariseDays([row("a", "2026-11-28", "base-mainnet", "anchored")], REQUIRED);
    expect(d!.verdict).toBe("broken");
    expect(d!.problems).toEqual(["a was not checked on arc-mainnet"]);
  });

  it("calls a day unknown, not broken, when a chain could not be read", () => {
    const [d] = summariseDays(day("2026-11-28", ["a"], { "base-mainnet": "anchored", "arc-mainnet": "unreadable" }), REQUIRED);
    expect(d).toMatchObject({ verdict: "unknown" });
    expect(d!.problems).toEqual(["a could not be read on arc-mainnet"]);
  });

  it("lets broken outrank unknown on the same day", () => {
    const rows = [row("a", "2026-11-28", "base-mainnet", "not-anchored"), row("a", "2026-11-28", "arc-mainnet", "unreadable")];
    expect(summariseDays(rows, REQUIRED)[0]!.verdict).toBe("broken");
  });

  it("calls a day broken for a mismatch on a required chain, and ignores chains that are not required", () => {
    const withMismatch = [row("a", "2026-11-28", "base-mainnet", "not-anchored", true), row("a", "2026-11-28", "arc-mainnet", "anchored")];
    expect(summariseDays(withMismatch, REQUIRED)[0]!.problems).toContain("a claims base-mainnet but the chain has no anchor");
    const testnetOnly = [...day("2026-11-28", ["a"], { "base-mainnet": "anchored", "arc-mainnet": "anchored" }), row("a", "2026-11-28", "arc-testnet", "not-anchored")];
    expect(summariseDays(testnetOnly, REQUIRED)[0]!.verdict).toBe("clean");
  });
});

describe("cleanStreak", () => {
  const summary = (verdicts: ("clean" | "broken" | "unknown")[]) =>
    verdicts.map((v, i) => ({ date: `2026-11-${String(28 - i).padStart(2, "0")}`, verdict: v, prints: 3, problems: v === "clean" ? [] : ["x"] }));

  it("counts consecutive clean days from the newest back", () => {
    expect(cleanStreak(summary(["clean", "clean", "clean"]))).toMatchObject({ count: 3, stoppedBy: undefined });
  });

  it("stops at the first day that is not clean, and names it", () => {
    const s = cleanStreak(summary(["clean", "clean", "broken", "clean", "clean"]));
    expect(s.count).toBe(2);
    expect(s.stoppedBy).toMatchObject({ date: "2026-11-26", verdict: "broken" });
  });

  it("is zero when the newest day is not clean", () => {
    expect(cleanStreak(summary(["unknown", "clean"])).count).toBe(0);
  });

  it("is zero for no days", () => {
    expect(cleanStreak([]).count).toBe(0);
  });
});

describe("formatAnchorReport", () => {
  const rows = [
    row("a", "2026-11-28", "base-mainnet", "anchored"),
    row("a", "2026-11-28", "arc-mainnet", "not-anchored", true),
  ];
  const days = summariseDays(rows, REQUIRED);
  const lines = formatAnchorReport({ days, streak: cleanStreak(days), rows, requiredChains: REQUIRED });

  it("states the streak and the chains it counts", () => {
    expect(lines.join("\n")).toMatch(/clean streak: 0 day\(s\)/i);
    expect(lines.join("\n")).toContain("base-mainnet, arc-mainnet");
  });

  it("has one greppable problem line per mismatch, carrying the print and chain", () => {
    const problems = lines.filter((l) => l.startsWith("ANCHOR_CHECK_PROBLEM "));
    expect(problems).toHaveLength(1);
    expect(JSON.parse(problems[0]!.slice("ANCHOR_CHECK_PROBLEM ".length))).toMatchObject({ print_id: "a", chain: "arc-mainnet" });
  });

  it("says the streak does not apply when no mainnet chain is checked", () => {
    const none = formatAnchorReport({ days: [], streak: cleanStreak([]), rows: [], requiredChains: [] });
    expect(none.join("\n")).toMatch(/not applicable/i);
  });

  it("does not call days 'clean' when nothing was required of them", () => {
    const testnetRows = [row("a", "2026-11-28", "arc-testnet", "anchored")];
    const vacuous = summariseDays(testnetRows, []);
    const out = formatAnchorReport({ days: vacuous, streak: cleanStreak(vacuous), rows: testnetRows, requiredChains: [] });
    expect(out).toHaveLength(1);
    expect(out.join("\n")).not.toContain("2026-11-28");
  });
});

describe("selectPrintFiles", () => {
  const files = [
    "2026-11-26.json", "2026-11-26-commodity.json", "2026-11-27.json", "2026-11-27-frontier.json", "2026-11-27b.json",
    "2026-11-28.json", "2026-11-28-commodity.json", "latest.json", "index.json", "notices", "incidents", "2026-11-28.txt", "2026-11-28-extra.json",
  ];

  it("keeps the files of the newest N dates, blend and tier series and lettered re-runs alike, oldest first", () => {
    expect(selectPrintFiles(files, 2)).toEqual(["2026-11-27-frontier.json", "2026-11-27.json", "2026-11-27b.json", "2026-11-28-commodity.json", "2026-11-28.json"].sort());
  });

  it("ignores everything that is not a print file", () => {
    const all = selectPrintFiles(files, 100);
    for (const bad of ["latest.json", "index.json", "notices", "incidents", "2026-11-28.txt", "2026-11-28-extra.json"]) expect(all).not.toContain(bad);
    expect(all).toHaveLength(7);
  });

  it("returns nothing for zero days or no files", () => {
    expect(selectPrintFiles(files, 0)).toEqual([]);
    expect(selectPrintFiles([], 5)).toEqual([]);
  });
});

describe("readersFor", () => {
  it("answers from the first endpoint that works, and moves on from one that throws", async () => {
    const calls: string[] = [];
    const read = async (url: string, _address: string, _hash: string): Promise<bigint> => {
      calls.push(url);
      if (url === "https://a.example/k") throw new Error("down");
      return 5n;
    };
    const readers = readersFor([{ chainName: "base-mainnet", contractAddress: "0xabc", rpcUrls: ["https://a.example/k", "https://b.example/k"] }], read);
    expect(await readers.get("base-mainnet")!(hash(1))).toBe(5n);
    expect(calls).toEqual(["https://a.example/k", "https://b.example/k"]);
  });

  it("does not try a second endpoint once one has answered, even with zero", async () => {
    const calls: string[] = [];
    const readers = readersFor([{ chainName: "x", contractAddress: "0xabc", rpcUrls: ["https://a.example/k", "https://b.example/k"] }], async (url) => (calls.push(url), 0n));
    expect(await readers.get("x")!(hash(1))).toBe(0n);
    expect(calls).toEqual(["https://a.example/k"]);
  });

  it("passes the contract address and hash through, and fails without naming any endpoint when none answer", async () => {
    const seen: string[] = [];
    const readers = readersFor([{ chainName: "x", contractAddress: "0xabc", rpcUrls: ["https://secret.example/key123"] }], async (_u, address, h) => {
      seen.push(`${address}|${h}`);
      throw new Error("connect https://secret.example/key123 refused");
    });
    const err = await readers.get("x")!(hash(7)).catch((e: unknown) => e);
    expect(seen).toEqual([`0xabc|${hash(7)}`]);
    expect(String(err)).not.toContain("key123");
    expect(String(err)).toMatch(/no endpoint/i);
  });
});

describe("runAnchorCheck", () => {
  const targets = (...names: string[]) => names.map((chainName) => ({ chainName, contractAddress: "0xabc", rpcUrls: [`https://${chainName}.example/k`] }));
  const readFor = (anchoredByChain: Record<string, number[]>) => async (url: string, _a: string, h: string) => {
    const name = new URL(url).hostname.split(".")[0]!;
    return (anchoredByChain[name] ?? []).some((n) => hash(n) === h) ? 1n : 0n;
  };

  it("reports a streak and exits clean when every print is anchored on every required chain", async () => {
    const out = await runAnchorCheck({
      prints: [print("a", "2026-11-27", 1), print("b", "2026-11-28", 2)],
      targets: targets("base-mainnet", "arc-mainnet"),
      requiredChains: ["base-mainnet", "arc-mainnet"],
      readPostedAt: readFor({ "base-mainnet": [1, 2], "arc-mainnet": [1, 2] }),
    });
    expect(out.problems).toBe(0);
    expect(out.lines.join("\n")).toMatch(/streak: 2 day\(s\)/);
  });

  it("counts a claimed-but-absent anchor as a problem, so the run can exit non-zero", async () => {
    const out = await runAnchorCheck({
      prints: [print("a", "2026-11-28", 1, [{ chain: "base-mainnet", status: "anchored" }])],
      targets: targets("base-mainnet"),
      requiredChains: ["base-mainnet"],
      readPostedAt: readFor({}),
    });
    expect(out.problems).toBe(1);
  });

  it("does not count a missing anchor nobody claimed as a problem: it only ends the streak", async () => {
    const out = await runAnchorCheck({
      prints: [print("a", "2026-11-28", 1)],
      targets: targets("base-mainnet"),
      requiredChains: ["base-mainnet"],
      readPostedAt: readFor({}),
    });
    expect(out.problems).toBe(0);
    expect(out.lines.join("\n")).toMatch(/streak: 0 day\(s\)/);
  });

  it("ends the streak when a required chain has no reader at all (not deployed)", async () => {
    const out = await runAnchorCheck({
      prints: [print("a", "2026-11-28", 1)],
      targets: targets("base-mainnet"),
      requiredChains: ["base-mainnet", "arc-mainnet"],
      readPostedAt: readFor({ "base-mainnet": [1] }),
    });
    expect(out.lines.join("\n")).toMatch(/streak: 0 day\(s\)/);
    expect(out.lines.join("\n")).toContain("a was not checked on arc-mainnet");
  });
});

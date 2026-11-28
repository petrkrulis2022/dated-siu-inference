import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadNotices, loadRunRecordsFor, recomputeDatedSiu } from "./data.js";

let runsDir: string;

beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), "touchstone-site-data-"));
});

afterEach(async () => {
  await rm(runsDir, { recursive: true, force: true });
});

function record(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    run_id: "run-1",
    model_id: "test-model",
    task_class: "T1",
    instance_id: "T1-00",
    seed: 1,
    attempt: 1,
    usage: { input: 10, output: 5, cached_input: 0, reasoning: 0 },
    latency_ms: 100,
    gate_passed: true,
    raw_response_ref: "run-1.raw.json",
    deviations: [],
    ...overrides,
  };
}

describe("loadRunRecordsFor", () => {
  it("loads real run records, ignoring .raw.json and reconciliation.json", async () => {
    const dir = join(runsDir, "2026-08-30");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "run-1.json"), JSON.stringify(record()));
    await writeFile(join(dir, "run-1.raw.json"), JSON.stringify({ some: "raw provider payload" }));
    await writeFile(join(dir, "reconciliation.json"), JSON.stringify({ invoice: "1.23" }));

    const records = await loadRunRecordsFor(runsDir, "2026-08-30");
    expect(records).toHaveLength(1);
    expect(records[0]!.run_id).toBe("run-1");
  });

  it("ignores the declared run-record manifest (index.json) — found live: it was loaded as a " +
    "RunRecord, its undefined model_id/task_class crashing the Models page renderer the first " +
    "time a real publish actually wrote one", async () => {
    const dir = join(runsDir, "2026-08-30");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "run-1.json"), JSON.stringify(record()));
    await writeFile(
      join(dir, "index.json"),
      JSON.stringify({
        print_id: "2026-08-30",
        basket_version: "SIU-2026a",
        methodology_version: "v0-draft",
        run_records: ["run-1.json"],
      }),
    );

    const records = await loadRunRecordsFor(runsDir, "2026-08-30");
    expect(records).toHaveLength(1);
    expect(records[0]!.model_id).toBe("test-model");
  });

  it("ignores spend-by-provider.json — the exact same crash as index.json's, one sibling file " +
    "later: it broke this renderer live on 2026-09-28, the first print whose run directory ever " +
    "actually had one, because this file's own exclusion list was a private copy that never " +
    "learned about it", async () => {
    const dir = join(runsDir, "2026-09-28");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "run-1.json"), JSON.stringify(record()));
    await writeFile(
      join(dir, "spend-by-provider.json"),
      JSON.stringify({ print_id: "2026-09-28", date: "2026-09-28", spend_usd_by_provider: {} }),
    );

    const records = await loadRunRecordsFor(runsDir, "2026-09-28");
    expect(records).toHaveLength(1);
    expect(records[0]!.model_id).toBe("test-model");
  });
});

describe("recomputeDatedSiu", () => {
  it("recomputes Σ weight × basket_cost from a print's own published fields, to 4 significant figures", () => {
    // Real fixture, not invented: 2026-09-01-commodity.json's own published weights/basket_costs.
    const print = {
      weights: {
        values: [
          { model_id: "deepseek-v3.2", weight: "0.250000" },
          { model_id: "llama-3.3-70b-deepinfra", weight: "0.250000" },
          { model_id: "mistral-small-3.2-24b-instruct", weight: "0.250000" },
          { model_id: "qwen-2.5-72b-instruct", weight: "0.250000" },
        ],
      },
      basket_costs: [
        { model_id: "deepseek-v3.2", cost_usd: "0.001809" },
        { model_id: "llama-3.3-70b-deepinfra", cost_usd: "0.000702" },
        { model_id: "mistral-small-3.2-24b-instruct", cost_usd: "0.000649" },
        { model_id: "qwen-2.5-72b-instruct", cost_usd: "0.002496" },
      ],
    };
    // The real point of this fix: the published headline for this print was "0.0014" (4dp),
    // hiding the real value this recomputation recovers.
    expect(recomputeDatedSiu(print)).toBe("0.001414");
  });

  it("returns undefined rather than silently 0 when a weighted model has no basket_cost", () => {
    const print = {
      weights: { values: [{ model_id: "missing-model", weight: "1.000000" }] },
      basket_costs: [{ model_id: "missing-model", excluded_reason: "failed T3" }],
    };
    expect(recomputeDatedSiu(print)).toBeUndefined();
  });
});

describe("loadChains", () => {
  it("reads Base Sepolia then Arc Testnet from the deployment records, with name, chain id and whether anchoring is live", async () => {
    const { loadChains } = await import("./data.js");
    const chains = await loadChains(resolve(process.cwd(), "../data/deployments"));
    expect(chains.map((c) => c.slug)).toEqual(["base-sepolia", "arc-testnet", "base-mainnet", "arc-mainnet"]);
    expect(chains[0]).toMatchObject({ name: "Base Sepolia", chainId: 84532, anchoringLive: true });
    expect(chains[1]).toMatchObject({ name: "Arc Testnet", chainId: 5042002, anchoringLive: false });
    expect(chains[1].attestationAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(chains[1].publisherAddress).toBe(chains[0].publisherAddress);
  });
});

describe("loadChains: the two mainnets run the second contract", () => {
  it("reads Base and Arc from their deployment records: the V2 address, its admin, the RPC, and not live until a print carries an anchor there", async () => {
    const { loadChains } = await import("./data.js");
    const chains = await loadChains(resolve(process.cwd(), "../data/deployments"));
    const [baseSepolia, arcTestnet, base, arc] = chains;
    // The test chains' records hold both contracts; prints are anchored on the first, so that is the one shown.
    expect(baseSepolia).toMatchObject({ contractVersion: 1, attestationAddress: "0xF60701793eD168ffd6e818e1DCcb600393297190" });
    expect(arcTestnet).toMatchObject({ contractVersion: 1, attestationAddress: "0x12b886b043feABc3d90bBae3ae206d22b208160d" });
    expect(base).toMatchObject({
      slug: "base-mainnet", name: "Base", chainId: 8453, contractVersion: 2, anchoringLive: false,
      attestationAddress: "0x7dBd481380f4375d1Ed92310c00B4D17E31Caa0A",
      publisherAddress: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
      adminAddress: "0x9778A011F40704E2cDc3b22c3b2484Ce110EC472",
      rpcUrl: "https://mainnet.base.org", explorerBaseUrl: "https://basescan.org",
    });
    expect(arc).toMatchObject({ slug: "arc-mainnet", name: "Arc", chainId: 5042, contractVersion: 2, anchoringLive: false, rpcUrl: "https://rpc.mainnet.arc.io" });
    // The first contract's chains have no admin: its publisher is fixed.
    expect(baseSepolia.adminAddress).toBeUndefined();
  });

  it("accepts a record that has only the second contract, and refuses one with neither, saying which file", async () => {
    const { loadChainInfo } = await import("./data.js");
    const dir = mkdtempSync(join(tmpdir(), "chains-"));
    try {
      const only2 = join(dir, "some-mainnet.json");
      writeFileSync(only2, JSON.stringify({ network: { name: "Some", chainId: 1, explorer: "https://e", rpcUrl: "https://r" }, contracts: { TouchstoneAttestationV2: { address: "0xA", constructorArgs: { publisher_: "0xP", admin_: "0xD" } } } }));
      expect(await loadChainInfo(only2)).toMatchObject({ contractVersion: 2, attestationAddress: "0xA", publisherAddress: "0xP", adminAddress: "0xD", rpcUrl: "https://r" });
      const none = join(dir, "empty.json");
      writeFileSync(none, JSON.stringify({ network: { explorer: "https://e" }, contracts: {} }));
      await expect(loadChainInfo(none)).rejects.toThrow(/empty\.json.*no attestation contract/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("works out whether a mainnet is live from the prints, like any further chain", async () => {
    const { withAnchoringFromPrints } = await import("./data.js");
    const chains = [
      { slug: "base-sepolia", attestationAddress: "0xa", publisherAddress: "0xp", explorerBaseUrl: "https://b", anchoringLive: true },
      { slug: "base-mainnet", attestationAddress: "0xb", publisherAddress: "0xp", explorerBaseUrl: "https://m" },
      { slug: "arc-mainnet", attestationAddress: "0xb", publisherAddress: "0xp", explorerBaseUrl: "https://n" },
    ];
    const onFirst = { chain: "base-sepolia", status: "anchored" as const, tx_hash: "0x1" };
    const print = (date: string, extra: unknown[]) => ({ date, anchor: { ...onFirst, additional_anchors: extra } }) as never;
    const out = withAnchoringFromPrints(chains, [
      print("2026-11-30", [{ chain: "base-mainnet", status: "anchored", tx_hash: "0x2" }, { chain: "arc-mainnet", status: "failed" }]),
      print("2026-11-29", [{ chain: "base-mainnet", status: "anchored", tx_hash: "0x3" }]),
    ]);
    expect(out[1]).toMatchObject({ anchoringLive: true, anchoringStartedOn: "2026-11-29" });
    expect(out[2]).toMatchObject({ anchoringLive: false });
  });
});

describe("withAnchoringFromPrints: whether a further chain is live comes from the prints, never from a typed-in flag", () => {
  const base = { slug: "base-sepolia", attestationAddress: "0xa", publisherAddress: "0xp", explorerBaseUrl: "https://b", anchoringLive: true };
  const arc = { slug: "arc-testnet", attestationAddress: "0xb", publisherAddress: "0xp", explorerBaseUrl: "https://a" };
  const onBase = { chain: "base-sepolia", status: "anchored" as const, tx_hash: "0x1" };
  const withArc = (date: string, status: string) => ({ date, anchor: { ...onBase, additional_anchors: [{ chain: "arc-testnet", status, tx_hash: "0x2" }] } }) as never;

  it("is not live while no print carries a landed Arc anchor, and leaves the first chain alone", async () => {
    const { withAnchoringFromPrints } = await import("./data.js");
    const [b, a] = withAnchoringFromPrints([base, arc], [{ date: "2026-10-14", anchor: onBase } as never, withArc("2026-10-15", "failed"), withArc("2026-10-16", "skipped")]);
    expect(b).toEqual(base);
    expect(a.anchoringLive).toBe(false);
    expect(a.anchoringStartedOn).toBeUndefined();
  });

  it("is live from the OLDEST print with a landed anchor, whatever order the prints come in", async () => {
    const { withAnchoringFromPrints } = await import("./data.js");
    const prints = [withArc("2026-10-17", "anchored"), withArc("2026-10-16", "failed"), withArc("2026-10-15", "already-anchored"), { date: "2026-10-14", anchor: onBase } as never];
    const [, a] = withAnchoringFromPrints([base, arc], prints);
    expect(a).toMatchObject({ anchoringLive: true, anchoringStartedOn: "2026-10-15" });
  });

  it("does not mistake an anchor recorded for some other chain for an Arc anchor", async () => {
    const { withAnchoringFromPrints } = await import("./data.js");
    const other = { date: "2026-10-15", anchor: { ...onBase, additional_anchors: [{ chain: "somewhere-else", status: "anchored", tx_hash: "0x3" }] } } as never;
    const [, a] = withAnchoringFromPrints([base, arc], [other]);
    expect(a.anchoringLive).toBe(false);
  });
});


describe("loadNotices", () => {
  it("reads every dated notice in the directory, oldest first, like the incidents", async () => {
    const dir = join(runsDir, "notices");
    await mkdir(dir);
    await writeFile(join(dir, "2026-11-21-b.json"), JSON.stringify({ id: "2026-11-21-b", date: "2026-11-21", title: "B", sections: [] }));
    await writeFile(join(dir, "2026-10-01-a.json"), JSON.stringify({ id: "2026-10-01-a", date: "2026-10-01", title: "A", sections: [] }));
    await writeFile(join(dir, "README.md"), "not a notice");
    expect((await loadNotices(dir)).map((n) => n.id)).toEqual(["2026-10-01-a", "2026-11-21-b"]);
  });

  it("returns no notices when the directory does not exist", async () => {
    expect(await loadNotices(join(runsDir, "missing"))).toEqual([]);
  });
});

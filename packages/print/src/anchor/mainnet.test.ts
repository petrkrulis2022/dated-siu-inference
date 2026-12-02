import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { AnchorSkipped, FallbackAttestationClient, SkippingAttestationClient, type AttestationClient } from "./attestation.js";
import {
  MAINNET_TARGETS,
  anchoringMode,
  buildMainnetSecondaries,
  checkRelayerForBatch,
  describeMainnetPlans,
  mainnetReadTargets,
  planMainnetAnchors,
  resolveAttestationTarget,
  type MainnetPlan,
} from "./mainnet.js";

const BASE_CONTRACT = "0x1111111111111111111111111111111111111111";
const ARC_CONTRACT = "0x2222222222222222222222222222222222222222";
const publisherKey = generatePrivateKey();
const signingKey = generatePrivateKey();
const relayerKey = generatePrivateKey();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deployments-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const record = (chainId: number, address?: string) => ({ network: { chainId }, contracts: address ? { TouchstoneAttestationV2: { address } } : {} });
const deploy = (name: string, body: unknown) => writeFileSync(join(dir, `${name}.json`), JSON.stringify(body));
const deployBoth = () => {
  deploy("base-mainnet", record(8453, BASE_CONTRACT));
  deploy("arc-mainnet", record(5042, ARC_CONTRACT));
};
const baseEnv = (over: Record<string, string | undefined> = {}) => ({
  TOUCHSTONE_MAINNET_ANCHORING: "best-effort",
  TOUCHSTONE_MAINNET_PUBLISHER_KEY: publisherKey,
  TOUCHSTONE_PUBLISHER_KEY: signingKey,
  TOUCHSTONE_MAINNET_RELAYER_KEY: relayerKey,
  ...over,
});
const byChain = (plans: MainnetPlan[], chain: string) => plans.find((p) => p.chainName === chain)!;

describe("anchoringMode", () => {
  it("is off when unset or empty, so merging the code starts nothing", () => {
    expect(anchoringMode({})).toBe("off");
    expect(anchoringMode({ TOUCHSTONE_MAINNET_ANCHORING: "" })).toBe("off");
    expect(anchoringMode({ TOUCHSTONE_MAINNET_ANCHORING: "off" })).toBe("off");
  });
  it("is best-effort only when asked for by that exact name", () => {
    expect(anchoringMode({ TOUCHSTONE_MAINNET_ANCHORING: "best-effort" })).toBe("best-effort");
  });
  it("refuses 'required' and anything else, rather than quietly running in some other mode", () => {
    expect(() => anchoringMode({ TOUCHSTONE_MAINNET_ANCHORING: "required" })).toThrow(/not available|14/i);
    expect(() => anchoringMode({ TOUCHSTONE_MAINNET_ANCHORING: "on" })).toThrow(/best-effort/);
    expect(() => anchoringMode({ TOUCHSTONE_MAINNET_ANCHORING: "Best-Effort" })).toThrow(/best-effort/);
  });
});

describe("the targets", () => {
  it("are Base (8453) and Arc (5042), each with its own deployment record, in that order", () => {
    expect(MAINNET_TARGETS.map((t) => [t.chainName, t.chainId])).toEqual([
      ["base-mainnet", 8453],
      ["arc-mainnet", 5042],
    ]);
  });
  it("name their RPC secrets by chain, and fall back to a public endpoint last", () => {
    const base = MAINNET_TARGETS[0]!;
    expect(base.rpcEnvVars).toEqual(["BASE_MAINNET_RPC_URL", "BASE_MAINNET_RPC_URL_2"]);
    expect(base.publicRpcUrl).toBe("https://mainnet.base.org");
    expect(MAINNET_TARGETS[1]!.rpcEnvVars).toEqual(["ARC_MAINNET_RPC_URL", "ARC_MAINNET_RPC_URL_2"]);
  });
  it("pay Arc's gas in USDC with 18 decimals, and Base's in ETH", () => {
    expect(MAINNET_TARGETS[0]!.nativeCurrency.symbol).toBe("ETH");
    expect(MAINNET_TARGETS[1]!.nativeCurrency).toMatchObject({ symbol: "USDC", decimals: 18 });
  });
});

describe("planMainnetAnchors", () => {
  it("plans nothing while the mode is off, and does not even read the deployment records", () => {
    expect(planMainnetAnchors(baseEnv({ TOUCHSTONE_MAINNET_ANCHORING: undefined }), dir)).toEqual([]);
  });

  it("says 'not deployed' for a chain with no record, without touching the other", () => {
    deploy("base-mainnet", record(8453, BASE_CONTRACT));
    const plans = planMainnetAnchors(baseEnv(), dir);
    expect(byChain(plans, "base-mainnet").status).toBe("ready");
    expect(byChain(plans, "arc-mainnet")).toMatchObject({ status: "not-deployed" });
  });

  it("is ready with the contract, chain id, keys and endpoints once deployed and configured", () => {
    deployBoth();
    const plan = byChain(planMainnetAnchors(baseEnv({ BASE_MAINNET_RPC_URL: "https://a.example/key1", BASE_MAINNET_RPC_URL_2: "https://b.example/key2" }), dir), "base-mainnet");
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") throw new Error("unreachable");
    expect(plan.options).toMatchObject({ chainId: 8453, chainName: "base-mainnet", contractAddress: BASE_CONTRACT });
    expect(plan.rpcUrls).toEqual(["https://a.example/key1", "https://b.example/key2", "https://mainnet.base.org"]);
    expect(plan.options.relayerKey).toBe(relayerKey);
    expect(plan.options.minRelayerBalanceWei).toBeGreaterThan(0n);
  });

  it("uses only the public endpoint when no RPC secret is set", () => {
    deployBoth();
    const plan = byChain(planMainnetAnchors(baseEnv(), dir), "arc-mainnet");
    if (plan.status !== "ready") throw new Error("not ready");
    expect(plan.rpcUrls).toEqual([MAINNET_TARGETS[1]!.publicRpcUrl]);
  });

  it("offers the mainnet publisher key first and the print-signing key second, so either can be the contract's publisher", () => {
    deployBoth();
    const plan = byChain(planMainnetAnchors(baseEnv(), dir), "base-mainnet");
    if (plan.status !== "ready") throw new Error("not ready");
    expect(plan.options.publisherKeys).toEqual([publisherKey, signingKey]);
  });

  it("drops a duplicate or absent candidate key", () => {
    deployBoth();
    const same = byChain(planMainnetAnchors(baseEnv({ TOUCHSTONE_PUBLISHER_KEY: publisherKey }), dir), "base-mainnet");
    const none = byChain(planMainnetAnchors(baseEnv({ TOUCHSTONE_PUBLISHER_KEY: undefined }), dir), "base-mainnet");
    if (same.status !== "ready" || none.status !== "ready") throw new Error("not ready");
    expect(same.options.publisherKeys).toEqual([publisherKey]);
    expect(none.options.publisherKeys).toEqual([publisherKey]);
  });

  it("is misconfigured, naming the variable and never its value, when the relayer key is missing or malformed", () => {
    deployBoth();
    for (const bad of [undefined, "", "not-a-key", "0x1234"]) {
      const plan = byChain(planMainnetAnchors(baseEnv({ TOUCHSTONE_MAINNET_RELAYER_KEY: bad }), dir), "base-mainnet");
      expect(plan.status).toBe("misconfigured");
      if (plan.status !== "misconfigured") throw new Error("unreachable");
      expect(plan.reason).toContain("TOUCHSTONE_MAINNET_RELAYER_KEY");
      if (bad) expect(plan.reason).not.toContain(bad);
    }
  });

  it("is misconfigured when no publisher key is set at all", () => {
    deployBoth();
    const plan = byChain(planMainnetAnchors(baseEnv({ TOUCHSTONE_MAINNET_PUBLISHER_KEY: undefined, TOUCHSTONE_PUBLISHER_KEY: undefined }), dir), "base-mainnet");
    expect(plan).toMatchObject({ status: "misconfigured" });
  });

  it("is misconfigured when the relayer key is also a publisher key", () => {
    deployBoth();
    const plan = byChain(planMainnetAnchors(baseEnv({ TOUCHSTONE_MAINNET_RELAYER_KEY: publisherKey }), dir), "base-mainnet");
    expect(plan.status).toBe("misconfigured");
    if (plan.status === "misconfigured") expect(plan.reason).toMatch(/different/i);
  });

  it("refuses a record whose chain id is not the chain it is filed under", () => {
    deploy("base-mainnet", record(84532, BASE_CONTRACT));
    deploy("arc-mainnet", record(5042, ARC_CONTRACT));
    const plan = byChain(planMainnetAnchors(baseEnv(), dir), "base-mainnet");
    expect(plan.status).toBe("misconfigured");
    if (plan.status === "misconfigured") expect(plan.reason).toMatch(/84532.*8453|8453.*84532/);
  });

  it("refuses a record with no V2 address, and one that is not an address", () => {
    deploy("base-mainnet", record(8453));
    deploy("arc-mainnet", record(5042, "not-an-address"));
    const plans = planMainnetAnchors(baseEnv(), dir);
    expect(byChain(plans, "base-mainnet").status).toBe("misconfigured");
    expect(byChain(plans, "arc-mainnet").status).toBe("misconfigured");
  });

  it("refuses a record that is not valid JSON", () => {
    writeFileSync(join(dir, "base-mainnet.json"), "{ nope");
    expect(byChain(planMainnetAnchors(baseEnv(), dir), "base-mainnet").status).toBe("misconfigured");
  });
});

describe("buildMainnetSecondaries", () => {
  const fake = (): { client: AttestationClient; urls: string[] } => ({ client: { postPrint: async () => ({ chain: "x", status: "anchored" }) as never }, urls: [] });

  it("includes nothing for a chain that is not deployed", () => {
    deploy("base-mainnet", record(8453, BASE_CONTRACT));
    const out = buildMainnetSecondaries(planMainnetAnchors(baseEnv(), dir), () => fake().client);
    expect(out.map((s) => s.chainName)).toEqual(["base-mainnet"]);
  });

  it("gives a misconfigured chain a client that skips with the reason, so the print records it", async () => {
    deployBoth();
    const out = buildMainnetSecondaries(planMainnetAnchors(baseEnv({ TOUCHSTONE_MAINNET_RELAYER_KEY: undefined }), dir), () => fake().client);
    expect(out).toHaveLength(2);
    for (const s of out) {
      expect(s.client).toBeInstanceOf(SkippingAttestationClient);
      await expect(s.client.postPrint("0x", "v")).rejects.toBeInstanceOf(AnchorSkipped);
    }
  });

  it("builds one client per endpoint, in order, behind a fallback", () => {
    deployBoth();
    const seen: string[] = [];
    const out = buildMainnetSecondaries(
      planMainnetAnchors(baseEnv({ BASE_MAINNET_RPC_URL: "https://a.example/k" }), dir),
      (options) => (seen.push(`${options.chainName}|${options.rpcUrl}`), fake().client),
    );
    expect(out[0]!.client).toBeInstanceOf(FallbackAttestationClient);
    expect(seen.filter((s) => s.startsWith("base-mainnet"))).toEqual(["base-mainnet|https://a.example/k", "base-mainnet|https://mainnet.base.org"]);
  });

  it("derives the relayer address from the key it was given, not from anywhere else", () => {
    deployBoth();
    let relayer: string | undefined;
    buildMainnetSecondaries(planMainnetAnchors(baseEnv(), dir), (o) => ((relayer = privateKeyToAccount(o.relayerKey).address), fake().client));
    expect(relayer).toBe(privateKeyToAccount(relayerKey).address);
  });
});

describe("describeMainnetPlans", () => {
  it("says the mode is off when there are no plans", () => {
    expect(describeMainnetPlans([])).toEqual([expect.stringMatching(/off.*TOUCHSTONE_MAINNET_ANCHORING/)]);
  });

  it("gives one line per chain and a greppable problem line only for a misconfigured one", () => {
    deploy("base-mainnet", record(8453, BASE_CONTRACT));
    const lines = describeMainnetPlans(planMainnetAnchors(baseEnv({ TOUCHSTONE_MAINNET_RELAYER_KEY: undefined }), dir));
    expect(lines).toHaveLength(2);
    const problem = lines.filter((l) => l.startsWith("MAINNET_ANCHOR_SKIPPED "));
    expect(problem).toHaveLength(1);
    expect(JSON.parse(problem[0]!.slice("MAINNET_ANCHOR_SKIPPED ".length))).toMatchObject({ chain: "base-mainnet", reason: expect.stringContaining("TOUCHSTONE_MAINNET_RELAYER_KEY") });
    expect(lines.find((l) => l.includes("arc-mainnet"))).toMatch(/not deployed/);
  });

  it("names the contract and how many endpoints a ready chain has, and never an endpoint URL or a key", () => {
    deployBoth();
    const lines = describeMainnetPlans(planMainnetAnchors(baseEnv({ BASE_MAINNET_RPC_URL: "https://secret.example/abc123" }), dir));
    const base = lines.find((l) => l.includes("base-mainnet"))!;
    expect(base).toContain(BASE_CONTRACT);
    expect(base).toMatch(/2 endpoint/);
    for (const l of lines) {
      expect(l).not.toContain("abc123");
      expect(l).not.toContain(relayerKey);
      expect(l).not.toContain(publisherKey);
    }
    expect(lines.some((l) => l.startsWith("MAINNET_ANCHOR_SKIPPED "))).toBe(false);
  });
});

describe("mainnetReadTargets", () => {
  it("lists the deployed chains with their V2 address and endpoints, public endpoint last, whatever the anchoring mode", () => {
    deployBoth();
    const { targets, problems } = mainnetReadTargets({ ARC_MAINNET_RPC_URL: "https://a.example/k" }, dir);
    expect(problems).toEqual([]);
    expect(targets).toEqual([
      { chainName: "base-mainnet", contractAddress: BASE_CONTRACT, rpcUrls: ["https://mainnet.base.org"] },
      { chainName: "arc-mainnet", contractAddress: ARC_CONTRACT, rpcUrls: ["https://a.example/k", "https://rpc.mainnet.arc.io"] },
    ]);
  });

  it("leaves out a chain with no record, silently", () => {
    deploy("arc-mainnet", record(5042, ARC_CONTRACT));
    const { targets, problems } = mainnetReadTargets({}, dir);
    expect(targets.map((t) => t.chainName)).toEqual(["arc-mainnet"]);
    expect(problems).toEqual([]);
  });

  it("reports a record that cannot be used as a problem, rather than reading the wrong chain", () => {
    deploy("base-mainnet", record(84532, BASE_CONTRACT));
    const { targets, problems } = mainnetReadTargets({}, dir);
    expect(targets).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/base-mainnet/);
  });
});

describe("the committed mainnet deployment records", () => {
  // The real files in data/deployments, not fixtures: whatever is committed there must be something the planner and the daily check accept.
  const committed = fileURLToPath(new URL("../../../../data/deployments", import.meta.url));
  const ADDRESS = "0x7dBd481380f4375d1Ed92310c00B4D17E31Caa0A";

  it("give the V2 contract on Base and on Arc, each on the chain it is filed under", () => {
    const { targets, problems } = mainnetReadTargets({}, committed);
    expect(problems).toEqual([]);
    expect(targets.map((t) => [t.chainName, t.contractAddress])).toEqual([
      ["base-mainnet", ADDRESS],
      ["arc-mainnet", ADDRESS],
    ]);
  });

  it("name the publisher and the admin the contract was deployed with", () => {
    for (const chain of ["base-mainnet", "arc-mainnet"]) {
      const record = JSON.parse(readFileSync(join(committed, `${chain}.json`), "utf-8"));
      const v2 = record.contracts.TouchstoneAttestationV2;
      expect(v2.constructorArgs).toEqual({
        publisher_: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
        admin_: "0x9778A011F40704E2cDc3b22c3b2484Ce110EC472",
      });
      expect(v2.deploymentTx).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });
});

describe("resolveAttestationTarget: what the command-line verifier reads for a network", () => {
  const testnetRecord = (address: string) => ({
    network: { chainId: 84532 },
    contracts: { TouchstoneAttestation: { address }, TouchstoneEscrow: { address: "0xesc" } },
    usdc: { address: "0xusdc" },
  });

  it("gives a mainnet its second-contract address and its endpoints, public one last, with no secret needed", () => {
    deployBoth();
    const t = resolveAttestationTarget("base-mainnet", {}, dir);
    expect(t).toEqual({ network: "base-mainnet", contractName: "TouchstoneAttestationV2", address: BASE_CONTRACT, rpcUrls: ["https://mainnet.base.org"] });
    const arc = resolveAttestationTarget("arc-mainnet", { ARC_MAINNET_RPC_URL: "https://a.example/k" }, dir);
    expect(arc.address).toBe(ARC_CONTRACT);
    expect(arc.rpcUrls).toEqual(["https://a.example/k", "https://rpc.mainnet.arc.io"]);
  });

  it("gives a test chain the first contract's address and the endpoint its own variable names", () => {
    deploy("base-sepolia", testnetRecord("0xF60701793eD168ffd6e818e1DCcb600393297190"));
    const t = resolveAttestationTarget("base-sepolia", { BASE_SEPOLIA_RPC_URL: "https://s.example/k" }, dir);
    expect(t).toEqual({ network: "base-sepolia", contractName: "TouchstoneAttestation", address: "0xF60701793eD168ffd6e818e1DCcb600393297190", rpcUrls: ["https://s.example/k"] });
  });

  it("names the variable it needs when a test chain has no endpoint set", () => {
    deploy("arc-testnet", testnetRecord("0xA"));
    expect(() => resolveAttestationTarget("arc-testnet", {}, dir)).toThrow(/ARC_TESTNET_RPC_URL is not set/);
  });

  it("refuses a mainnet with no usable record, saying why, rather than reading some other contract", () => {
    expect(() => resolveAttestationTarget("base-mainnet", {}, dir)).toThrow(/base-mainnet.*not deployed/i);
    deploy("base-mainnet", record(84532, BASE_CONTRACT));
    expect(() => resolveAttestationTarget("base-mainnet", {}, dir)).toThrow(/84532.*8453|8453.*84532/);
  });

  it("refuses a network it has no record for", () => {
    expect(() => resolveAttestationTarget("nowhere", { NOWHERE_RPC_URL: "https://x" }, dir)).toThrow(/nowhere/);
  });
});

describe("checkRelayerForBatch", () => {
  const relayer = privateKeyToAccount(relayerKey).address;
  const base = MAINNET_TARGETS.find((t) => t.chainName === "base-mainnet")!;
  const arc = MAINNET_TARGETS.find((t) => t.chainName === "arc-mainnet")!;
  const need = (t: typeof base, posts: number) => t.minRelayerBalanceWei + BigInt(posts) * t.perPostCeilingWei;
  const readyPlans = () => {
    deployBoth();
    return planMainnetAnchors(baseEnv(), dir);
  };

  it("passes when each relayer covers the floor plus a ceiling per post, and reads the relayer's own address through the plan's endpoints", async () => {
    const seen: { urls: readonly string[]; address: string }[] = [];
    const r = await checkRelayerForBatch(readyPlans(), 5, async (urls, address) => {
      seen.push({ urls, address });
      return urls.includes(base.publicRpcUrl) ? need(base, 5) : need(arc, 5);
    });
    expect(r.shortfalls).toEqual([]);
    expect(r.lines).toHaveLength(2);
    expect(seen.map((s) => s.address)).toEqual([relayer, relayer]);
    expect(seen[0]!.urls).toContain(base.publicRpcUrl);
  });

  it("reports a shortfall per chain when a batch may outrun the relayer, one wei short being enough", async () => {
    const r = await checkRelayerForBatch(readyPlans(), 5, async (urls) => (urls.includes(base.publicRpcUrl) ? need(base, 5) - 1n : need(arc, 5)));
    expect(r.shortfalls).toHaveLength(1);
    expect(r.shortfalls[0]).toMatch(/^base-mainnet: the relayer 0x[0-9a-fA-F]{40} holds \d+ wei, below the \d+ wei 5 post\(s\)/);
  });

  it("scales with the number of posts", async () => {
    const plans = readyPlans();
    const balance = async () => need(base, 3);
    const three = await checkRelayerForBatch(plans.filter((p) => p.chainName === "base-mainnet"), 3, balance);
    const four = await checkRelayerForBatch(plans.filter((p) => p.chainName === "base-mainnet"), 4, balance);
    expect(three.shortfalls).toEqual([]);
    expect(four.shortfalls).toHaveLength(1);
  });

  it("does not count an unreadable balance as a shortfall, and says so", async () => {
    const r = await checkRelayerForBatch(readyPlans(), 5, async () => undefined);
    expect(r.shortfalls).toEqual([]);
    expect(r.lines.every((l) => /could not be read/.test(l))).toBe(true);
  });

  it("reads nothing for chains that are not ready, and nothing at all when anchoring is off", async () => {
    deploy("base-mainnet", record(8453, BASE_CONTRACT));
    let reads = 0;
    const counting = async () => {
      reads += 1;
      return 0n;
    };
    const plans = planMainnetAnchors(baseEnv({ TOUCHSTONE_MAINNET_RELAYER_KEY: undefined }), dir);
    expect((await checkRelayerForBatch(plans, 5, counting)).shortfalls).toEqual([]);
    expect((await checkRelayerForBatch(planMainnetAnchors({}, dir), 5, counting)).lines).toEqual([]);
    expect(reads).toBe(0);
  });

  it("keeps each ceiling above the first measured post (2026-12-01), so the guard is never tighter than reality", () => {
    expect(base.perPostCeilingWei).toBeGreaterThan(358_000_000_000n); // 0.000000358 ETH
    expect(arc.perPostCeilingWei).toBeGreaterThan(1_486_550_000_000_000n); // 0.00148655 USDC
  });
});

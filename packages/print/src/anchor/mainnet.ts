import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadDeployment } from "@touchstone/sdk";
import {
  FallbackAttestationClient,
  SkippingAttestationClient,
  type AttestationClient,
  type SecondaryAttestation,
} from "./attestation.js";
import { OnChainV2AttestationClient, type OnChainV2Options } from "./v2.js";

/**
 * Which mainnets the daily print is anchored on, and what each needs to be ready.
 *
 * Planning is pure (an env record and a deployments directory in, a plan per chain out), so every
 * state a morning run can find itself in is tested without a network. The unattended publisher
 * (cli/publish-unattended.ts) turns the plans into clients.
 *
 * Three states are kept apart on purpose:
 *   - not-deployed: no data/deployments/<chain>.json yet. Nothing has been done on that chain, so
 *     the run says so in its log and the print records nothing about it.
 *   - misconfigured: the contract is deployed but something the run needs is missing or wrong (a
 *     key, a mismatched record). That is a problem someone should see, so the print records the
 *     chain as "skipped" with the reason, and the run's summary names it.
 *   - ready: a V2 client per RPC endpoint behind a fallback.
 *
 * Mainnet anchoring is OFF unless TOUCHSTONE_MAINNET_ANCHORING=best-effort is set in the workflow.
 * Deploying the contracts (adding the records) therefore does not by itself start anything; turning
 * it on is its own deliberate change. "required" (a failed mainnet anchor failing the run) does not
 * exist yet: it is to be proposed only after a stretch of clean days, and is refused here.
 */

export type MainnetChainName = "base-mainnet" | "arc-mainnet";

export interface MainnetTarget {
  chainName: MainnetChainName;
  chainId: number;
  /** Secrets holding RPC URLs (they carry an access key and are never logged), tried in this order. */
  rpcEnvVars: readonly [string, string];
  /** Tried last, so anchoring needs no secret to work. It is public and already used elsewhere in this repo. */
  publicRpcUrl: string;
  /** The gas currency, which viem only uses for display. */
  nativeCurrency: { name: string; symbol: string; decimals: number };
  /**
   * The relayer must hold at least this to attempt a post. It is a floor chosen with a wide margin
   * over a day's three posts, not a measured cost; the testnet rehearsal and the first live days
   * show the real figure, and this is then set from it.
   */
  minRelayerBalanceWei: bigint;
  /**
   * A ceiling on what one post costs the relayer, used only to check before a batch (the corrections publisher) that the relayer can pay for every
   * post in it. Set with a wide margin over the first measured posts (2026-12-01: 0.000000358 ETH on Base, 0.00148655 USDC on Arc), because gas
   * prices move; it is a guard, never a figure to report.
   */
  perPostCeilingWei: bigint;
}

export const MAINNET_TARGETS: readonly MainnetTarget[] = [
  {
    chainName: "base-mainnet",
    chainId: 8453,
    rpcEnvVars: ["BASE_MAINNET_RPC_URL", "BASE_MAINNET_RPC_URL_2"],
    publicRpcUrl: "https://mainnet.base.org",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    minRelayerBalanceWei: 100_000_000_000_000n, // 0.0001 ETH
    perPostCeilingWei: 5_000_000_000_000n, // 0.000005 ETH, about 14 times the first measured post
  },
  {
    chainName: "arc-mainnet",
    chainId: 5042,
    rpcEnvVars: ["ARC_MAINNET_RPC_URL", "ARC_MAINNET_RPC_URL_2"],
    publicRpcUrl: "https://rpc.mainnet.arc.io",
    // Arc's gas currency is USDC itself, shown with 18 decimals at the protocol level.
    nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
    minRelayerBalanceWei: 10_000_000_000_000_000n, // 0.01 USDC
    perPostCeilingWei: 3_000_000_000_000_000n, // 0.003 USDC, about twice the first measured post (Arc's gas is priced in USDC and steadier)
  },
];

export type AnchoringMode = "off" | "best-effort";

export const MAINNET_ANCHORING_ENV = "TOUCHSTONE_MAINNET_ANCHORING";
export const MAINNET_PUBLISHER_KEY_ENV = "TOUCHSTONE_MAINNET_PUBLISHER_KEY";
export const SIGNING_KEY_ENV = "TOUCHSTONE_PUBLISHER_KEY";
export const MAINNET_RELAYER_KEY_ENV = "TOUCHSTONE_MAINNET_RELAYER_KEY";

type Env = Record<string, string | undefined>;

export function anchoringMode(env: Env): AnchoringMode {
  const value = env[MAINNET_ANCHORING_ENV] ?? "";
  if (value === "" || value === "off") return "off";
  if (value === "best-effort") return "best-effort";
  if (value === "required") {
    throw new Error(
      `${MAINNET_ANCHORING_ENV}=required is not available: a mainnet anchor that fails the run is to be proposed only after 14 clean days.`,
    );
  }
  throw new Error(`${MAINNET_ANCHORING_ENV} must be "off" or "best-effort", not "${value.slice(0, 20)}".`);
}

export type MainnetPlan =
  | { chainName: MainnetChainName; status: "not-deployed"; reason: string }
  | { chainName: MainnetChainName; status: "misconfigured"; reason: string }
  | {
      chainName: MainnetChainName;
      status: "ready";
      options: Omit<OnChainV2Options, "rpcUrl">;
      /** In the order they are tried. */
      rpcUrls: string[];
    };

const KEY_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

/** A key from the environment, 0x added if missing; undefined unless it is 32 bytes of hex. The value is never put in a message. */
function readKey(env: Env, name: string): Hex | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const key = raw.startsWith("0x") ? raw : `0x${raw}`;
  return KEY_PATTERN.test(key) ? (key as Hex) : undefined;
}

type DeploymentRead = { found: false } | { found: true; ok: false; reason: string } | { found: true; ok: true; address: Address };

/** Reads only what anchoring needs from data/deployments/<chain>.json: the chain id and the V2 contract's address. */
function readDeployment(dir: string, target: MainnetTarget): DeploymentRead {
  const path = resolve(dir, `${target.chainName}.json`);
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { found: false };
    return { found: true, ok: false, reason: `the deployment record ${target.chainName}.json could not be read` };
  }
  let record: { network?: { chainId?: unknown }; contracts?: { TouchstoneAttestationV2?: { address?: unknown } } };
  try {
    record = JSON.parse(text);
  } catch {
    return { found: true, ok: false, reason: `the deployment record ${target.chainName}.json is not valid JSON` };
  }
  const chainId = record.network?.chainId;
  if (chainId !== target.chainId) {
    return {
      found: true,
      ok: false,
      reason: `the deployment record ${target.chainName}.json says chain id ${String(chainId)}, but ${target.chainName} is chain ${target.chainId}`,
    };
  }
  const address = record.contracts?.TouchstoneAttestationV2?.address;
  if (typeof address !== "string" || !ADDRESS_PATTERN.test(address)) {
    return { found: true, ok: false, reason: `the deployment record ${target.chainName}.json has no TouchstoneAttestationV2 address` };
  }
  return { found: true, ok: true, address: address as Address };
}

/** The configured endpoints for a chain, in order, then its public one. */
function rpcUrlsFor(env: Env, target: MainnetTarget): string[] {
  return [...target.rpcEnvVars.map((name) => env[name]?.trim()).filter((u): u is string => Boolean(u)), target.publicRpcUrl];
}

export function planMainnetAnchors(env: Env, deploymentsDir: string): MainnetPlan[] {
  if (anchoringMode(env) === "off") return [];

  return MAINNET_TARGETS.map((target): MainnetPlan => {
    const { chainName } = target;
    const deployment = readDeployment(deploymentsDir, target);
    if (!deployment.found) {
      return { chainName, status: "not-deployed", reason: `no data/deployments/${chainName}.json: TouchstoneAttestationV2 is not deployed on ${chainName} yet` };
    }
    const misconfigured = (reason: string): MainnetPlan => ({ chainName, status: "misconfigured", reason: `${chainName}: ${reason}` });
    if (!deployment.ok) return misconfigured(deployment.reason);

    const relayerKey = readKey(env, MAINNET_RELAYER_KEY_ENV);
    if (!relayerKey) return misconfigured(`${MAINNET_RELAYER_KEY_ENV} is not set or is not a 32-byte hex key`);

    const publisherKeys: Hex[] = [];
    for (const name of [MAINNET_PUBLISHER_KEY_ENV, SIGNING_KEY_ENV]) {
      const key = readKey(env, name);
      if (key && !publisherKeys.some((k) => k.toLowerCase() === key.toLowerCase())) publisherKeys.push(key);
    }
    if (publisherKeys.length === 0) {
      return misconfigured(`neither ${MAINNET_PUBLISHER_KEY_ENV} nor ${SIGNING_KEY_ENV} is set to a 32-byte hex key`);
    }
    const relayerAddress = privateKeyToAccount(relayerKey).address;
    if (publisherKeys.some((k) => privateKeyToAccount(k).address === relayerAddress)) {
      return misconfigured(`${MAINNET_RELAYER_KEY_ENV} is also a publisher key; the relayer and the publisher must be different keys`);
    }

    const rpcUrls = rpcUrlsFor(env, target);
    return {
      chainName,
      status: "ready",
      rpcUrls,
      options: {
        contractAddress: deployment.address,
        chainId: target.chainId,
        chainName,
        publisherKeys,
        relayerKey,
        minRelayerBalanceWei: target.minRelayerBalanceWei,
        nativeCurrency: target.nativeCurrency,
      },
    };
  });
}

/**
 * The secondary attestations for the plans: nothing for a chain that is not deployed, a client that
 * skips with the reason for a misconfigured one (so the print records it), and a fallback over one
 * client per endpoint for a ready one. `makeClient` exists so tests can count what is built.
 */
export function buildMainnetSecondaries(
  plans: readonly MainnetPlan[],
  makeClient: (options: OnChainV2Options) => AttestationClient = (options) => new OnChainV2AttestationClient(options),
): SecondaryAttestation[] {
  const out: SecondaryAttestation[] = [];
  for (const plan of plans) {
    if (plan.status === "not-deployed") continue;
    if (plan.status === "misconfigured") {
      out.push({ chainName: plan.chainName, client: new SkippingAttestationClient(plan.reason) });
      continue;
    }
    out.push({
      chainName: plan.chainName,
      client: new FallbackAttestationClient(plan.rpcUrls.map((rpcUrl) => makeClient({ ...plan.options, rpcUrl }))),
    });
  }
  return out;
}

/**
 * The log lines for the plans: one per chain, and a greppable `MAINNET_ANCHOR_SKIPPED {json}` for a
 * misconfigured one, which the publish workflow's summary step picks up. Endpoint URLs and keys are
 * never included.
 */
export function describeMainnetPlans(plans: readonly MainnetPlan[]): string[] {
  if (plans.length === 0) return [`Mainnet anchoring: off (${MAINNET_ANCHORING_ENV} is not "best-effort").`];
  const lines: string[] = [];
  for (const plan of plans) {
    if (plan.status === "not-deployed") {
      lines.push(`Mainnet anchoring: ${plan.chainName} is not deployed yet; nothing is recorded for it.`);
    } else if (plan.status === "misconfigured") {
      lines.push(`MAINNET_ANCHOR_SKIPPED ${JSON.stringify({ chain: plan.chainName, reason: plan.reason })}`);
    } else {
      lines.push(`Mainnet anchoring: ${plan.chainName} ready, contract ${plan.options.contractAddress}, ${plan.rpcUrls.length} endpoint(s).`);
    }
  }
  return lines;
}

/**
 * What the daily check needs to read each deployed mainnet contract: its address and endpoints. It
 * needs no key and does not depend on the anchoring mode. A record that cannot be used is a problem
 * to report, never a reason to read some other chain.
 */
export function mainnetReadTargets(env: Env, deploymentsDir: string): { targets: { chainName: MainnetChainName; contractAddress: string; rpcUrls: string[] }[]; problems: string[] } {
  const targets: { chainName: MainnetChainName; contractAddress: string; rpcUrls: string[] }[] = [];
  const problems: string[] = [];
  for (const target of MAINNET_TARGETS) {
    const deployment = readDeployment(deploymentsDir, target);
    if (!deployment.found) continue;
    if (!deployment.ok) problems.push(`${target.chainName}: ${deployment.reason}`);
    else targets.push({ chainName: target.chainName, contractAddress: deployment.address, rpcUrls: rpcUrlsFor(env, target) });
  }
  return { targets, problems };
}

export interface AttestationTarget {
  network: string;
  contractName: "TouchstoneAttestation" | "TouchstoneAttestationV2";
  address: string;
  /** In the order they are tried. */
  rpcUrls: string[];
}

/**
 * Which contract the command-line verifier (cli/verify-onchain.ts) reads for a network, and through which endpoints. A mainnet is the second contract
 * (TouchstoneAttestationV2) behind its record and the public endpoint, with no secret needed; a test chain is the first contract, with its endpoint from
 * `<NETWORK>_RPC_URL`. A record that cannot be used is an error, never a reason to read some other contract or chain.
 */
export function resolveAttestationTarget(network: string, env: Env, deploymentsDir: string): AttestationTarget {
  const mainnet = MAINNET_TARGETS.find((t) => t.chainName === network);
  if (mainnet) {
    const deployment = readDeployment(deploymentsDir, mainnet);
    if (!deployment.found) throw new Error(`${network} is not deployed: there is no data/deployments/${network}.json`);
    if (!deployment.ok) throw new Error(`${network}: ${deployment.reason}`);
    return { network, contractName: "TouchstoneAttestationV2", address: deployment.address, rpcUrls: rpcUrlsFor(env, mainnet) };
  }
  const address = loadDeployment(network, deploymentsDir).contracts.TouchstoneAttestation.address;
  const rpcEnvVar = `${network.toUpperCase().replaceAll("-", "_")}_RPC_URL`;
  const rpcUrl = env[rpcEnvVar]?.trim();
  if (!rpcUrl) throw new Error(`${rpcEnvVar} is not set: cannot read from ${network}.`);
  return { network, contractName: "TouchstoneAttestation", address, rpcUrls: [rpcUrl] };
}

/** Reads a balance through the endpoints in order; undefined when none answers. */
export type BalanceReader = (rpcUrls: readonly string[], address: Address) => Promise<bigint | undefined>;

export const readBalanceOverRpc: BalanceReader = async (rpcUrls, address) => {
  for (const url of rpcUrls) {
    try {
      return await createPublicClient({ transport: http(url) }).getBalance({ address });
    } catch {
      // This endpoint did not answer; try the next.
    }
  }
  return undefined;
};

/**
 * Before a batch of posts (the corrections publisher posts each correction once on every ready chain), checks that each ready chain's relayer can pay
 * for all of them: the floor every post needs, plus the per-post ceiling for each post. Returns a log line per ready chain and the shortfalls, worded
 * for the operator. A balance no endpoint returns is not a shortfall: the run tries anyway and each post's own preflight still applies, as for Arc
 * Testnet. Plans that are not ready are left to describeMainnetPlans.
 *
 * A shortfall is meant to stop a manual batch before anything is signed: a correction published without its mainnet anchors cannot be anchored later
 * (there is no backfill), and the daily cross-chain check counts correction files under their own date, so it would end the clean streak.
 */
export async function checkRelayerForBatch(
  plans: readonly MainnetPlan[],
  posts: number,
  readBalance: BalanceReader = readBalanceOverRpc,
): Promise<{ lines: string[]; shortfalls: string[] }> {
  const lines: string[] = [];
  const shortfalls: string[] = [];
  for (const plan of plans) {
    if (plan.status !== "ready") continue;
    const target = MAINNET_TARGETS.find((t) => t.chainName === plan.chainName)!;
    const relayer = privateKeyToAccount(plan.options.relayerKey).address;
    const needed = target.minRelayerBalanceWei + BigInt(posts) * target.perPostCeilingWei;
    const balance = await readBalance(plan.rpcUrls, relayer);
    if (balance === undefined) {
      lines.push(`${plan.chainName}: the relayer's balance could not be read from any endpoint; trying anyway (each post still checks its own floor).`);
    } else if (balance < needed) {
      shortfalls.push(
        `${plan.chainName}: the relayer ${relayer} holds ${balance} wei, below the ${needed} wei ${posts} post(s) may need (floor ${target.minRelayerBalanceWei} + ${posts} x ${target.perPostCeilingWei}); top it up.`,
      );
    } else {
      lines.push(`${plan.chainName}: the relayer holds ${balance} wei, enough for ${posts} post(s) (needs at most ${needed}).`);
    }
  }
  return { lines, shortfalls };
}

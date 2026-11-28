import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { loadDeployment, type Print } from "@touchstone/sdk";
import { printBodyHashHex } from "../sign/canonicalise.js";
import { readAttestationPostedAt } from "../anchor/on-chain.js";
import { MAINNET_TARGETS, mainnetReadTargets } from "../anchor/mainnet.js";
import { runAnchorCheck, selectPrintFiles, type ChainReadTarget, type PrintForCheck } from "../anchor/check.js";
import { loadPrint, printsDir, repoRoot } from "./load-inputs.js";

/**
 * The daily cross-chain anchor check (anchor/check.ts): for each print of the last N dates, does each
 * chain's contract hold the print's body hash, read from the chain and not from the print. Reports the
 * mainnet clean streak that the "required" mode proposal is judged on.
 *
 * Needs no key. A print that claims an anchor the chain does not have exits 1 and prints a greppable
 * `ANCHOR_CHECK_PROBLEM` line; a missing mainnet anchor that nobody claimed only ends the streak.
 *
 * Usage: verify-anchors [--days N]   (default 30)
 * Env: BASE_SEPOLIA_RPC_URL (or <TOUCHSTONE_CHAIN_NAME>_RPC_URL), ARC_TESTNET_RPC_URL[_2], and for the
 * mainnets BASE_MAINNET_RPC_URL[_2], ARC_MAINNET_RPC_URL[_2], each optional (a public endpoint is used last).
 */

const daysFlag = process.argv.indexOf("--days");
const days = daysFlag === -1 ? 30 : Number(process.argv[daysFlag + 1]);
if (!Number.isInteger(days) || days < 1) {
  console.error("Usage: verify-anchors [--days N]   (N a positive whole number)");
  process.exit(2);
}

const deploymentsDir = join(repoRoot(), "data/deployments");
const env = process.env;

function printForCheck(print: Print): PrintForCheck {
  return {
    printId: print.print_id,
    date: print.date,
    bodyHash: printBodyHashHex(print),
    claimed: [
      ...(print.anchor ? [{ chain: print.anchor.chain, status: print.anchor.status }] : []),
      ...(print.anchor?.additional_anchors ?? []).map((a) => ({ chain: a.chain, status: a.status })),
    ],
  };
}

const files = selectPrintFiles(await readdir(printsDir()), days);
const prints = await Promise.all(files.map(async (f) => printForCheck(await loadPrint(join(printsDir(), f)))));

const targets: ChainReadTarget[] = [];
const notChecked: string[] = [];

const primary = env.TOUCHSTONE_CHAIN_NAME ?? "base-sepolia";
const primaryUrl = env[`${primary.toUpperCase().replaceAll("-", "_")}_RPC_URL`];
if (primaryUrl) targets.push({ chainName: primary, contractAddress: loadDeployment(primary, deploymentsDir).contracts.TouchstoneAttestation.address, rpcUrls: [primaryUrl] });
else notChecked.push(primary);

const arcTestnetUrls = [env.ARC_TESTNET_RPC_URL, env.ARC_TESTNET_RPC_URL_2].filter((u): u is string => Boolean(u));
if (arcTestnetUrls.length > 0) targets.push({ chainName: "arc-testnet", contractAddress: loadDeployment("arc-testnet", deploymentsDir).contracts.TouchstoneAttestation.address, rpcUrls: arcTestnetUrls });
else notChecked.push("arc-testnet");

const mainnet = mainnetReadTargets(env, deploymentsDir);
targets.push(...mainnet.targets);
// The streak is judged on both mainnets as soon as either is deployed: one that is not deployed yet makes every day "not checked" there, so it cannot pass as complete.
const requiredChains = mainnet.targets.length > 0 ? MAINNET_TARGETS.map((t) => t.chainName) : [];

const result = await runAnchorCheck({
  prints,
  targets,
  requiredChains,
  readPostedAt: (rpcUrl, contractAddress, bodyHash) => readAttestationPostedAt(rpcUrl, contractAddress, bodyHash),
});

console.log(`Cross-chain anchor check: ${prints.length} print(s) over the last ${days} date(s), on ${targets.map((t) => t.chainName).join(", ") || "no chain"}.`);
if (notChecked.length > 0) console.log(`Not checked (no endpoint configured): ${notChecked.join(", ")}.`);
for (const line of result.lines) console.log(line);
for (const problem of mainnet.problems) console.log(`ANCHOR_CHECK_PROBLEM ${JSON.stringify({ problem })}`);

process.exit(result.problems > 0 || mainnet.problems.length > 0 ? 1 : 0);

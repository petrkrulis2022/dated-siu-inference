import { join } from "node:path";
import { printBodyHashHex } from "../sign/canonicalise.js";
import { recoverSignerCandidates } from "../anchor/recover.js";
import { redactUrls } from "../anchor/attestation.js";
import { resolveAttestationTarget } from "../anchor/mainnet.js";
import { readAttestationPostedAt, readAttestationPublisher } from "../anchor/on-chain.js";
import { loadPrint, printsDir, repoRoot } from "./load-inputs.js";

/**
 * Independent verification, closing the loop `docs/methodology.md`'s "Publisher signing key"
 * section describes: a print's own `signature`/`public_key` fields prove internal consistency
 * (see `verify.ts`) but say nothing about whether the signer is really Touchstone Assay, since a tampered
 * file could carry a self-consistent signature over a different key. This command needs no
 * `TOUCHSTONE_PUBLISHER_KEY` and trusts nothing the print file claims about itself:
 *
 *   1. Recompute the print's body hash independently.
 *   2. Recover the signer's address from the raw {signature, hash} pair — not read from the
 *      file's own `public_key` field.
 *   3. Compare that recovered address against `publisher()`, read live from the chain.
 *   4. Confirm the same body hash is anchored on-chain (`postedAt(bodyHash) > 0`).
 *
 * Works for either contract: TouchstoneAttestation on the test chains (base-sepolia, arc-testnet) and TouchstoneAttestationV2 on the mainnets (base-mainnet,
 * arc-mainnet). Both have the same `publisher()` and `postedAt(bytes32)`. The second contract's admin can replace the publisher, which is why step 3 reads
 * it live rather than from the deployment record.
 *
 * Usage: verify-onchain <print-id | path-to-print.json> [network]
 *   network defaults to $TOUCHSTONE_CHAIN_NAME, or "base-sepolia".
 * Env: for a test chain <NETWORK>_RPC_URL, e.g. BASE_SEPOLIA_RPC_URL for "base-sepolia". A mainnet needs none (a public endpoint is used last), and
 *   takes BASE_MAINNET_RPC_URL[_2] or ARC_MAINNET_RPC_URL[_2] first if they are set.
 */
const printArg = process.argv[2];
if (!printArg) {
  console.error("Usage: verify-onchain <print-id | path-to-print.json> [network]");
  process.exit(1);
}

const network = process.argv[3] ?? process.env.TOUCHSTONE_CHAIN_NAME ?? "base-sepolia";

try {
  const target = resolveAttestationTarget(network, process.env, join(repoRoot(), "data/deployments"));
  const path = printArg.endsWith(".json") ? printArg : join(printsDir(), `${printArg}.json`);
  const print = await loadPrint(path);
  const bodyHash = printBodyHashHex(print);

  console.log(`Print:        ${print.print_id}`);
  console.log(`Body hash:    ${bodyHash}`);
  console.log(`Network:      ${network}`);
  console.log();
  console.log(`${target.contractName}: ${target.address}`);

  /** The first endpoint that answers. An error is not printed as it came: a provider's message quotes the URL, which carries an access key. */
  async function read<T>(fn: (rpcUrl: string) => Promise<T>): Promise<T> {
    let last: unknown;
    for (const url of target.rpcUrls) {
      try {
        return await fn(url);
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }

  const [publisher, postedAt] = await Promise.all([
    read((url) => readAttestationPublisher(url, target.address)),
    read((url) => readAttestationPostedAt(url, target.address, bodyHash)),
  ]);

  const candidates = recoverSignerCandidates(print.signature, bodyHash);
  const matched = candidates.find((c) => c.address.toLowerCase() === publisher.toLowerCase());

  console.log();
  console.log(`On-chain publisher():        ${publisher}`);
  console.log(`Recovered signer candidates: ${candidates.map((c) => c.address).join(", ")}`);
  console.log(
    matched
      ? `  -> MATCH (recovery id ${matched.recoveryId}): this print was signed by the on-chain publisher.`
      : `  -> NO MATCH: this print was NOT signed by the on-chain publisher. Do not trust it.`,
  );

  console.log();
  console.log(`postedAt(bodyHash): ${postedAt}`);
  console.log(
    postedAt > 0n
      ? `  -> ANCHORED at ${new Date(Number(postedAt) * 1000).toISOString()}`
      : `  -> NOT ANCHORED on this network.`,
  );

  const verified = Boolean(matched) && postedAt > 0n;
  console.log();
  console.log(
    verified
      ? "VERIFIED: signature matches the on-chain publisher AND the hash is anchored."
      : "NOT VERIFIED.",
  );
  process.exit(verified ? 0 : 1);
} catch (err) {
  console.error(redactUrls(err instanceof Error ? err.message : String(err)).split("\n")[0]);
  process.exit(1);
}

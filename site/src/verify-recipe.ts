/**
 * How to verify a print, written once for the human page and for the machine-readable `verify.json`, so the two cannot disagree. The list of removed fields is
 * the same five `packages/print`'s `printBodyOf` removes; a test builds a print carrying all five and checks the code removes exactly these.
 */
import { PRINT_POSTED_V2_TOPIC } from "@touchstone/print";
import type { ChainInfo } from "./data.js";

/** Removed before hashing. `anchor`, `superseded_by` and `correction_notes` are written after signing, so they cannot be part of what was signed. */
export const EXCLUDED_FIELDS = ["signature", "public_key", "anchor", "superseded_by", "correction_notes"] as const;

export const SITE_URL = "https://prints.touchstoneassay.com";
export const RAW_PRINT_URL = "https://raw.githubusercontent.com/petrkrulis2022/dated-siu-inference/main/data/prints/";
export const VERIFY_SCRIPT_URL = `${SITE_URL}/verify-print.mjs`;
export const VERIFY_JSON_URL = `${SITE_URL}/verify.json`;

/** TouchstoneAttestation, the first contract (Base Sepolia, Arc Testnet): a publisher fixed for the life of the contract. */
export const ATTESTATION_ABI = [
  "function publisher() view returns (address)",
  "function postedAt(bytes32 bodyHash) view returns (uint64)",
  "function isPosted(bytes32 bodyHash) view returns (bool)",
  "event PrintPosted(bytes32 indexed bodyHash, string version, uint64 timestamp)",
] as const;

/** TouchstoneAttestationV2, the second contract (Base and Arc mainnet): its admin can replace the publisher, and its event carries the print date and methodology version. A test checks the event against the compiled ABI. */
export const ATTESTATION_ABI_V2 = [
  "function publisher() view returns (address)",
  "function admin() view returns (address)",
  "function postedAt(bytes32 bodyHash) view returns (uint64)",
  "function isPosted(bytes32 bodyHash) view returns (bool)",
  "event PrintPosted(bytes32 indexed bodyHash, string version, string printDate, string methodologyVersion, uint64 timestamp)",
] as const;

const isSecond = (c: ChainInfo): boolean => c.contractVersion === 2;

/** The chain's name as the page shows it. */
export const chainName = (c: ChainInfo): string => c.name ?? "Base Sepolia";
export const chainSlug = (c: ChainInfo): string => c.slug ?? "base-sepolia";

export interface VerificationExample {
  print_id: string;
  body_hash: string;
  /** The anchor the print itself carries, so an agent can test its own implementation end to end. */
  anchor?: { chain: string; tx_hash: string };
  /** The same print's anchors on further chains, where they landed. */
  additional_anchors?: { chain: string; tx_hash: string }[];
}

/** What a chain's anchoring is, as the data shows it: the first chain anchors every print; a further chain is best-effort and has a start date once one landed. */
export function anchoringText(c: ChainInfo): string {
  if (c.anchoringLive === false) return "not yet live: the contract is deployed and no print has been anchored on it";
  if (c.anchoringStartedOn !== undefined) {
    return `live: prints dated ${c.anchoringStartedOn} and later are anchored here on a best-effort basis (a print may record "failed" or "skipped" for this chain; it is still valid)`;
  }
  return "live: every print is anchored here";
}

/** The worked example for a print: its id and body hash, and each anchor of its that landed, on any chain, so an agent can test its own implementation against real transactions. */
export function verificationExampleOf(
  print: { print_id: string; anchor?: { chain: string; status: string; tx_hash?: string; additional_anchors?: { chain: string; status: string; tx_hash?: string }[] } },
  bodyHash: string,
): VerificationExample {
  const landed = (a: { chain: string; status: string; tx_hash?: string }): a is { chain: string; status: string; tx_hash: string } => a.status === "anchored" && a.tx_hash !== undefined;
  const first = print.anchor !== undefined && landed(print.anchor) ? { chain: print.anchor.chain, tx_hash: print.anchor.tx_hash } : undefined;
  const further = (print.anchor?.additional_anchors ?? []).filter(landed).map((a) => ({ chain: a.chain, tx_hash: a.tx_hash }));
  return {
    print_id: print.print_id,
    body_hash: bodyHash,
    ...(first ? { anchor: first } : {}),
    ...(further.length > 0 ? { additional_anchors: further } : {}),
  };
}

/** The machine-readable counterpart to the page's "Verify this yourself" section. Everything an agent needs to check a print with no human in the loop. */
export function buildVerificationSpec(input: { chains: readonly ChainInfo[]; example?: VerificationExample }): Record<string, unknown> {
  return {
    spec: "touchstone-print-verification",
    // 2: a chain's contract, event ABI and lookup now differ by chain (see each entry of `chains`); version 1 had one contract and one lookup for every chain.
    version: 2,
    what_it_proves:
      "That a print's published JSON existed, byte for byte in its canonical form, no later than the block time a chain's TouchstoneAttestation contract recorded for its hash. " +
      "It does not prove the print's numbers are right: the contract never computes or checks a print.",
    print: {
      raw_url_template: `${RAW_PRINT_URL}{print_id}.json`,
      index_url: `${RAW_PRINT_URL}index.json`,
      page_url_template: `${SITE_URL}/prints/{print_id}`,
    },
    body_hash: {
      remove_fields: [...EXCLUDED_FIELDS],
      canonicalisation: "RFC 8785 JSON Canonicalization Scheme (JCS) of the remaining object",
      hash: "keccak256 (the original Keccak padding Ethereum uses, not NIST SHA3-256) of the UTF-8 bytes of the canonical text",
      output: "0x followed by 64 lowercase hexadecimal digits",
    },
    signature: {
      scheme: "secp256k1, a 64-byte compact signature over the 32-byte body hash with no further hashing (prehash false)",
      public_key: "the print's public_key field, a compressed secp256k1 key",
      expected_signer:
        "keccak256 of the uncompressed public key, last 20 bytes, must equal the chain's publisher address. For a chain whose contract_version is 1 that address is fixed in the contract and listed below. " +
        "For contract_version 2 the contract's admin can replace the publisher, so call publisher() on the contract and compare with that; publisher_at_deployment is only what it started as. " +
        "The signature carries no recovery id, so try both and accept if either recovers that address.",
    },
    anchor_field: {
      location:
        "The print's `anchor` object. It describes the print's first chain (base-sepolia): chain, status, tx_hash, posted_at. " +
        "Each further chain (arc-testnet, base-mainnet, arc-mainnet) is an entry of `anchor.additional_anchors`, an array of {chain, status, tx_hash?, posted_at?, notes?}.",
      status_values: ["anchored", "already-anchored", "failed", "skipped"],
      meaning:
        "anchored: tx_hash is the transaction that recorded the hash. already-anchored: the hash was already recorded by an earlier run and no transaction is recorded here. " +
        "failed or skipped (further chains only): the attempt did not land and `notes` says why; the print is valid without it.",
      hash_recipe_unchanged: "`anchor` is one of the five removed fields, so adding or changing anchor entries never changes the body hash.",
    },
    chains: input.chains.map((c) => ({
      slug: chainSlug(c),
      name: chainName(c),
      ...(c.chainId !== undefined ? { chain_id: c.chainId } : {}),
      contract_name: isSecond(c) ? "TouchstoneAttestationV2" : "TouchstoneAttestation",
      contract_version: isSecond(c) ? 2 : 1,
      // explorer: GET the explorer's API for the transaction's logs. rpc: ask the chain's own JSON-RPC for the receipt (no explorer needed).
      lookup: isSecond(c) ? "rpc" : "explorer",
      explorer: c.explorerBaseUrl,
      ...(isSecond(c) && c.rpcUrl !== undefined ? { rpc: c.rpcUrl } : {}),
      attestation_contract: c.attestationAddress,
      contract_url: `${c.explorerBaseUrl}/address/${c.attestationAddress}`,
      publisher: c.publisherAddress,
      publisher_immutable: !isSecond(c),
      ...(isSecond(c)
        ? {
            publisher_at_deployment: c.publisherAddress,
            publisher_note:
              "The publisher can be replaced by the admin below, and by nobody else, so call publisher() on the contract for the current one; the address listed here is what it was deployed with.",
            ...(c.adminAddress !== undefined ? { admin: c.adminAddress } : {}),
            event_topic0: PRINT_POSTED_V2_TOPIC,
          }
        : {}),
      anchoring: anchoringText(c),
      abi: [...(isSecond(c) ? ATTESTATION_ABI_V2 : ATTESTATION_ABI)],
    })),
    steps: [
      "1. GET the print JSON (print.raw_url_template).",
      "2. Remove body_hash.remove_fields. Keep every other field exactly as published.",
      "3. Canonicalise the rest as JCS, then take keccak256 of its UTF-8 bytes. That is the body hash.",
      "4. Optional: check the signature as described under signature.",
      "5. For each chain in which the print has an anchored entry (anchor, then each of anchor.additional_anchors, each naming chain and tx_hash), look the transaction up the way that chain's `lookup` says. " +
        "lookup \"explorer\": GET {explorer}/api/v2/transactions/{tx_hash}/logs. Find the log whose address equals that chain's attestation_contract and whose decoded " +
        "PrintPosted event has bodyHash equal to yours. Its timestamp parameter is the block time (Unix seconds) at which the hash was first recorded. " +
        "lookup \"rpc\": POST {rpc} a JSON-RPC eth_getTransactionReceipt for tx_hash; require status 0x1; find the log whose address equals attestation_contract, whose first topic is event_topic0 " +
        "and whose second topic is your body hash. Decode its data with the chain's abi: the last of the four head words is the block time (Unix seconds); the strings are version, printDate and methodologyVersion.",
      "6. Alternatively call postedAt(bodyHash) on the contract through any RPC for that chain: a non-zero value is the same timestamp, zero means never anchored. This is also how to check an entry recorded as already-anchored, which has no transaction.",
    ],
    run_it_for_you: {
      script_url: VERIFY_SCRIPT_URL,
      command: "curl -O " + VERIFY_SCRIPT_URL + " && node verify-print.mjs {print_id}",
      requirements: "Node 18 or later. No npm install, no keys. Checks every chain the print carries. Exit code 0 only if the hash was computed, at least one anchor carrying it was found, and no anchor the print claims was missing or different; a further chain recorded as failed or skipped is printed, not an error.",
      does_not_check: "the signature",
    },
    ...(input.example !== undefined ? { worked_example: input.example } : {}),
  };
}

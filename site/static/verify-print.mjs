#!/usr/bin/env node
// Verify a Touchstone Assay print yourself. Plain Node 18+, no npm install, no keys.
//
//   node verify-print.mjs 2026-10-14                 # fetch that print from GitHub, hash it, check its anchor on-chain
//   node verify-print.mjs ./2026-10-14.json          # hash a file you already have
//   node verify-print.mjs 2026-10-14 --no-network    # only compute the hash (a file argument never touches the network except for the anchor check)
//
// What it does, in the order the page "Verify this yourself" gives it:
//   1. Take the print's JSON and remove the fields that cannot be part of what was signed: signature, public_key, anchor,
//      superseded_by, correction_notes. (anchor, superseded_by and correction_notes are added after signing, so they cannot be in the hash.)
//   2. Canonicalise what is left with RFC 8785 (JCS): keys sorted, no whitespace, numbers and strings as JSON writes them.
//   3. keccak256 of the UTF-8 bytes. This is the print's body hash, "0x" plus 64 lowercase hex digits.
//   4. For every chain the print was anchored on (the print's own `anchor`, then each entry of `anchor.additional_anchors`), look up the anchor
//      transaction and look for a PrintPosted event carrying your hash from that chain's attestation contract. On the test chains (the first
//      contract, TouchstoneAttestation) that is the block explorer's logs, PrintPosted(bodyHash, version, timestamp). On Base and Arc mainnet (the second
//      contract, TouchstoneAttestationV2) it is the transaction receipt from the chain's own public JSON-RPC endpoint, PrintPosted(bodyHash, version,
//      printDate, methodologyVersion, timestamp), decoded here with no library; an entry recorded as "already-anchored" is checked with postedAt(bodyHash).
// It does NOT check the signature (see the page, or packages/print in the repository, for that).
// Exit code 0: the hash was computed, at least one anchor was found carrying it, and no anchor the print claims was missing or different.
// 1: a mismatch, no anchor found, or a lookup failed. A further chain recorded as "failed" or "skipped" is printed as recorded and is not an error:
// anchoring on a further chain is best-effort by design, and the print and its first anchor stand without it.

/* global fetch, TextEncoder, TextDecoder, URL */
import { readFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const RAW_PRINT_URL = "https://raw.githubusercontent.com/petrkrulis2022/dated-siu-inference/main/data/prints/";

/** Removed before hashing. The same list as the site's verify.json and as packages/print's printBodyOf. */
export const EXCLUDED_FIELDS = ["signature", "public_key", "anchor", "superseded_by", "correction_notes"];

/**
 * The attestation contract on each chain. The same table as verify.json; a test keeps it equal to data/deployments/.
 * `version` 2 is TouchstoneAttestationV2 (Base and Arc mainnet): looked up over `rpc`, and its `publisher` is the address it was deployed with, which its
 * `admin` can replace, so read publisher() on the contract for the current one. The others are the first contract, whose publisher is fixed.
 */
export const CHAINS = {
  "base-sepolia": {
    name: "Base Sepolia",
    chainId: 84532,
    explorer: "https://base-sepolia.blockscout.com",
    contract: "0xF60701793eD168ffd6e818e1DCcb600393297190",
    publisher: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
  },
  "arc-testnet": {
    name: "Arc Testnet",
    chainId: 5042002,
    explorer: "https://testnet.arcscan.app",
    contract: "0x12b886b043feABc3d90bBae3ae206d22b208160d",
    publisher: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
  },
  "base-mainnet": {
    name: "Base",
    chainId: 8453,
    explorer: "https://basescan.org",
    contract: "0x7dBd481380f4375d1Ed92310c00B4D17E31Caa0A",
    publisher: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
    admin: "0x9778A011F40704E2cDc3b22c3b2484Ce110EC472",
    version: 2,
    rpc: "https://mainnet.base.org",
  },
  "arc-mainnet": {
    name: "Arc",
    chainId: 5042,
    explorer: "https://explorer.arc.io",
    contract: "0x7dBd481380f4375d1Ed92310c00B4D17E31Caa0A",
    publisher: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
    admin: "0x9778A011F40704E2cDc3b22c3b2484Ce110EC472",
    version: 2,
    rpc: "https://rpc.mainnet.arc.io",
  },
};

// ---- keccak256 (the original Keccak padding, as Ethereum uses; NOT NIST SHA3-256, which pads differently) --------------------------------------------
const MASK = (1n << 64n) - 1n;
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const ROT = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
];
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK);

function keccakF(s) {
  for (let round = 0; round < 24; round++) {
    const c = [];
    for (let x = 0; x < 5; x++) c[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
      for (let y = 0; y < 5; y++) s[x + 5 * y] ^= d;
    }
    const b = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x][y]);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) s[x + 5 * y] = b[x + 5 * y] ^ ((~b[((x + 1) % 5) + 5 * y] & MASK) & b[((x + 2) % 5) + 5 * y]);
    }
    s[0] ^= RC[round];
  }
}

/** keccak256 of a Uint8Array, as "0x" plus 64 lowercase hex digits. */
export function keccak256Hex(bytes) {
  const rate = 136;
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const state = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
      state[i] ^= lane;
    }
    keccakF(state);
  }
  let hex = "";
  for (let i = 0; i < 4; i++) for (let j = 0; j < 8; j++) hex += Number((state[i] >> BigInt(8 * j)) & 0xffn).toString(16).padStart(2, "0");
  return `0x${hex}`;
}

// ---- RFC 8785 (JCS) for the JSON a print contains: object keys sorted by UTF-16 code unit, no whitespace -----------------------------------------
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    .join(",")}}`;
}

/** The print's body hash: remove the excluded fields, canonicalise, keccak256. */
export function bodyHashOf(print) {
  const body = { ...print };
  for (const field of EXCLUDED_FIELDS) delete body[field];
  return keccak256Hex(new TextEncoder().encode(canonicalJson(body)));
}

const utf8 = (text) => new TextEncoder().encode(text);

/** The first topic of TouchstoneAttestationV2's PrintPosted event, and postedAt(bytes32)'s selector. A test checks both against the compiler and a real log. */
export const PRINT_POSTED_V2_TOPIC = keccak256Hex(utf8("PrintPosted(bytes32,string,string,string,uint64)"));
export const POSTED_AT_SELECTOR = keccak256Hex(utf8("postedAt(bytes32)")).slice(0, 10);

const hexToBytes = (hex) => {
  const clean = String(hex).startsWith("0x") ? String(hex).slice(2) : String(hex);
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) return undefined;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const wordAt = (bytes, offset) => {
  if (offset < 0 || offset + 32 > bytes.length) return undefined;
  let n = 0n;
  for (let i = 0; i < 32; i++) n = (n << 8n) | BigInt(bytes[offset + i]);
  return n;
};

/**
 * The non-indexed fields of PrintPosted(bytes32 indexed bodyHash, string version, string printDate, string methodologyVersion, uint64 timestamp), from a log's `data`:
 * four head words (three string offsets, then the timestamp) and the strings after them. Returns undefined for anything that does not fit the layout, and never throws.
 */
export function decodePrintPostedV2(data) {
  const bytes = typeof data === "string" ? hexToBytes(data) : undefined;
  if (!bytes || bytes.length < 128) return undefined;
  const string = (headIndex) => {
    const offset = wordAt(bytes, headIndex * 32);
    // A string's offset is 32-byte aligned and past the four head words; anything else is not a layout the ABI produces.
    if (offset === undefined || offset > BigInt(bytes.length) || offset % 32n !== 0n || offset < 128n) return undefined;
    const start = Number(offset);
    const length = wordAt(bytes, start);
    if (length === undefined || length > BigInt(bytes.length)) return undefined;
    const end = start + 32 + Number(length);
    if (end > bytes.length) return undefined;
    return new TextDecoder().decode(bytes.slice(start + 32, end));
  };
  const version = string(0);
  const printDate = string(1);
  const methodologyVersion = string(2);
  const timestamp = wordAt(bytes, 96);
  if (version === undefined || printDate === undefined || methodologyVersion === undefined || timestamp === undefined) return undefined;
  return { version, printDate, methodologyVersion, timestamp: Number(timestamp) };
}

/** Look for the PrintPosted event carrying `hash`, from `contract`, in a transaction receipt as eth_getTransactionReceipt returns it. A reverted transaction has none. */
export function findPrintPostedInReceipt(receipt, contract, hash) {
  if (!receipt || receipt.status !== "0x1" || !Array.isArray(receipt.logs)) return undefined;
  for (const log of receipt.logs) {
    if (String(log?.address ?? "").toLowerCase() !== contract.toLowerCase()) continue;
    const [topic0, bodyHash] = log?.topics ?? [];
    if (String(topic0 ?? "").toLowerCase() !== PRINT_POSTED_V2_TOPIC) continue;
    if (String(bodyHash ?? "").toLowerCase() !== hash.toLowerCase()) continue;
    const fields = decodePrintPostedV2(log.data);
    if (fields === undefined) continue;
    return { block: Number(BigInt(log.blockNumber)), ...fields };
  }
  return undefined;
}

/** One JSON-RPC call. Throws on an HTTP error or an error the node returns; resolves with the result, which is null for an unknown transaction. */
async function rpcCall(fetchFn, url, method, params) {
  const res = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (body?.error) throw new Error(String(body.error.message ?? "RPC error"));
  return body?.result;
}

/** postedAt(bodyHash) on the contract: the Unix time the hash was first recorded, 0 if never. */
async function postedAtOn(fetchFn, chain, hash) {
  const result = await rpcCall(fetchFn, chain.rpc, "eth_call", [{ to: chain.contract, data: `${POSTED_AT_SELECTOR}${hash.slice(2)}` }, "latest"]);
  return BigInt(typeof result === "string" && result.startsWith("0x") && result.length > 2 ? result : "0x0");
}

/** Look for a PrintPosted event carrying `hash` in an anchor transaction's logs, as the explorer returns them (Blockscout API v2). */
export function findPrintPosted(logs, contract, hash) {
  for (const item of logs?.items ?? []) {
    if (String(item?.address?.hash ?? "").toLowerCase() !== contract.toLowerCase()) continue;
    const params = Object.fromEntries((item?.decoded?.parameters ?? []).map((p) => [p.name, p.value]));
    if (String(params.bodyHash ?? "").toLowerCase() === hash.toLowerCase()) {
      return { block: item.block_number, version: params.version, timestamp: Number(params.timestamp) };
    }
  }
  return undefined;
}

const anchorsOf = (print) => {
  const first = print?.anchor;
  if (!first) return [];
  return [first, ...(Array.isArray(first.additional_anchors) ? first.additional_anchors : [])];
};

/**
 * Check every anchor a print carries against its chain's explorer. Returns the lines to show, how many anchors were found carrying the hash, and the problems.
 * `fetchFn` is injectable so a test can run it without a network.
 */
export async function checkAnchors(print, hash, fetchFn = fetch) {
  const lines = [];
  const problems = [];
  let verified = 0;
  const anchors = anchorsOf(print);
  if (anchors.length === 0) {
    lines.push("no anchor in this print (not anchored)");
    problems.push("no anchor");
    return { lines, verified, problems };
  }
  for (const [index, anchor] of anchors.entries()) {
    const chain = CHAINS[anchor.chain];
    const label = chain?.name ?? anchor.chain;
    const required = index === 0;
    if (anchor.status === "anchored" && anchor.tx_hash) {
      if (!chain) {
        lines.push(`${label}: the print names a chain this script has no contract for`);
        problems.push(`${label}: unknown chain`);
        continue;
      }
      if (chain.version === 2) {
        let receipt;
        try {
          receipt = await rpcCall(fetchFn, chain.rpc, "eth_getTransactionReceipt", [anchor.tx_hash]);
        } catch (err) {
          lines.push(`${label}: lookup failed on ${new URL(chain.rpc).host}: ${err instanceof Error ? err.message : err}`);
          problems.push(`${label}: lookup failed`);
          continue;
        }
        if (receipt === null || receipt === undefined) {
          lines.push(`${label}: lookup failed: ${new URL(chain.rpc).host} does not know transaction ${anchor.tx_hash}`);
          problems.push(`${label}: lookup failed`);
          continue;
        }
        const posted = findPrintPostedInReceipt(receipt, chain.contract, hash);
        if (!posted) {
          lines.push(`${label}: NOT FOUND: no PrintPosted event carrying this hash in ${anchor.tx_hash} from ${chain.contract}`);
          problems.push(`${label}: not found`);
          continue;
        }
        verified += 1;
        lines.push(
          `ANCHORED on ${label}: tx ${anchor.tx_hash}, block ${posted.block}, ${new Date(posted.timestamp * 1000).toISOString()}, version ${posted.version}, print date ${posted.printDate}, methodology ${posted.methodologyVersion}`,
        );
        lines.push(`  contract ${chain.contract} (published by ${chain.publisher}; its admin can replace the publisher, so call publisher() for the current one)`);
        continue;
      }
      let res;
      try {
        res = await fetchFn(`${chain.explorer}/api/v2/transactions/${anchor.tx_hash}/logs`);
      } catch (err) {
        lines.push(`${label}: explorer lookup failed: ${err instanceof Error ? err.message : err}`);
        problems.push(`${label}: lookup failed`);
        continue;
      }
      if (!res.ok) {
        lines.push(`${label}: explorer lookup failed: HTTP ${res.status} for ${chain.explorer}`);
        problems.push(`${label}: lookup failed`);
        continue;
      }
      const found = findPrintPosted(await res.json(), chain.contract, hash);
      if (!found) {
        lines.push(`${label}: NOT FOUND: no PrintPosted event carrying this hash in ${anchor.tx_hash} from ${chain.contract}`);
        problems.push(`${label}: not found`);
        continue;
      }
      verified += 1;
      lines.push(`ANCHORED on ${label}: tx ${anchor.tx_hash}, block ${found.block}, ${new Date(found.timestamp * 1000).toISOString()}, version ${found.version}`);
      lines.push(`  contract ${chain.contract} (publisher ${chain.publisher})`);
    } else if (anchor.status === "already-anchored" && chain?.version === 2) {
      let postedAt;
      try {
        postedAt = await postedAtOn(fetchFn, chain, hash);
      } catch (err) {
        lines.push(`${label}: lookup failed on ${new URL(chain.rpc).host}: ${err instanceof Error ? err.message : err}`);
        problems.push(`${label}: lookup failed`);
        continue;
      }
      if (postedAt === 0n) {
        lines.push(`${label}: NOT FOUND: the print says it was already anchored by an earlier run, but ${chain.contract} says this hash was never anchored`);
        problems.push(`${label}: not found`);
        continue;
      }
      verified += 1;
      lines.push(`ANCHORED on ${label} (by an earlier run, no transaction recorded): postedAt ${new Date(Number(postedAt) * 1000).toISOString()} on ${chain.contract}`);
    } else if (anchor.status === "already-anchored") {
      lines.push(
        `${label}: recorded as already anchored by an earlier run, with no transaction recorded. Check it with postedAt(bodyHash) on ${chain?.contract ?? "the contract"}; this script does not.`,
      );
    } else if (required) {
      lines.push(`${label}: the print's own anchor is "${anchor.status}", not anchored`);
      problems.push(`${label}: not anchored`);
    } else {
      lines.push(`${label}: recorded as ${anchor.status}${anchor.notes ? ` (${anchor.notes})` : ""}. Best-effort by design; the print stands without it.`);
    }
  }
  return { lines, verified, problems };
}

async function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const noNetwork = process.argv.includes("--no-network");
  const target = args[0];
  if (!target) {
    console.error("usage: node verify-print.mjs <print_id | path/to/print.json> [--no-network]");
    process.exit(1);
  }
  let print;
  if (existsSync(target)) print = JSON.parse(readFileSync(target, "utf8"));
  else {
    const res = await fetch(`${RAW_PRINT_URL}${target}.json`);
    if (!res.ok) {
      console.error(`could not fetch print "${target}": HTTP ${res.status}`);
      process.exit(1);
    }
    print = await res.json();
  }
  const hash = bodyHashOf(print);
  console.log(`print ${print.print_id ?? target}`);
  console.log(`body hash ${hash}`);
  if (noNetwork) return;

  const { lines, verified, problems } = await checkAnchors(print, hash);
  for (const line of lines) console.log(line);
  if (verified === 0 || problems.length > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

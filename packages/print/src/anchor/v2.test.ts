import { describe, expect, it } from "vitest";
import {
  concat,
  encodeAbiParameters,
  hashTypedData,
  keccak256,
  parseAbiParameters,
  recoverTypedDataAddress,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { AnchorSkipped, anchorIdempotently } from "./attestation.js";
import {
  V2_DOMAIN_NAME,
  V2_DOMAIN_VERSION,
  createV2Chain,
  expectedDomainSeparator,
  printAttestationTypedData,
  type V2Port,
} from "./v2.js";

const CHAIN_ID = 8453;
const CONTRACT: Address = "0x1111111111111111111111111111111111111111";
const BODY_HASH = `0x${"ab".repeat(32)}` as Hex;
const CONTEXT = { printDate: "2026-11-28", methodologyVersion: "v0-draft" };
const VERSION = "SIU-2026a";

const keyA = generatePrivateKey();
const keyB = generatePrivateKey();
const addrA = privateKeyToAccount(keyA).address;
const addrB = privateKeyToAccount(keyB).address;
const RELAYER: Address = "0x2222222222222222222222222222222222222222";

describe("the EIP-712 attestation matches TouchstoneAttestationV2.sol's own rules", () => {
  // Re-computed by hand from the contract's source (PRINT_ATTESTATION_TYPEHASH, the hand-rolled domain
  // separator and the "\x19\x01" digest), so the typed data this code signs is checked against the
  // Solidity and not only against viem's reading of itself.
  const typehash = keccak256(toBytes("PrintAttestation(bytes32 bodyHash,string version,string printDate,string methodologyVersion)"));
  const domainTypehash = keccak256(toBytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
  const solidityDomainSeparator = keccak256(
    encodeAbiParameters(parseAbiParameters("bytes32, bytes32, bytes32, uint256, address"), [
      domainTypehash,
      keccak256(toBytes("TouchstoneAttestationV2")),
      keccak256(toBytes("1")),
      BigInt(CHAIN_ID),
      CONTRACT,
    ]),
  );
  const solidityStructHash = keccak256(
    encodeAbiParameters(parseAbiParameters("bytes32, bytes32, bytes32, bytes32, bytes32"), [
      typehash,
      BODY_HASH,
      keccak256(toBytes(VERSION)),
      keccak256(toBytes(CONTEXT.printDate)),
      keccak256(toBytes(CONTEXT.methodologyVersion)),
    ]),
  );
  const solidityDigest = keccak256(concat(["0x1901", solidityDomainSeparator, solidityStructHash]));

  it("uses the contract's domain name and version", () => {
    expect([V2_DOMAIN_NAME, V2_DOMAIN_VERSION]).toEqual(["TouchstoneAttestationV2", "1"]);
  });

  it("computes the same domain separator the contract builds at construction", () => {
    expect(expectedDomainSeparator(CHAIN_ID, CONTRACT)).toBe(solidityDomainSeparator);
  });

  it("signs the same digest the contract recovers the publisher from", () => {
    const typed = printAttestationTypedData({ chainId: CHAIN_ID, contract: CONTRACT, bodyHash: BODY_HASH, version: VERSION, ...CONTEXT });
    expect(hashTypedData(typed)).toBe(solidityDigest);
  });

  it("binds the chain and the contract: another chain or address gives another digest", () => {
    const base = { contract: CONTRACT, bodyHash: BODY_HASH, version: VERSION, ...CONTEXT };
    const here = hashTypedData(printAttestationTypedData({ chainId: CHAIN_ID, ...base }));
    expect(hashTypedData(printAttestationTypedData({ chainId: 5042, ...base }))).not.toBe(here);
    expect(hashTypedData(printAttestationTypedData({ chainId: CHAIN_ID, ...base, contract: "0x3333333333333333333333333333333333333333" }))).not.toBe(here);
  });
});

/** A chain port that records every call, for the logic that sits above it. */
function fakePort(over: Partial<{ posted: bigint; publisher: Address; separator: Hex; balance: bigint; revert: boolean }> = {}) {
  const calls: string[] = [];
  const sends: { bodyHash: Hex; version: string; printDate: string; methodologyVersion: string; signature: Hex }[] = [];
  let posted = over.posted ?? 0n;
  const port: V2Port = {
    readPostedAt: async () => (calls.push("readPostedAt"), posted),
    readPublisher: async () => (calls.push("readPublisher"), over.publisher ?? addrA),
    readDomainSeparator: async () => (calls.push("readDomainSeparator"), over.separator ?? expectedDomainSeparator(CHAIN_ID, CONTRACT)),
    readRelayerBalance: async () => (calls.push("readRelayerBalance"), over.balance ?? 10n ** 18n),
    sendPostPrint: async (args) => {
      calls.push("sendPostPrint");
      sends.push(args);
      if (over.revert) throw new Error("reverted");
      posted = 1_800_000_000n;
      return `0x${"cd".repeat(32)}` as Hex;
    },
  };
  return { port, calls, sends };
}

const config = (over = {}) => ({
  chainName: "base-mainnet",
  chainId: CHAIN_ID,
  contractAddress: CONTRACT,
  publisherKeys: [keyA],
  relayerAddress: RELAYER,
  minRelayerBalanceWei: 1000n,
  ...over,
});

describe("createV2Chain", () => {
  it("signs with the key the contract trusts and has the relayer send the signed post", async () => {
    const f = fakePort();
    const chain = createV2Chain(config(), f.port);
    const tx = await chain.sendPostPrint(BODY_HASH, VERSION, CONTEXT);
    expect(tx).toBe(`0x${"cd".repeat(32)}`);
    expect(f.sends).toHaveLength(1);
    const sent = f.sends[0]!;
    expect([sent.bodyHash, sent.version, sent.printDate, sent.methodologyVersion]).toEqual([BODY_HASH, VERSION, CONTEXT.printDate, CONTEXT.methodologyVersion]);
    const signer = await recoverTypedDataAddress({
      ...printAttestationTypedData({ chainId: CHAIN_ID, contract: CONTRACT, bodyHash: BODY_HASH, version: VERSION, ...CONTEXT }),
      signature: sent.signature,
    });
    expect(signer).toBe(addrA);
  });

  it("picks, among several keys, the one whose address is the contract's publisher, so a rotation needs no code change", async () => {
    const f = fakePort({ publisher: addrB });
    const chain = createV2Chain(config({ publisherKeys: [keyA, keyB] }), f.port);
    await chain.sendPostPrint(BODY_HASH, VERSION, CONTEXT);
    const signer = await recoverTypedDataAddress({
      ...printAttestationTypedData({ chainId: CHAIN_ID, contract: CONTRACT, bodyHash: BODY_HASH, version: VERSION, ...CONTEXT }),
      signature: f.sends[0]!.signature,
    });
    expect(signer).toBe(addrB);
  });

  it("does not sign or send when none of its keys is the contract's publisher, and says whose key it expected", async () => {
    const f = fakePort({ publisher: "0x4444444444444444444444444444444444444444" });
    const chain = createV2Chain(config(), f.port);
    const err = await chain.sendPostPrint(BODY_HASH, VERSION, CONTEXT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnchorSkipped);
    expect(String(err)).toContain("0x4444444444444444444444444444444444444444");
    expect(String(err)).toMatch(/rotated|none of/i);
    expect(f.sends).toHaveLength(0);
  });

  it("does not send when the contract's domain is not the one configured (wrong chain or address)", async () => {
    const f = fakePort({ separator: `0x${"00".repeat(32)}` });
    const err = await createV2Chain(config(), f.port).sendPostPrint(BODY_HASH, VERSION, CONTEXT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnchorSkipped);
    expect(String(err)).toMatch(/domain/i);
    expect(f.sends).toHaveLength(0);
  });

  it("does not send when the relayer cannot pay, and says to top it up", async () => {
    const f = fakePort({ balance: 999n });
    const err = await createV2Chain(config(), f.port).sendPostPrint(BODY_HASH, VERSION, CONTEXT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnchorSkipped);
    expect(String(err)).toMatch(/relayer.*top it up/i);
    expect(f.sends).toHaveLength(0);
  });

  it("posts when the relayer holds exactly the minimum, and skips one wei below it", async () => {
    const atMin = fakePort({ balance: 1000n });
    await createV2Chain(config(), atMin.port).sendPostPrint(BODY_HASH, VERSION, CONTEXT);
    expect(atMin.sends).toHaveLength(1);
    const below = fakePort({ balance: 999n });
    await expect(createV2Chain(config(), below.port).sendPostPrint(BODY_HASH, VERSION, CONTEXT)).rejects.toBeInstanceOf(AnchorSkipped);
  });

  it("matches the contract's publisher whatever the letter case of the address", async () => {
    const lower = fakePort({ publisher: addrA.toLowerCase() as Address });
    await createV2Chain(config(), lower.port).sendPostPrint(BODY_HASH, VERSION, CONTEXT);
    expect(lower.sends).toHaveLength(1);
    const upper = fakePort({ publisher: `0x${addrA.slice(2).toUpperCase()}` as Address });
    await createV2Chain(config(), upper.port).sendPostPrint(BODY_HASH, VERSION, CONTEXT);
    expect(upper.sends).toHaveLength(1);
  });

  it("fails, not skips, when the print's date and methodology version are missing: that is a bug, not a state of the chain", async () => {
    const f = fakePort();
    const err = await createV2Chain(config(), f.port).sendPostPrint(BODY_HASH, VERSION).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(AnchorSkipped);
    expect(String(err)).toMatch(/date and methodology version/);
    expect(f.sends).toHaveLength(0);
  });

  it("refuses to be configured with the same key for publishing and relaying", () => {
    expect(() => createV2Chain(config({ publisherKeys: [keyA], relayerAddress: addrA }), fakePort().port)).toThrow(/different/i);
  });

  it("refuses to be configured without a publisher key", () => {
    expect(() => createV2Chain(config({ publisherKeys: [] }), fakePort().port)).toThrow(/at least one/i);
  });

  it("reads the anchoring time from the contract", async () => {
    const f = fakePort({ posted: 1_795_000_000n });
    expect(await createV2Chain(config(), f.port).readPostedAt(BODY_HASH)).toBe(1_795_000_000n);
  });
});

describe("a V2 chain through anchorIdempotently", () => {
  it("anchors once, and reads back the anchoring time", async () => {
    const f = fakePort();
    const result = await anchorIdempotently(createV2Chain(config(), f.port), "base-mainnet", BODY_HASH, VERSION, { attempts: 2, delayMs: 0 }, CONTEXT);
    expect(result).toMatchObject({ chain: "base-mainnet", status: "anchored", tx_hash: `0x${"cd".repeat(32)}` });
    expect(f.sends).toHaveLength(1);
  });

  it("sends and checks nothing for a hash that is already anchored", async () => {
    const f = fakePort({ posted: 1_795_000_000n });
    const result = await anchorIdempotently(createV2Chain(config(), f.port), "base-mainnet", BODY_HASH, VERSION, { attempts: 2, delayMs: 0 }, CONTEXT);
    expect(result.status).toBe("already-anchored");
    expect(f.calls).toEqual(["readPostedAt"]);
  });

  it("surfaces a skip as a skip, never as a failed anchor", async () => {
    const f = fakePort({ balance: 0n });
    await expect(
      anchorIdempotently(createV2Chain(config(), f.port), "base-mainnet", BODY_HASH, VERSION, { attempts: 2, delayMs: 0 }, CONTEXT),
    ).rejects.toBeInstanceOf(AnchorSkipped);
  });
});

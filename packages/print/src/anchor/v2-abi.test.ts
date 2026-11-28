import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeErrorResult, encodeErrorResult, keccak256, toBytes } from "viem";
import { ALREADY_POSTED_SELECTOR } from "./attestation.js";
import { PRINT_POSTED_V2_TOPIC, TOUCHSTONE_ATTESTATION_V2_ABI as ABI } from "./v2.js";

/**
 * The ABI this client uses, pinned to the contract's own source: a name or type that drifts from
 * packages/contracts/src/TouchstoneAttestationV2.sol fails here, not on a live chain.
 */
const source = readFileSync(new URL("../../../contracts/src/TouchstoneAttestationV2.sol", import.meta.url), "utf-8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

const types = (params: string): string[] =>
  params.split(",").map((p) => p.trim()).filter(Boolean).map((p) => p.split(/\s+/)[0]!);

const sourceErrors = [...code.matchAll(/\berror\s+(\w+)\(([^)]*)\);/g)].map((m) => `${m[1]}(${types(m[2]!).join(",")})`).sort();
const sourceEvents = [...code.matchAll(/\bevent\s+(\w+)\(([^)]*)\);/g)].map((m) => `${m[1]}(${types(m[2]!).join(",")})`).sort();

const abiSignature = (e: { name: string; inputs: readonly { type: string }[] }) => `${e.name}(${e.inputs.map((i) => i.type).join(",")})`;
const abiErrors = ABI.filter((x) => x.type === "error").map(abiSignature).sort();
const abiEvents = ABI.filter((x) => x.type === "event").map(abiSignature).sort();

describe("TOUCHSTONE_ATTESTATION_V2_ABI against the Solidity source", () => {
  it("lists every custom error the contract defines, with the same parameter types, so a revert is named", () => {
    expect(sourceErrors.length).toBeGreaterThan(5);
    expect(abiErrors).toEqual(sourceErrors);
  });

  it("lists every event the contract emits, with the same parameter types", () => {
    expect(abiEvents).toEqual(sourceEvents);
  });

  it("names only functions and public variables that exist in the source", () => {
    for (const fn of ABI.filter((x) => x.type === "function")) {
      const asFunction = new RegExp(`\\bfunction\\s+${fn.name}\\(`).test(code);
      const asPublicVariable = new RegExp(`\\bpublic\\b[^;=]*\\b${fn.name}\\s*;`).test(code);
      expect(asFunction || asPublicVariable, `${fn.name} is in the ABI but not in the contract`).toBe(true);
    }
  });

  it("takes postPrint's five arguments in the contract's order", () => {
    const post = ABI.find((x) => x.type === "function" && x.name === "postPrint")!;
    expect(post.inputs.map((i) => `${i.type} ${i.name}`)).toEqual([
      "bytes32 bodyHash", "string version", "string printDate", "string methodologyVersion", "bytes signature",
    ]);
    expect(code).toMatch(/function postPrint\(\s*bytes32 bodyHash,\s*string calldata version,\s*string calldata printDate,\s*string calldata methodologyVersion,\s*bytes calldata signature\s*\)/);
  });

  it("decodes a wrong-signer revert to its name and both addresses", () => {
    const data = encodeErrorResult({
      abi: ABI,
      errorName: "InvalidPublisherSignature",
      args: ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"],
    });
    const decoded = decodeErrorResult({ abi: ABI, data });
    expect(decoded.errorName).toBe("InvalidPublisherSignature");
    expect(decoded.args).toEqual(["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"]);
  });

  it("agrees with attestation.ts on AlreadyPosted()'s selector, so an idempotent re-post is recognised on V2 too", () => {
    expect(keccak256(toBytes("AlreadyPosted()")).slice(0, 10)).toBe(ALREADY_POSTED_SELECTOR);
    expect(abiErrors).toContain("AlreadyPosted()");
  });

  it("has the event's first topic a real on-chain log carries (the rehearsal transaction 0x0732eb65…3deb on Base Sepolia)", () => {
    expect(PRINT_POSTED_V2_TOPIC).toBe("0x3d67f95ea61017591083df6c5ad026a27aaabd82d3b2170c439f6feb663a3e7e");
    const event = ABI.find((x) => x.type === "event" && x.name === "PrintPosted")!;
    expect(keccak256(toBytes(`${event.name}(${event.inputs.map((i) => i.type).join(",")})`))).toBe(PRINT_POSTED_V2_TOPIC);
  });
});

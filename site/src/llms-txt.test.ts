import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** The static llms.txt is written by hand, so what it says about anchoring is pinned here to what the site actually does. */
const llms = readFileSync(fileURLToPath(new URL("../static/.well-known/llms.txt", import.meta.url)), "utf-8");
// Line breaks in the prose are not part of what it says.
const verifySection = llms.slice(llms.indexOf("## Verifying a print yourself")).replace(/\s+/g, " ");

describe("llms.txt: verifying a print yourself", () => {
  it("names every chain a print is anchored on, and which of them is the print's own anchor", () => {
    for (const chain of ["Base Sepolia", "Arc Testnet", "Base mainnet", "Arc mainnet"]) expect(verifySection).toContain(chain);
    expect(verifySection).toMatch(/Base Sepolia \(the print's `anchor`\)/);
    expect(verifySection).toContain("anchor.additional_anchors");
  });

  it("says the mainnets use the second contract, that its publisher can be replaced, and how its anchors are checked", () => {
    expect(verifySection).toContain("TouchstoneAttestationV2");
    expect(verifySection).toMatch(/admin can replace the publisher/);
    expect(verifySection).toContain("publisher()");
    expect(verifySection).toMatch(/JSON-RPC/);
  });

  it("still says a failed or skipped entry leaves the print valid, and points at verify.json", () => {
    expect(verifySection).toMatch(/`failed` or `skipped`/);
    expect(verifySection).toContain("verify.json");
  });
});

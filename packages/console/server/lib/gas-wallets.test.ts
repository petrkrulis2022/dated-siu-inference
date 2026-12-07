import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { WALLET_LABELS } from "@touchstone/mcp-server/dist/workers/wallet-labels.js";
import { KITE_MAINNET } from "@touchstone/mcp-server/dist/self-settled.js";
import { MAINNET_TARGETS } from "@touchstone/print/dist/anchor/mainnet.js";
import {
  ANCHOR_RELAYER_ADDRESS,
  GAS_WALLETS,
  PRINT_PUBLISHER_ADDRESS,
  readGasBalances,
  rpcUrlsFor,
  type BalanceReader,
} from "./gas-wallets.js";

// Read as plain JSON: the mainnet records hold only the V2 contract, which sdk's loadDeployment (built for
// the V1 testnet shape) refuses.
const record = (chain: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../../data/deployments/${chain}.json`, import.meta.url), "utf-8"),
  ) as {
    network: { rpcUrl?: string };
    contracts: { TouchstoneAttestationV2?: { constructorArgs?: { publisher_?: string } } };
  };
const wallet = (chain: string) => GAS_WALLETS.find((w) => w.chain === chain)!;
const labelNote = (address: string) =>
  WALLET_LABELS.find((w) => w.address.toLowerCase() === address.toLowerCase())?.note ?? "";

// The console's Worker cannot import the server or print packages, and this table is read at build time,
// so it carries copies. These pin each copy to its source, so a rotated key, a moved endpoint or a new
// minimum cannot leave the Health tab reading the wrong wallet or warning at the wrong level.
describe("the console's gas-wallet table", () => {
  it("names the wallets the wallet list knows as the print publisher and the anchor relayer", () => {
    expect(labelNote(PRINT_PUBLISHER_ADDRESS)).toBe("print publisher");
    expect(labelNote(ANCHOR_RELAYER_ADDRESS)).toMatch(/^anchor relayer/);
  });

  it("uses, on each mainnet, the publisher the deployed contract was built with", () => {
    for (const chain of ["base-mainnet", "arc-mainnet"]) {
      expect(record(chain).contracts.TouchstoneAttestationV2?.constructorArgs?.publisher_).toBe(
        PRINT_PUBLISHER_ADDRESS,
      );
    }
  });

  it("has one row per chain: two testnets paid by the publisher, three mainnets paid by the relayer", () => {
    expect(GAS_WALLETS.map((w) => [w.chain, w.role])).toEqual([
      ["base-sepolia", "print publisher"],
      ["arc-testnet", "print publisher"],
      ["base-mainnet", "anchor relayer"],
      ["arc-mainnet", "anchor relayer"],
      ["kite-mainnet", "anchor relayer"],
    ]);
  });

  it("uses the deployment records' public endpoints, and Kite's own for Kite mainnet", () => {
    for (const chain of ["arc-testnet", "base-mainnet", "arc-mainnet"]) {
      expect(wallet(chain).publicRpcUrl).toBe(record(chain).network.rpcUrl);
    }
    expect(wallet("kite-mainnet").publicRpcUrl).toBe(KITE_MAINNET.rpcUrl);
  });

  it("warns at the mainnet anchoring code's own minimums, and tries the same RPC secrets first", () => {
    for (const target of MAINNET_TARGETS) {
      const w = wallet(target.chainName);
      expect(w.minBalanceWei).toBe(target.minRelayerBalanceWei);
      expect(w.rpcEnvVars).toEqual(target.rpcEnvVars);
      expect(w.publicRpcUrl).toBe(target.publicRpcUrl);
    }
  });
});

describe("rpcUrlsFor", () => {
  it("tries set secrets first, in order, then the public endpoint; blank secrets are skipped", () => {
    expect(
      rpcUrlsFor(wallet("base-mainnet"), {
        BASE_MAINNET_RPC_URL: " https://a ",
        BASE_MAINNET_RPC_URL_2: "",
      }),
    ).toEqual(["https://a", "https://mainnet.base.org"]);
    expect(rpcUrlsFor(wallet("kite-mainnet"), {})).toEqual(["https://rpc.gokite.ai/"]);
  });
});

describe("readGasBalances", () => {
  const balances: Record<string, bigint | undefined> = {
    "https://sepolia.base.org": 33_354_000_000_000_000n,
    "https://rpc.testnet.arc.io": 3_000_000_000_000_000n,
    "https://mainnet.base.org": 487_000_000_000_000n,
    "https://rpc.mainnet.arc.io": undefined,
    "https://rpc.gokite.ai/": 0n,
  };
  const reader: BalanceReader = async (urls) => balances[urls.at(-1)!];

  it("reports each chain in its own currency, flags only balances below a minimum, and never fails on one unreadable chain", async () => {
    const rows = await readGasBalances({}, reader);
    expect(rows.map((r) => [r.chain, r.balance, r.symbol, r.low])).toEqual([
      ["base-sepolia", "0.033354", "ETH", false],
      ["arc-testnet", "0.003", "USDC", true],
      ["base-mainnet", "0.000487", "ETH", false],
      ["arc-mainnet", null, "USDC", false],
      ["kite-mainnet", "0", "KITE", false],
    ]);
    expect(rows.map((r) => r.minBalance)).toEqual(["0.01", "0.004", "0.0001", "0.01", null]);
  });

  it("treats a reader that throws as unreadable", async () => {
    const rows = await readGasBalances({}, async () => {
      throw new Error("boom");
    });
    expect(rows.every((r) => r.balance === null && !r.low)).toBe(true);
  });
});

import { createPublicClient, formatUnits, http, type Address } from "viem";

/**
 * The wallets that pay gas to anchor each print, one row per chain, for the Health tab.
 *
 * On the testnets the print-signing key posts each anchor itself (V1 contract), so it pays. On the
 * mainnets the print-signing key only signs and the anchor relayer sends the transaction (V2
 * contract), so the relayer pays and the signing key holds nothing by design. Kite mainnet has no
 * contract yet; its row is there so a top-up is visible before anchoring starts there.
 *
 * Every gas currency here has 18 decimals at the protocol level, Arc's USDC included.
 *
 * The addresses, public endpoints and mainnet minimums are copies, pinned by gas-wallets.test.ts to
 * their sources: the wallet list (packages/mcp-server/src/workers/wallet-labels.ts), the deployment
 * records (data/deployments/<chain>.json), Kite's mainnet facts (packages/mcp-server/src/self-settled.ts)
 * and the mainnet anchoring targets (packages/print/src/anchor/mainnet.ts). The two testnet minimums
 * live as constants inside packages/print/src/cli/publish-unattended.ts, which a test cannot import
 * without running it, so those two are copied by hand.
 */

export const PRINT_PUBLISHER_ADDRESS = "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a";
export const ANCHOR_RELAYER_ADDRESS = "0xf1c6F71F7AB35a8BeDBe0e38c389e56C58DFaa04";

export type GasRole = "print publisher" | "anchor relayer";

export interface GasWallet {
  chain: string;
  chainLabel: string;
  mainnet: boolean;
  role: GasRole;
  address: string;
  symbol: "ETH" | "USDC" | "KITE";
  /** Below this the anchoring code skips or refuses a post. Null where nothing is anchored yet. */
  minBalanceWei: bigint | null;
  /** Secrets holding RPC URLs, tried first when set (they carry an access key and are never logged). */
  rpcEnvVars: readonly string[];
  /** Tried last, so the read needs no secret. */
  publicRpcUrl: string;
  note: string;
}

export const GAS_WALLETS: readonly GasWallet[] = [
  {
    chain: "base-sepolia",
    chainLabel: "Base Sepolia",
    mainnet: false,
    role: "print publisher",
    address: PRINT_PUBLISHER_ADDRESS,
    symbol: "ETH",
    minBalanceWei: 10_000_000_000_000_000n, // 0.01 ETH: MIN_PUBLISHER_ETH in publish-unattended.ts
    rpcEnvVars: ["BASE_SEPOLIA_RPC_URL"],
    publicRpcUrl: "https://sepolia.base.org",
    note: "Posts each anchor itself. Below the minimum the daily print does not run.",
  },
  {
    chain: "arc-testnet",
    chainLabel: "Arc Testnet",
    mainnet: false,
    role: "print publisher",
    address: PRINT_PUBLISHER_ADDRESS,
    symbol: "USDC",
    minBalanceWei: 4_000_000_000_000_000n, // 0.004 USDC: MIN_ARC_BALANCE_WEI in publish-unattended.ts
    rpcEnvVars: ["ARC_TESTNET_RPC_URL", "ARC_TESTNET_RPC_URL_2"],
    publicRpcUrl: "https://rpc.testnet.arc.io",
    note: "Posts each anchor itself. Below the minimum the Arc Testnet anchor is skipped.",
  },
  {
    chain: "base-mainnet",
    chainLabel: "Base mainnet",
    mainnet: true,
    role: "anchor relayer",
    address: ANCHOR_RELAYER_ADDRESS,
    symbol: "ETH",
    minBalanceWei: 100_000_000_000_000n, // 0.0001 ETH
    rpcEnvVars: ["BASE_MAINNET_RPC_URL", "BASE_MAINNET_RPC_URL_2"],
    publicRpcUrl: "https://mainnet.base.org",
    note: "Sends the anchor the print publisher signs. Below the minimum the anchor is skipped.",
  },
  {
    chain: "arc-mainnet",
    chainLabel: "Arc mainnet",
    mainnet: true,
    role: "anchor relayer",
    address: ANCHOR_RELAYER_ADDRESS,
    symbol: "USDC",
    minBalanceWei: 10_000_000_000_000_000n, // 0.01 USDC
    rpcEnvVars: ["ARC_MAINNET_RPC_URL", "ARC_MAINNET_RPC_URL_2"],
    publicRpcUrl: "https://rpc.mainnet.arc.io",
    note: "Sends the anchor the print publisher signs. Below the minimum the anchor is skipped.",
  },
  {
    chain: "kite-mainnet",
    chainLabel: "Kite mainnet",
    mainnet: true,
    role: "anchor relayer",
    address: ANCHOR_RELAYER_ADDRESS,
    symbol: "KITE",
    minBalanceWei: null,
    rpcEnvVars: [],
    publicRpcUrl: "https://rpc.gokite.ai/",
    note: "No contract on Kite mainnet yet, so nothing is anchored there and no minimum applies.",
  },
];

export interface GasBalance {
  chain: string;
  chainLabel: string;
  mainnet: boolean;
  role: GasRole;
  address: string;
  symbol: GasWallet["symbol"];
  /** Decimal string in the chain's gas currency; null when no endpoint answered. */
  balance: string | null;
  minBalance: string | null;
  low: boolean;
  note: string;
}

export type BalanceReader = (
  rpcUrls: readonly string[],
  address: Address,
) => Promise<bigint | undefined>;

/** Tries each endpoint in turn; undefined when none answers. */
export const readBalanceOverRpc: BalanceReader = async (rpcUrls, address) => {
  for (const url of rpcUrls) {
    try {
      return await createPublicClient({
        transport: http(url, { timeout: 10_000, retryCount: 1 }),
      }).getBalance({
        address,
      });
    } catch {
      // This endpoint did not answer; try the next.
    }
  }
  return undefined;
};

export function rpcUrlsFor(wallet: GasWallet, env: Record<string, string | undefined>): string[] {
  const fromSecrets = wallet.rpcEnvVars
    .map((name) => env[name]?.trim())
    .filter((u): u is string => Boolean(u));
  return [...fromSecrets, wallet.publicRpcUrl];
}

const DECIMALS = 18;

/** Reads every wallet's balance in parallel. A chain that cannot be read gets balance null; it never fails the rest. */
export async function readGasBalances(
  env: Record<string, string | undefined>,
  readBalance: BalanceReader = readBalanceOverRpc,
  wallets: readonly GasWallet[] = GAS_WALLETS,
): Promise<GasBalance[]> {
  return Promise.all(
    wallets.map(async (w) => {
      let wei: bigint | undefined;
      try {
        wei = await readBalance(rpcUrlsFor(w, env), w.address as Address);
      } catch {
        wei = undefined;
      }
      return {
        chain: w.chain,
        chainLabel: w.chainLabel,
        mainnet: w.mainnet,
        role: w.role,
        address: w.address,
        symbol: w.symbol,
        balance: wei === undefined ? null : formatUnits(wei, DECIMALS),
        minBalance: w.minBalanceWei === null ? null : formatUnits(w.minBalanceWei, DECIMALS),
        low: wei !== undefined && w.minBalanceWei !== null && wei < w.minBalanceWei,
        note: w.note,
      };
    }),
  );
}

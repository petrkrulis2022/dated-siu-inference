import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  parseAbiParameters,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  AnchorSkipped,
  anchorIdempotently,
  type AnchorResult,
  type AttestationChain,
  type AttestationClient,
  type PrintContext,
  type ReadRetryOptions,
} from "./attestation.js";

/**
 * The TouchstoneAttestationV2 client (packages/contracts/src/TouchstoneAttestationV2.sol).
 *
 * V1 had the publisher post directly: the key that signs a print is the key that pays for the
 * transaction. V2 splits those. The publisher key only SIGNS an EIP-712 attestation of the print;
 * a separate, funded relayer key submits it and pays gas. The relayer holds gas money and nothing
 * else: it cannot change what is anchored, because every stored or emitted field is inside the
 * signed struct.
 *
 * Three states of the world are deliberately kept apart, because the print pipeline treats them
 * differently:
 *   - a state of the chain the pipeline cannot fix from where it runs (the contract's publisher is
 *     no longer one of our keys, the relayer is out of gas, the configured contract has a different
 *     domain): `AnchorSkipped`. Nothing is signed or sent, and the daily job records "skipped" with
 *     the reason rather than a failed anchor.
 *   - a bug in the caller (no print date or methodology version to sign): a plain Error.
 *   - a send that was attempted and failed: whatever the chain port throws, handled by
 *     `anchorIdempotently`, which re-reads `postedAt` to decide whether the hash landed anyway.
 *
 * The code never touches a key value outside signing and never prints one: messages carry addresses
 * only.
 */

export const V2_DOMAIN_NAME = "TouchstoneAttestationV2";
export const V2_DOMAIN_VERSION = "1";

export const TOUCHSTONE_ATTESTATION_V2_ABI = [
  {
    type: "function",
    name: "postPrint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "bodyHash", type: "bytes32" },
      { name: "version", type: "string" },
      { name: "printDate", type: "string" },
      { name: "methodologyVersion", type: "string" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "postedAt",
    stateMutability: "view",
    inputs: [{ name: "bodyHash", type: "bytes32" }],
    outputs: [{ name: "", type: "uint64" }],
  },
  { type: "function", name: "isPosted", stateMutability: "view", inputs: [{ name: "bodyHash", type: "bytes32" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "publisher", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "admin", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "printAttestationDomainSeparator", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "bytes32" }] },
  {
    type: "event",
    name: "PrintPosted",
    inputs: [
      { name: "bodyHash", type: "bytes32", indexed: true },
      { name: "version", type: "string", indexed: false },
      { name: "printDate", type: "string", indexed: false },
      { name: "methodologyVersion", type: "string", indexed: false },
      { name: "timestamp", type: "uint64", indexed: false },
    ],
  },
  {
    type: "event",
    name: "PublisherRotated",
    inputs: [
      { name: "oldPublisher", type: "address", indexed: true },
      { name: "newPublisher", type: "address", indexed: true },
    ],
  },
  // The contract's custom errors, so a revert is reported by name (v2-abi.test.ts pins these to the Solidity source).
  { type: "error", name: "PublisherZero", inputs: [] },
  { type: "error", name: "AdminZero", inputs: [] },
  { type: "error", name: "NotAdmin", inputs: [] },
  { type: "error", name: "BodyHashZero", inputs: [] },
  { type: "error", name: "VersionEmpty", inputs: [] },
  { type: "error", name: "PrintDateEmpty", inputs: [] },
  { type: "error", name: "MethodologyVersionEmpty", inputs: [] },
  { type: "error", name: "AlreadyPosted", inputs: [] },
  {
    type: "error",
    name: "InvalidPublisherSignature",
    inputs: [
      { name: "recovered", type: "address" },
      { name: "expected", type: "address" },
    ],
  },
] as const;

/** The first topic of PrintPosted(bytes32 indexed bodyHash, string version, string printDate, string methodologyVersion, uint64 timestamp), as a log carries it. */
export const PRINT_POSTED_V2_TOPIC: Hex = keccak256(toBytes("PrintPosted(bytes32,string,string,string,uint64)"));

export interface PrintAttestationInput {
  chainId: number;
  contract: Address;
  bodyHash: Hex;
  version: string;
  printDate: string;
  methodologyVersion: string;
}

/**
 * The EIP-712 typed data the contract verifies. The struct, its field order and the domain are the
 * contract's own (PRINT_ATTESTATION_TYPEHASH and the constructor's domain separator); v2.test.ts
 * re-derives the digest by hand from the Solidity and requires this to hash to it.
 */
export function printAttestationTypedData(input: PrintAttestationInput) {
  return {
    domain: { name: V2_DOMAIN_NAME, version: V2_DOMAIN_VERSION, chainId: input.chainId, verifyingContract: input.contract },
    types: {
      PrintAttestation: [
        { name: "bodyHash", type: "bytes32" },
        { name: "version", type: "string" },
        { name: "printDate", type: "string" },
        { name: "methodologyVersion", type: "string" },
      ],
    },
    primaryType: "PrintAttestation" as const,
    message: {
      bodyHash: input.bodyHash,
      version: input.version,
      printDate: input.printDate,
      methodologyVersion: input.methodologyVersion,
    },
  };
}

const EIP712_DOMAIN_TYPEHASH = keccak256(toBytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));

/** The domain separator the contract builds in its constructor for this chain and address. */
export function expectedDomainSeparator(chainId: number, contract: Address): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("bytes32, bytes32, bytes32, uint256, address"), [
      EIP712_DOMAIN_TYPEHASH,
      keccak256(toBytes(V2_DOMAIN_NAME)),
      keccak256(toBytes(V2_DOMAIN_VERSION)),
      BigInt(chainId),
      contract,
    ]),
  );
}

/** What the V2 chain logic needs from a chain, separated from viem so it can be tested without a network. */
export interface V2Port {
  readPostedAt(bodyHash: Hex): Promise<bigint>;
  readPublisher(): Promise<Address>;
  readDomainSeparator(): Promise<Hex>;
  readRelayerBalance(): Promise<bigint>;
  /** Submits the signed post from the relayer and resolves with the hash of a mined, successful transaction. */
  sendPostPrint(args: {
    bodyHash: Hex;
    version: string;
    printDate: string;
    methodologyVersion: string;
    signature: Hex;
  }): Promise<Hex>;
}

export interface V2ChainConfig {
  /** Recorded verbatim into the print's `anchor.chain` / `additional_anchors`, e.g. "base-mainnet". */
  chainName: string;
  chainId: number;
  contractAddress: Address;
  /** Candidate publisher keys. The one whose address is the contract's current `publisher` signs; a rotation needs no code change. */
  publisherKeys: readonly Hex[];
  /** The relayer's address (its key lives in the port). Must not be a publisher key's address. */
  relayerAddress: Address;
  /** Below this the relayer cannot be trusted to pay for the post; the anchor is skipped with a top-up message. */
  minRelayerBalanceWei: bigint;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export function createV2Chain(config: V2ChainConfig, port: V2Port): AttestationChain {
  if (config.publisherKeys.length === 0) {
    throw new Error(`V2 anchoring for ${config.chainName} needs at least one publisher key.`);
  }
  const candidates = config.publisherKeys.map((key) => privateKeyToAccount(key));
  if (candidates.some((c) => same(c.address, config.relayerAddress))) {
    throw new Error(
      `V2 anchoring for ${config.chainName}: the publisher and the relayer must be different keys, so a leaked relayer cannot sign prints.`,
    );
  }
  const contract = getAddress(config.contractAddress);

  return {
    readPostedAt: (bodyHash) => port.readPostedAt(bodyHash as Hex),

    async sendPostPrint(bodyHash: string, version: string, context?: PrintContext): Promise<string> {
      if (!context?.printDate || !context.methodologyVersion) {
        // Not a state of the chain: the caller did not pass what the contract signs over.
        throw new Error("V2 anchoring needs the print's date and methodology version to sign; the caller did not pass them.");
      }

      const separator = await port.readDomainSeparator();
      if (!same(separator, expectedDomainSeparator(config.chainId, contract))) {
        throw new AnchorSkipped(
          `${config.chainName}: the contract at ${contract} has a different EIP-712 domain than chain ${config.chainId} and that address give; ` +
            `the configured address or chain id is wrong.`,
        );
      }

      const publisher = await port.readPublisher();
      const signer = candidates.find((c) => same(c.address, publisher));
      if (!signer) {
        throw new AnchorSkipped(
          `${config.chainName}: none of the ${candidates.length} configured publisher key(s) is the contract's current publisher ${publisher}; ` +
            `the publisher may have been rotated, or the matching key is not set.`,
        );
      }

      const balance = await port.readRelayerBalance();
      if (balance < config.minRelayerBalanceWei) {
        throw new AnchorSkipped(
          `${config.chainName}: the relayer ${config.relayerAddress} holds ${balance} wei, below the ${config.minRelayerBalanceWei} wei needed to post; top it up.`,
        );
      }

      const signature = await signer.signTypedData(
        printAttestationTypedData({
          chainId: config.chainId,
          contract,
          bodyHash: bodyHash as Hex,
          version,
          printDate: context.printDate,
          methodologyVersion: context.methodologyVersion,
        }),
      );
      return port.sendPostPrint({
        bodyHash: bodyHash as Hex,
        version,
        printDate: context.printDate,
        methodologyVersion: context.methodologyVersion,
        signature,
      });
    },
  };
}

export interface OnChainV2Options {
  rpcUrl: string;
  contractAddress: Address;
  chainId: number;
  chainName: string;
  publisherKeys: readonly Hex[];
  /** The relayer key: pays gas and submits, signs nothing of consequence. */
  relayerKey: Hex;
  minRelayerBalanceWei: bigint;
  /** The chain's gas currency, which viem only uses for display. Defaults to ETH; Arc's is USDC with 18 decimals. */
  nativeCurrency?: { name: string; symbol: string; decimals: number };
  retry?: ReadRetryOptions;
}

/** The real chain port: viem over one RPC endpoint, with the relayer as the sender. */
export function createViemV2Port(options: Pick<OnChainV2Options, "rpcUrl" | "contractAddress" | "chainId" | "chainName" | "relayerKey" | "nativeCurrency">): V2Port {
  const relayer = privateKeyToAccount(options.relayerKey);
  const transport = http(options.rpcUrl);
  const publicClient = createPublicClient({ transport });
  const walletClient = createWalletClient({ account: relayer, transport });
  const address = options.contractAddress;
  const abi = TOUCHSTONE_ATTESTATION_V2_ABI;
  return {
    async readPostedAt(bodyHash) {
      return BigInt(await publicClient.readContract({ address, abi, functionName: "postedAt", args: [bodyHash] }));
    },
    readPublisher: () => publicClient.readContract({ address, abi, functionName: "publisher" }),
    readDomainSeparator: () => publicClient.readContract({ address, abi, functionName: "printAttestationDomainSeparator" }),
    readRelayerBalance: () => publicClient.getBalance({ address: relayer.address }),
    async sendPostPrint(args) {
      const txHash = await walletClient.writeContract({
        address,
        abi,
        functionName: "postPrint",
        args: [args.bodyHash, args.version, args.printDate, args.methodologyVersion, args.signature],
        account: relayer,
        chain: {
          id: options.chainId,
          name: options.chainName,
          nativeCurrency: options.nativeCurrency ?? { name: "Ether", symbol: "ETH", decimals: 18 },
          rpcUrls: { default: { http: [options.rpcUrl] } },
        },
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      // A receipt means "mined", not "succeeded": see OnChainAttestationClient for the same guard.
      if (receipt.status !== "success") {
        throw new Error(
          `postPrint transaction ${txHash} reverted on-chain (receipt status "${receipt.status}"). The caller re-reads postedAt to decide whether the hash is nonetheless anchored.`,
        );
      }
      return txHash;
    },
  };
}

/** An AttestationClient for one V2 contract. */
export class OnChainV2AttestationClient implements AttestationClient {
  private readonly chain: AttestationChain;
  constructor(
    private readonly options: OnChainV2Options,
    port: V2Port = createViemV2Port(options),
  ) {
    this.chain = createV2Chain(
      {
        chainName: options.chainName,
        chainId: options.chainId,
        contractAddress: options.contractAddress,
        publisherKeys: options.publisherKeys,
        relayerAddress: privateKeyToAccount(options.relayerKey).address,
        minRelayerBalanceWei: options.minRelayerBalanceWei,
      },
      port,
    );
  }

  readPostedAt(bodyHash: string): Promise<bigint> {
    return this.chain.readPostedAt(bodyHash);
  }

  postPrint(bodyHash: string, version: string, context?: PrintContext): Promise<AnchorResult> {
    return anchorIdempotently(this.chain, this.options.chainName, bodyHash, version, this.options.retry ?? {}, context);
  }
}

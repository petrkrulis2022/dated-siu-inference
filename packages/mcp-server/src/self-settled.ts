import { createWalletClient, http, parseUnits, publicActions, defineChain, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/facilitator";
import type { NextFunction, Request, Response } from "express";
import type { ToolMiddleware } from "./paywall.js";
import { STANDARD_ROUTE } from "@touchstone/print";

/**
 * x402 "exact" payments settled outside Circle's Gateway: Kite (this server settles them itself,
 * mainnet-switch brief §2A/§7), and since 2026-12-02 the standard route on Base, plain USDC for
 * wallets with no Gateway deposit, settled by Coinbase's facilitator or this server's gas key behind
 * the same `SelfSettler` interface (../cdp-facilitator.ts, ./payment-guards.ts). For Kite: x402 is chain-agnostic; a third-party
 * facilitator is a convenience, not a requirement of the protocol, so for these networks the
 * server plays the facilitator role directly: it checks the buyer's EIP-3009
 * `transferWithAuthorization` signature against terms the SERVER built (never the client's), then
 * submits it on-chain from a gas-paying settler key. The funds move buyer → payTo in that one
 * transaction — the settler key pays gas and never holds, receives or can redirect revenue, and the
 * server never holds the receiving key (brief §3).
 *
 * Verification and settlement are @x402/evm's own reference `ExactEvmScheme` facilitator (the same
 * code any x402 facilitator runs), not a reimplementation: this module only supplies the network
 * config, the server-built requirements and the HTTP wiring. Circle's Gateway networks (Base, Arc)
 * are untouched — `withSelfSettledNetworks` passes every non-self-settled request straight through
 * to Circle's middleware, and only APPENDS this module's options to the 402 Circle builds, so one
 * 402 offers every network.
 */

/** One self-settled EVM network: chain, the stablecoin it accepts, and that token's EIP-712 domain. */
export interface SelfSettledNetwork {
  /** CAIP-2, e.g. "eip155:2368". */
  network: `eip155:${number}`;
  chainId: number;
  name: string;
  rpcUrl: string;
  /** The EIP-3009 stablecoin this network is paid in. */
  asset: `0x${string}`;
  decimals: number;
  /** The token's EIP-712 domain — what a buyer signs against. NOT always the token's `name()`. */
  eip712: { name: string; version: string };
  /**
   * The least this network asks for any call, in dollars ("0.005"). A payment here is its own
   * on-chain transaction, paid for in gas by this server, so a price below the gas it costs would
   * lose money on every call; a tool priced above this floor keeps its own price. Circle's batched
   * networks have no such floor — Gateway settles many payments in one transaction.
   */
  minimumPriceUsd: string;
  /**
   * More RPCs to read a settlement back from, asked alongside the main one (2026-12-07: one public RPC
   * was not enough once). Public endpoints with no key.
   */
  fallbackRpcUrls?: readonly string[];
  /** The chain's gas token, for the self-settling wallet client. Absent means KITE (Kite's networks). */
  nativeCurrency?: { name: string; symbol: string; decimals: number };
  /**
   * List this network's offer BEFORE Circle's in the 402. The standard route needs it: a plain x402
   * wallet takes the first offer on a network it can pay on, and Base carries both Circle's batched
   * offer and the standard one (AgentCash did exactly that, 2026-12-02). Circle's own client looks
   * for its offer by name, so it is unaffected (@circle-fin/x402-batching client, `batchingOption`).
   */
  listFirst?: boolean;
}

/**
 * The Kite floor, decided 2026-10-25 from measurement (the owner delegated the pricing). A payment
 * took about 71,000 gas on Kite Testnet (59,466 for one anchoring post, for scale). On Kite mainnet
 * the base fee is a flat 25 gwei over the last 100 blocks (blocks 0.3% full) and the 150 gwei
 * priority fee a default wallet adds takes the price to 175 gwei: about 0.0125 KITE a payment at that
 * worst case. KITE has traded roughly $0.09 to $0.15 (sources disagree), so a payment costs about
 * $0.0011 to $0.0019 in gas. $0.005 covers the dearest case about 2.7 times over, and Kite's own
 * gasless relayer refuses transfers under $0.01, which says what Kite itself considers viable. A
 * lower priority fee would cut the gas several-fold; that is to be tested on mainnet before anyone
 * relies on it. Revisit with the settlement log once real payments exist.
 */
const KITE_MINIMUM_PRICE_USD = "0.005";

/**
 * Kite AI Testnet. Token, decimals and EIP-712 domain from Kite's own gasless integration guide
 * (https://docs.gokite.ai/kite-chain/9-gasless-integration) and its live supported-tokens list
 * (https://gasless.gokite.ai/supported_tokens), cross-checked on-chain 2026-10-24: chain id 2368,
 * `DOMAIN_SEPARATOR()` recomputes from ("PYUSD", "1", 2368, asset), and the contract carries
 * `transferWithAuthorization(…,v,r,s)` and `authorizationState`. 18 decimals — unlike mainnet.
 */
export const KITE_TESTNET: SelfSettledNetwork = {
  network: "eip155:2368",
  chainId: 2368,
  name: "KiteAI Testnet",
  rpcUrl: "https://rpc-testnet.gokite.ai/",
  asset: "0x8E04D099b1a8Dd20E6caD4b2Ab2B405B98242ec9",
  decimals: 18,
  eip712: { name: "PYUSD", version: "1" },
  minimumPriceUsd: KITE_MINIMUM_PRICE_USD,
};

/**
 * Kite AI Mainnet. USDC.e ("Bridged USDC (Kite AI)", bridged via Lucid — not Circle-native, which is
 * why Circle's Gateway can never cover Kite) from Kite's mainnet contract list
 * (https://docs.gokite.ai/kite-chain/3-developing/smart-contracts-list) and gasless guide, cross-checked
 * on-chain 2026-10-24: chain id 2366, a FiatToken-v2.2-class implementation with the canonical EIP-3009
 * typehash, and a `DOMAIN_SEPARATOR()` that recomputes from ("Bridged USDC (Kite AI)", "2") — neither
 * "USDC" nor "USD Coin", which most x402 tooling assumes.
 */
export const KITE_MAINNET: SelfSettledNetwork = {
  network: "eip155:2366",
  chainId: 2366,
  name: "KiteAI Mainnet",
  rpcUrl: "https://rpc.gokite.ai/",
  asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
  decimals: 6,
  eip712: { name: "Bridged USDC (Kite AI)", version: "2" },
  minimumPriceUsd: KITE_MINIMUM_PRICE_USD,
};

/**
 * The standard x402 route on Base mainnet (owner's decision, 2026-12-02): plain USDC, paid with an
 * EIP-3009 authorization any x402 wallet can sign, for buyers with no Circle Gateway deposit. Until
 * then the 402 offered only Circle's batched route, which standard wallets cannot pay: AgentCash's
 * real payment was refused with invalid_signature on 2026-12-02, nothing spent. USDC address from
 * Circle's published list; its EIP-712 domain ("USD Coin", "2") read from the contract on chain the
 * same day. $0.002 minimum (owner's decision, 2026-12-02, lowered from $0.003 before launch): each
 * payment is its own transaction, unlike Circle's batched route, which keeps the tool's own $0.001.
 * Coinbase pays the gas; its worst-case fee ($0.001 after 1,000 settlements a month) is then exactly
 * half, which the cost guard (./workers/route-guard.ts, `affordable`, <=) still allows.
 */
export const BASE_MAINNET_USDC: SelfSettledNetwork = {
  network: "eip155:8453",
  chainId: 8453,
  name: "Base, plain USDC (standard x402, no Gateway deposit)",
  rpcUrl: "https://mainnet.base.org",
  fallbackRpcUrls: ["https://base-rpc.publicnode.com"],
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  decimals: 6,
  eip712: { name: "USD Coin", version: "2" },
  minimumPriceUsd: STANDARD_ROUTE.minimumUsd,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  listFirst: true,
};

/** The same route on Base Sepolia, for the testnet profile. Domain ("USDC", "2") read on chain 2026-12-02. */
export const BASE_SEPOLIA_USDC: SelfSettledNetwork = {
  network: "eip155:84532",
  chainId: 84532,
  name: "Base Sepolia, plain USDC (standard x402, no Gateway deposit)",
  rpcUrl: "https://sepolia.base.org",
  fallbackRpcUrls: ["https://base-sepolia-rpc.publicnode.com"],
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  decimals: 6,
  eip712: { name: "USDC", version: "2" },
  minimumPriceUsd: STANDARD_ROUTE.minimumUsd,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  listFirst: true,
};

/** The `extra.name` Circle's batched offers carry: a payment naming it belongs to Circle's middleware. */
export const GATEWAY_BATCHED_NAME = "GatewayWalletBatched";

/** How long a buyer's signed authorization may sit before it expires — the standard x402 window. */
const MAX_TIMEOUT_SECONDS = 300;

/** The x402 v2 requirements this server demands for `price` on `net` — the only terms it settles. */
export interface ExactRequirements {
  scheme: "exact";
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
}

/** A dollar string ("$0.001", "0.005") in this network's atomic token units — viem's string-based `parseUnits`, no floats. */
function atomicUnits(net: SelfSettledNetwork, dollars: string): bigint {
  const decimal = dollars.trim().replace(/^\$/, "");
  if (!/^\d+(\.\d+)?$/.test(decimal)) throw new Error(`Unparseable price "${dollars}"`);
  return parseUnits(decimal, net.decimals);
}

/**
 * `price` is a TOOL_PRICES string ("$0.001"); the amount demanded is the larger of that and the
 * network's own floor (`minimumPriceUsd`), as atomic token units — no floating point anywhere in
 * the amount (CLAUDE.md invariant 4).
 */
export function exactRequirementsFor(
  net: SelfSettledNetwork,
  price: string,
  payTo: string,
): ExactRequirements {
  const asked = atomicUnits(net, price);
  const floor = atomicUnits(net, net.minimumPriceUsd);
  return {
    scheme: "exact",
    network: net.network,
    asset: getAddress(net.asset),
    amount: (asked > floor ? asked : floor).toString(),
    payTo: getAddress(payTo),
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    extra: { name: net.eip712.name, version: net.eip712.version },
  };
}

type Facilitator = InstanceType<typeof ExactEvmScheme>;
export type PaymentPayload = Parameters<Facilitator["verify"]>[0];
type Requirements = Parameters<Facilitator["verify"]>[1];

export type SettleOutcome =
  | {
      ok: true;
      payer: string;
      transaction: string;
      network: string;
      /** Who submitted the transaction: a facilitator (Coinbase) or this server's own gas key. */
      settledBy?: "facilitator" | "self";
      /** Broadcast but not yet confirmed: the on-chain confirmation decides (./payment-guards.ts). */
      unconfirmed?: boolean;
      /** Gas the settlement transaction used and its effective price, from its receipt. */
      gasUsed?: string;
      effectiveGasPriceWei?: string;
    }
  | { ok: false; reason: string };

export type VerifyOutcome = { ok: true; payer: string } | { ok: false; reason: string };

/**
 * Verifies and settles one payment on one self-settled network. A settler may also offer the two
 * steps apart (`verify`, then `settle`): ./payment-guards.ts then claims the payment's nonce between
 * them, so a payload whose signature does not verify never writes a row or burns a nonce.
 */
export interface SelfSettler {
  verifyAndSettle(payload: PaymentPayload, requirements: ExactRequirements): Promise<SettleOutcome>;
  verify?(payload: PaymentPayload, requirements: ExactRequirements): Promise<VerifyOutcome>;
  settle?(payload: PaymentPayload, requirements: ExactRequirements): Promise<SettleOutcome>;
}

/**
 * The real settler: @x402/evm's reference facilitator over a viem wallet on `net`, paying gas from
 * `settlerPrivateKey`. That key is a Worker secret the owner generates and funds with a small gas
 * balance (brief §3/§8 "relayer funded by Markets") — never generated, stored or logged here.
 */
export function createSelfSettler(net: SelfSettledNetwork, settlerPrivateKey: string): SelfSettler {
  const key = (
    settlerPrivateKey.startsWith("0x") ? settlerPrivateKey : `0x${settlerPrivateKey}`
  ) as `0x${string}`;
  const account = privateKeyToAccount(key);
  const chain = defineChain({
    id: net.chainId,
    name: net.name,
    nativeCurrency: net.nativeCurrency ?? { name: "KITE", symbol: "KITE", decimals: 18 },
    rpcUrls: { default: { http: [net.rpcUrl] } },
  });
  const client = createWalletClient({ account, chain, transport: http(net.rpcUrl) }).extend(
    publicActions,
  );
  const signer = toFacilitatorEvmSigner({
    address: account.address,
    readContract: (args) => client.readContract(args as never),
    verifyTypedData: (args) => client.verifyTypedData(args as never),
    writeContract: (args) => client.writeContract(args as never),
    sendTransaction: (args) => client.sendTransaction(args as never),
    waitForTransactionReceipt: (args) => client.waitForTransactionReceipt(args as never),
    getCode: (args) => client.getCode(args as never),
  });
  const facilitator = new ExactEvmScheme(signer);

  const verify = async (
    payload: PaymentPayload,
    requirements: ExactRequirements,
  ): Promise<VerifyOutcome> => {
    const verified = await facilitator.verify(payload, requirements as unknown as Requirements);
    return verified.isValid
      ? { ok: true, payer: verified.payer ?? "" }
      : { ok: false, reason: verified.invalidReason ?? verified.invalidMessage ?? "invalid payment" };
  };
  const settle = async (
    payload: PaymentPayload,
    requirements: ExactRequirements,
  ): Promise<SettleOutcome> => {
    const settled = await facilitator.settle(payload, requirements as unknown as Requirements);
    if (!settled.success) {
      return {
        ok: false,
        reason: settled.errorReason ?? settled.errorMessage ?? "settlement failed",
      };
    }
    return {
      ok: true,
      payer: settled.payer ?? "",
      transaction: settled.transaction,
      network: settled.network,
      settledBy: "self",
    };
  };

  return {
    verify,
    settle,
    async verifyAndSettle(payload, requirements) {
      const verified = await verify(payload, requirements);
      if (!verified.ok) return verified;
      const settled = await settle(payload, requirements);
      return settled.ok && !settled.payer ? { ...settled, payer: verified.payer } : settled;
    },
  };
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");
const decode = (header: string): unknown =>
  JSON.parse(Buffer.from(header, "base64").toString("utf-8"));

/** The client-chosen terms must be exactly the server's — a buyer cannot sign its own price or payee. */
function sameTerms(accepted: unknown, ours: ExactRequirements): boolean {
  if (typeof accepted !== "object" || accepted === null) return false;
  const a = accepted as Record<string, unknown>;
  const lower = (v: unknown) => String(v ?? "").toLowerCase();
  return (
    a.scheme === ours.scheme &&
    a.network === ours.network &&
    lower(a.asset) === lower(ours.asset) &&
    String(a.amount) === ours.amount &&
    lower(a.payTo) === lower(ours.payTo)
  );
}

export interface SelfSettledOptions {
  networks: SelfSettledNetwork[];
  payTo: string;
  /** One settler per network, keyed by CAIP-2. */
  settlers: Record<string, SelfSettler>;
  /**
   * Whether to offer a network in this 402 (the standard route's cost guard, ./workers/route-guard.ts).
   * Absent means always. A payment already signed for a network is still settled: the guard decides
   * what is offered, never whether a buyer who paid is served.
   */
  offered?: (network: string) => Promise<boolean>;
  /** `resource.description` of a 402 built here when Circle's middleware cannot build one. */
  description?: string;
  /**
   * How long an unpaid call waits for Circle's middleware to build its 402, and for each `offered`
   * check, before going on without it. Default CIRCLE_OFFERS_TIMEOUT_MS; tests shorten it.
   */
  timeoutMs?: number;
}

/**
 * How long an unpaid call waits on Circle (and on each offer check) before answering without it.
 * Circle's list of supported networks normally comes back well inside this, and only once per
 * isolate; past it, a caller is better served by our own offers now than by Circle's later.
 */
export const CIRCLE_OFFERS_TIMEOUT_MS = 5_000;

/** The 503 body when no payment option at all can be offered from where the call was served. */
export const NO_PAYMENT_OPTION =
  "No payment option can be offered for this call right now: the payment services this server uses did not answer it. Nothing was charged; please try again later.";

/** Resolves to `fallback` if `promise` has not settled within `ms`. */
function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The reason in a middleware's error body, kept short for a log line. */
function reasonOf(body: unknown): string {
  const text = typeof body === "string" ? body : "";
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    return String(parsed.message ?? parsed.error ?? "").slice(0, 200);
  } catch {
    return text.slice(0, 200);
  }
}

/**
 * Wraps one paid tool's Circle middleware (`inner`) so the same 402 also offers every self-settled
 * network, and a payment made on one of them is verified and settled here instead of at Circle.
 * Works unchanged on both deployments: it touches only `req.headers`, `res.setHeader`,
 * `res.statusCode` and `res.end` — the plain http surface Express and ./workers/node-shim.ts share.
 *
 * An unpaid call no longer depends on Circle answering. Circle's middleware fetches Circle's list of
 * supported networks and answers 500 when it cannot (503 when the list has no usable network), and
 * our offers used to ride only on the 402 it builds, so they were lost with it. Since 2026-12-12 (an
 * outside agent saw "Circle Gateway getSupported failed (403): error code: 1009": Circle refuses
 * requests from data centres in some countries), such a failure, or no answer within `timeoutMs`,
 * is answered here with a 402 carrying our own offers, which need nothing from Circle; with none
 * left to offer, a 503 that says so. Every such answer is logged.
 */
export function withSelfSettledNetworks(
  price: string,
  inner: ToolMiddleware,
  opts: SelfSettledOptions,
): ToolMiddleware {
  const ours = opts.networks.map((net) => exactRequirementsFor(net, price, opts.payTo));

  const reject = (res: Response, reason: string, offer: ExactRequirements[]) => {
    res.statusCode = 402;
    res.setHeader("PAYMENT-REQUIRED", encode({ x402Version: 2, error: reason, accepts: offer }));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: reason }));
  };

  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers["payment-signature"];

    if (typeof header !== "string" || header === "") {
      // Unpaid: let Circle build its 402, then add our options to the very header it sets — the
      // standard route's before Circle's, Kite's after.
      const timeoutMs = opts.timeoutMs ?? CIRCLE_OFFERS_TIMEOUT_MS;
      const shown = await Promise.all(
        opts.networks.map(async (n) => {
          if (!opts.offered) return true;
          try {
            // A check that does not answer in time keeps the offer, as one that fails does.
            return await withDeadline(opts.offered(n.network), timeoutMs, true);
          } catch {
            return true;
          }
        }),
      );
      const first = ours.filter((_, i) => shown[i] && opts.networks[i]?.listFirst);
      const last = ours.filter((_, i) => shown[i] && !opts.networks[i]?.listFirst);
      // The functions as they were before this wrapper's hooks: an outer wrapper's (the SIU price,
      // ../siu-price-402.ts) still sees every header set through them.
      const setHeader = res.setHeader.bind(res);
      const end = res.end.bind(res) as (...args: unknown[]) => unknown;
      let challengeSet = false;
      let answered = false;

      const answerOurselves = (why: string): void => {
        if (answered) return;
        answered = true;
        const accepts = [...first, ...last];
        console.warn(
          `[paywall] Circle's offers unavailable (${why}); answered with ${accepts.length} offer(s) of our own`,
        );
        if (accepts.length === 0) {
          res.statusCode = 503;
          setHeader("Content-Type", "application/json");
          end(JSON.stringify({ error: NO_PAYMENT_OPTION }));
          return;
        }
        res.statusCode = 402;
        setHeader(
          "PAYMENT-REQUIRED",
          encode({
            x402Version: 2,
            resource: {
              url: req.url ?? "/",
              description: opts.description ?? "Paid resource",
              mimeType: "application/json",
            },
            accepts,
          }),
        );
        setHeader("Content-Type", "application/json");
        end(JSON.stringify({}));
      };

      res.setHeader = ((name: string, value: string | number | readonly string[]) => {
        if (answered) return res; // Circle answering after we already did
        if (name.toLowerCase() === "payment-required") {
          challengeSet = true;
          const required = decode(String(value)) as { accepts?: unknown[] };
          value = encode({ ...required, accepts: [...first, ...(required.accepts ?? []), ...last] });
        }
        return setHeader(name, value);
      }) as typeof res.setHeader;
      res.end = ((...args: unknown[]) => {
        if (answered) return res;
        // Circle's middleware: 500 when it could not fetch Circle's networks, 503 when none was usable.
        if (!challengeSet && res.statusCode >= 500) {
          answerOurselves(`Circle's middleware answered ${res.statusCode}: ${reasonOf(args[0])}`);
          return res;
        }
        answered = true;
        end(...args);
        return res;
      }) as typeof res.end;
      const nextOnce: NextFunction = (...args: unknown[]) => {
        answered = true;
        return (next as (...a: unknown[]) => void)(...args);
      };

      const timer = setTimeout(
        () => answerOurselves(`no answer from Circle within ${timeoutMs} ms`),
        timeoutMs,
      );
      try {
        return await inner(req, res, nextOnce);
      } finally {
        clearTimeout(timer);
      }
    }

    let payload: PaymentPayload;
    try {
      payload = decode(header) as PaymentPayload;
    } catch {
      return inner(req, res, next); // not ours to judge — Circle's middleware rejects malformed headers itself
    }
    const accepted = (payload as { accepted?: { network?: string; extra?: { name?: unknown } } })
      .accepted;
    // Ours only when the network is ours AND the buyer did not take Circle's batched offer: on Base
    // both routes share the network, so the network alone no longer says whose payment it is.
    const net =
      accepted?.extra?.name === GATEWAY_BATCHED_NAME
        ? undefined
        : opts.networks.find((n) => n.network === accepted?.network);
    if (!net) return inner(req, res, next); // Circle's: untouched

    const requirements = ours[opts.networks.indexOf(net)] as ExactRequirements;
    if (!sameTerms(accepted, requirements)) {
      return reject(res, "payment terms do not match this server's requirements", [requirements]);
    }
    const settler = opts.settlers[net.network];
    if (!settler) return reject(res, `no settler configured for ${net.network}`, [requirements]);

    let outcome: SettleOutcome;
    try {
      outcome = await settler.verifyAndSettle(payload, requirements);
    } catch (err) {
      outcome = {
        ok: false,
        reason: err instanceof Error ? err.message.slice(0, 200) : "settlement error",
      };
    }
    if (!outcome.ok) return reject(res, outcome.reason, [requirements]);

    (req as unknown as { payment?: unknown }).payment = {
      verified: true,
      payer: outcome.payer,
      amount: requirements.amount,
      network: outcome.network,
      transaction: outcome.transaction,
      route: outcome.settledBy === "facilitator" ? "facilitator" : "self-settled",
      ...(outcome.gasUsed ? { gasUsed: outcome.gasUsed } : {}),
      ...(outcome.effectiveGasPriceWei ? { effectiveGasPriceWei: outcome.effectiveGasPriceWei } : {}),
    };
    res.setHeader(
      "PAYMENT-RESPONSE",
      encode({
        success: true,
        payer: outcome.payer,
        transaction: outcome.transaction,
        network: outcome.network,
      }),
    );
    next();
  };
}

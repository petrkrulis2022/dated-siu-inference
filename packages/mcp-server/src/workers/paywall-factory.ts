import { createToolPaywall, type PaywallOptions } from "../paywall.js";
import { PROFILES, type NetworkProfile } from "../networks.js";
import { createSelfSettler, type SelfSettledNetwork, type SelfSettler } from "../self-settled.js";
import { cdpSupported, createCdpSettler } from "../cdp-facilitator.js";
import { d1NonceStore, guardedSettler } from "../payment-guards.js";
import { recordUndelivered } from "./undelivered.js";
import { refundNotice } from "./refunds.js";
import { MCP_PUBLIC_ORIGIN } from "./ask.js";
import { privateKeyToAccount } from "viem/accounts";
import { createRouteGuard, emailAlerts, kvRefusalLog, type StandardSettler } from "./route-guard.js";
import { commodityPrintOfRecord } from "../siu-price-402.js";
import { USDC_DECIMALS } from "@touchstone/sdk";
import { githubDataSource } from "./data-source.js";
import type { WorkerEnv } from "./worker-env.js";

/**
 * The three bindings the paywall reads, as plain strings. Not `Pick<WorkerEnv, ...>`: the generated
 * Env types each wrangler var as its string LITERAL, which would make a test (or any other caller)
 * unable to pass a different address — the trap ../env.ts documents.
 */
export interface PaywallBindings {
  TOUCHSTONE_SELLER_ADDRESS: string;
  KITE_SETTLER_PRIVATE_KEY?: string | undefined;
  CIRCLE_LIVE_API_KEY?: string | undefined;
  /** Who settles the standard route: "cdp" (Coinbase's facilitator), "self" (our gas key) or "off". Unset = off. */
  STANDARD_ROUTE_SETTLER?: string | undefined;
  CDP_API_KEY_ID?: string | undefined;
  CDP_API_KEY_SECRET?: string | undefined;
  /** "self" mode's gas key: pays gas only; no role in the attestation contract or the treasury, never holds USDC. */
  BASE_GAS_SETTLER_PRIVATE_KEY?: string | undefined;
}

/**
 * Which settler the standard route uses, if it can run at all: the configured one, and only when
 * its credentials are present. Anything else (unset, "off", a typo, a missing secret) turns the
 * route off, so a 402 never offers a route nobody can settle.
 */
export function standardSettlerKind(env: PaywallBindings): StandardSettler | undefined {
  const v = (env.STANDARD_ROUTE_SETTLER ?? "off").trim().toLowerCase();
  if (v === "cdp") return env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET ? "cdp" : undefined;
  if (v === "self") return env.BASE_GAS_SETTLER_PRIVATE_KEY ? "self" : undefined;
  return undefined;
}

/** Builds the standard route's settler for one network; undefined leaves that network out of the 402. */
export type MakeStandardSettler = (
  network: SelfSettledNetwork,
  kind: StandardSettler,
) => SelfSettler | undefined;

/**
 * The paywall options for one profile, from this Worker's bindings. Pure (no network, no I/O) so a
 * test can assert exactly what each profile offers.
 *
 * `onSkipped` is told when a profile's self-settled network is left out because no settler key is
 * configured: the 402 must never advertise a network this Worker cannot settle, since a buyer who
 * signs for it would be refused after the fact.
 */
export function paywallOptionsFor(
  profile: NetworkProfile,
  env: PaywallBindings,
  makeSettler: (network: SelfSettledNetwork, key: string) => SelfSettler = createSelfSettler,
  onSkipped: (network: string) => void = () => undefined,
  makeStandard?: MakeStandardSettler,
): PaywallOptions {
  const config = PROFILES[profile];
  const options: PaywallOptions = {
    sellerAddress: env.TOUCHSTONE_SELLER_ADDRESS,
    networks: config.circle.networks,
    facilitatorUrl: config.circle.facilitatorUrl,
    ...(env.CIRCLE_LIVE_API_KEY
      ? { headers: { Authorization: `Bearer ${env.CIRCLE_LIVE_API_KEY}` } }
      : {}),
  };

  const networks: SelfSettledNetwork[] = [];
  const settlers: Record<string, SelfSettler> = {};
  if (config.selfSettled.length > 0) {
    const key = env.KITE_SETTLER_PRIVATE_KEY;
    if (!key) {
      for (const n of config.selfSettled) onSkipped(n.network);
    } else {
      for (const n of config.selfSettled) {
        networks.push(n);
        settlers[n.network] = makeSettler(n, key);
      }
    }
  }
  const kind = standardSettlerKind(env);
  for (const n of config.standardRoute) {
    const settler = kind && makeStandard ? makeStandard(n, kind) : undefined;
    if (!settler) {
      onSkipped(n.network);
      continue;
    }
    networks.push(n);
    settlers[n.network] = settler;
  }
  if (networks.length > 0) options.selfSettled = { networks, settlers };
  return options;
}

type Paywall = ReturnType<typeof createToolPaywall>;

/**
 * The token decimals of every network a profile's 402 offers: USDC's 6 on Circle's networks, each
 * self-settled network's own token otherwise (Kite Testnet's PYUSD has 18). Used to state each
 * offer's amount in mSIU; a network not listed here is simply left unpriced.
 */
export function siuDecimalsFor(profile: NetworkProfile): (network: string) => number | undefined {
  const config = PROFILES[profile];
  const decimals = new Map<string, number>(config.circle.networks.map((n) => [n, USDC_DECIMALS]));
  for (const n of [...config.selfSettled, ...config.standardRoute]) decimals.set(n.network, n.decimals);
  return (network) => decimals.get(network);
}

/** `load`, remembered for `ttlMs` per isolate; a failed load is not remembered. */
export function remembered<T>(
  ttlMs: number,
  load: () => Promise<T>,
  clock: () => number = Date.now,
) {
  let value: { v: T; at: number } | undefined;
  return async (): Promise<T> => {
    if (value && clock() - value.at < ttlMs) return value.v;
    const v = await load();
    value = { v, at: clock() };
    return v;
  };
}

// How long one isolate reuses the Commodity print it found for 402 SIU prices. The print changes
// once a day; this only spares a KV read per 402.
const SIU_PRINT_TTL_MS = 5 * 60_000;

function buildPaywall(
  profile: NetworkProfile,
  env: WorkerEnv,
  argumentsAreValid?: (tool: string, args: unknown) => boolean,
): Paywall {
  const alerts = emailAlerts({
    REPORT_EMAIL: env.REPORT_EMAIL as never,
    REPORT_TO: env.REPORT_TO,
    kv: env.PRINTS_CACHE,
  });
  const rpcFor = (n: SelfSettledNetwork) =>
    n.network === "eip155:8453" && env.BASE_RPC_URL ? env.BASE_RPC_URL : n.rpcUrl;
  const settlements = env.SETTLEMENTS;
  const makeStandard: MakeStandardSettler = (n, kind) => {
    // No settlement database means no nonce check: the route is not offered (fail closed).
    if (!env.SETTLEMENTS) return undefined;
    const inner =
      kind === "cdp"
        ? createCdpSettler({
            apiKeyId: env.CDP_API_KEY_ID as string,
            apiKeySecret: env.CDP_API_KEY_SECRET as string,
          })
        : createSelfSettler(n, env.BASE_GAS_SETTLER_PRIVATE_KEY as string);
    return guardedSettler(inner, {
      rpcUrls: settlementRpcUrls(n, env),
      nonces: d1NonceStore(env.SETTLEMENTS as never),
      // Recorded at once and re-checked every 15 minutes (./undelivered.ts), which emails the verdict.
      onUnconfirmed: async (detail) => {
        try {
          await recordUndelivered(settlements as never, detail, new Date());
        } catch {
          console.error(`[undelivered] could not record ${detail.transaction}`);
        }
        await alerts.alert(
          `unconfirmed-${detail.transaction}`,
          "Touchstone: a standard-route payment was not confirmed",
          `A settlement went out but could not be confirmed in time, so its result was not served: ${detail.reason}. ` +
            `Transaction ${detail.transaction}, payer ${detail.payer}. It is recorded in undelivered_settlements; the server ` +
            `re-checks it on the chain every 15 minutes and emails whether the buyer actually paid.`,
        );
      },
      // The failed reply says a refund follows if it settled, and where to follow it (./refunds.ts).
      undeliveredNotice: (detail) => refundNotice(MCP_PUBLIC_ORIGIN, detail),
    });
  };
  const options = paywallOptionsFor(
    profile,
    env,
    createSelfSettler,
    (network) => console.warn(`[paywall] ${profile}: not offering ${network}, its settler is not configured`),
    makeStandard,
  );

  // The cost guard decides, per 402, whether the standard route is offered.
  const kind = standardSettlerKind(env);
  if (options.selfSettled && kind) {
    const guards = new Map<string, { offered: () => Promise<boolean> }>(
      PROFILES[profile].standardRoute.map((n) => [
        n.network,
        createRouteGuard({
          settler: kind,
          network: n.network,
          ...(kind === "cdp"
            ? {
                credentials: () =>
                  cdpSupported({
                    apiKeyId: env.CDP_API_KEY_ID as string,
                    apiKeySecret: env.CDP_API_KEY_SECRET as string,
                  }),
                // One run of refusals for every isolate, so a single 403 is not an email.
                ...(env.PRINTS_CACHE ? { refusals: kvRefusalLog(env.PRINTS_CACHE) } : {}),
              }
            : {}),
          priceUsd: n.minimumPriceUsd,
          db: env.SETTLEMENTS as never,
          rpcUrl: rpcFor(n),
          gasKeyAddress:
            kind === "self" && env.BASE_GAS_SETTLER_PRIVATE_KEY
              ? privateKeyToAccount(
                  (env.BASE_GAS_SETTLER_PRIVATE_KEY.startsWith("0x")
                    ? env.BASE_GAS_SETTLER_PRIVATE_KEY
                    : `0x${env.BASE_GAS_SETTLER_PRIVATE_KEY}`) as `0x${string}`,
                ).address
              : undefined,
          alerts,
        }),
      ]),
    );
    options.selfSettled.offered = async (network) => (await guards.get(network)?.offered()) ?? true;
  }
  options.siuPricing = {
    loadPrint: remembered(SIU_PRINT_TTL_MS, () =>
      commodityPrintOfRecord(githubDataSource(env.PRINTS_CACHE)),
    ),
    decimalsFor: siuDecimalsFor(profile),
  };
  return createToolPaywall(options, argumentsAreValid);
}

// One paywall per profile per isolate: building Circle's middleware is cheap but not free, and a
// request must be able to switch profile without waiting on a rebuild of the others.
const cache = new Map<NetworkProfile, Paywall>();
const restCache = new Map<NetworkProfile, Paywall>();

/** The MCP route's paywall: a paid call whose arguments fail the tool's schema passes through unpaid. */
export function paywallFor(profile: NetworkProfile, env: WorkerEnv): Paywall {
  let paywall = cache.get(profile);
  if (!paywall) {
    paywall = buildPaywall(profile, env);
    cache.set(profile, paywall);
  }
  return paywall;
}

/**
 * The REST routes' paywall: identical prices, networks and settlement, but it always challenges a
 * paid tool. The route (./rest.ts) checks the arguments itself once a payment is attached, so an
 * unpaid probe with no arguments still sees the 402 and a paid call with bad ones is refused
 * before anything settles.
 */
export function restPaywallFor(profile: NetworkProfile, env: WorkerEnv): Paywall {
  let paywall = restCache.get(profile);
  if (!paywall) {
    paywall = buildPaywall(profile, env, () => true);
    restCache.set(profile, paywall);
  }
  return paywall;
}

/**
 * Every RPC a standard-route settlement is read back from (2026-12-07): BASE_RPC_URL (or the network's
 * own) first, then its public backups, asked in parallel. Also used by the 15-minute re-check.
 */
export function settlementRpcUrls(n: SelfSettledNetwork, env: Pick<WorkerEnv, "BASE_RPC_URL">): string[] {
  const main = n.network === "eip155:8453" && env.BASE_RPC_URL ? env.BASE_RPC_URL : n.rpcUrl;
  return [...new Set([main, ...(n.fallbackRpcUrls ?? [])])];
}

/** The same, by CAIP-2 network, for records the re-check reads; empty for a network the route never offers. */
export function settlementRpcUrlsFor(network: string, env: Pick<WorkerEnv, "BASE_RPC_URL">): string[] {
  for (const config of Object.values(PROFILES)) {
    const n = config.standardRoute.find((s) => s.network === network);
    if (n) return settlementRpcUrls(n, env);
  }
  return [];
}

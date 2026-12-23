import type {
  ExactRequirements,
  PaymentPayload,
  SelfSettler,
  SettleOutcome,
  VerifyOutcome,
} from "./self-settled.js";

/**
 * Coinbase's hosted x402 facilitator (CDP) as one settler for the standard x402 route (owner's
 * decision, 2026-12-02). Why a facilitator and not this server: x402scan, the explorer agents browse,
 * counts a payment only when the USDC transfer was sent by a known facilitator's address
 * (Merit-Systems/x402scan, sync/transfers/trigger/chains/evm/base/cdp/query.ts filters on
 * `transaction_from`), and Coinbase's is on its list. A payment this server settled with its own
 * gas key would never show there.
 *
 * Coinbase checks the buyer's EIP-3009 authorization, submits it, pays the gas, and the USDC moves
 * buyer → treasury in that one transaction: neither Coinbase nor this server holds the money. Terms
 * read 2026-12-02 (docs.cdp.coinbase.com/x402): the first 1,000 settlements a month free, then $0.001
 * each; verification free; failed settlements not billed.
 *
 * No SDK: Coinbase's own client (@coinbase/cdp-sdk) pulls in a large dependency tree for one thing,
 * a short-lived Ed25519-signed JWT per request, which WebCrypto signs natively on Workers and Node.
 * The JWT's shape follows cdp-sdk's src/auth/utils/jwt.ts (v1.62.0): header {alg EdDSA, kid, typ,
 * nonce}, claims {sub, iss "cdp", uris ["METHOD host/path"], iat, nbf, exp = iat + 120}.
 */

export const CDP_FACILITATOR_URL = "https://api.cdp.coinbase.com/platform/v2/x402";

/**
 * Cloudflare's "country or region banned" answer (error 1009): a 403 whose body reads
 * "error code: 1009". Coinbase's API sits behind Cloudflare, and this server runs in the Cloudflare
 * data centre nearest each caller, so it can be refused for where it is running, with nothing wrong
 * with our credentials. Circle's API refused us exactly so on 2026-12-12.
 */
export function isLocationBlock(status: number, body: string): boolean {
  return status === 403 && /error code:\s*1009/i.test(body);
}

/** How much of a refusal's reply is kept for the logs and the owner's email. */
export const REPLY_EXCERPT_CHARS = 200;

/**
 * The start of a refusal's reply as plain text, so the owner can tell a refused key (Coinbase's own
 * JSON error) from a block in front of Coinbase (a Cloudflare page): markup, scripts and styles are
 * dropped, whitespace collapsed, anything shaped like a JWT blanked (a reply has no reason to carry
 * one, but this text is emailed), and the rest cut to REPLY_EXCERPT_CHARS. Undefined when empty.
 */
export function replyExcerpt(body: string): string | undefined {
  const text = body
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[token]")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return undefined;
  return text.length > REPLY_EXCERPT_CHARS ? `${text.slice(0, REPLY_EXCERPT_CHARS)}…` : text;
}

/** What a buyer is told when Coinbase refuses this data centre's location. */
export const LOCATION_BLOCKED_REASON =
  "the payment service refuses requests from the location this call was served from (Cloudflare 1009); nothing was charged";

export interface CdpCredentials {
  /** CDP_API_KEY_ID: the key's id. */
  apiKeyId: string;
  /** CDP_API_KEY_SECRET: a base64 Ed25519 key, 64 bytes (32-byte seed then 32-byte public key). */
  apiKeySecret: string;
}

const b64url = (bytes: Uint8Array | string): string =>
  Buffer.from(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes).toString("base64url");

/**
 * The bearer token for one request. Only Ed25519 keys are supported, the kind CDP recommends and
 * the owner created; an ECDSA (PEM) key is refused with a clear message rather than mis-signed.
 */
export async function cdpJwt(
  creds: CdpCredentials,
  request: { method: "GET" | "POST"; host: string; path: string },
  now: Date = new Date(),
  nonceHex: string = randomHex(16),
): Promise<string> {
  const raw = Buffer.from(creds.apiKeySecret.trim(), "base64");
  if (raw.length !== 64) {
    throw new Error("CDP_API_KEY_SECRET is not a base64 Ed25519 key (expected 64 bytes)");
  }
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "OKP",
      crv: "Ed25519",
      d: b64url(raw.subarray(0, 32)),
      x: b64url(raw.subarray(32)),
    },
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const iat = Math.floor(now.getTime() / 1000);
  const header = { alg: "EdDSA", kid: creds.apiKeyId, typ: "JWT", nonce: nonceHex };
  const claims = {
    sub: creds.apiKeyId,
    iss: "cdp",
    uris: [`${request.method} ${request.host}${request.path}`],
    iat,
    nbf: iat,
    exp: iat + 120,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64url(new Uint8Array(signature))}`;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Buffer.from(buf).toString("hex");
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface CdpSettlerOptions {
  baseUrl?: string;
  fetch?: FetchLike;
  now?: () => Date;
}

interface VerifyBody {
  isValid?: boolean;
  invalidReason?: string;
  invalidMessage?: string;
  payer?: string;
}

interface SettleBody {
  success?: boolean;
  errorReason?: string;
  errorMessage?: string;
  transaction?: string;
  network?: string;
  payer?: string;
}

/**
 * The CDP settler: /verify, then /settle, with the server-built requirements (never the buyer's).
 * A settlement Coinbase reports as `settlement_pending` (broadcast, not yet confirmed within its
 * synchronous window) comes back ok but `unconfirmed`, with its transaction hash: the caller's
 * on-chain confirmation (./payment-guards.ts) then decides whether the result is served.
 */
export function createCdpSettler(creds: CdpCredentials, options: CdpSettlerOptions = {}): SelfSettler {
  const base = new URL(options.baseUrl ?? CDP_FACILITATOR_URL);
  const basePath = base.pathname.replace(/\/$/, "");
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => new Date());

  async function post<T>(
    op: "verify" | "settle",
    body: unknown,
  ): Promise<{ status: number; data: T | undefined; text: string }> {
    const path = `${basePath}/${op}`;
    const jwt = await cdpJwt(creds, { method: "POST", host: base.host, path }, now());
    const response = await doFetch(`${base.origin}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let data: T | undefined;
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = undefined;
    }
    return { status: response.status, data, text };
  }

  const bodyOf = (payload: PaymentPayload, requirements: ExactRequirements) => ({
    x402Version: (payload as { x402Version?: number }).x402Version ?? 2,
    paymentPayload: payload,
    paymentRequirements: requirements,
  });

  /** /verify: free at Coinbase, moves nothing. */
  async function verify(payload: PaymentPayload, requirements: ExactRequirements): Promise<VerifyOutcome> {
    const verified = await post<VerifyBody>("verify", bodyOf(payload, requirements));
    if (isLocationBlock(verified.status, verified.text)) {
      return { ok: false, reason: LOCATION_BLOCKED_REASON };
    }
    if (verified.status === 401 || verified.status === 403) {
      return { ok: false, reason: `facilitator refused our credentials (${verified.status})` };
    }
    if (!verified.data?.isValid) {
      return {
        ok: false,
        reason:
          verified.data?.invalidReason ??
          verified.data?.invalidMessage ??
          `facilitator verify failed (${verified.status})`,
      };
    }
    return { ok: true, payer: verified.data.payer ?? "" };
  }

  /** /settle: submits the authorization; the only step that moves money. */
  async function settle(payload: PaymentPayload, requirements: ExactRequirements): Promise<SettleOutcome> {
    const settled = await post<SettleBody>("settle", bodyOf(payload, requirements));
    const s = settled.data;
    if (s?.success && s.transaction) {
      return {
        ok: true,
        payer: s.payer ?? "",
        transaction: s.transaction,
        network: s.network ?? requirements.network,
        settledBy: "facilitator",
      };
    }
    if (s?.errorReason === "settlement_pending" && s.transaction) {
      return {
        ok: true,
        payer: s.payer ?? "",
        transaction: s.transaction,
        network: s.network ?? requirements.network,
        settledBy: "facilitator",
        unconfirmed: true,
      };
    }
    return {
      ok: false,
      reason: s?.errorReason ?? s?.errorMessage ?? `facilitator settle failed (${settled.status})`,
    };
  }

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

export type SupportedCheck =
  | { ok: true; exactOn: string[] }
  /**
   * `locationBlocked`: refused for where this server runs (isLocationBlock), not for our credentials.
   * `excerpt`: the start of the reply (replyExcerpt); `ray`: its cf-ray header, which Coinbase's
   * support can look up.
   */
  | { ok: false; reason: string; status?: number; locationBlocked?: boolean; excerpt?: string; ray?: string };

/**
 * One authenticated, read-only call: GET /supported. Free, moves nothing, and answers two questions
 * before a 402 offers the route: does Coinbase accept our credentials, and on which networks does it
 * settle the exact scheme. The secret is only used to sign; nothing here logs it.
 */
export async function cdpSupported(
  creds: CdpCredentials,
  options: CdpSettlerOptions = {},
): Promise<SupportedCheck> {
  const base = new URL(options.baseUrl ?? CDP_FACILITATOR_URL);
  const path = `${base.pathname.replace(/\/$/, "")}/supported`;
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const jwt = await cdpJwt(creds, { method: "GET", host: base.host, path }, (options.now ?? (() => new Date()))());
  const response = await doFetch(`${base.origin}${path}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (isLocationBlock(response.status, text)) {
      return {
        ok: false,
        status: response.status,
        locationBlocked: true,
        reason: "Coinbase refuses requests from this data centre's location (Cloudflare 1009)",
      };
    }
    const excerpt = replyExcerpt(text);
    const ray = response.headers.get("cf-ray") ?? undefined;
    return {
      ok: false,
      status: response.status,
      reason:
        response.status === 401 || response.status === 403
          ? `Coinbase refused our credentials (${response.status})`
          : `Coinbase's /supported answered ${response.status}`,
      ...(excerpt ? { excerpt } : {}),
      ...(ray ? { ray } : {}),
    };
  }
  const body = (await response.json().catch(() => ({}))) as { kinds?: { scheme?: unknown; network?: unknown }[] };
  const exactOn = (body.kinds ?? [])
    .filter((k) => k.scheme === "exact" && typeof k.network === "string")
    .map((k) => k.network as string);
  return { ok: true, exactOn };
}

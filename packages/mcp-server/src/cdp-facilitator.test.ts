import { describe, expect, it, vi } from "vitest";
import {
  CDP_FACILITATOR_URL,
  LOCATION_BLOCKED_REASON,
  cdpJwt,
  cdpSupported,
  REPLY_EXCERPT_CHARS,
  createCdpSettler,
  isLocationBlock,
  replyExcerpt,
} from "./cdp-facilitator.js";
import { BASE_MAINNET_USDC, exactRequirementsFor, type PaymentPayload } from "./self-settled.js";

const TREASURY = "0xB514882859f43DbF3df664C899D707f649E0CF4A";

/** A fresh Ed25519 key in CDP's secret format: base64 of seed (32 bytes) then public key (32 bytes). */
async function cdpStyleKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const seed = Buffer.from(jwk.d as string, "base64url");
  const pub = Buffer.from(jwk.x as string, "base64url");
  return { secret: Buffer.concat([seed, pub]).toString("base64"), publicKey: pair.publicKey };
}

const part = (jwt: string, i: number) => JSON.parse(Buffer.from(jwt.split(".")[i] as string, "base64url").toString());

describe("cdpJwt", () => {
  it("signs CDP's token shape with Ed25519, bound to one method, host and path, for 120 seconds", async () => {
    const { secret, publicKey } = await cdpStyleKey();
    const now = new Date("2026-12-02T12:00:00Z");
    const jwt = await cdpJwt(
      { apiKeyId: "key-id", apiKeySecret: secret },
      { method: "POST", host: "api.cdp.coinbase.com", path: "/platform/v2/x402/settle" },
      now,
      "ab".repeat(16),
    );
    expect(part(jwt, 0)).toEqual({ alg: "EdDSA", kid: "key-id", typ: "JWT", nonce: "ab".repeat(16) });
    const iat = Math.floor(now.getTime() / 1000);
    expect(part(jwt, 1)).toEqual({
      sub: "key-id",
      iss: "cdp",
      uris: ["POST api.cdp.coinbase.com/platform/v2/x402/settle"],
      iat,
      nbf: iat,
      exp: iat + 120,
    });
    const [h, c, sig] = jwt.split(".") as [string, string, string];
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      Buffer.from(sig, "base64url"),
      new TextEncoder().encode(`${h}.${c}`),
    );
    expect(valid).toBe(true);
  });

  it("refuses a secret that is not a 64-byte Ed25519 key rather than mis-signing", async () => {
    await expect(
      cdpJwt({ apiKeyId: "k", apiKeySecret: "-----BEGIN EC PRIVATE KEY-----" }, { method: "POST", host: "h", path: "/p" }),
    ).rejects.toThrow(/Ed25519/);
  });
});

describe("createCdpSettler", () => {
  const requirements = exactRequirementsFor(BASE_MAINNET_USDC, "$0.001", TREASURY);
  const payload = { x402Version: 2, accepted: requirements, payload: { signature: "0xsig" } } as unknown as PaymentPayload;

  async function settlerWith(replies: Record<string, { status: number; body: unknown }>) {
    const { secret } = await cdpStyleKey();
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const op = url.endsWith("/verify") ? "verify" : "settle";
      const r = replies[op] ?? { status: 500, body: {} };
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
    return { settler: createCdpSettler({ apiKeyId: "id", apiKeySecret: secret }, { fetch }), calls };
  }

  it("verifies, then settles, with the server's own requirements and a fresh token per request", async () => {
    const { settler, calls } = await settlerWith({
      verify: { status: 200, body: { isValid: true, payer: "0xBuyer" } },
      settle: { status: 200, body: { success: true, transaction: "0xtx", network: "eip155:8453", payer: "0xBuyer" } },
    });
    const outcome = await settler.verifyAndSettle(payload, requirements);
    expect(outcome).toEqual({
      ok: true,
      payer: "0xBuyer",
      transaction: "0xtx",
      network: "eip155:8453",
      settledBy: "facilitator",
    });
    expect(calls.map((c) => c.url)).toEqual([`${CDP_FACILITATOR_URL}/verify`, `${CDP_FACILITATOR_URL}/settle`]);
    for (const c of calls) {
      const body = JSON.parse(c.init.body as string);
      expect(body.paymentRequirements).toEqual(requirements);
      expect(body.x402Version).toBe(2);
      expect((c.init.headers as Record<string, string>).Authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    }
    const settleJwt = (calls[1]?.init.headers as Record<string, string>).Authorization.slice(7);
    expect(part(settleJwt, 1).uris).toEqual(["POST api.cdp.coinbase.com/platform/v2/x402/settle"]);
  });

  it("an invalid payment is refused without settling", async () => {
    const { settler, calls } = await settlerWith({
      verify: { status: 200, body: { isValid: false, invalidReason: "insufficient_funds" } },
    });
    expect(await settler.verifyAndSettle(payload, requirements)).toEqual({ ok: false, reason: "insufficient_funds" });
    expect(calls).toHaveLength(1);
  });

  it("says so when Coinbase refuses our credentials", async () => {
    const { settler } = await settlerWith({ verify: { status: 401, body: { message: "unauthorized" } } });
    const outcome = await settler.verifyAndSettle(payload, requirements);
    expect(outcome).toEqual({ ok: false, reason: "facilitator refused our credentials (401)" });
  });

  it("a settlement still pending comes back unconfirmed, for the on-chain check to decide", async () => {
    const { settler } = await settlerWith({
      verify: { status: 200, body: { isValid: true, payer: "0xBuyer" } },
      settle: { status: 200, body: { success: false, errorReason: "settlement_pending", transaction: "0xtx" } },
    });
    expect(await settler.verifyAndSettle(payload, requirements)).toMatchObject({
      ok: true,
      transaction: "0xtx",
      unconfirmed: true,
    });
  });

  it("a failed settlement is a refusal", async () => {
    const { settler } = await settlerWith({
      verify: { status: 200, body: { isValid: true } },
      settle: { status: 400, body: { success: false, errorReason: "kyt_risk_detected" } },
    });
    expect(await settler.verifyAndSettle(payload, requirements)).toEqual({ ok: false, reason: "kyt_risk_detected" });
  });
});

describe("cdpSupported", () => {
  it("one signed GET: reports the networks Coinbase settles the exact scheme on", async () => {
    const { secret } = await cdpStyleKey();
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
      new Response(
        JSON.stringify({
          kinds: [
            { x402Version: 2, scheme: "exact", network: "eip155:8453" },
            { x402Version: 2, scheme: "upto", network: "eip155:137" },
            { x402Version: 2, scheme: "exact", network: "eip155:84532" },
          ],
        }),
      ),
    );
    const r = await cdpSupported({ apiKeyId: "id", apiKeySecret: secret }, { fetch });
    expect(r).toEqual({ ok: true, exactOn: ["eip155:8453", "eip155:84532"] });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${CDP_FACILITATOR_URL}/supported`);
    expect(init.method).toBe("GET");
    const jwt = (init.headers as Record<string, string>).Authorization.slice(7);
    expect(part(jwt, 1).uris).toEqual(["GET api.cdp.coinbase.com/platform/v2/x402/supported"]);
  });

  it("says plainly when the credentials are refused, with the start of the reply and its ray", async () => {
    const { secret } = await cdpStyleKey();
    const fetch = vi.fn(
      async () =>
        new Response('{"errorType":"unauthorized","errorMessage":"Unauthorized."}', {
          status: 401,
          headers: { "cf-ray": "a6e55eea8aefc747-IAD" },
        }),
    );
    expect(await cdpSupported({ apiKeyId: "id", apiKeySecret: secret }, { fetch })).toEqual({
      ok: false,
      status: 401,
      reason: "Coinbase refused our credentials (401)",
      excerpt: '{"errorType":"unauthorized","errorMessage":"Unauthorized."}',
      ray: "a6e55eea8aefc747-IAD",
    });
  });

  it("an empty refusal carries neither", async () => {
    const { secret } = await cdpStyleKey();
    const fetch = vi.fn(async () => new Response("", { status: 403 }));
    expect(await cdpSupported({ apiKeyId: "id", apiKeySecret: secret }, { fetch })).toEqual({
      ok: false,
      status: 403,
      reason: "Coinbase refused our credentials (403)",
    });
  });
});

describe("replyExcerpt", () => {
  it("reduces a Cloudflare block page to its words, without markup, scripts or styles", () => {
    const page =
      '<!DOCTYPE html><html><head><title>Access denied | api.cdp.coinbase.com used Cloudflare to restrict access</title>' +
      "<style>body{color:red}</style><script>window.x=1</script></head>" +
      "<body><h1>Error 1020</h1>\n\n  <p>Ray ID: abc</p></body></html>";
    expect(replyExcerpt(page)).toBe(
      "Access denied | api.cdp.coinbase.com used Cloudflare to restrict access Error 1020 Ray ID: abc",
    );
  });

  it("blanks anything shaped like a JWT, since the text is emailed", () => {
    expect(replyExcerpt('{"token":"eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJpZCJ9.c2ln"}')).toBe('{"token":"[token]"}');
  });

  it("cuts a long reply and says so; an empty one is nothing", () => {
    const cut = replyExcerpt("x".repeat(500)) as string;
    expect(cut).toBe(`${"x".repeat(REPLY_EXCERPT_CHARS)}…`);
    expect(replyExcerpt("  \n ")).toBeUndefined();
    expect(replyExcerpt("<html></html>")).toBeUndefined();
  });
});

describe("createCdpSettler's two steps", () => {
  it("verify only calls /verify; settle only calls /settle", async () => {
    const { secret } = await cdpStyleKey();
    const urls: string[] = [];
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url) => {
      urls.push(url);
      return new Response(
        JSON.stringify(url.endsWith("/verify") ? { isValid: true, payer: "0xBuyer" } : { success: true, transaction: "0xtx" }),
      );
    });
    const settler = createCdpSettler({ apiKeyId: "id", apiKeySecret: secret }, { fetch });
    const requirements = exactRequirementsFor(BASE_MAINNET_USDC, "$0.001", TREASURY);
    const payload = { x402Version: 2, accepted: requirements, payload: {} } as unknown as PaymentPayload;
    expect(await settler.verify?.(payload, requirements)).toEqual({ ok: true, payer: "0xBuyer" });
    expect(urls).toEqual([`${CDP_FACILITATOR_URL}/verify`]);
    expect(await settler.settle?.(payload, requirements)).toMatchObject({ ok: true, transaction: "0xtx" });
    expect(urls).toEqual([`${CDP_FACILITATOR_URL}/verify`, `${CDP_FACILITATOR_URL}/settle`]);
  });
});

describe("a Cloudflare country block (1009) is not a credentials problem", () => {
  // What a Cloudflare zone answers a data centre in a country it bans: 403, plain text.
  const blocked = () => new Response("error code: 1009", { status: 403 });

  it("isLocationBlock: only a 403 that says error code 1009", () => {
    expect(isLocationBlock(403, "error code: 1009")).toBe(true);
    expect(isLocationBlock(403, '{"errorType":"unauthorized"}')).toBe(false);
    expect(isLocationBlock(401, "error code: 1009")).toBe(false);
  });

  it("cdpSupported reports it as the location, not as refused credentials", async () => {
    const { secret } = await cdpStyleKey();
    expect(await cdpSupported({ apiKeyId: "id", apiKeySecret: secret }, { fetch: vi.fn(async () => blocked()) })).toEqual({
      ok: false,
      status: 403,
      locationBlocked: true,
      reason: "Coinbase refuses requests from this data centre's location (Cloudflare 1009)",
    });
  });

  it("verify tells the buyer it was the location and that nothing was charged", async () => {
    const { secret } = await cdpStyleKey();
    const settler = createCdpSettler({ apiKeyId: "id", apiKeySecret: secret }, { fetch: vi.fn(async () => blocked()) });
    const requirements = exactRequirementsFor(BASE_MAINNET_USDC, "$0.001", TREASURY);
    const payload = { x402Version: 2, accepted: requirements, payload: {} } as unknown as PaymentPayload;
    expect(await settler.verify?.(payload, requirements)).toEqual({ ok: false, reason: LOCATION_BLOCKED_REASON });
    expect(LOCATION_BLOCKED_REASON).toContain("nothing was charged");
  });
});

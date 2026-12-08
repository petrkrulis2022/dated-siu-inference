import { DATED_SIU_PHRASE, MAINNET_PAYMENT_NETWORKS } from "@touchstone/print";
import { ASK_DESCRIPTION } from "../tools/ask.js";
import { TOOL_PRICES } from "../paywall.js";
import { PROFILES, type NetworkProfile, ownLaneNetworks } from "../networks.js";
import { TASK_CLASSES } from "../tools/get-quote.js";
import { SUPPORTED_VERIFY_RECEIPT_CHAINS } from "../tools/verify-receipt.js";
import { DEFAULT_WINDOW_DAYS, WINDOW_DAYS_ALLOWED } from "../tools/cost-per-correct-answer.js";
import type { ToolName } from "../tools/run.js";

/** What SIU stands for and what it is not, for agents that read only this document (owner's decision, 2026-11-30). */
export const SIU_DEFINITION =
  "SIU (Standard Inference Unit): one fixed basket of benchmark AI tasks, completed to a set quality bar. " +
  "It is a measurement and data publication, not a currency or a token.";

/** The public contact address in the OpenAPI document (owner's decision, 2026-11-30). */
export const CONTACT_EMAIL = "contact@touchstoneassay.com";

export type OpenApiDocument = Record<string, unknown>;

type Schema = Record<string, unknown>;

const str = (description: string): Schema => ({ type: "string", description });
const object = (properties: Record<string, Schema>, required: string[]): Schema => ({
  type: "object",
  properties,
  required,
});

const ERROR_SCHEMA: Schema = object(
  {
    error: str("What went wrong, in words."),
    charged: { type: "boolean", description: "Whether this call was charged." },
  },
  ["error", "charged"],
);

const OUTPUT_SCHEMAS: Record<ToolName, Schema> = {
  get_index: {
    type: "object",
    description:
      "The signed print (schema: print.schema.json in the repository). `_meta` appears only on the latest print.",
    additionalProperties: true,
  },
  get_quote: object(
    {
      siu_per_call: str("SIU for one call of this task class on this model, a decimal string."),
      usd_per_call: str("The same call in USD, a decimal string."),
      usd_per_siu: str("The model's price per SIU in the print, a decimal string."),
      index_version: str("The basket version, e.g. SIU-2026a."),
      print_id: str("The print the quote was computed from."),
      print_hash: str("Hash of that print's body."),
    },
    ["siu_per_call", "usd_per_call", "usd_per_siu", "index_version", "print_id", "print_hash"],
  ),
  convert: object(
    {
      siu: str("The call's cost in SIU, a decimal string."),
      usd: str("The call's cost in USD, a decimal string."),
    },
    ["siu", "usd"],
  ),
  verify_receipt: {
    type: "object",
    description:
      "A signed receipt (schema: receipt.schema.json in the repository): what was quoted, what was paid, and whether they match.",
    properties: {
      schema_version: { type: "string" },
      quote_hash: { type: "string" },
      chain: { type: "string" },
      tx_ref: { type: "string" },
      matched: { type: "boolean" },
      print_ref: { type: "string" },
    },
    required: [
      "schema_version",
      "quote_hash",
      "chain",
      "tx_ref",
      "amount_quoted_usd",
      "amount_paid_usd",
      "matched",
      "print_ref",
      "signature",
      "public_key",
    ],
    additionalProperties: true,
  },
  cost_per_correct_answer: object(
    {
      task_class: str("T1, T2 or T3."),
      task_class_name: str("The class in words."),
      window_days: { type: "integer", description: "Printed days pooled." },
      prints: {
        type: "array",
        description:
          "The prints pooled: id, date, signed body hash, and the repository paths of the print and its class-cost file.",
        items: { type: "object", additionalProperties: true },
      },
      days_without_data: {
        type: "array",
        items: { type: "string" },
        description: "Printed days in the window with no class-cost file.",
      },
      siu_rate: object(
        { print_id: str("The latest print."), usd_per_siu: str("Its Dated SIU, USD per SIU.") },
        ["print_id", "usd_per_siu"],
      ),
      rows: {
        type: "array",
        description:
          "One row per model, ranked by all_in_cost_per_pass_usd: days_measured, instances, passing_instances, pass_rate, attempts, class_cost_usd/_siu, all_in_cost_per_pass_usd/_siu, median_latency_ms, and a note when a figure is missing.",
        items: { type: "object", additionalProperties: true },
      },
      caveats: {
        type: "array",
        items: { type: "string" },
        description: "What the numbers are and are not.",
      },
    },
    ["task_class", "window_days", "prints", "siu_rate", "rows", "caveats"],
  ),
};

const jsonContent = (schema: Schema) => ({ "application/json": { schema } });

const usd = (tool: ToolName): string => (TOOL_PRICES[tool] ?? "").replace(/^\$/, "");

function paidResponses(tool: ToolName): Record<string, unknown> {
  return {
    "200": {
      description: "The result. The PAYMENT-RESPONSE header carries the settlement receipt.",
      headers: { "PAYMENT-RESPONSE": { schema: { type: "string" } } },
      content: jsonContent(OUTPUT_SCHEMAS[tool]),
    },
    "400": {
      description:
        "The arguments are invalid. Arguments are checked once a payment is attached, and nothing is charged.",
      content: jsonContent(ERROR_SCHEMA),
    },
    "402": {
      description:
        "Payment required. The PAYMENT-REQUIRED header carries the x402 challenge: the price, the networks accepted and the address paid. The JSON body repeats the same challenge, decoded, for clients that read it there. Retry with the signed payment in the PAYMENT-SIGNATURE header.",
      headers: { "PAYMENT-REQUIRED": { schema: { type: "string" } } },
    },
    "422": {
      description:
        "The arguments are well formed but the tool cannot answer them (for example a model the print excludes). Nothing is charged for get_quote, convert and cost_per_correct_answer.",
      content: jsonContent(ERROR_SCHEMA),
    },
  };
}

function paidDescription(tool: ToolName, summary: string, profile: NetworkProfile): string {
  const floors = ownLaneNetworks(PROFILES[profile]).map(
    (n) => `${n.name} (${n.network}) charges at least $${n.minimumPriceUsd}`,
  );
  const floorText =
    floors.length > 0 ? ` Networks settled one transaction per call: ${floors.join("; ")}.` : "";
  return `${summary} Price: $${usd(tool)} in USDC per call.${floorText}`;
}

/** A USD decimal string ("0.002", "$0.002") as integer millionths of a dollar, so prices compare without floats. */
function micros(usd: string): bigint {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec(usd.trim());
  if (!m) throw new Error(`Unparseable price "${usd}"`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

export type PaymentPrice =
  | { mode: "fixed"; currency: "USD"; amount: string }
  | { mode: "dynamic"; currency: "USD"; min: string; max: string };

/**
 * `x-payment-info.price` for one paid operation priced `amount`. Circle's Gateway charges `amount`; a
 * network settled one transaction per call charges at least its own floor (../self-settled.ts,
 * exactRequirementsFor). Where a floor is above `amount` the 402 offers more than one amount, so the
 * document states the range x402scan's discovery spec allows (mode "dynamic", min to max) rather
 * than a fixed price a checker would find the 402 contradicting (x402 Doctor, 2026-12-08).
 */
export function paymentPrice(amount: string, profile: NetworkProfile): PaymentPrice {
  const config = PROFILES[profile];
  const asked = amount.replace(/^\$/, "");
  const charged = [
    ...(config.circle.networks.length > 0 ? [asked] : []),
    ...ownLaneNetworks(config).map((n) => {
      const floor = n.minimumPriceUsd.replace(/^\$/, "");
      return micros(floor) > micros(asked) ? floor : asked;
    }),
  ];
  if (charged.length === 0) return { mode: "fixed", currency: "USD", amount: asked };
  const sorted = [...charged].sort((a, b) => (micros(a) < micros(b) ? -1 : micros(a) > micros(b) ? 1 : 0));
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;
  return micros(min) === micros(max)
    ? { mode: "fixed", currency: "USD", amount: min }
    : { mode: "dynamic", currency: "USD", min, max };
}

export const priceText = (p: PaymentPrice): string =>
  p.mode === "fixed" ? `$${p.amount}` : `$${p.min} to $${p.max}`;

export interface RouteEntry {
  path: string;
  /** GET where the route has it (the form a probe uses), otherwise its only method; upper case. */
  method: string;
  /** The operation's summary without a trailing "(free)". */
  summary: string;
  /** What x-payment-info states; absent on a free route. */
  price?: PaymentPrice;
}

/** One entry per route of a document's paths, in document order: what the guidance, /.well-known/x402 and /skill.md list. */
export function routeList(paths: unknown): RouteEntry[] {
  return Object.entries(paths as Record<string, Record<string, Record<string, unknown>>>).map(
    ([path, operations]) => {
      const method = operations.get ? "get" : Object.keys(operations)[0]!;
      const op = operations[method]!;
      const info = op["x-payment-info"] as { price: PaymentPrice } | undefined;
      return {
        path,
        method: method.toUpperCase(),
        summary: String(op.summary ?? "").replace(/ \(free\)$/, ""),
        ...(info ? { price: info.price } : {}),
      };
    },
  );
}

/**
 * Short names for the paid routes, for directories that list each resource by name (the XRPL AI Hub
 * reads them from /.well-known/x402, per x402 Doctor, 2026-12-08). A paid route missing here falls
 * back to its summary; openapi.test.ts fails if one is missing.
 */
export const PAID_ROUTE_NAMES: Record<string, string> = {
  "/v1/quote": "Touchstone Assay: Dated SIU quote",
  "/v1/convert": "Touchstone Assay: token cost in SIU",
  "/v1/cost-per-correct-answer": "Touchstone Assay: cost per correct answer",
  "/v1/verify-receipt": "Touchstone Assay: verify a settlement",
};

/** A CAIP-2 id with its plain name where @touchstone/print's network list has one. */
const networkName = (caip2: string): string => {
  const known = MAINNET_PAYMENT_NETWORKS.find((n) => n.caip2 === caip2);
  return known ? `${known.name} (${caip2})` : caip2;
};

/** Each way to pay a paid route on this profile, in words: Circle's Gateway, then each network settled one transaction per call. */
export function waysToPay(config: (typeof PROFILES)[NetworkProfile]): string[] {
  return [
    ...(config.circle.networks.length > 0
      ? [
          `Circle Gateway on ${config.circle.networks.map(networkName).join(" or ")}, from USDC deposited in Circle's Gateway Wallet beforehand, at the route's lowest price`,
        ]
      : []),
    ...ownLaneNetworks(config).map((n) => `${n.name} on ${n.network}, at least $${n.minimumPriceUsd.replace(/^\$/, "")} per call`),
  ];
}

/**
 * `info.x-guidance`: how an agent uses this API, in one paragraph (x402scan's integration spec reads
 * it; x402 Doctor flagged its absence, 2026-12-08). Built from the document's own routes, summaries
 * and prices and the profile's own networks, so it cannot name a route, a price or a network the
 * service does not offer.
 */
function guidance(paths: Record<string, unknown>, config: (typeof PROFILES)[NetworkProfile]): string {
  const routes = routeList(paths);
  const free = routes.filter((r) => !r.price).map((r) => `${r.method} ${r.path}: ${r.summary}`);
  const paid = routes
    .filter((r) => r.price)
    .map((r) => `${r.method} ${r.path}: ${r.summary} (${priceText(r.price!)})`);
  const ways = waysToPay(config);
  return [
    `Start with the free routes. ${free.join(". ")}.`,
    `Paid per call in USDC over x402: ${paid.join("; ")}.`,
    "Call a paid route without a payment first: the HTTP 402 answer lists each way to pay and its amount, in the PAYMENT-REQUIRED header and again in the JSON body.",
    `Ways to pay: ${ways.join("; ")}.`,
    "Once a payment is attached, the arguments are checked before it settles: a quote, conversion or ranking that cannot be answered is refused and nothing is charged.",
    "The same tools are served over MCP at /mcp.",
  ].join(" ");
}

export interface WellKnownResource {
  url: string;
  name: string;
  description: string;
}

/**
 * GET /.well-known/x402: the paid routes, the fallback x402scan's discovery spec reads after
 * /openapi.json (x402 Doctor flagged its absence, 2026-12-08). Each resource is an object with url,
 * name and description, the richer form directories such as the XRPL AI Hub list by; x402scan reads
 * /openapi.json first and AgentCash's discovery only notes that this file exists. Derived from the
 * OpenAPI document itself, so the two always list the same routes and prices.
 */
export function wellKnownX402(doc: OpenApiDocument): {
  version: 1;
  resources: WellKnownResource[];
  instructions: string;
} {
  const origin = (doc.servers as { url: string }[])[0]!.url;
  const resources = routeList(doc.paths)
    .filter((r) => r.price)
    .map((r) => ({
      url: `${origin}${r.path}`,
      name: PAID_ROUTE_NAMES[r.path] ?? r.summary,
      description: `${r.summary}. ${priceText(r.price!)} in USDC per call over x402.`,
    }));
  return {
    version: 1,
    resources,
    instructions: String((doc.info as Record<string, unknown>)["x-guidance"] ?? ""),
  };
}

const quoteParams = (): Schema[] => [
  {
    name: "task_class",
    in: "query",
    required: true,
    description: "Which task class of the basket.",
    schema: { type: "string", enum: [...TASK_CLASSES] },
  },
  {
    name: "model",
    in: "query",
    required: true,
    description: "A model id as listed in the print's exchange-rate table.",
    schema: { type: "string" },
  },
];

const convertParams = (): Schema[] => [
  {
    name: "model",
    in: "query",
    required: true,
    description: "A model id as listed in the print's exchange-rate table.",
    schema: { type: "string" },
  },
  {
    name: "input_tokens",
    in: "query",
    required: true,
    description: "Input tokens of the call.",
    schema: { type: "integer", minimum: 0 },
  },
  {
    name: "output_tokens",
    in: "query",
    required: true,
    description: "Output tokens of the call.",
    schema: { type: "integer", minimum: 0 },
  },
];

const quoteBody: Schema = object(
  {
    task_class: { type: "string", enum: [...TASK_CLASSES] },
    model: { type: "string" },
  },
  ["task_class", "model"],
);

const convertBody: Schema = object(
  {
    model: { type: "string" },
    input_tokens: { type: "integer", minimum: 0 },
    output_tokens: { type: "integer", minimum: 0 },
  },
  ["model", "input_tokens", "output_tokens"],
);

const costPerCorrectParams = (): Schema[] => [
  {
    name: "task_class",
    in: "query",
    required: true,
    description: "T1 structured extraction, T2 long-context lookup, or T3 code.",
    schema: { type: "string", enum: [...TASK_CLASSES] },
  },
  {
    name: "window_days",
    in: "query",
    required: false,
    description: `Printed days to pool; default ${DEFAULT_WINDOW_DAYS}.`,
    schema: { type: "integer", enum: [...WINDOW_DAYS_ALLOWED] },
  },
  {
    name: "models",
    in: "query",
    required: false,
    description: "Comma-separated model ids; default every constituent.",
    schema: { type: "string" },
  },
];

const costPerCorrectBody: Schema = object(
  {
    task_class: { type: "string", enum: [...TASK_CLASSES] },
    window_days: { type: "integer", enum: [...WINDOW_DAYS_ALLOWED] },
    models: { type: "array", items: { type: "string" } },
  },
  ["task_class"],
);

const verifyReceiptBody: Schema = object(
  {
    chain: { type: "string", enum: [...SUPPORTED_VERIFY_RECEIPT_CHAINS] },
    tx_hash: str("Transaction hash of the settlement."),
    quote: {
      type: "object",
      description:
        "The full signed touchstone-quote the settlement is claimed to be for (docs/datum-quote.md).",
      additionalProperties: true,
    },
  },
  ["chain", "tx_hash", "quote"],
);

/**
 * The same input and output definitions, for the Bazaar discovery block each REST 402 carries
 * (./bazaar.ts), so the 402, the OpenAPI document and the tools' own validation cannot drift.
 */
export function routeShapes(tool: ToolName): { query: Schema[]; body: Schema; output: Schema } | undefined {
  switch (tool) {
    case "get_quote":
      return { query: quoteParams(), body: quoteBody, output: OUTPUT_SCHEMAS.get_quote };
    case "convert":
      return { query: convertParams(), body: convertBody, output: OUTPUT_SCHEMAS.convert };
    case "cost_per_correct_answer":
      return { query: costPerCorrectParams(), body: costPerCorrectBody, output: OUTPUT_SCHEMAS.cost_per_correct_answer };
    default:
      return undefined;
  }
}

/**
 * The OpenAPI 3.1 description of the REST routes (./rest.ts), for the x402 marketplaces that list
 * a paid HTTP route by reading its schema. Hand-written from the same tool shapes rather than
 * generated, so it adds no dependency; ./openapi.test.ts fails if the two drift. Built per profile:
 * it names only the networks and routes that profile can really deliver, so a spec fetched while
 * the service is on testnet never claims mainnet, and a tool a profile holds back is left out.
 */
export function buildOpenApi(options: {
  profile: NetworkProfile;
  origin: string;
  /** POST /v1/ask, the free ask_touchstone route (../tools/ask.ts), is offered. */
  ask?: boolean;
  /** GET /v1/refunds, the free refund lookup (./refunds.ts), is offered. */
  refunds?: boolean;
}): OpenApiDocument {
  const { profile, origin } = options;
  const config = PROFILES[profile];
  const networks = [
    ...new Set([...config.circle.networks, ...ownLaneNetworks(config).map((n) => n.network)]),
  ];
  const offered = (tool: ToolName) => !Object.hasOwn(config.unavailableTools, tool);

  const paths: Record<string, unknown> = {
    "/v1/index": {
      get: {
        operationId: "getIndex",
        summary: "The signed Dated SIU print (free)",
        description:
          "Returns the latest signed print, or the print for a date or a basket version. Free.",
        parameters: [
          {
            name: "date",
            in: "query",
            required: false,
            description: "A print date, YYYY-MM-DD.",
            schema: { type: "string" },
          },
          {
            name: "version",
            in: "query",
            required: false,
            description: "A basket version such as SIU-2026a; returns its latest print.",
            schema: { type: "string" },
          },
        ],
        // Free: no security, so x402 explorers know not to expect a 402 here (x402scan's discovery
        // spec, docs/DISCOVERY.md: "If these endpoints are free, add "security": [] ").
        security: [],
        responses: {
          "200": { description: "The print.", content: jsonContent(OUTPUT_SCHEMAS.get_index) },
          "404": { description: "No such print.", content: jsonContent(ERROR_SCHEMA) },
        },
      },
    },
  };

  if (offered("get_quote")) {
    const description = paidDescription(
      "get_quote",
      "The print's own cost for one task class on one model (from that day's class-cost file), in SIU and USD, with index references.",
      profile,
    );
    paths["/v1/quote"] = {
      get: {
        operationId: "getQuote",
        summary: "Quote one task class on one model",
        description,
        "x-price-usd": usd("get_quote"),
        parameters: quoteParams(),
        responses: paidResponses("get_quote"),
      },
      post: {
        operationId: "postQuote",
        summary: "Quote one task class on one model",
        description,
        "x-price-usd": usd("get_quote"),
        requestBody: { required: true, content: jsonContent(quoteBody) },
        responses: paidResponses("get_quote"),
      },
    };
  }

  if (offered("convert")) {
    const description = paidDescription(
      "convert",
      "Convert a model call's token counts into SIU and USD: an estimate at the provider's list price; not a measured print figure.",
      profile,
    );
    paths["/v1/convert"] = {
      get: {
        operationId: "getConvert",
        summary: "Convert token counts into SIU and USD",
        description,
        "x-price-usd": usd("convert"),
        parameters: convertParams(),
        responses: paidResponses("convert"),
      },
      post: {
        operationId: "postConvert",
        summary: "Convert token counts into SIU and USD",
        description,
        "x-price-usd": usd("convert"),
        requestBody: { required: true, content: jsonContent(convertBody) },
        responses: paidResponses("convert"),
      },
    };
  }

  if (offered("cost_per_correct_answer")) {
    const description = paidDescription(
      "cost_per_correct_answer",
      "Which model gives correct answers cheapest for one task class: cost per correct answer, pass rate and latency per model, pooled over the last printed days. Results are on Touchstone Assay's own generated benchmark tasks of that class, not on your task.",
      profile,
    );
    paths["/v1/cost-per-correct-answer"] = {
      get: {
        operationId: "getCostPerCorrectAnswer",
        summary: "Rank models by cost per correct answer for one task class",
        description,
        "x-price-usd": usd("cost_per_correct_answer"),
        parameters: costPerCorrectParams(),
        responses: paidResponses("cost_per_correct_answer"),
      },
      post: {
        operationId: "postCostPerCorrectAnswer",
        summary: "Rank models by cost per correct answer for one task class",
        description,
        "x-price-usd": usd("cost_per_correct_answer"),
        requestBody: { required: true, content: jsonContent(costPerCorrectBody) },
        responses: paidResponses("cost_per_correct_answer"),
      },
    };
  }

  if (offered("verify_receipt")) {
    paths["/v1/verify-receipt"] = {
      post: {
        operationId: "verifyReceipt",
        summary: "Verify an on-chain settlement against a quote",
        description: paidDescription(
          "verify_receipt",
          "Reads an on-chain settlement and returns a signed receipt saying whether it matches the quote.",
          profile,
        ),
        "x-price-usd": usd("verify_receipt"),
        requestBody: { required: true, content: jsonContent(verifyReceiptBody) },
        responses: {
          ...paidResponses("verify_receipt"),
          "422": {
            description:
              "No such settlement, or the quote does not match it. The payment has already been taken.",
            content: jsonContent(ERROR_SCHEMA),
          },
        },
      },
    };
  }

  // x402scan's OpenAPI-first discovery (github.com/Merit-Systems/x402scan, docs/DISCOVERY.md) reads
  // each paid operation's price from `x-payment-info`; it is the same figure as `x-price-usd`, which
  // stays for the readers that already use it.
  if (options.ask) {
    paths["/v1/ask"] = {
      post: {
        operationId: "askTouchstone",
        summary: "Ask the Touchstone Assay assistant (free)",
        description: ASK_DESCRIPTION,
        requestBody: {
          required: true,
          content: jsonContent(
            object(
              {
                question: str("Your question or feedback, 3 to 2000 characters."),
                session_id: str("The session_id an earlier answer returned, to continue that conversation."),
              },
              ["question"],
            ),
          ),
        },
        security: [],
        responses: {
          "200": {
            description: "The assistant's answer.",
            content: jsonContent(
              object(
                {
                  status: str("answered, limited, unavailable or invalid."),
                  answer: str("The answer, in words."),
                  session_id: str("Pass it back to continue the conversation."),
                },
                ["status", "answer"],
              ),
            ),
          },
          "400": { description: "The question is missing or too long.", content: jsonContent(ERROR_SCHEMA) },
          "429": { description: "A limit was reached: the answer says which." },
          "503": { description: "The assistant cannot answer right now." },
        },
      },
    };
  }

  if (options.refunds) {
    const record = object(
      {
        transaction: str("The payment's settlement transaction."),
        network: str("The payment's network (CAIP-2)."),
        payer: str("The address that paid; a refund goes back to it."),
        paid_to: str("The address it paid; a refund is sent from it."),
        amount: str("The amount paid, in USDC's smallest unit (6 decimals)."),
        usdc: str("The same amount in USDC."),
        status: { type: "string", enum: ["unconfirmed", "paid_not_delivered", "not_paid", "refunded"] },
        meaning: str("What the status means, in words."),
        noticed_at: str("When the server noticed the payment was not confirmed (UTC)."),
        refund_transaction: { type: ["string", "null"], description: "The refund's transaction, once sent." },
      },
      ["transaction", "network", "payer", "paid_to", "amount", "usdc", "status", "meaning", "noticed_at", "refund_transaction"],
    );
    const lookupError = object({ error: str("What went wrong, in words.") }, ["error"]);
    paths["/v1/refunds/{transaction}"] = {
      get: {
        operationId: "getRefund",
        summary: "Where a payment that settled without its result stands (free)",
        description:
          "A paid call whose payment went out but could not be confirmed in time is not served, and its reply names this lookup. " +
          "If the payment settled, it is refunded in full to the paying address from the address it paid; this shows its status " +
          "and the refund's transaction once sent.",
        parameters: [
          {
            name: "transaction",
            in: "path",
            required: true,
            description: "The payment's settlement transaction hash, as the reply named it.",
            schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
          },
        ],
        security: [],
        responses: {
          "200": { description: "The payment and its status.", content: jsonContent(record) },
          "400": { description: "Not a transaction hash.", content: jsonContent(lookupError) },
          "404": { description: "No such payment is recorded: a served payment is never listed.", content: jsonContent(lookupError) },
          "503": { description: "The lookup cannot answer right now." },
        },
      },
    };
    paths["/v1/refunds"] = {
      get: {
        operationId: "listRefundsByPayer",
        summary: "Every payment from one address that settled without its result (free)",
        parameters: [
          {
            name: "payer",
            in: "query",
            required: true,
            description: "The paying address.",
            schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
          },
        ],
        security: [],
        responses: {
          "200": {
            description: "The payments, newest first (at most 20); empty when there are none.",
            content: jsonContent(object({ payments: { type: "array", items: record } }, ["payments"])),
          },
          "400": { description: "Not an address.", content: jsonContent(lookupError) },
          "503": { description: "The lookup cannot answer right now." },
        },
      },
    };
  }

  for (const operations of Object.values(paths) as Record<string, Record<string, unknown>>[]) {
    for (const operation of Object.values(operations)) {
      const amount = operation["x-price-usd"];
      if (typeof amount === "string" && amount !== "") {
        operation["x-payment-info"] = { protocols: ["x402"], price: paymentPrice(amount, profile) };
      }
    }
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Touchstone Assay: Dated SIU",
      version: "1.0.0",
      // A public address for agents and for x402 explorers' ownership check (owner's decision, 2026-11-30).
      contact: {
        name: "Touchstone Assay",
        email: CONTACT_EMAIL,
        url: "https://touchstoneassay.com",
      },
      description:
        `Touchstone Assay publishes Dated SIU, ${DATED_SIU_PHRASE}, as a signed daily print. ` +
        // Spelled out because agents reading this guessed "Standard Intelligence Unit" (x402scan, 2026-11-30).
        `${SIU_DEFINITION} ` +
        "GET /v1/index returns the print and is free. The other routes are paid per call in USDC over x402: until a payment is attached they answer HTTP 402 with the price and the networks accepted. " +
        "The same five tools are also served over MCP at /mcp.",
      "x-guidance": guidance(paths, config),
      "x-touchstone-networks": networks,
      "x-touchstone-network-profile": profile,
    },
    servers: [{ url: origin }],
    paths,
  };
}

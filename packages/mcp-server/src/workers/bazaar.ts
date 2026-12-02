import type { ToolName } from "../tools/run.js";
import { routeShapes } from "./openapi.js";

/**
 * The x402 Bazaar discovery block (`extensions.bazaar`) on each paid REST route's 402, so Coinbase's
 * Bazaar and agentic.market can index the route (owner's go on listings, 2026-12-02). Coinbase's
 * validator (POST https://api.cdp.coinbase.com/platform/v2/x402/validate) rejected our routes with
 * "no bazaar discovery extension found" until this existed. A route is indexed after a payment
 * settled through Coinbase's facilitator, the standard route's settler.
 *
 * Shape: the x402 reference implementation's `declareDiscoveryExtension` (@x402/extensions 2.17.0,
 * bazaar/resourceService): `info.input` holds an example input, `info.output` an example output,
 * and `schema` a JSON Schema whose `properties.input` validates the input. The block sits at the top
 * level of the 402 object, beside `accepts` (x402 v2 `PaymentRequired.extensions`).
 *
 * The parameter definitions come from ./openapi.ts, the same ones the OpenAPI document states. The
 * example inputs use a real constituent (deepseek-v3.2); the example outputs are real responses our
 * own internal test payments received on 2026-12-02, not invented figures. cost_per_correct_answer has
 * no captured response, so it states its output schema without an example.
 */

const EXAMPLE_INPUT: Partial<Record<ToolName, Record<string, string | number>>> = {
  get_quote: { task_class: "T1", model: "deepseek-v3.2" },
  convert: { model: "deepseek-v3.2", input_tokens: 1000, output_tokens: 500 },
  cost_per_correct_answer: { task_class: "T1" },
};

/** Real responses from our own internal payments, 2026-12-02. */
const EXAMPLE_OUTPUT: Partial<Record<ToolName, Record<string, string>>> = {
  get_quote: {
    siu_per_call: "0.1363888888888888888888888888888888888889",
    usd_per_call: "0.0002455",
    usd_per_siu: "0.0018",
    index_version: "SIU-2026a",
    print_id: "2026-12-02",
    print_hash: "0x3db85cfea4b61f01e139eff6e0cbcc3b1e3c413e7e742d7d969b8a4f59bc3a97",
  },
  convert: { siu: "0.25", usd: "0.00045" },
};

type Schema = Record<string, unknown>;

function querySchema(params: Schema[]): Schema {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of params) {
    properties[p.name as string] = { ...(p.schema as Schema), description: p.description };
    if (p.required) required.push(p.name as string);
  }
  return { type: "object", properties, required };
}

/** The `extensions.bazaar` block for one paid REST route, or undefined for a route it does not describe. */
export function bazaarExtension(tool: ToolName, method: string): Record<string, unknown> | undefined {
  const shapes = routeShapes(tool);
  const example = EXAMPLE_INPUT[tool];
  if (!shapes || !example) return undefined;
  const outputExample = EXAMPLE_OUTPUT[tool];
  const output = {
    type: "object",
    properties: { type: { type: "string" }, example: shapes.output },
    required: ["type"],
  };

  if (method.toUpperCase() === "POST") {
    return {
      info: {
        input: { type: "http", method: "POST", bodyType: "json", body: example },
        ...(outputExample ? { output: { type: "json", example: outputExample } } : {}),
      },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          input: {
            type: "object",
            properties: {
              type: { type: "string", const: "http" },
              method: { type: "string", enum: ["POST", "PUT", "PATCH"] },
              bodyType: { type: "string", enum: ["json", "form-data", "text"] },
              body: shapes.body,
            },
            required: ["type", "method", "bodyType", "body"],
            additionalProperties: false,
          },
          output,
        },
        required: ["input"],
      },
    };
  }

  // The example keeps each value's schema type (integers stay integers): Coinbase's validator checks
  // the example against the schema and refused strings for integer parameters (2026-12-02).
  const queryExample = example;
  return {
    info: {
      input: { type: "http", method: "GET", queryParams: queryExample },
      ...(outputExample ? { output: { type: "json", example: outputExample } } : {}),
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
            queryParams: querySchema(shapes.query),
          },
          required: ["type", "method"],
          additionalProperties: false,
        },
        output,
      },
      required: ["input"],
    },
  };
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");
const decode = (header: string): unknown => JSON.parse(Buffer.from(header, "base64").toString("utf8"));

/**
 * The PAYMENT-REQUIRED header with the route's Bazaar block added, and `resource.url` made absolute
 * against the request's origin (Circle's middleware writes a relative path; Coinbase's validator
 * requires an https:// URL). An unreadable header comes back as it was.
 */
export function withBazaar(header: string, tool: ToolName, method: string, requestUrl: string): string {
  const bazaar = bazaarExtension(tool, method);
  if (!bazaar) return header;
  try {
    const required = decode(header) as { extensions?: Record<string, unknown>; resource?: { url?: unknown } };
    if (typeof required !== "object" || required === null) return header;
    const resource =
      required.resource && typeof required.resource.url === "string"
        ? { ...required.resource, url: new URL(required.resource.url, requestUrl).toString() }
        : required.resource;
    return encode({
      ...required,
      ...(resource ? { resource } : {}),
      extensions: { ...(required.extensions ?? {}), bazaar },
    });
  } catch {
    return header;
  }
}

import { describe, expect, it } from "vitest";
import { bazaarExtension, withBazaar } from "./bazaar.js";

const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
const decode = (h: string) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));

type Ext = {
  info: { input: Record<string, unknown>; output?: { type: string; example: Record<string, unknown> } };
  schema: { properties: { input: { properties: Record<string, { properties?: Record<string, unknown>; required?: string[] }>; required: string[] } } };
};

describe("bazaarExtension", () => {
  it.each(["get_quote", "convert", "cost_per_correct_answer"] as const)(
    "%s GET: an example query whose every key is declared, and every required parameter given",
    (tool) => {
      const ext = bazaarExtension(tool, "GET") as unknown as Ext;
      expect(ext.info.input).toMatchObject({ type: "http", method: "GET" });
      const example = ext.info.input.queryParams as Record<string, string | number>;
      const schema = ext.schema.properties.input.properties.queryParams as { properties: Record<string, unknown>; required: string[] };
      for (const key of Object.keys(example)) expect(schema.properties).toHaveProperty(key);
      for (const key of schema.required) expect(example).toHaveProperty(key);
      // Each example value has its schema's type: Coinbase refused strings for integer parameters.
      for (const [key, v] of Object.entries(example)) {
        const declared = (schema.properties[key] as { type: string }).type;
        expect(typeof v).toBe(declared === "integer" ? "number" : declared);
      }
      expect(ext.schema.properties.input.required).toEqual(["type", "method"]);
    },
  );

  it("POST: a JSON body example and the body schema the route validates against", () => {
    const ext = bazaarExtension("convert", "POST") as unknown as Ext;
    expect(ext.info.input).toEqual({
      type: "http",
      method: "POST",
      bodyType: "json",
      body: { model: "deepseek-v3.2", input_tokens: 1000, output_tokens: 500 },
    });
    const body = ext.schema.properties.input.properties.body as { required: string[] };
    expect(body.required).toEqual(["model", "input_tokens", "output_tokens"]);
  });

  it("example outputs are real captured responses where one exists, and none is made up for cost_per_correct_answer", () => {
    expect((bazaarExtension("convert", "GET") as unknown as Ext).info.output).toEqual({
      type: "json",
      example: { siu: "0.25", usd: "0.00045" },
    });
    expect((bazaarExtension("cost_per_correct_answer", "GET") as unknown as Ext).info.output).toBeUndefined();
  });

  it("describes only the routes offered on mainnet", () => {
    expect(bazaarExtension("get_index", "GET")).toBeUndefined();
    expect(bazaarExtension("verify_receipt", "POST")).toBeUndefined();
  });
});

describe("withBazaar", () => {
  it("adds the block at the top level beside accepts, keeping every other field and extension", () => {
    const header = encode({ x402Version: 2, resource: { url: "/v1/convert" }, accepts: [{ scheme: "exact" }], extensions: { other: 1 } });
    const out = decode(withBazaar(header, "convert", "GET", "https://mcp.touchstoneassay.com/v1/convert?model=x"));
    expect(out.accepts).toEqual([{ scheme: "exact" }]);
    expect(out.resource.url).toBe("https://mcp.touchstoneassay.com/v1/convert");
    expect(out.extensions.other).toBe(1);
    expect(out.extensions.bazaar.info.input.method).toBe("GET");
  });

  it("leaves an unreadable header, or a route it does not describe, untouched", () => {
    expect(withBazaar("not-base64-json", "convert", "GET", "https://x.test/")).toBe("not-base64-json");
    const h = encode({ x402Version: 2, accepts: [] });
    expect(withBazaar(h, "get_index", "GET", "https://x.test/")).toBe(h);
  });
});

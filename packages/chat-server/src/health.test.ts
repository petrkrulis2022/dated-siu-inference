import { describe, expect, it } from "vitest";
import { AnthropicHttpError } from "./anthropic-client.js";
import { runHealthChecks, type HealthDeps } from "./health.js";

const fine: HealthDeps = {
  pingModel: async () => {},
  fetchIndex: async () => ({ dated_siu: "0.007470" }),
  pingDb: async () => {},
  now: () => new Date("2026-11-30T16:00:00.000Z"),
};

describe("runHealthChecks", () => {
  it("is ok only when the model, get_index and the database all answer", async () => {
    expect(await runHealthChecks(fine)).toEqual({
      ok: true,
      checked_at: "2026-11-30T16:00:00.000Z",
      checks: { model: "ok", index: "ok", database: "ok" },
    });
  });

  it("reports the model's HTTP status, never the provider's error text (the failure that went unnoticed)", async () => {
    const r = await runHealthChecks({
      ...fine,
      pingModel: async () => {
        throw new AnthropicHttpError(
          'Claude request failed: 400 {"message":"Your credit balance is too low"}',
          400,
        );
      },
    });
    expect(r.ok).toBe(false);
    expect(r.checks.model).toBe("failed (HTTP 400)");
    expect(JSON.stringify(r)).not.toContain("credit");
  });

  it("fails the index check when get_index answers without a value", async () => {
    const r = await runHealthChecks({ ...fine, fetchIndex: async () => ({}) });
    expect([r.ok, r.checks.index]).toEqual([false, "failed"]);
  });

  it("fails the database check when D1 does not answer", async () => {
    const r = await runHealthChecks({
      ...fine,
      pingDb: async () => Promise.reject(new Error("D1 down")),
    });
    expect([r.ok, r.checks.database]).toEqual([false, "failed"]);
  });
});

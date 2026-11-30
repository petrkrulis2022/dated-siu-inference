/**
 * GET /health (owner's decision, 2026-11-30, after the chat had answered every visitor with a bare
 * 500 for weeks unnoticed: its key's account had run out of credit). Checks the three things a
 * reply needs: the model answers with the Worker's own key and model, get_index answers, and the
 * database answers. A daily GitHub workflow (.github/workflows/chat-health.yml) calls it and fails,
 * so GitHub emails Peter, when any check fails.
 *
 * The result is cached for CACHE_SECONDS, so calling /health repeatedly costs at most one 1-token
 * model call per window. It reports a status code per check, never a provider's error text.
 */
export const CACHE_SECONDS = 600;

export interface HealthDeps {
  /** A 1-token call to the model with the Worker's key; resolves when it answers. */
  pingModel(): Promise<void>;
  fetchIndex(): Promise<unknown>;
  pingDb(): Promise<void>;
  now(): Date;
}

export interface HealthReport {
  ok: boolean;
  checked_at: string;
  checks: { model: string; index: string; database: string };
}

const statusOf = (e: unknown): string => {
  const status = (e as { status?: unknown })?.status;
  return typeof status === "number" ? `failed (HTTP ${status})` : "failed";
};

async function check(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "ok";
  } catch (e) {
    return statusOf(e);
  }
}

export async function runHealthChecks(deps: HealthDeps): Promise<HealthReport> {
  const [model, index, database] = await Promise.all([
    check(deps.pingModel),
    check(async () => {
      const p = (await deps.fetchIndex()) as { dated_siu?: unknown } | null;
      if (typeof p?.dated_siu !== "string") throw new Error("get_index returned no dated_siu");
    }),
    check(deps.pingDb),
  ]);
  return {
    ok: [model, index, database].every((c) => c === "ok"),
    checked_at: deps.now().toISOString(),
    checks: { model, index, database },
  };
}

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MAINNET_ANCHORING_ENV,
  MAINNET_PUBLISHER_KEY_ENV,
  MAINNET_RELAYER_KEY_ENV,
  MAINNET_TARGETS,
  SIGNING_KEY_ENV,
  anchoringMode,
} from "./mainnet.js";

/**
 * The daily workflow's publish step against what the code reads. A typo in the switch's value would
 * not anchor wrongly: anchoringMode throws on it, and that stops every daily print before anything
 * is spent. A renamed secret would silently leave a chain "misconfigured". Both are caught here.
 */
const workflow = readFileSync(fileURLToPath(new URL("../../../../.github/workflows/publish-print.yml", import.meta.url)), "utf-8");

function publishStepEnv(): Map<string, string> {
  const start = workflow.indexOf("- name: Publish print (unattended)");
  expect(start).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n {6}- name: /);
  const block = rest.slice(0, next === -1 ? undefined : next);
  const env = new Map<string, string>();
  for (const m of block.matchAll(/^ {10}([A-Z][A-Z0-9_]*): (.+?)\s*$/gm)) env.set(m[1]!, m[2]!);
  return env;
}

describe("the daily workflow's mainnet anchoring settings", () => {
  const env = publishStepEnv();

  it("sets the switch to a value the code accepts, so a typo cannot stop the daily print", () => {
    const raw = env.get(MAINNET_ANCHORING_ENV);
    expect(raw, `${MAINNET_ANCHORING_ENV} is not set in the publish step`).toBeDefined();
    const value = raw!.replace(/^["']|["']$/g, "");
    expect(() => anchoringMode({ [MAINNET_ANCHORING_ENV]: value })).not.toThrow();
  });

  it("anchors on mainnet best-effort (Phase 3, switched on 2026-11-30)", () => {
    const value = env.get(MAINNET_ANCHORING_ENV)!.replace(/^["']|["']$/g, "");
    expect(anchoringMode({ [MAINNET_ANCHORING_ENV]: value })).toBe("best-effort");
  });

  it("passes every secret the planner reads under the name it reads it by", () => {
    const names = [MAINNET_PUBLISHER_KEY_ENV, SIGNING_KEY_ENV, MAINNET_RELAYER_KEY_ENV, ...MAINNET_TARGETS.flatMap((t) => t.rpcEnvVars)];
    for (const name of names) {
      expect(env.get(name), `${name} is not passed to the publish step`).toBe(`\${{ secrets.${name} }}`);
    }
  });
});

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { Print } from "@touchstone/sdk";
import type { ClassCostsEntry, ClassCostsFile, ClassCostsModel } from "../compute/class-costs.js";
import { join } from "node:path";
import { classCostsPathFor } from "../cli/class-costs-file.js";
import { registryDir } from "../cli/load-inputs.js";
import {
  cheapestCorrectAnswer,
  composeTweetText,
  tweetClassFor,
  TWEET_MAX_WEIGHTED_LENGTH,
  weightedTweetLength,
} from "./tweet-text.js";

const DATE = "2026-11-30"; // tweetClassFor(DATE) is T1, see below
const print = { print_id: DATE, date: DATE, dated_siu: "0.007470" } as Pick<
  Print,
  "print_id" | "date" | "dated_siu"
>;

const none: ClassCostsEntry = { instances: 0, passing_instances: 0, attempts: 0, spend_usd: "0" };
const passed = (allIn: string, passing = 5, instances = 5): ClassCostsEntry => ({
  instances,
  passing_instances: passing,
  attempts: instances,
  class_cost_usd: allIn,
  spend_usd: allIn,
  all_in_cost_per_pass_usd: allIn,
});

function model(
  id: string,
  entry: ClassCostsEntry,
  status: ClassCostsModel["print"]["status"] = "measured",
): ClassCostsModel {
  // The same figures in every class, so whichever class a date rotates to has them.
  return { model_id: id, print: { status }, classes: { T1: entry, T2: entry, T3: entry } };
}

function file(models: ClassCostsModel[], printId = DATE): ClassCostsFile {
  return { print_id: printId, date: printId, models } as unknown as ClassCostsFile;
}

describe("tweetClassFor", () => {
  it("rotates T1, T2, T3 by date, one class a day, whatever the numbers", () => {
    expect(["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"].map(tweetClassFor)).toEqual([
      "T3",
      "T1",
      "T2",
      "T3",
    ]);
  });
});

describe("cheapestCorrectAnswer", () => {
  it("picks the lowest all-in cost per correct answer among models the print measured that day with a pass", () => {
    const f = file([
      model("dear", passed("0.002")),
      model("cheap", passed("0.0005", 3, 5)),
      model("never-passed", { ...none, instances: 5, attempts: 5, spend_usd: "0.00001" }),
      model("carried", passed("0.00001"), "carried-forward"),
    ]);
    expect(cheapestCorrectAnswer(f, "T2")).toEqual({
      taskClass: "T2",
      modelId: "cheap",
      allInCostPerPassUsd: "0.0005",
      passingInstances: 3,
      instances: 5,
    });
  });

  it("breaks a tie by model id, so the same file always gives the same tweet", () => {
    expect(
      cheapestCorrectAnswer(file([model("b", passed("0.001")), model("a", passed("0.001"))]), "T2")
        ?.modelId,
    ).toBe("a");
  });
});

describe("composeTweetText", () => {
  const f = file([
    model("claude-haiku-4-5", passed("0.000447")),
    model("gpt-5.1", passed("0.00111782")),
  ]);

  it("matches the approved developer format on the print's own day", () => {
    expect(composeTweetText(print, { classCosts: f, postedOn: DATE })).toBe(
      "Dated SIU 2026-11-30: $0.007470 per SIU of verified AI work.\n" +
        "Lowest cost per correct answer on our extraction tasks: claude-haiku-4-5, $0.000447 (5/5 passed).\n" +
        "Query it from your agent (MCP): https://mcp.touchstoneassay.com/mcp?via=x\n" +
        "Method and data: prints.touchstoneassay.com",
    );
  });

  it("names no day, so a late re-post reads the same and says nothing untrue", () => {
    const late = composeTweetText(print, { classCosts: f, postedOn: "2026-12-01" });
    expect(late).toBe(composeTweetText(print, { classCosts: f, postedOn: DATE }));
    expect(late).not.toMatch(/today|that day/);
  });

  it("says whose tasks they were, and states the price per SIU", () => {
    const text = composeTweetText(print, { classCosts: f, postedOn: DATE });
    expect(text).toContain("on our extraction tasks");
    expect(text).toContain("per SIU of verified AI work");
    expect(text).not.toContain("per basket");
  });

  it("rounds the figure to three significant digits, half-up, and takes every number from the print and its file", () => {
    const text = composeTweetText(print, {
      classCosts: file([model("m", passed("0.0000340236", 33, 35))]),
      postedOn: DATE,
    });
    expect(text).toContain("m, $0.0000340 (33/35 passed)");
    expect(text).toContain("$0.007470 per SIU");
  });

  it("goes without the finding when the class-cost file is missing, belongs to another print, or has no pass", () => {
    const plain =
      "Dated SIU 2026-11-30: $0.007470 per SIU of verified AI work.\n" +
      "Query it from your agent (MCP): https://mcp.touchstoneassay.com/mcp?via=x\n" +
      "Method and data: prints.touchstoneassay.com";
    expect(composeTweetText(print, { postedOn: DATE })).toBe(plain);
    expect(
      composeTweetText(print, {
        classCosts: file([model("m", passed("0.001"))], "2026-11-29"),
        postedOn: DATE,
      }),
    ).toBe(plain);
    expect(composeTweetText(print, { classCosts: file([model("m", none)]), postedOn: DATE })).toBe(
      plain,
    );
  });

  it("fits X's 280 limit in the worst case a day's file can produce, for each class, posted late", async () => {
    // The longest registry id, a price with ten characters at three significant digits (below a millionth of a dollar), a day's full
    // pass count (5 instances a class), a published Dated SIU at its 6 decimal places, and the longest class label.
    const longestId = "mistral-small-3.2-24b-deepinfra";
    const registry = JSON.parse(await readFile(join(registryDir(), "models.json"), "utf-8")) as {
      id: string;
    }[];
    expect(Math.max(...registry.map((m) => m.id.length))).toBeLessThanOrEqual(longestId.length); // a longer id needs this test redone
    const longest = file([model(longestId, passed("0.000000123456", 5, 5))]);
    for (const date of ["2026-11-29", "2026-11-30", "2026-12-01"]) {
      const p = { ...print, print_id: date, date, dated_siu: "0.012345" };
      const text = composeTweetText(p, {
        classCosts: { ...longest, print_id: date },
        postedOn: "2026-12-31",
      });
      expect(text).toContain("Lowest cost per correct answer");
      expect(weightedTweetLength(text)).toBeLessThanOrEqual(TWEET_MAX_WEIGHTED_LENGTH);
    }
  });

  it("counts each link as 23 characters, as X does", () => {
    expect(weightedTweetLength("a https://example.com/a/very/long/path?x=1 b")).toBe(2 + 23 + 2);
    expect(weightedTweetLength("see prints.touchstoneassay.com")).toBe(4 + 23);
    expect(weightedTweetLength("gpt-5.1 and mistral-small-3.2-24b-instruct")).toBe(42);
  });

  it("never uses the words the project rules out", () => {
    const text = composeTweetText(print, { classCosts: f, postedOn: DATE });
    expect(text).not.toMatch(/real-time|oracle|\bpeg\b|backed by|invest/i);
  });
});

describe("the real 2026-11-30 print and its class-cost file", () => {
  it("gives the same-day tweet from the committed data", async () => {
    const real = JSON.parse(await readFile(classCostsPathFor(DATE), "utf-8")) as ClassCostsFile;
    const text = composeTweetText(print, { classCosts: real, postedOn: DATE });
    expect(text).toMatch(
      /^Lowest cost per correct answer on our extraction tasks: [a-z0-9.-]+, \$[0-9.]+ \(\d+\/\d+ passed\)\.$/m,
    );
    expect(weightedTweetLength(text)).toBeLessThanOrEqual(TWEET_MAX_WEIGHTED_LENGTH);
  });
});

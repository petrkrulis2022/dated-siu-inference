import { describe, expect, it } from "vitest";
import { internalReason, isInternalRequest } from "./internal.js";

const h = (entries: Record<string, string>) => new Headers(entries);

describe("isInternalRequest", () => {
  it("marks our tests: the internal header, or one of our own exact agent strings", () => {
    expect(isInternalRequest(h({ "X-Touchstone-Internal": "1" }))).toBe(true);
    expect(isInternalRequest(h({ "User-Agent": "touchstone-internal-test" }))).toBe(true);
    expect(isInternalRequest(h({ "User-Agent": "touchstone-reply-check/1.0" }))).toBe(true);
  });

  it("records what triggered the mark", () => {
    expect(internalReason(h({ "X-Touchstone-Internal": "1" }))).toBe("auto: X-Touchstone-Internal header");
    expect(internalReason(h({ "User-Agent": "touchstone-reply-check/1.0" }))).toBe("auto: User-Agent touchstone-reply-check/1.0");
    expect(internalReason(h({ "User-Agent": "Mozilla/5.0" }))).toBeNull();
  });

  it("leaves every other visitor unmarked", () => {
    expect(isInternalRequest(h({}))).toBe(false);
    expect(isInternalRequest(h({ "X-Touchstone-Internal": "0" }))).toBe(false);
    expect(isInternalRequest(h({ "User-Agent": "Mozilla/5.0 (Macintosh)" }))).toBe(false);
    expect(isInternalRequest(h({ "User-Agent": "my-touchstone-agent/1.0" }))).toBe(false);
  });

  it("does not mark a third party whose agent merely starts with touchstone- (seen 3-4 Dec 2026)", () => {
    expect(isInternalRequest(h({ "User-Agent": "touchstone-probe/0.1 (+https://touchstone.neilkpatel.com) quality-review-bot" }))).toBe(false);
    expect(isInternalRequest(h({ "User-Agent": "touchstone-internal-test-but-not/1.0" }))).toBe(false);
    expect(isInternalRequest(h({ "User-Agent": "touchstone-reply-check/1.0 extra" }))).toBe(false);
  });
});

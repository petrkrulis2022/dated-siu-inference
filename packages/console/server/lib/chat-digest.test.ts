import { describe, expect, it } from "vitest";
import { CHAT_COSTS_TODAY_SQL, CHAT_TODAY_SQL } from "./chat-digest.js";

describe("the Chat analytics figures", () => {
  it("count visitors only: every query leaves our internal test chats out", () => {
    // Four sub-queries in the today figures, each filtered; and the cost query.
    expect(CHAT_TODAY_SQL.match(/internal = 0/g)?.length).toBe(4);
    expect(CHAT_COSTS_TODAY_SQL).toContain("internal = 0");
    for (const sql of [CHAT_TODAY_SQL, CHAT_COSTS_TODAY_SQL]) expect(sql).toMatch(/^SELECT /);
  });
});

import type { EventCache } from "./cache.js";
import type { EventsStatus } from "./events-status.js";

export type { EventsStatus } from "./events-status.js";

const count = (c: EventCache): EventsStatus["events"] => ({
  opened: c.events.opened.length,
  settled: c.events.settled.length,
  expired: c.events.expired.length,
  print_posted: c.events.printPosted.length,
});

/**
 * Indexes new contract events, or, when that fails (the Base Sepolia explorer answering 524 or
 * not at all, as it did all day on 2026-11-30 and blocked every console build), keeps the events
 * already cached and says so, instead of failing the whole build (owner's decision, 2026-11-30).
 * Prints, models, payments and health do not depend on the explorer and are built as usual.
 */
/** The longest a build waits for the explorer before it keeps the cached events. */
export const INDEX_DEADLINE_MS = 180_000;

export async function indexOrKeepCached(
  index: () => Promise<EventCache>,
  cached: EventCache,
  now: () => Date,
  deadlineMs = INDEX_DEADLINE_MS,
): Promise<{ cache: EventCache; status: EventsStatus }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`the explorer did not finish within ${deadlineMs / 1000} s`)),
        deadlineMs,
      );
    });
    const cache = await Promise.race([index(), deadline]);
    return {
      cache,
      status: {
        status: "fresh",
        built_at: now().toISOString(),
        last_indexed_block: cache.lastIndexedBlock,
        events: count(cache),
      },
    };
  } catch (e) {
    const reason = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);
    return {
      cache: cached,
      status: {
        status: "explorer_unavailable",
        built_at: now().toISOString(),
        last_indexed_block: cached.lastIndexedBlock,
        events: count(cached),
        reason,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

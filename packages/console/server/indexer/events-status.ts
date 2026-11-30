/**
 * Whether a console build's contract events are fresh, and if not, why and as of when. Shown on every
 * console page (web/src/App.tsx) so a stale Activity view is never mistaken for a quiet chain. Types
 * only, with no imports, so the browser bundle can use it (./fallback.ts builds it, in Node).
 */
export interface EventsStatus {
  status: "fresh" | "explorer_unavailable";
  /** When this build ran. */
  built_at: string;
  /** The last block indexed per contract in the events this build shows ("0": none). */
  last_indexed_block: { escrow: string; attestation: string };
  /** How many events this build shows, by kind. */
  events: { opened: number; settled: number; expired: number; print_posted: number };
  /** Why the events could not be refreshed; absent when fresh. Never more than a short line. */
  reason?: string;
}

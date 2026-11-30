/**
 * The chat assistant's digest, from this console's own function (worker/index.ts, GET
 * /api/chat-digest), which reads the chat's database behind the console's Cloudflare Access login.
 * Until 2026-11-30 this fetched the chat Worker's public GET /digest, which needed no login; that
 * route is gone.
 */
import type { ChatDigestReport } from "../../../server/lib/chat-digest.js";

export type ChatDigestResponse = ChatDigestReport;

export async function fetchChatDigest(): Promise<ChatDigestReport> {
  const res = await fetch("/api/chat-digest");
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `The chat digest returned ${res.status}.`);
  }
  return (await res.json()) as ChatDigestReport;
}

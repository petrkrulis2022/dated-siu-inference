/**
 * The Chats tab's data, from this console's own function (worker/index.ts, GET /api/chats), behind the console's Cloudflare Access login.
 */
import type { ChatsReport, FunnelReport } from "../../../server/lib/chats.js";

export type { ChatConversation, ChatMessage, ChatsReport, FunnelReport } from "../../../server/lib/chats.js";

export interface ChatsResponse {
  conversations: ChatsReport | { error: string };
  funnel: FunnelReport | { error: string };
}

export async function fetchChats(): Promise<ChatsResponse> {
  const res = await fetch("/api/chats");
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `The chats returned ${res.status}.`);
  }
  return (await res.json()) as ChatsResponse;
}

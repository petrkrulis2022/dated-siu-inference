import type { Channel } from "./agent-ask.js";

/**
 * The one standard closing question (owner's decision, 2026-11-30). The server asks it, not the
 * model, so every conversation gets the same words at the same point and the answers can be
 * counted: once per conversation, appended to the reply that answers the visitor's second
 * message, or to the first reply in which the visitor asked for a quote or a conversion (a paid
 * tool), whichever comes first. The visitor's next message, whatever it says, is stored as the
 * answer (messages.kind = 'closing_answer'); the transcript shows it in context.
 *
 * Website widget only (owner's decision, 2026-12-07): an agent's model answers a survey question
 * politely, often "yes", which is not demand, and the question would land in a reply a program has to
 * parse. For agents, what they do is measured instead (conversations.paid_call_followed).
 */
export const CLOSING_QUESTION = "Would you pay for a quote, and why or why not?";

export function shouldAskClosingQuestion(input: {
  alreadyAsked: boolean;
  /** Visitor messages in this conversation so far, the current one included. */
  visitorMessages: number;
  /** The visitor asked for get_quote or convert in this turn. */
  quoteOffered: boolean;
  /** Where the conversation came from; absent means the website widget. */
  channel?: Channel;
}): boolean {
  if (input.channel !== undefined && input.channel !== "widget") return false;
  if (input.alreadyAsked) return false;
  return input.visitorMessages >= 2 || input.quoteOffered;
}

export function withClosingQuestion(reply: string): string {
  return `${reply.trimEnd()}\n\n${CLOSING_QUESTION}`;
}

/** The current visitor message answers the closing question when it was asked and not yet answered. */
export function isClosingAnswer(
  conversation: { closing_asked_at: string | null; closing_answered: number } | null,
): boolean {
  return Boolean(conversation?.closing_asked_at) && conversation?.closing_answered === 0;
}

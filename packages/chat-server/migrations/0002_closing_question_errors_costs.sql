-- 2026-11-30, owner's go: the server-asked closing question, errors that no longer vanish as a bare
-- 500, and each reply's own cost. Applied by hand like 0001 (this database has no d1_migrations
-- table): `wrangler d1 execute touchstone-chat --remote --file migrations/0002_closing_question_errors_costs.sql`.
-- Additive only: every existing row keeps its values, the new columns read as "not asked", "no
-- error", "a plain message" and "cost not recorded" for rows written before today.

-- When the server asked "Would you pay for a quote, and why or why not?" (src/closing-question.ts);
-- NULL until then. Asked at most once per conversation.
ALTER TABLE conversations ADD COLUMN closing_asked_at TEXT;
-- 1 once the visitor's next message after the question arrived; that message is kind 'closing_answer'.
ALTER TABLE conversations ADD COLUMN closing_answered INTEGER NOT NULL DEFAULT 0;
-- Turns the model could not answer (the friendly error reply was sent instead).
ALTER TABLE conversations ADD COLUMN errors INTEGER NOT NULL DEFAULT 0;

-- 'message' | 'closing_answer' (the visitor's reply to the closing question) | 'error' (the
-- friendly reply sent when the model could not answer).
ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'message';
-- Assistant rows only: that reply's model cost in USD, a decimal string (src/pricing.ts). NULL for
-- visitor rows, for error replies, and for every row before this migration.
ALTER TABLE messages ADD COLUMN cost_usd TEXT;

ALTER TABLE weekly_digests ADD COLUMN closing_asked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE weekly_digests ADD COLUMN closing_answered INTEGER NOT NULL DEFAULT 0;

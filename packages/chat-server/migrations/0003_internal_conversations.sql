-- 2026-12-03, owner's go: our own test chats are kept, labelled internal, never deleted. Applied
-- by hand like 0001 and 0002 (this database has no d1_migrations table):
--   wrangler d1 execute touchstone-chat --remote --file migrations/0003_internal_conversations.sql
-- Additive only: every existing row reads as 0, not internal. Labelling an older conversation is a
-- separate, deliberate UPDATE, done only for conversations the owner confirms were ours.

-- 1 when the conversation's first message came from one of our own tests: the request carried
-- `X-Touchstone-Internal: 1` or a User-Agent starting `touchstone-` (src/internal.ts). Internal
-- conversations are hidden by default in the console, left out of every count and of the weekly
-- digest, and exempt from the 90-day retention cleanup (they hold no visitor's data).
ALTER TABLE conversations ADD COLUMN internal INTEGER NOT NULL DEFAULT 0;
-- Why a conversation is internal, so every label can be checked: for an automatic mark, what
-- triggered it ("auto: X-Touchstone-Internal header", "auto: User-Agent touchstone-..."); for an
-- older conversation labelled by hand, the dated record it rests on (owner's rule, 2026-12-03: a
-- conversation not covered by a dated note of our own testing stays unlabelled). NULL when not internal.
ALTER TABLE conversations ADD COLUMN internal_reason TEXT;

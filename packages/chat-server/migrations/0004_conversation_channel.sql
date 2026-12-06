-- 2026-12-06, owner's go (ask_touchstone, "Option B"): where a conversation came from. Applied by
-- hand like 0001-0003 (this database has no d1_migrations table):
--   wrangler d1 execute touchstone-chat --remote --file migrations/0004_conversation_channel.sql
-- Additive only: every existing row reads 'widget', the website chat, the only channel before this.

-- 'widget': the chat box on the websites. 'mcp': the free ask_touchstone MCP tool. 'rest': the free
-- POST /v1/ask route. The last two arrive from the payment server over a private service binding
-- (src/agent-ask.ts), never from the internet directly.
ALTER TABLE conversations ADD COLUMN channel TEXT NOT NULL DEFAULT 'widget';

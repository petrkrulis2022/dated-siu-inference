-- 2026-12-07 (owner's decision): conversations no longer store an IP hash. The old values were plain
-- SHA-256 hashes, which anyone holding the table could reverse (there are only about 4.3 billion IPv4
-- addresses), and nothing read them. New conversations write NULL; this clears the old ones. The keyed
-- hash now lives only in the KV rate-limit counters, which expire within about a day.
UPDATE conversations SET ip_hash = NULL WHERE ip_hash IS NOT NULL;

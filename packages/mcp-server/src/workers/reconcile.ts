/**
 * Daily reconciliation (owner's follow-up 5, 2026-12-02): fills in each Gateway payment's settlement
 * batch transaction, so every logged payment traces to a chain transaction.
 *
 * Circle's Gateway settles Nanopayments in batches, so when a paid call is served only the Gateway
 * transfer id is known (the settlement log's `reference`), and `batch_tx` starts empty. Circle's
 * transfer record, `GET /v1/x402/transfers/{id}`, later carries `txHash` once the batch has settled
 * on chain (status `completed`). The lookup needs no credential. Found 2026-12-02 by reconciling the
 * three internal Arc payments of 2026-11-26 by hand: all three settled in Arc transaction 0x38ae…e1d7.
 *
 * Payments settled by Coinbase's facilitator or this server already carry their chain transaction
 * in `reference`; only `gateway-batched` rows need this. It updates nothing but `batch_tx`, the
 * column built for it, and only where it is still empty. Never throws: it reports what it did.
 */

/** wrangler.jsonc's daily cron for this job (the scheduled handler in ./index.ts branches on it). */
export const DAILY_RECONCILE_CRON = "37 3 * * *";

export const GATEWAY_API_MAINNET = "https://gateway-api.circle.com/v1";
export const GATEWAY_API_TESTNET = "https://gateway-api-testnet.circle.com/v1";

/** Circle's mainnet networks; any other network's transfers live on the testnet API. */
const MAINNET_NETWORKS = new Set(["eip155:8453", "eip155:5042"]);

/** Payments younger than this are left for the next run: Gateway has not batched them yet. */
const MIN_AGE_MS = 15 * 60_000;
/** At most this many lookups per run, well inside a Worker's subrequest limit. */
export const RECONCILE_BATCH = 200;

export const UNRECONCILED_SQL =
  "SELECT id, network, reference FROM settlements WHERE route = 'gateway-batched' " +
  "AND (batch_tx IS NULL OR batch_tx = '') AND reference <> '' AND at < ?1 ORDER BY id LIMIT ?2";

export const FILL_BATCH_TX_SQL =
  "UPDATE settlements SET batch_tx = ?1 WHERE id = ?2 AND (batch_tx IS NULL OR batch_tx = '')";

interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      all<T>(): Promise<{ results: T[] }>;
      run(): Promise<unknown>;
    };
  };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ReconcileResult {
  checked: number;
  filled: number;
  /** Not settled on chain yet (received, batched or confirmed): retried tomorrow. */
  pending: number;
  /** Circle reports the transfer failed: worth a human look. */
  failed: string[];
  /** Lookups that errored (network, 404, unreadable): retried tomorrow. */
  errors: number;
}

export async function reconcileGatewayBatches(
  db: D1Like | undefined,
  options: { fetch?: FetchLike; now?: Date } = {},
): Promise<ReconcileResult> {
  const result: ReconcileResult = { checked: 0, filled: 0, pending: 0, failed: [], errors: 0 };
  if (!db) return result;
  const doFetch: FetchLike = options.fetch ?? ((i, init) => fetch(i, init));
  const cutoff = new Date((options.now ?? new Date()).getTime() - MIN_AGE_MS).toISOString();

  let rows: { id: number; network: string; reference: string }[];
  try {
    rows = (
      await db.prepare(UNRECONCILED_SQL).bind(cutoff, RECONCILE_BATCH).all<{ id: number; network: string; reference: string }>()
    ).results;
  } catch {
    console.error("reconcile: the settlement database could not be read");
    result.errors++;
    return result;
  }

  for (const row of rows) {
    result.checked++;
    const api = MAINNET_NETWORKS.has(row.network) ? GATEWAY_API_MAINNET : GATEWAY_API_TESTNET;
    try {
      const r = await doFetch(`${api}/x402/transfers/${encodeURIComponent(row.reference)}`);
      if (!r.ok) {
        result.errors++;
        continue;
      }
      const t = (await r.json()) as { status?: unknown; txHash?: unknown };
      if (t.status === "failed") {
        result.failed.push(row.reference);
        continue;
      }
      if (t.status !== "completed" || typeof t.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(t.txHash)) {
        result.pending++;
        continue;
      }
      await db.prepare(FILL_BATCH_TX_SQL).bind(t.txHash, row.id).run();
      result.filled++;
    } catch {
      result.errors++;
    }
  }
  console.log(
    `reconcile: checked ${result.checked}, filled ${result.filled}, pending ${result.pending}, failed ${result.failed.length}, errors ${result.errors}`,
  );
  return result;
}

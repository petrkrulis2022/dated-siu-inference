import { decodeEventLog, type AbiEvent, type Hex } from "viem";

/**
 * Reads a contract's event history from a Blockscout explorer instead of scanning blocks over RPC.
 *
 * Why (2026-11-28): the console's RPC scan (indexer/index.ts's scanRange) asks for 10 blocks per
 * request, the most Alchemy's free tier allows, and no free RPC accepts more, or keeps the history
 * back to the deployment block. Base Sepolia has grown about 18 million blocks since the console
 * last finished, which is about 1.8 million requests: far beyond the 20 minutes a Pages build gets,
 * so the console's data stopped at 22 September. Blockscout's logs-by-address endpoint returns a
 * contract's whole history in a few pages, newest first, with each log's raw topics and data (decoded
 * here with the contract's own event definitions) and its block time.
 */

export interface FetchedLog {
  eventName: string;
  args: Record<string, unknown>;
  blockNumber: bigint;
  transactionHash: Hex;
  /** The log's block time as an ISO-8601 string, from the explorer. */
  timestamp: string;
  /** The log's position in its block, for ordering logs that share one. */
  logIndex: number;
}

export interface FetchBlockscoutLogsOptions {
  /** The explorer's root, e.g. https://base-sepolia.blockscout.com (deployment.network.explorer). */
  baseUrl: string;
  address: string;
  events: readonly AbiEvent[];
  fromBlock: bigint;
  toBlock: bigint;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxPages?: number;
}

interface ExplorerLog {
  block_number?: number | string | null;
  block_timestamp?: string | null;
  transaction_hash?: string | null;
  index?: number | null;
  topics?: (string | null)[] | null;
  data?: string | null;
}

interface ExplorerPage {
  items?: ExplorerLog[];
  next_page_params?: Record<string, string | number> | null;
}

const MAX_RETRIES = 6;
export const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_PAGES = 500;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function getPage(
  url: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
): Promise<ExplorerPage> {
  for (let attempt = 0; ; attempt++) {
    // A request the explorer never answers is abandoned after REQUEST_TIMEOUT_MS rather than
    // held for minutes (found 2026-11-30: base-sepolia.blockscout.com answered nothing at all).
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.ok) {
      const json = (await res.json()) as ExplorerPage;
      if (!Array.isArray(json.items)) throw new Error(`explorer answered without an items list: ${url}`);
      return json;
    }
    // A busy or failing explorer is retried with a growing pause; a client error cannot improve.
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= MAX_RETRIES) throw new Error(`explorer ${url} answered ${res.status}`);
    await sleep(Math.min(500 * 2 ** attempt, 10_000));
  }
}

/** The contract's logs for `events` between fromBlock and toBlock, oldest first. */
export async function fetchBlockscoutLogs(opts: FetchBlockscoutLogsOptions): Promise<FetchedLog[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const root = `${opts.baseUrl.replace(/\/+$/, "")}/api/v2/addresses/${opts.address}/logs`;
  const found: FetchedLog[] = [];

  let query = "";
  for (let page = 0; ; page++) {
    if (page >= maxPages) throw new Error(`explorer paging did not end within ${maxPages} pages: ${root}`);
    const body = await getPage(root + query, fetchImpl, sleep);
    let reachedOlder = false;
    for (const item of body.items ?? []) {
      if (item.block_number === undefined || item.block_number === null) continue;
      const block = BigInt(item.block_number);
      if (block < opts.fromBlock) {
        reachedOlder = true;
        continue;
      }
      if (block > opts.toBlock) continue;
      const topics = (item.topics ?? []).filter((t): t is string => typeof t === "string");
      let decoded: { eventName?: string; args?: unknown };
      try {
        decoded = decodeEventLog({
          abi: opts.events as AbiEvent[],
          data: (item.data ?? "0x") as Hex,
          topics: topics as [Hex, ...Hex[]],
        });
      } catch {
        continue; // a log of an event this indexer does not decode
      }
      if (!decoded.eventName || !decoded.args || !item.transaction_hash)
        throw new Error(`explorer log at block ${block} has no event name, arguments or transaction hash`);
      if (!item.block_timestamp) throw new Error(`explorer log at block ${block} has no block timestamp`);
      found.push({
        eventName: decoded.eventName,
        args: decoded.args as Record<string, unknown>,
        blockNumber: block,
        transactionHash: item.transaction_hash as Hex,
        timestamp: new Date(item.block_timestamp).toISOString(),
        logIndex: item.index ?? 0,
      });
    }
    // Logs come newest first: once one is older than the range, every later one is too.
    if (reachedOlder || !body.next_page_params) break;
    query = `?${new URLSearchParams(Object.entries(body.next_page_params).map(([k, v]) => [k, String(v)])).toString()}`;
  }

  return found.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}

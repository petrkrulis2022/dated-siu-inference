import { useEffect, useState } from "react";
import { api, type ConfigResponse, type HealthResponse } from "../lib/api.js";
import { ExplorerLink } from "../components/ExplorerLink.js";

/** Shortens a decimal string to at most `dp` decimals without going through a float. */
function shortDecimal(value: string, dp = 6): string {
  const [whole, frac = ""] = value.split(".");
  const kept = frac.slice(0, dp).replace(/0+$/, "");
  return kept ? `${whole}.${kept}` : whole!;
}

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function HealthPanel({ config }: { config: ConfigResponse | null }): React.JSX.Element {
  const [data, setData] = useState<HealthResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .health()
      .then(setData)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  if (error) return <div className="panel bad">{error}</div>;
  if (!data) return <div className="panel muted">Loading…</div>;

  const stale = data.staleProvisionalPrints.length;

  return (
    <div className="panel">
      <h2>Health</h2>

      <div className="stat-row">
        <div className="stat">
          <div className="value">{data.latestPrint?.print_id ?? "—"}</div>
          <div className="label">Latest print</div>
        </div>
      </div>

      <h3>Gas for anchoring</h3>
      {data.gasBalances.length === 0 ? (
        <p className="empty">No balances were read.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Chain</th>
              <th>Paid by</th>
              <th>Balance</th>
              <th>Needs at least</th>
            </tr>
          </thead>
          <tbody>
            {data.gasBalances.map((g) => (
              <tr key={g.chain}>
                <td>
                  {g.chainLabel}
                  <div className="muted">{g.note}</div>
                </td>
                <td title={g.address}>
                  {g.role} {shortAddress(g.address)}
                </td>
                <td className={g.balance === null ? "muted" : g.low ? "bad" : "ok"}>
                  {g.balance === null ? "could not read" : `${shortDecimal(g.balance)} ${g.symbol}`}
                </td>
                <td>{g.minBalance === null ? "—" : `${g.minBalance} ${g.symbol}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted">
        As of the last console build (every daily print rebuilds it), not live.
      </p>

      <h3>Gate failures in latest print</h3>
      {data.gateFailuresInLatestPrint.length === 0 ? (
        <p className="empty">None.</p>
      ) : (
        <ul>
          {data.gateFailuresInLatestPrint.map((f, i) => (
            <li key={i} className="bad">
              {f.model_id}: {f.reason}
            </li>
          ))}
        </ul>
      )}

      <h3>Subsidised prices</h3>
      {data.subsidisedModels.length === 0 ? (
        <p className="empty">None flagged.</p>
      ) : (
        <ul>
          {data.subsidisedModels.map((m) => (
            <li key={m.model_id} className="warn">
              {m.model_id}: ${m.price_in_usd_per_1m}/${m.price_out_usd_per_1m} per 1M
            </li>
          ))}
        </ul>
      )}

      <h3>Price snapshot</h3>
      <p className={data.priceSnapshotIsStale ? "warn" : "ok"}>
        {data.priceSnapshotTimestamp
          ? `${data.priceSnapshotTimestamp}${data.priceSnapshotIsStale ? " — older than the latest print" : " — current"}`
          : "No price snapshot found."}
      </p>

      <h3>Anchors per chain</h3>
      {data.anchorChains.length === 0 ? (
        <p className="empty">No anchors recorded.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Chain</th>
              <th>Prints anchored</th>
              <th>First</th>
              <th>Latest</th>
              <th>Missing</th>
            </tr>
          </thead>
          <tbody>
            {data.anchorChains.map((c) => (
              <tr key={c.chain}>
                <td>{c.chainLabel}</td>
                <td>{c.anchoredCount}</td>
                <td>{c.firstAnchored ?? "—"}</td>
                <td>{c.latestAnchored ?? "—"}</td>
                <td className={c.missingCount > 0 ? "bad" : "ok"}>{c.missingCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data.unanchoredPrints.length === 0 ? (
        <p className="ok">No missing anchors.</p>
      ) : (
        <details>
          <summary className="bad">{data.unanchoredPrints.length} missing anchor(s)</summary>
          <ul>
            {data.unanchoredPrints.map((p) => (
              <li key={`${p.print_id}-${p.chain}`} className="bad">
                {p.print_id} — {p.chainLabel}: {p.anchorStatus}
              </li>
            ))}
          </ul>
        </details>
      )}

      <h3>Reconciliation</h3>
      <p className={stale > 0 ? "warn" : "ok"}>
        {data.reconciledPrintCount === 0
          ? `No print has been reconciled against provider invoices yet. ${stale} print(s) are older than the ${data.reconciliationWindowDays}-day window.`
          : `${data.reconciledPrintCount} print(s) reconciled. ${stale} print(s) older than the ${data.reconciliationWindowDays}-day window are not.`}
      </p>
      <p className="muted">
        A print is final only once its reconciliation record exists (methodology §7); until then it
        stays provisional.
      </p>
      {stale > 0 && (
        <details>
          <summary>Show the {stale} print(s)</summary>
          <ul>
            {data.staleProvisionalPrints.map((p) => (
              <li key={p.print_id} className="warn">
                {p.print_id} — {p.daysSincePublished} days provisional
              </li>
            ))}
          </ul>
        </details>
      )}

      {config && (
        <p className="muted">
          Primary anchor contract (Base Sepolia):{" "}
          <ExplorerLink
            config={config}
            kind="address"
            value={config.attestationAddress}
            label="TouchstoneAttestation"
          />
        </p>
      )}
    </div>
  );
}

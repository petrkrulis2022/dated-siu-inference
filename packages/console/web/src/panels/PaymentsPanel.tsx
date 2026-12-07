import { useEffect, useState } from "react";
import { api } from "../lib/api.js";
import type { Group, PaymentLine, PaymentsReport } from "../../../server/lib/payments.js";

/**
 * Mainnet paid calls, read live from the settlement log by the console's one function
 * (worker/index.ts), so this tab is current without a rebuild. The class comes from wallet_labels:
 * our own wallets are "internal", wallets we fund are "campaign", and every other wallet is
 * "unlabelled", never "sale", until the owner confirms it (owner's rule, 2026-12-02).
 */

const EXPLORERS: Record<string, string> = {
  Base: "https://basescan.org",
  Arc: "https://explorer.arc.io",
  "Base Sepolia": "https://sepolia.basescan.org",
  "Arc Testnet": "https://testnet.arcscan.app",
};

function Tx({ line }: { line: PaymentLine }): React.JSX.Element {
  if (!line.tx) {
    return <span className="muted">{line.route === "gateway-batched" ? "batch pending" : "—"}</span>;
  }
  const base = EXPLORERS[line.chain];
  return base ? (
    <a href={`${base}/tx/${line.tx}`} target="_blank" rel="noreferrer" title={line.tx}>
      {shorten(line.tx)}
    </a>
  ) : (
    <span title={line.tx}>{shorten(line.tx)}</span>
  );
}

const ROUTE_LABELS: Record<string, string> = {
  "gateway-batched": "Circle Gateway",
  facilitator: "Coinbase (plain USDC)",
  "self-settled": "self-settled",
};

function shorten(value: string): string {
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
}

function Payer({ line }: { line: PaymentLine }): React.JSX.Element {
  const base = EXPLORERS[line.chain];
  return base ? (
    <a href={`${base}/address/${line.payer}`} target="_blank" rel="noreferrer" title={line.payer}>
      {shorten(line.payer)}
    </a>
  ) : (
    <span title={line.payer}>{shorten(line.payer)}</span>
  );
}

function GroupTable({ title, groups, firstColumn }: { title: string; groups: Group[]; firstColumn: string }): React.JSX.Element {
  return (
    <div>
      <h3>{title}</h3>
      {groups.length === 0 ? (
        <p className="empty">None yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>{firstColumn}</th>
              <th>Paid calls</th>
              <th>USDC</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.key}>
                <td>{g.label}</td>
                <td>{g.calls}</td>
                <td>{g.usdc}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function PaymentsPanel(): React.JSX.Element {
  const [data, setData] = useState<PaymentsReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .payments()
      .then(setData)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  if (error)
    return (
      <div className="panel">
        <h2>Payments</h2>
        <p className="bad">{error}</p>
        <p className="muted">
          This tab reads the live payment log through the deployed console. It does not work in the
          local dev server, and a preview deployment is not connected to the log.
        </p>
      </div>
    );
  if (!data) return <div className="panel muted">Loading…</div>;

  const callsOf = (key: string) => data.mainnet.byTraffic.find((g) => g.key === key)?.calls ?? 0;
  const unlabelled = callsOf("unlabelled");
  const sales = callsOf("sale");
  const checks = callsOf("verifier");
  const notDelivered = (data.undelivered ?? []).filter((u) => u.status === "paid_not_delivered").length;
  const days = data.mainnet.byDay.filter((d) => d.calls > 0).reverse();

  return (
    <div className="panel">
      <h2>Payments</h2>
      <p className="muted">
        Mainnet paid calls, live from the settlement log as of {data.generatedAt.slice(0, 19).replace("T", " ")} UTC.
        Amounts are exact. The class comes from our wallet labels: our own wallets are <code>internal</code>,
        wallets we fund are <code>campaign</code>, third-party services that pay once to check delivery are{" "}
        <code>verifier</code> (paid delivery checks, never sales), and any other wallet is <code>unlabelled</code> until it
        is confirmed. Only a confirmed buyer shows as <code>sale</code>.
      </p>

      {data.truncated && (
        <p className="bad">The log is longer than the {data.rowsRead} rows read: these totals are partial.</p>
      )}
      {(data.skipped.unknownNetwork > 0 || data.skipped.badAmount > 0) && (
        <p className="bad">
          Left out of every figure: {data.skipped.unknownNetwork} payment(s) on an unknown network
          {data.skipped.networks.length > 0 ? ` (${data.skipped.networks.join(", ")})` : ""} and{" "}
          {data.skipped.badAmount} with an unreadable amount.
        </p>
      )}

      <div className="stat-row">
        <div className="stat">
          <div className="value">{data.mainnet.calls}</div>
          <div className="label">Mainnet paid calls</div>
        </div>
        <div className="stat">
          <div className="value">{data.mainnet.usdc}</div>
          <div className="label">USDC received</div>
        </div>
        <div className="stat">
          <div className={`value ${unlabelled > 0 ? "warn" : "muted"}`}>{unlabelled}</div>
          <div className="label">From unlabelled wallets (to confirm)</div>
        </div>
        <div className="stat">
          <div className={`value ${sales > 0 ? "ok" : "muted"}`}>{sales}</div>
          <div className="label">Confirmed sales</div>
        </div>
        <div className="stat">
          <div className="value muted">{checks}</div>
          <div className="label">Paid delivery checks</div>
        </div>
        <div className="stat">
          <div className={`value ${notDelivered > 0 ? "warn" : "muted"}`}>{notDelivered}</div>
          <div className="label">Paid without a result (to refund)</div>
        </div>
        <div className="stat">
          <div className="value">{data.mainnet.lastAt ? data.mainnet.lastAt.slice(0, 16).replace("T", " ") : "—"}</div>
          <div className="label">Last payment (UTC)</div>
        </div>
      </div>

      <GroupTable title="Who paid" groups={data.mainnet.byTraffic} firstColumn="Class" />
      <GroupTable title="Which listing brought them" groups={data.mainnet.byVia} firstColumn="Listing (?via=)" />
      <GroupTable title="Tool" groups={data.mainnet.byTool} firstColumn="Tool" />
      <GroupTable title="Network" groups={data.mainnet.byNetwork} firstColumn="Chain" />
      <GroupTable title="Last 30 days (days with payments)" groups={days} firstColumn="Day (UTC)" />

      {(data.undelivered ?? []).length > 0 && (
        <>
          <h3>Paid without a result</h3>
          <p className="muted">
            Payments that settled but whose result was not served, because the payment could not be confirmed in time.
            The payment server re-checks each on the chain every 15 minutes; a refund is recorded by hand.
          </p>
          <table>
            <thead>
              <tr>
                <th>Noticed (UTC)</th>
                <th>Amount</th>
                <th>Payer</th>
                <th>Status</th>
                <th>Transaction</th>
                <th>Refund</th>
              </tr>
            </thead>
            <tbody>
              {(data.undelivered ?? []).map((u) => (
                <tr key={u.tx}>
                  <td>{u.noticedAt.slice(0, 16).replace("T", " ")}</td>
                  <td>{u.usdc} USDC</td>
                  <td>
                    <code>{u.payer}</code>
                  </td>
                  <td>{u.status.replace(/_/g, " ")}</td>
                  <td>
                    <code>{u.tx}</code>
                  </td>
                  <td>{u.refundTx ? <code>{u.refundTx}</code> : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h3>Latest payments</h3>
      {data.latest.length === 0 ? (
        <p className="empty">No payments yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Time (UTC)</th>
              <th>Chain</th>
              <th>Tool</th>
              <th>Amount</th>
              <th>Payer</th>
              <th>Class</th>
              <th>Route</th>
              <th>Transaction</th>
              <th>Listing</th>
            </tr>
          </thead>
          <tbody>
            {data.latest.map((l) => (
              <tr key={l.id} className={l.mainnet ? undefined : "muted"}>
                <td>{l.at.slice(0, 19).replace("T", " ")}</td>
                <td>{l.chain}</td>
                <td>{l.tool}</td>
                <td>
                  {l.amount} {l.asset}
                </td>
                <td>
                  <Payer line={l} />
                </td>
                <td>{l.class}</td>
                <td>{ROUTE_LABELS[l.route] ?? l.route}</td>
                <td>
                  <Tx line={l} />
                </td>
                <td>{l.via ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted">Greyed rows are testnet payments, which are not in the figures above.</p>

      {data.testnet.calls > 0 && (
        <>
          <h3>Testnet (not counted above)</h3>
          <table>
            <thead>
              <tr>
                <th>Network</th>
                <th>Paid calls</th>
                <th>Amount</th>
              </tr>
            </thead>
            <tbody>
              {data.testnet.byNetwork.map((n) => (
                <tr key={n.network}>
                  <td>{n.chain}</td>
                  <td>{n.calls}</td>
                  <td>
                    {n.amount} {n.asset}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

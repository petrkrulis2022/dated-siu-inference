import { useEffect, useState } from "react";
import { api, type ConfigResponse } from "./lib/api.js";
import { SeriesPanel } from "./panels/SeriesPanel.js";
import { PrintsPanel } from "./panels/PrintsPanel.js";
import { ModelsPanel } from "./panels/ModelsPanel.js";
import { ActivityPanel } from "./panels/ActivityPanel.js";
import { QuotedVsPaidPanel } from "./panels/QuotedVsPaidPanel.js";
import { HealthPanel } from "./panels/HealthPanel.js";
import { ChatAnalyticsPanel } from "./panels/ChatAnalyticsPanel.js";
import { ChatsPanel } from "./panels/ChatsPanel.js";
import { ArcDemoPanel } from "./panels/ArcDemoPanel.js";
import { PaymentsPanel } from "./panels/PaymentsPanel.js";

const TABS = [
  { id: "series", label: "Series" },
  { id: "prints", label: "Prints" },
  { id: "models", label: "Models" },
  { id: "payments", label: "Payments" },
  // The id stays "activity"; the label says what the tab is (owner, 2026-12-06): our own lab and demo agents on a test network.
  { id: "activity", label: "Testnet escrow" },
  { id: "quoted-vs-paid", label: "Quoted vs paid" },
  { id: "health", label: "Health" },
  { id: "chats", label: "Chats" },
  { id: "chat", label: "Chat analytics" },
  { id: "arc-demo", label: "Arc live demo" },
] as const;

type TabId = (typeof TABS)[number]["id"];

export function App(): React.JSX.Element {
  const [tab, setTab] = useState<TabId>("series");
  const [config, setConfig] = useState<ConfigResponse | null>(null);

  useEffect(() => {
    api
      .config()
      .then(setConfig)
      .catch(() => setConfig(null));
  }, []);

  return (
    <div className="app">
      <div className="banner">
        Touchstone Assay operator console — read-only, localhost-only. Never writes to{" "}
        <code>data/</code>, never signs, never sends a transaction — with one deliberate
        exception: the "Arc live demo" tab, whose buttons call already-deployed Cloudflare Workers
        that do sign and send real Arc Testnet transactions. No key or wallet client lives in this
        app; every other tab stays exactly as read-only as this banner says.
        {config ? ` Chain: ${config.chainName} (${config.chainId}).` : ""}
        {config?.eventsStatus ? ` Built ${config.eventsStatus.built_at.slice(0, 16).replace("T", " ")} UTC.` : ""}
      </div>
      {config?.eventsStatus?.status === "explorer_unavailable" && (
        <div className="banner bad">
          Contract events could not be refreshed when this console was built: the explorer did not
          answer ({config.eventsStatus.reason}). Testnet escrow and Quoted vs paid show the events cached
          up to block {config.eventsStatus.last_indexed_block.escrow} (escrow) and{" "}
          {config.eventsStatus.last_indexed_block.attestation} (attestation)
          {config.eventsStatus.last_indexed_block.escrow === "0" &&
          config.eventsStatus.last_indexed_block.attestation === "0"
            ? ", which is none"
            : ""}
          . Prints, models, payments and health are current.
        </div>
      )}

      <div className="tabs">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`tab${tab === t.id ? " active" : ""}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "series" && <SeriesPanel />}
      {tab === "prints" && <PrintsPanel config={config} />}
      {tab === "models" && <ModelsPanel />}
      {tab === "payments" && <PaymentsPanel />}
      {tab === "activity" && <ActivityPanel config={config} />}
      {tab === "quoted-vs-paid" && <QuotedVsPaidPanel config={config} />}
      {tab === "health" && <HealthPanel config={config} />}
      {tab === "chats" && <ChatsPanel />}
      {tab === "chat" && <ChatAnalyticsPanel />}
      {tab === "arc-demo" && <ArcDemoPanel />}
    </div>
  );
}

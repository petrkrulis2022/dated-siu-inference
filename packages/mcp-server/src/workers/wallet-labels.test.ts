import { describe, expect, it } from "vitest";
import {
  WALLET_LABELS,
  WALLET_LABELS_SCHEMA,
  WALLET_LABELS_V2_MIGRATION,
  labelForPayer,
  trafficSummary,
  walletLabelsSyncSql,
  type LabelledWallet,
} from "./wallet-labels.js";

const TREASURY = "0xB514882859f43DbF3df664C899D707f649E0CF4A";
const TEST_BUYER = "0x22e2F3427FfBf5d453649824C7bfCB6c8F12d743";
const OUTSIDE = "0x1111111111111111111111111111111111111111";
const FOUNDRY_DEFAULT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

describe("WALLET_LABELS", () => {
  it("lists each Touchstone-controlled wallet once, as a valid address with a reason", () => {
    const seen = new Set<string>();
    for (const w of WALLET_LABELS) {
      expect(w.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(["internal", "campaign", "verifier", "confirmed"]).toContain(w.label);
      expect(w.note.length).toBeGreaterThan(3);
      expect(w.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(seen.has(w.address.toLowerCase())).toBe(false);
      seen.add(w.address.toLowerCase());
    }
    expect(seen.has(TEST_BUYER.toLowerCase())).toBe(true);
    expect(seen.has(TREASURY.toLowerCase())).toBe(true);
  });

  it("labels a verifier only with the checker's own words in the note, and confirms no buyer yet", () => {
    const verifiers = WALLET_LABELS.filter((w) => w.label === "verifier");
    expect(verifiers.map((w) => w.address.toLowerCase())).toEqual([
      "0xc9c7b38c0942914fc8ea12063bc92dcd3b581670",
      "0xa1d1c0cf717402ff3651aa4873ccf96410b01978",
    ]);
    for (const w of verifiers) {
      expect(w.note).toMatch(/agent string '[^']+'/);
      expect(w.note).toMatch(/not a sale/);
    }
    // "confirmed" is only ever given on the owner's word: no wallet carries it yet.
    expect(WALLET_LABELS.some((w) => w.label === "confirmed")).toBe(false);
  });

  it("widens the live table to the four labels in one migration that keeps every row and the view", () => {
    expect(WALLET_LABELS_V2_MIGRATION).toContain("CHECK (label IN ('internal', 'campaign', 'verifier', 'confirmed'))");
    expect(WALLET_LABELS_V2_MIGRATION).toContain("INSERT INTO wallet_labels_v2 (address, label, note, since) SELECT address, label, note, since FROM wallet_labels;");
    expect(WALLET_LABELS_V2_MIGRATION).toContain("CREATE VIEW settlements_classified");
    expect(WALLET_LABELS_SCHEMA).toContain("'verifier', 'confirmed'");
  });

  it("lists the wallets that anchor prints on mainnet, so none of them can be mistaken for a buyer", () => {
    const anchoring = {
      "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a": /publisher/i,
      "0x4806FaC1AEECb4Ff14330104bC27Af2d0a364bC1": /spare.*publisher|publisher.*spare/i,
      "0xf1c6F71F7AB35a8BeDBe0e38c389e56C58DFaa04": /relayer/i,
      "0x9778A011F40704E2cDc3b22c3b2484Ce110EC472": /admin/i,
    };
    for (const [address, note] of Object.entries(anchoring)) {
      const wallet = WALLET_LABELS.find((w) => w.address.toLowerCase() === address.toLowerCase());
      expect(wallet, address).toBeDefined();
      expect(wallet!.label).toBe("internal");
      expect(wallet!.note).toMatch(note);
      expect(labelForPayer(address)).toBe("internal");
    }
  });

  it("says nothing about how the admin wallet is held: this list is public", () => {
    const admin = WALLET_LABELS.find((w) => w.address === "0x9778A011F40704E2cDc3b22c3b2484Ce110EC472");
    expect(admin?.note ?? "").not.toMatch(/recovery|phrase|seed|metamask|same/i);
  });

  it("leaves out Foundry's public test account: anyone holds its key, so it is not Touchstone's", () => {
    expect(labelForPayer(FOUNDRY_DEFAULT)).toBe("organic");
  });
});

describe("labelForPayer", () => {
  it("labels by the paying wallet, in any letter case", () => {
    expect(labelForPayer(TEST_BUYER)).toBe("internal");
    expect(labelForPayer(TEST_BUYER.toLowerCase())).toBe("internal");
    expect(labelForPayer(OUTSIDE)).toBe("organic");
  });

  it("knows campaign wallets apart from internal ones", () => {
    const labels: LabelledWallet[] = [
      ...WALLET_LABELS,
      {
        address: OUTSIDE,
        label: "campaign",
        note: "allowance-funded test agent",
        since: "2026-12-01",
      },
    ];
    expect(labelForPayer(OUTSIDE, labels)).toBe("campaign");
  });
});

describe("trafficSummary", () => {
  it("counts a payment from an outside wallet to the treasury as organic, although the treasury is internal", () => {
    // Internal means the PAYER. The treasury receives every payment; excluding on it would
    // exclude all revenue. A row carries only the payer, and that is all that is consulted.
    const s = trafficSummary([{ payer: OUTSIDE, network: "eip155:8453", amount: "1000" }]);
    expect(s.organic).toEqual({ payments: 1, amountByNetwork: { "eip155:8453": "1000" } });
    expect(s.internal.payments).toBe(0);
  });

  it("reports internal and campaign payments separately from organic ones, never dropping them", () => {
    const labels: LabelledWallet[] = [
      ...WALLET_LABELS,
      { address: OUTSIDE, label: "campaign", note: "bounty-funded agent", since: "2026-12-01" },
    ];
    const other = "0x2222222222222222222222222222222222222222";
    const s = trafficSummary(
      [
        { payer: TEST_BUYER.toLowerCase(), network: "eip155:8453", amount: "1000" },
        { payer: TEST_BUYER, network: "eip155:5042", amount: "1000" },
        { payer: OUTSIDE, network: "eip155:8453", amount: "1000" },
        { payer: other, network: "eip155:8453", amount: "1000" },
        { payer: other, network: "eip155:8453", amount: "10000" },
      ],
      labels,
    );
    expect(s.internal).toEqual({
      payments: 2,
      amountByNetwork: { "eip155:8453": "1000", "eip155:5042": "1000" },
    });
    expect(s.campaign).toEqual({ payments: 1, amountByNetwork: { "eip155:8453": "1000" } });
    expect(s.organic).toEqual({ payments: 2, amountByNetwork: { "eip155:8453": "11000" } });
  });
});

describe("the D1 side", () => {
  it("classifies in SQL by the payer alone, lowercased, defaulting to organic", () => {
    expect(WALLET_LABELS_SCHEMA).toMatch(/lower\(s\.payer\)/);
    expect(WALLET_LABELS_SCHEMA).toMatch(/'organic'/);
    expect(WALLET_LABELS_SCHEMA).not.toMatch(/pay_?to|payee|treasury/i);
  });

  it("syncs the list into D1 with lowercased addresses, quoting safely", () => {
    const sql = walletLabelsSyncSql([
      {
        address: TEST_BUYER,
        label: "internal",
        note: "test buyer's 'own' wallet",
        since: "2026-11-26",
      },
    ]);
    expect(sql).toContain(`'${TEST_BUYER.toLowerCase()}'`);
    expect(sql).toContain("'test buyer''s ''own'' wallet'");
    expect(sql).toMatch(/^DELETE FROM wallet_labels;/);
  });
});

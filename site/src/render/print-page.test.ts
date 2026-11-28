import { describe, expect, it } from "vitest";
import type { Print } from "@touchstone/sdk";
import { classifyCorrectionNote, renderPrintPage } from "./print-page.js";

function basePrint(overrides: Partial<Print> = {}): Print {
  return {
    version: "SIU-2026a",
    print_id: "2026-08-15",
    date: "2026-08-15",
    status: "provisional",
    basket_costs: [{ model_id: "A", cost_usd: "0.001" }],
    weights: { source: "equal", values: [{ model_id: "A", weight: "1" }] },
    dated_siu: "0.0019",
    exchange_rate_table: [
      { model_id: "A", usd_per_siu: "0.0019", spread_to_index: "0", siu_per_usd: "526.3" },
    ],
    sensitivity_block: [{ policy_variant: "none", dated_siu: "0.0019", delta: "0" }],
    rounding: {
      dated_siu_dp: 4,
      basket_cost_dp: 6,
      usd_per_siu_dp: 4,
      spread_dp: 4,
      siu_per_usd_dp: 1,
      mode: "ROUND_HALF_UP",
      siu_per_usd_mode: "ROUND_DOWN",
    },
    cost_of_production_usd: "0.06",
    price_snapshot_ref: "snap-1",
    methodology_version: "v0-draft",
    signature: `0x${"ab".repeat(64)}`,
    public_key: `0x${"cd".repeat(33)}`,
    ...overrides,
  } as Print;
}

const RUNS_BASE = "https://github.com/example/repo/tree/main/data/runs";
const CHAIN = {
  attestationAddress: "0xF60701793eD168ffd6e818e1DCcb600393297190",
  publisherAddress: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
  explorerBaseUrl: "https://base-sepolia.blockscout.com",
};

describe("renderPrintPage", () => {
  it("shows a non-alarming, factual note when the price fell", () => {
    const html = renderPrintPage({
      print: basePrint({ print_id: "2026-08-15", date: "2026-08-15", dated_siu: "0.0019" }),
      allPrints: [
        { print_id: "2026-08-14", date: "2026-08-14", status: "provisional", dated_siu: "0.0022" },
        { print_id: "2026-08-15", date: "2026-08-15", status: "provisional", dated_siu: "0.0019" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("▼");
    expect(html).toContain("Cheaper than the previous print");
    expect(html).toContain("expected direction for this index over time");
    // The word "loss" or any red/alarm framing must never appear.
    expect(html.toLowerCase()).not.toMatch(/loss|decline|drop(?!down)|alarm/);
  });

  it("states a rise plainly, without celebratory or alarming language", () => {
    const html = renderPrintPage({
      print: basePrint({ print_id: "2026-08-15", date: "2026-08-15", dated_siu: "0.0025" }),
      allPrints: [
        { print_id: "2026-08-14", date: "2026-08-14", status: "provisional", dated_siu: "0.0019" },
        { print_id: "2026-08-15", date: "2026-08-15", status: "provisional", dated_siu: "0.0025" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("▲");
    expect(html).toContain("More expensive than the previous print");
  });

  it("omits the change note entirely for the first print", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [
        { print_id: "2026-08-15", date: "2026-08-15", status: "provisional", dated_siu: "0.0019" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("change-note");
  });

  it("renders an excluded model as a gap row with its stated reason, not silently dropped", () => {
    const html = renderPrintPage({
      print: basePrint({
        exchange_rate_table: [
          { model_id: "A", usd_per_siu: "0.0019", spread_to_index: "0", siu_per_usd: "526.3" },
          { model_id: "D", excluded_reason: "undefined class: T3 (all instances failed)" },
        ] as Print["exchange_rate_table"],
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("D");
    expect(html).toContain("undefined class: T3");
    expect(html).toMatch(/class="excluded"/);
  });

  it("states the floor is not yet published rather than fabricating one", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("Not yet published");
  });

  it("renders a real floor and market spread when present", () => {
    const html = renderPrintPage({
      print: basePrint({
        floor: { value: "0.0005", notes: "reference config" },
        market_spread: "3.8",
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("$0.0005");
    expect(html).toContain("reference config");
    expect(html).toContain("3.8×");
  });

  it("labels an unanchored (stub) print honestly rather than fabricating a transaction", () => {
    const html = renderPrintPage({
      print: basePrint({
        anchor: { chain: "base", status: "stub", notes: "no on-chain call was made" },
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("not yet anchored");
    expect(html).not.toMatch(/0x0{10,}/); // never a fabricated-looking all-zero hash
  });

  it("links archive entries by print_id, not date — two prints sharing a date never collide", () => {
    // Exactly the real incident: a same-day re-run under a different print_id.
    const html = renderPrintPage({
      print: basePrint({ print_id: "2026-08-22b", date: "2026-08-22" }),
      allPrints: [
        { print_id: "2026-08-22", date: "2026-08-22", status: "provisional", dated_siu: "0.0007" },
        { print_id: "2026-08-22b", date: "2026-08-22", status: "provisional", dated_siu: "0.0014" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain('href="prints/2026-08-22.html"');
    expect(html).not.toContain('href="prints/2026-08-22b.html"'); // current print excluded
  });

  it("links to the raw runs for this print's id", () => {
    const html = renderPrintPage({
      print: basePrint({ print_id: "2026-08-15" }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain(`${RUNS_BASE}/2026-08-15`);
  });

  it("lists every other print as an archive, excluding the current one", () => {
    const html = renderPrintPage({
      print: basePrint({ print_id: "2026-08-15" }),
      allPrints: [
        { print_id: "2026-08-13", date: "2026-08-13", status: "final", dated_siu: "0.0020" },
        { print_id: "2026-08-14", date: "2026-08-14", status: "provisional", dated_siu: "0.0022" },
        { print_id: "2026-08-15", date: "2026-08-15", status: "provisional", dated_siu: "0.0019" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("All prints");
    expect(html).toContain("2026-08-13.html");
    expect(html).toContain("2026-08-14.html");
    // Current print doesn't link to itself in the archive list.
    const archiveSection = html.slice(html.indexOf("All prints"));
    expect(archiveSection).not.toContain("2026-08-15.html");
  });

  it("shows the headline badge as final only from a reconciliation record's presence, never print.status", () => {
    // print.status itself is "provisional" here (as it always is, by design) — the badge and
    // the archive list must derive from the current print's own allPrints entry (`.final`),
    // never from this field, per docs/methodology.md §7.
    const html = renderPrintPage({
      print: basePrint({ print_id: "2026-08-15", status: "provisional" }),
      allPrints: [
        { print_id: "2026-08-14", date: "2026-08-14", status: "provisional", dated_siu: "0.0022" },
        {
          print_id: "2026-08-15",
          date: "2026-08-15",
          status: "provisional",
          dated_siu: "0.0019",
          final: true,
        },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain('class="badge status-final">final<');
  });

  it("shows the headline badge as provisional when no reconciliation record exists, even on an old print", () => {
    const html = renderPrintPage({
      print: basePrint({ print_id: "2026-08-15", status: "provisional" }),
      allPrints: [
        { print_id: "2026-08-15", date: "2026-08-15", status: "provisional", dated_siu: "0.0019" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain('class="badge status-provisional">provisional<');
  });

  it("shows the archive list's per-row status the same derived way, not from each entry's own status field", () => {
    const html = renderPrintPage({
      print: basePrint({ print_id: "2026-08-15" }),
      allPrints: [
        {
          print_id: "2026-08-14",
          date: "2026-08-14",
          status: "provisional",
          dated_siu: "0.0022",
          final: true,
        },
        { print_id: "2026-08-15", date: "2026-08-15", status: "provisional", dated_siu: "0.0019" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    const archiveSection = html.slice(html.indexOf("All prints"));
    expect(archiveSection).toContain("final");
  });

  it("escapes a hostile model_id rather than injecting it into the page", () => {
    const html = renderPrintPage({
      print: basePrint({
        exchange_rate_table: [
          {
            model_id: "<img src=x onerror=alert(1)>",
            usd_per_siu: "0.001",
            spread_to_index: "0",
            siu_per_usd: "1000",
          },
        ] as Print["exchange_rate_table"],
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("<img src=x onerror=");
    expect(html).toContain("&lt;img");
  });

  it("shows the truncated signature and public key, not the raw full-length string inline", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("…"); // truncation marker present for the long hex fields
  });

  it("shows on a correction's own page which print it corrects and why, linking to the original", () => {
    const html = renderPrintPage({
      print: basePrint({
        print_id: "2026-10-15b",
        supersedes: { print_id: "2026-10-15", reason: "Corrects the pricing errors set out in the dated notice of 21 November 2026." },
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("Correction");
    expect(html).toContain('href="prints/2026-10-15.html"');
    expect(html).toContain("dated notice of 21 November 2026");
  });

  it("shows a supersession notice on the superseded print's own page, with reason and successor link", () => {
    const html = renderPrintPage({
      print: basePrint({
        print_id: "2026-08-22",
        superseded_by: {
          print_id: "2026-08-22b",
          reason: "Insufficient qualifying set: only 2 of 6 models qualified.",
        },
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("Superseded");
    expect(html).toContain("Insufficient qualifying set");
    expect(html).toContain('href="prints/2026-08-22b.html"');
  });

  it("shows a correction notice — a disclosure that doesn't change dated_siu, unlike a supersession", () => {
    const html = renderPrintPage({
      print: basePrint({
        print_id: "2026-09-08",
        correction_notes: [
          {
            published_at: "2026-09-08",
            note:
              "claude-sonnet-5 and claude-haiku-4-5 produced zero run records due to a provider billing failure.",
          },
        ],
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("Correction notice");
    expect(html).toContain("provider billing failure");
  });

  it("classifies real correction notes by keyword — precision, pricing, attribution, other", () => {
    // Real note text (data/prints/2026-09-25-commodity.json and siblings) and the real Gemini
    // saga (data/prints/2026-09-10.json), not invented fixtures.
    expect(
      classifyCorrectionNote(
        "dated_siu previously rounded to a fixed 4 decimal places rather than 4 significant figures",
      ),
    ).toBe("precision");
    expect(classifyCorrectionNote("Correction to this print's own rounding correction note above: it restores rounding precision only")).toBe(
      "precision",
    );
    expect(
      classifyCorrectionNote(
        "A reasoning-token cost gap affected this print: gemini-3.1-pro-preview's reasoning tokens were not priced.",
      ),
    ).toBe("pricing");
    expect(
      classifyCorrectionNote(
        "This print includes gemini-3.1-pro-preview, whose Google Cloud billing predates the point where it was isolated to this project alone.",
      ),
    ).toBe("attribution");
    expect(classifyCorrectionNote("claude-sonnet-5 produced zero run records due to a provider billing outage.")).toBe(
      "other",
    );
  });

  it("summarises several correction notes by type above the full list", () => {
    const html = renderPrintPage({
      print: basePrint({
        print_id: "2026-09-08",
        correction_notes: [
          {
            published_at: "2026-09-08",
            note: "claude-sonnet-5 produced zero run records due to a provider outage.",
          },
          {
            published_at: "2026-09-08",
            note: "gemini-3.1-pro-preview's reasoning tokens were not priced — corrected.",
          },
          {
            published_at: "2026-09-25",
            note: "dated_siu previously rounded to a fixed 4 decimal places — the real value is 0.0060.",
          },
        ],
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("3 corrections: 1 precision, 1 pricing, 1 other");
  });

  it("omits the summary line for a single correction note", () => {
    const html = renderPrintPage({
      print: basePrint({
        print_id: "2026-09-08",
        correction_notes: [{ published_at: "2026-09-08", note: "A single, isolated correction." }],
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("1 correction:");
  });

  it("shows no correction notice for a print with none", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("Correction notice");
  });

  it("shows no supersession notice for a standing (non-superseded) print", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("Superseded");
  });

  it("discloses prior failed attempts on a print that was published late", () => {
    const html = renderPrintPage({
      print: basePrint({
        prior_attempts: [
          {
            attempted_at: "2026-08-27T02:03:11Z",
            reason: "only 3 of 6 registered models qualified (minimum 4)",
            qualifying_models: 3,
            registered_models: 6,
            cost_usd: "0.0621",
          },
        ],
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("Published late");
    expect(html).toContain("only 3 of 6 registered models qualified");
    expect(html).toContain("3 of 6 qualified");
    expect(html).toContain("$0.0621");
  });

  it("shows no prior-attempts notice for a print that succeeded on its first attempt", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("Published late");
  });

  it("discloses a registry change on the print that carries it", () => {
    const html = renderPrintPage({
      print: basePrint({
        constituent_changes: [
          { model_id: "gpt-5.1", change: "admitted" },
          { model_id: "gemini-3.1-pro-preview", change: "admitted" },
          { model_id: "old-model", change: "removed" },
        ],
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("Registry changed");
    expect(html).toContain("admitted: gpt-5.1, gemini-3.1-pro-preview");
    expect(html).toContain("removed: old-model");
  });

  it("shows no registry-change notice when the registry was unchanged", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("Registry changed");
  });

  it("quantifies the compositional vs. continuous split when the previous print's basket_costs are available", () => {
    // A and B are continuous (previous 0.001/0.003 -> current 0.002/0.004, real drift +$0.0010
    // on their own equal-weighted mean); C is newly admitted at 0.012. dated_siu moves
    // 0.0020 -> 0.0060 (+$0.0040 total), so the compositional remainder is +$0.0030.
    const html = renderPrintPage({
      print: basePrint({
        print_id: "2026-08-15",
        date: "2026-08-15",
        dated_siu: "0.0060",
        constituent_changes: [{ model_id: "C", change: "admitted" }],
        basket_costs: [
          { model_id: "A", cost_usd: "0.002" },
          { model_id: "B", cost_usd: "0.004" },
          { model_id: "C", cost_usd: "0.012" },
        ],
      }),
      allPrints: [
        {
          print_id: "2026-08-14",
          date: "2026-08-14",
          status: "provisional",
          dated_siu: "0.0020",
          basket_costs: [
            { model_id: "A", cost_usd: "0.001" },
            { model_id: "B", cost_usd: "0.003" },
          ],
        },
        { print_id: "2026-08-15", date: "2026-08-15", status: "provisional", dated_siu: "0.0060" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("admitted: C");
    expect(html).toContain("Of the $0.0040 move since the previous print,");
    expect(html).toContain("+$0.0030 is attributable to this composition change and");
    expect(html).toContain("+$0.0010 to movement among the 2");
    expect(html).toContain("a mechanical split, not a judgement of cause");
  });

  it("falls back to the names-only registry-change notice when no previous print is supplied", () => {
    const html = renderPrintPage({
      print: basePrint({
        constituent_changes: [{ model_id: "C", change: "admitted" }],
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("admitted: C");
    expect(html).not.toContain("is attributable to this composition change");
  });

  it("degrades gracefully to the names-only notice when nothing is continuous between the two prints", () => {
    // The previous print's only constituent (Z) doesn't appear in the current print at all —
    // continuousIds is empty, so there is nothing to compute a drift/compositional split from.
    const html = renderPrintPage({
      print: basePrint({
        print_id: "2026-08-15",
        date: "2026-08-15",
        constituent_changes: [
          { model_id: "C", change: "admitted" },
          { model_id: "Z", change: "removed" },
        ],
      }),
      allPrints: [
        {
          print_id: "2026-08-14",
          date: "2026-08-14",
          status: "provisional",
          dated_siu: "0.0020",
          basket_costs: [{ model_id: "Z", cost_usd: "0.002" }],
        },
        { print_id: "2026-08-15", date: "2026-08-15", status: "provisional", dated_siu: "0.0019" },
      ],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("admitted: C");
    expect(html).toContain("removed: Z");
    expect(html).not.toContain("is attributable to this composition change");
  });

  it("links an anchored tx to the chain's block explorer, not a plain unlinked string", () => {
    const html = renderPrintPage({
      print: basePrint({
        anchor: { chain: "base-sepolia", status: "anchored", tx_hash: `0x${"11".repeat(32)}` },
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain(`<a href="${CHAIN.explorerBaseUrl}/tx/0x${"11".repeat(32)}"`);
  });

  it("renders a verify-yourself block naming the contract and giving independent-check steps", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("Verify this yourself");
    expect(html).toContain(`${CHAIN.explorerBaseUrl}/address/${CHAIN.attestationAddress}`);
    expect(html).toContain("publisher()");
    expect(html).toContain("postedAt(bytes32)");
  });

  it("states the controlled-inference-vs-production-agent-cost caveat unconditionally, unlike the data-derived notices above it", () => {
    const html = renderPrintPage({
      print: basePrint(),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain(
      "not a prediction of production agent costs, which vary with workflow design",
    );
  });

  it("discloses the equal-weighting concentration live from this print's own basket_costs", () => {
    const html = renderPrintPage({
      print: basePrint({
        basket_costs: [
          { model_id: "cheap-a", cost_usd: "0.001" },
          { model_id: "cheap-b", cost_usd: "0.001" },
          { model_id: "expensive", cost_usd: "0.05" },
        ],
        weights: {
          source: "equal",
          values: [
            { model_id: "cheap-a", weight: "0.3333" },
            { model_id: "cheap-b", weight: "0.3333" },
            { model_id: "expensive", weight: "0.3333" },
          ],
        },
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).toContain("Equal weighting, disclosed");
    expect(html).toContain("1 of 3 constituents");
    expect(html).toContain("1÷3 nominal share");
    expect(html).toContain("Frontier SIU / Commodity SIU");
  });

  it("omits the equal-weighting notice when there's only one qualifying constituent", () => {
    const html = renderPrintPage({
      print: basePrint(), // default fixture: a single constituent, nothing to disclose
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("Equal weighting, disclosed");
  });

  it("omits the equal-weighting notice once weighting isn't equal", () => {
    const html = renderPrintPage({
      print: basePrint({
        basket_costs: [
          { model_id: "cheap", cost_usd: "0.001" },
          { model_id: "expensive", cost_usd: "0.05" },
        ],
        weights: {
          source: "routed-market-share",
          values: [
            { model_id: "cheap", weight: "0.1" },
            { model_id: "expensive", weight: "0.9" },
          ],
        },
      }),
      allPrints: [],
      basePath: "",
      runsBaseUrl: RUNS_BASE,
      chain: CHAIN,
    });
    expect(html).not.toContain("Equal weighting, disclosed");
  });
});

describe("renderPrintPage: the verification recipe and one section per chain", () => {
  const BASE_CHAIN = { ...CHAIN, slug: "base-sepolia", name: "Base Sepolia", chainId: 84532, anchoringLive: true };
  const ARC_CHAIN = {
    slug: "arc-testnet",
    name: "Arc Testnet",
    chainId: 5042002,
    attestationAddress: "0x12b886b043feABc3d90bBae3ae206d22b208160d",
    publisherAddress: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
    explorerBaseUrl: "https://testnet.arcscan.app",
    anchoringLive: false,
  };
  const TX = `0x${"11".repeat(32)}`;
  const anchored = (): Print => basePrint({ anchor: { chain: "base-sepolia", status: "anchored", tx_hash: TX } });
  const render = (print: Print, chains?: (typeof BASE_CHAIN)[]) =>
    renderPrintPage({ print, allPrints: [], basePath: "../", runsBaseUrl: RUNS_BASE, chain: BASE_CHAIN, ...(chains ? { chains } : {}) });

  it("shows the full body hash, never shortened, with a copy button the page script reveals", () => {
    const html = render(anchored(), [BASE_CHAIN, ARC_CHAIN]);
    const hash = /<dt>Body hash<\/dt><dd><code class="hash">(0x[0-9a-f]{64})<\/code> <button type="button" class="copy" data-copy="\1" hidden>Copy<\/button>/.exec(html);
    expect(hash).not.toBeNull();
    expect(html).toContain('<script type="module" src="../client/copy-hash.js"></script>');
  });

  it("states the exact five fields to remove, how to canonicalise and hash, and where to get the print", () => {
    const html = render(anchored());
    for (const field of ["signature", "public_key", "anchor", "superseded_by", "correction_notes"]) expect(html).toContain(`<code>${field}</code>`);
    expect(html).toContain("RFC 8785");
    expect(html).toContain("keccak256");
    expect(html).toContain("not NIST SHA3-256");
    expect(html).toContain("https://raw.githubusercontent.com/petrkrulis2022/dated-siu-inference/main/data/prints/2026-08-15.json");
  });

  it("offers the one-command check and the machine-readable spec", () => {
    const html = render(anchored());
    expect(html).toContain("curl -O https://prints.touchstoneassay.com/verify-print.mjs");
    expect(html).toContain("node verify-print.mjs 2026-08-15");
    expect(html).toContain("https://prints.touchstoneassay.com/verify.json");
    expect(html).toContain("It does not check the signature");
  });

  it("gives each chain its own section, Base Sepolia then Arc Testnet, with that chain's contract in full", () => {
    const html = render(anchored(), [BASE_CHAIN, ARC_CHAIN]);
    expect(html.indexOf("Anchored on Base Sepolia")).toBeGreaterThan(-1);
    expect(html.indexOf("Anchored on Arc Testnet")).toBeGreaterThan(html.indexOf("Anchored on Base Sepolia"));
    expect(html).toContain(`<a href="https://base-sepolia.blockscout.com/address/${BASE_CHAIN.attestationAddress}">${BASE_CHAIN.attestationAddress}</a>`);
    expect(html).toContain(`<a href="https://testnet.arcscan.app/address/${ARC_CHAIN.attestationAddress}">${ARC_CHAIN.attestationAddress}</a>`);
    expect(html).toContain("chain id 5042002");
  });

  it("says plainly that nothing is anchored on Arc Testnet yet, rather than implying an anchor", () => {
    const html = render(anchored(), [BASE_CHAIN, ARC_CHAIN]);
    expect(html).toContain("not anchored: no print has been anchored on Arc Testnet yet");
    expect(html).toContain("Anchoring on Arc Testnet has not started");
    // The Arc section carries no anchor link and no transaction steps.
    const arc = html.slice(html.indexOf("Anchored on Arc Testnet"), html.indexOf("All prints"));
    expect(arc).not.toContain("/tx/");
    expect(arc).not.toContain("PrintPosted");
  });

  it("shows the Base Sepolia anchor transaction in full inside its section and as a row in the methodology block", () => {
    const html = render(anchored(), [BASE_CHAIN, ARC_CHAIN]);
    expect(html).toContain(`<a href="https://base-sepolia.blockscout.com/tx/${TX}" title="${TX}">${TX}</a>`);
    expect(html).toContain("<dt>Anchor tx — Base Sepolia</dt>");
    expect(html).toContain("<dt>Anchor tx — Arc Testnet</dt>");
  });

  it("renders as before for a caller that knows of one chain: a single section, no Arc anywhere", () => {
    const html = render(anchored());
    expect(html).toContain("Anchored on Base Sepolia");
    expect(html).not.toContain("Arc Testnet");
    expect(html).toContain("<dt>Anchor tx</dt>");
  });

  describe("Base and Arc mainnet, on the second contract", () => {
    const BASE_MAIN = {
      slug: "base-mainnet", name: "Base", chainId: 8453, contractVersion: 2 as const,
      attestationAddress: "0x7dBd481380f4375d1Ed92310c00B4D17E31Caa0A", publisherAddress: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
      adminAddress: "0x9778A011F40704E2cDc3b22c3b2484Ce110EC472", rpcUrl: "https://mainnet.base.org", explorerBaseUrl: "https://basescan.org", anchoringLive: false,
    };
    const ARC_MAIN = { ...BASE_MAIN, slug: "arc-mainnet", name: "Arc", chainId: 5042, rpcUrl: "https://rpc.mainnet.arc.io", explorerBaseUrl: "https://explorer.arc.io" };
    const ALL = [BASE_CHAIN, ARC_CHAIN, BASE_MAIN, ARC_MAIN] as unknown as (typeof BASE_CHAIN)[];
    const BASE_TX = `0x${"33".repeat(32)}`;
    const ARC_TX = `0x${"44".repeat(32)}`;
    const sectionOf = (html: string, heading: string, next: string) => html.slice(html.indexOf(heading), html.indexOf(next, html.indexOf(heading)));
    const withMain = (entries: Record<string, unknown>[]): Print =>
      basePrint({ date: "2026-11-29", print_id: "2026-11-29", anchor: { chain: "base-sepolia", status: "anchored", tx_hash: TX, additional_anchors: entries } } as Partial<Print>);
    const live = ALL.map((c) => ((c as unknown as { slug: string }).slug.endsWith("mainnet") ? { ...c, anchoringLive: true, anchoringStartedOn: "2026-11-29" } : c)) as unknown as (typeof BASE_CHAIN)[];

    it("names the second contract in the mainnet sections and the first contract everywhere else", () => {
      const html = render(anchored(), ALL);
      expect(sectionOf(html, "Anchored on Base</h3>", "Anchored on Arc</h3>")).toContain("<dt>TouchstoneAttestationV2</dt>");
      expect(sectionOf(html, "Anchored on Arc</h3>", "All prints")).toContain("<dt>TouchstoneAttestationV2</dt>");
      expect(sectionOf(html, "Anchored on Base Sepolia", "Anchored on Arc Testnet")).toContain("<dt>TouchstoneAttestation</dt>");
      expect(sectionOf(html, "Anchored on Base Sepolia", "Anchored on Arc Testnet")).not.toContain("TouchstoneAttestationV2");
    });

    it("says the publisher is the one the contract was deployed with and that an admin can replace it, with the admin's address; the first contract's stays 'fixed'", () => {
      const html = render(anchored(), ALL);
      const base = sectionOf(html, "Anchored on Base</h3>", "Anchored on Arc</h3>");
      expect(base).toContain("<dt>Publisher at deployment (the admin can replace it)</dt>");
      expect(base).toContain(`<dt>Admin (can only replace the publisher)</dt><dd>${BASE_MAIN.adminAddress}`);
      expect(base).not.toContain("Publisher (fixed in the contract)");
      const sepolia = sectionOf(html, "Anchored on Base Sepolia", "Anchored on Arc Testnet");
      expect(sepolia).toContain("<dt>Publisher (fixed in the contract)</dt>");
      expect(sepolia).not.toContain("Admin (can only replace");
    });

    it("links a mainnet anchor transaction in full to that chain's explorer, in its own section only", () => {
      const html = render(withMain([{ chain: "base-mainnet", status: "anchored", tx_hash: BASE_TX }, { chain: "arc-mainnet", status: "anchored", tx_hash: ARC_TX }]), live);
      const base = sectionOf(html, "Anchored on Base</h3>", "Anchored on Arc</h3>");
      const arc = sectionOf(html, "Anchored on Arc</h3>", "All prints");
      expect(base).toContain(`<a href="https://basescan.org/tx/${BASE_TX}" title="${BASE_TX}">${BASE_TX}</a>`);
      expect(arc).toContain(`<a href="https://explorer.arc.io/tx/${ARC_TX}" title="${ARC_TX}">${ARC_TX}</a>`);
      expect(base).not.toContain(ARC_TX);
      expect(arc).not.toContain(BASE_TX);
      expect(base).toContain("PrintPosted");
    });

    it("says anchoring there has not started while no print carries an anchor on it, and does not imply one", () => {
      const html = render(anchored(), ALL);
      expect(html).toContain("Anchoring on Base has not started");
      expect(html).toContain("Anchoring on Arc has not started");
      expect(sectionOf(html, "Anchored on Base</h3>", "Anchored on Arc</h3>")).not.toContain("basescan.org/tx/");
    });

    it("says a mainnet anchor that failed is best-effort and the print stands", () => {
      const html = render(withMain([{ chain: "base-mainnet", status: "failed", notes: "rpc timeout" }]), live);
      expect(sectionOf(html, "Anchored on Base</h3>", "Anchored on Arc</h3>")).toMatch(/not anchored on Base: failed.*rpc timeout.*best-effort/s);
    });

    it("tells the reader the one-command script reads Base and Arc over the chain's own RPC rather than an explorer", () => {
      const html = render(anchored(), ALL);
      expect(html).toMatch(/Base and Arc[^<]*public RPC/);
    });

    it("does not change what a page with only the first two chains says", () => {
      const html = render(anchored(), [BASE_CHAIN, ARC_CHAIN]);
      expect(html).not.toContain("TouchstoneAttestationV2");
      expect(html).not.toContain("Admin (can only replace");
      expect(html).not.toMatch(/public RPC/);
    });
  });

  describe("Arc Testnet anchors, read from anchor.additional_anchors", () => {
    const ARC_TX = `0x${"22".repeat(32)}`;
    const ARC_LIVE = { ...ARC_CHAIN, anchoringLive: true, anchoringStartedOn: "2026-08-15" };
    const withArc = (entry: Record<string, unknown>, date = "2026-08-15"): Print =>
      basePrint({ date, print_id: date, anchor: { chain: "base-sepolia", status: "anchored", tx_hash: TX, additional_anchors: [{ chain: "arc-testnet", ...entry }] } } as Partial<Print>);
    const arcSection = (html: string) => html.slice(html.indexOf("Anchored on Arc Testnet"), html.indexOf("All prints"));

    it("links the Arc anchor transaction in full to Arc's explorer and shows the on-chain steps, as for Base Sepolia", () => {
      const html = render(withArc({ status: "anchored", tx_hash: ARC_TX }), [BASE_CHAIN, ARC_LIVE]);
      expect(html).toContain(`<a href="https://testnet.arcscan.app/tx/${ARC_TX}" title="${ARC_TX}">${ARC_TX}</a>`);
      expect(arcSection(html)).toContain("PrintPosted");
      expect(html).not.toContain("Anchoring on Arc Testnet has not started");
      // Base's own anchor is still shown in Base's section and is not mistaken for Arc's.
      expect(html).toContain(`https://base-sepolia.blockscout.com/tx/${TX}`);
      expect(arcSection(html)).not.toContain(TX);
    });

    it("says a print published before Arc anchoring began was not anchored there, and names the print it began with", () => {
      const early = basePrint({ date: "2026-08-10", print_id: "2026-08-10", anchor: { chain: "base-sepolia", status: "anchored", tx_hash: TX } } as Partial<Print>);
      const html = render(early, [BASE_CHAIN, ARC_LIVE]);
      expect(html).toContain("not anchored: anchoring on Arc Testnet began with the print dated 2026-08-15");
      expect(arcSection(html)).not.toContain("/tx/");
      expect(html).not.toContain("best-effort: this print");
    });

    it("on or after the start date, a print with no Arc entry is described as having no record of an attempt, not as having a reason above", () => {
      const html = render(anchored(), [BASE_CHAIN, ARC_LIVE]);
      expect(html).toContain("not anchored on Arc Testnet");
      expect(arcSection(html)).toContain("carries no record of an attempt on this chain");
      expect(arcSection(html)).not.toContain("the reason it is not anchored here is above");
    });

    it("says a failed or skipped Arc attempt did not land, gives the recorded reason, and that the print stands", () => {
      for (const status of ["failed", "skipped"]) {
        const html = render(withArc({ status, notes: "balance below the minimum" }), [BASE_CHAIN, ARC_LIVE]);
        const arc = arcSection(html);
        expect(arc).toContain(`not anchored on Arc Testnet: ${status}`);
        expect(arc).toContain("balance below the minimum");
        expect(arc).toContain("best-effort");
        expect(arc).not.toContain("/tx/");
        // The page never presents the failed chain's block as an anchor.
        expect(arc).not.toContain("PrintPosted");
      }
    });

    it("describes an already-anchored Arc entry honestly: anchored, with no transaction to link", () => {
      const html = render(withArc({ status: "already-anchored", posted_at: "2026-08-15T00:20:01.000Z" }), [BASE_CHAIN, ARC_LIVE]);
      const arc = arcSection(html);
      expect(arc).toContain("anchored 2026-08-15T00:20:01.000Z");
      expect(arc).toContain("not recorded here");
      expect(arc).not.toContain("/tx/");
    });

    it("escapes everything it prints from the anchor entry", () => {
      const html = render(withArc({ status: "failed", notes: "<script>alert(1)</script>" }), [BASE_CHAIN, ARC_LIVE]);
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    });
  });
});


import { Router } from "express";
import { latestPriceSnapshotFile, loadPriceSnapshot, loadReconciledPrintIds } from "@touchstone/print";
import type { ConsoleConfig } from "../config.js";
import { loadAllPrints } from "../lib/prints.js";
import { computeHealthReport } from "../lib/health-checks.js";
import { readGasBalances } from "../lib/gas-wallets.js";

export function healthRouter(config: ConsoleConfig): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    try {
      const prints = await loadAllPrints(config.printsDir);
      const reconciledPrintIds = await loadReconciledPrintIds(config.reconciliationsDir);

      const snapshotFile = await latestPriceSnapshotFile("openrouter").catch(() => null);
      const latestPriceSnapshot = snapshotFile ? await loadPriceSnapshot(snapshotFile) : null;

      const gasBalances = await readGasBalances(process.env);

      const report = computeHealthReport({
        prints,
        latestPriceSnapshot,
        gasBalances,
        reconciledPrintIds,
      });
      res.json(report);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}

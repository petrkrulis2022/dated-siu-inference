import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Builds the Payments function (./index.ts) into the console's output as dist/web/_worker.js, the file
 * Cloudflare Pages runs as its "advanced mode" function. Runs AFTER the web build (which empties
 * dist/web), as the build script orders it. One self-contained file: no dependencies, nothing external.
 */
export default defineConfig({
  root: here,
  build: {
    ssr: resolve(here, "index.ts"),
    outDir: resolve(here, "../dist/web"),
    emptyOutDir: false,
    target: "es2022",
    rollupOptions: { output: { format: "es", entryFileNames: "_worker.js" } },
  },
  ssr: { target: "webworker", noExternal: true },
});

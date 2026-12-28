import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../scripts/heavy-run-workers.mjs";

// 30 s like every package whose tests start real processes: a compile or a PowerShell start alone can take more than
// vitest's default of 5 on a slow Windows machine. A heavy-run budget (HEAVY_RUN_WORKERS) is the worker bound.
export default defineConfig({ test: { maxWorkers: vitestMaxWorkers(), testTimeout: 30_000 } });

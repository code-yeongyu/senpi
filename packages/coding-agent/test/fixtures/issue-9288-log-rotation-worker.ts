import { rotateLogIfNeeded, settledLogRotations } from "../../src/core/log-file-rotation.ts";

const [logPath] = process.argv.slice(2);
if (logPath === undefined) throw new Error("missing log path");
rotateLogIfNeeded(logPath, 1, 10);
await settledLogRotations();

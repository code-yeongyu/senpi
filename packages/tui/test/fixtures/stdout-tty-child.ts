import * as fs from "node:fs";
import { openStdoutTty } from "../../src/stdout-tty.ts";

const startedAt = performance.now();
const tty = openStdoutTty(fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
const ms = Math.round((performance.now() - startedAt) * 1000) / 1000;
fs.writeSync(2, JSON.stringify({ path: tty?.path, ms }));

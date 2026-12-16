#!/usr/bin/env node
import "./windows-power-throttling-startup.ts";
import "./internal-role.ts";
import { APP_NAME } from "./config.ts";
import { scrubBrandFromEnvironment } from "./core/brand.ts";
import { prepareHttpDispatcher } from "./core/undici.lazy.ts";
import { main } from "./main.ts";

process.title = `${APP_NAME}-rpc`;
scrubBrandFromEnvironment();
process.env.PI_CODING_AGENT = "true";
process.env.AI_AGENT = APP_NAME;
process.emitWarning = (() => {}) as typeof process.emitWarning;

await prepareHttpDispatcher();

main(["--mode", "rpc", ...process.argv.slice(2)]);

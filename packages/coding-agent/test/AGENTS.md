# packages/coding-agent/test

Vitest coverage for the Senpi CLI, sessions, extensions, modes, transports, and regressions. New default tests must be deterministic and must not spend tokens.

## STRUCTURE

```text
suite/             Preferred AgentSession/AgentSessionRuntime harness tests (own AGENTS.md)
suite/regressions/ Issue-specific regressions (own AGENTS.md)
mcp/               MCP transports, fixtures, security, lifecycle (own AGENTS.md)
permission/        Permission-system behavior (own AGENTS.md)
compaction/        Compaction mechanics and policy (own AGENTS.md)
session-manager/   Persistence, branching, context construction
dynamic-prompt/    Dynamic system-prompt + workstation fact coverage
tool-pair-guard/   Provider payload tool-pair sanitization tests
rpc/               RPC method classes, project verbs and admission coverage
tools-core/        Worker-safe tool cores: bundle, parity, signals
extensions/        Extension loading and API behavior
cursor-cli-oauth/  Cursor CLI OAuth provider-lane coverage (own AGENTS.md)
tool-search/       Shared tool-catalog / `tool_search` exposure coverage
grok/              Grok-style TUI chrome, themes and its feature gate
ttsr/              Stream-rule (ttsr) extension coverage (own AGENTS.md)
support/           Shared test support modules
helpers/           Shared subprocess/QA/fixture helpers
benchmarks/        Perf-oriented probes (not part of the default correctness gate)
examples/          Coverage for the shipped `examples/` extensions
manual-qa/         Explicit manual QA scripts (excluded from the default suite; SENPI_MANUAL_QA=1 to run a *.test.ts)
shell-conformance/ Runs only when its path is named explicitly
integration/       Explicitly gated real-provider tests
fixtures/, goldens/ Shared deterministic inputs and snapshots
model-runtime*.test.ts / models-store.test.ts / remote-catalog-provider.test.ts / runtime-credentials.test.ts
                   Model/catalog/auth runtime coverage
anthropic-subscription-*.test.ts
                   Claude SDK OAuth provider extension coverage
```

The flat `test/*.test.ts` root cluster is legacy/feature-focused placement.
New lifecycle and extension coverage belongs in `suite/`, not at this root.
Legacy root helpers: `test-harness.ts` (superseded), `utilities.ts`, `model-runtime-test-utils.ts`,
`test-network-env.ts`, `test-theme-colors.ts`. `setup.ts` is the quarantine entry (see below).

## TEST RULES

- `test/setup.ts` quarantines `SENPI_CODING_AGENT_DIR` into a unique temp directory on every run; preserve that isolation in all new tests. See the QUARANTINE CONTRACT below for the load-bearing reason the guard always wins.
- Model catalog refresh tests must stay mocked/offline; only `integration/` and `manual-qa/` surfaces may use real credentials or incur network cost.
- Prefer `suite/harness.ts` and the faux provider for new lifecycle and extension coverage.
- Do not use real provider APIs, API keys, network calls, or paid tokens in default tests.
- Tests run offline (`PI_OFFLINE=1`); a test that needs the network layer opts in with `allowNetwork()` from `test-network-env.ts`.
- Some legacy tests outside `integration/` still activate from ambient Anthropic credentials (`API_KEY` in `utilities.ts`). Run the suite hermetically and do not copy that activation pattern into new tests.
- Use `suite/regressions/<issue>-<slug>.test.ts` for issue regressions.
- Do not extend the legacy `test-harness.ts` unless the preferred harness lacks a required capability.
- Keep fixtures deterministic, local, and secret-free. Spawned process tests must clean up children, sockets, and temporary directories.
- Keep PTY, MCP and RPC host tests independent. When `CI` or `GITHUB_ACTIONS` is set, `vitest.config.ts` caps Vitest at two fork workers. `HEAVY_RUN_WORKERS` can lower that cap, not raise it.

## QUARANTINE CONTRACT (load-bearing)

`test/setup.ts` resolves the agent directory through `test/support/quarantine.ts`'s `resolveQuarantineAgentDir`, then calls `scrubAmbientAgentDirEnv` to delete the brand marker (`SENPI_BRAND`) and **every** `*_CODING_AGENT_DIR` and `*_PACKAGE_DIR` lane before pinning the quarantined `SENPI_CODING_AGENT_DIR`. The quarantine **always wins** over any inherited agent-dir env, opting out only with an explicit `SENPI_TEST_USE_REAL_AGENT_DIR=1` paired with the target dir. This is not a courtesy — it is a safety boundary.

- The omo launcher (`omo-ai/bin/lib/launcher.js` → `senpiEnvironment`) sets `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR`, and `SENPI_BRAND` for **every** spawned child session, and tool children inherit all three. Any `vitest` run launched from inside an omo agent session inherits values pointing at the user's REAL `~/.omo/agent`.
- Guarding only the `SENPI_` lane is not enough: with the omo brand active, `brandEnvNames` resolves `OMO_CODING_AGENT_DIR` first, so `getAgentDir()` bypasses the quarantine. A leftover `*_PACKAGE_DIR` makes tests load assets from the installed runtime instead of this checkout. Never narrow the scrub back to a single-lane guard, and never reintroduce an `if (!process.env.SENPI_CODING_AGENT_DIR)` short-circuit here.
- This has really happened, once with no always-wins guard and once with a single-lane guard: the suite ran against the live config and deleted the user's `~/.omo/agent/settings.json`.
- To target a specific real directory in a test, pass the agent dir explicitly to `SettingsManager.create` / `SessionManager.create` rather than relying on the ambient env. Use `SENPI_TEST_USE_REAL_AGENT_DIR=1` only for the rare whole-suite opt-in.
- `setup.ts` also calls `scrubHostLifecycleEnv`, which deletes every `SENPI_RPC_HOST_*` **and every `SENPI_RPC_INTERNAL_KEY*`** variable.
  - A host generation exports its lifecycle (`GENERATION`, `INSTANCE_ID`, `DAEMON_DIR`, `PUBLIC_SOCKET`, `WATCH_PPID`, `WATCH_FD`, `SCRATCH_DIR`, `CLEANUP_PATHS`) to every session it runs. A suite that inherits it reads the outer host's generation, and the hosts it spawns watch the outer supervisor's pid.
  - The scrub is by prefix like the agent-dir lanes; a test that needs a host tuning variable (`SENPI_RPC_HOST_IDLE_EXIT_MS`, `SENPI_RPC_HOST_RSS_WARN_MB`) sets it explicitly.
  - Internal-key bootstrap state is private to the outer host: a CLI child that inherits `SENPI_RPC_INTERNAL_KEY_FD` tries to read a key it was never given and dies with `internal_key_unavailable` (senpi#4700).
  - `quarantine.ts` imports that prefix from the module that declares it, `src/modes/rpc/host-identity-env.ts` (`INTERNAL_KEY_ENV_PREFIX`) rather than re-spelling it, so a rename of the namespace cannot leave the scrub behind.
- `setup.ts` puts recording no-op `open` and `xdg-open` stubs first on `PATH`, so a login test cannot reach a real browser. Windows has no such guard; pass an `openBrowser` dependency there (senpi#7002).
- Tests that spawn the CLI as a subprocess must set `SENPI_CODING_AGENT_DIR` to a temp dir in the child env explicitly (see `test/helpers/rpc-hermetic.ts`); never let the child inherit an unguarded ambient value.

## LIVE AND MANUAL SURFACES

- `integration/` is opt-in only with `PI_RUN_INTEGRATION=1`; it may use real credentials and incur cost.
- Runtime changes covered here still require the repository's `senpi-qa` evidence gate when the root guide requires it.

## VALIDATION

- Run every added or changed test file directly until green.
- Run the narrow owning directory or package suite when shared harnesses, fixtures, or lifecycle behavior change.
- Package runner is Vitest: `bun run --cwd packages/coding-agent test <path>` (the `test` script already passes `--run`; passing it again makes vitest reject the duplicated flag).
- Root `bun run check` is static validation and does not replace tests.

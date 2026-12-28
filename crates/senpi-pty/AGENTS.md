# crates/senpi-pty

`senpi-pty` is the Rust/N-API native PTY implementation consumed by `packages/pty` and bundled into Senpi binaries.

## STRUCTURE

```text
src/lib.rs              N-API exports and ABI marker
src/session.rs          PTY process/session lifecycle
src/session_threads.rs  Reader/waiter thread coordination
src/session_input.rs    Per-session writer thread and bounded input backlog
src/terminal_io.rs      Reader and writer of the PTY master, and how both stop at the command's exit on Linux
src/signals.rs          Platform signal/process-tree handling
src/*_tests.rs          In-crate lifecycle and input tests
tests/manual_qa.rs      Manual native QA harness
index.js, index.d.ts    Generated Node loader and types
```

## ABI CONTRACT

- `NATIVE_PTY_ABI_VERSION` in the TypeScript loader (`packages/pty/src/loader.ts`), the Rust constant in `src/lib.rs` and the exported `__senpiPtyAbi<N>` marker must agree.
- ABI versioning is intentionally separate from CalVer. Change it only for an incompatible native contract and update both crate and loader tests.
- `index.js` and `index.d.ts` are NAPI-RS-generated loader output; never hand-edit them. Regenerate with `npm exec --yes --package @napi-rs/cli@3.7.2 -- napi build --platform` from `crates/senpi-pty`. This crate is not an npm workspace, and CI builds with 3.7.2, not with the newer CLI in its `package.json`.
- Keep the six targets declared in `package.json` aligned when changing exports or build paths. Only darwin-arm64 has a checked-in prebuild, and the loader reads the copy in `packages/pty/native/prebuilds/`. Other targets come from `.github/workflows/native-prebuilds.yml`, and missing native bindings intentionally use the TypeScript pipe fallback.

## LIFECYCLE INVARIANTS

- Session exit is reported exactly once despite reader EOF, waiter completion, kill, drop, or startup-error races.
- A session settles when its shell has exited, also while a program the shell left running still holds the terminal. On Linux only the exit signal in `src/terminal_io.rs` ends the reader then: no EOF comes. Output printed before the exit is never cut.
- Kill and cleanup terminate the process tree, not only the immediate shell child.
- Reader/waiter threads cannot outlive released session ownership or call into freed N-API state.
- Never write to the PTY master on the caller's thread. A child that is not reading its input would block JavaScript, which would then stop draining the child's output; `src/session_input.rs` hands input to a writer thread instead.
- Signal behavior remains platform-aware; preserve paired Unix/Windows semantics when changing process control.
- Do not expose secret-bearing environment data through diagnostics or errors.

## VALIDATION

- Run `cargo test -p senpi-pty --locked` from the repository root.
- After native changes, run the loader and ABI tests in `packages/pty`, and `bun run check:prebuild` there on a darwin-arm64 machine. The check compares bytes with the checked-in prebuild, so it cannot pass on other hosts.
- Refresh the checked-in prebuild by dispatching `.github/workflows/pty-prebuild-refresh.yml` for the open pull request; a Linux cross build does not match.
- Native lifecycle changes require manual PTY QA on affected platforms plus root `bun run check`.

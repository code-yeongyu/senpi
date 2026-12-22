# packages/coding-agent/src/utils

Cross-cutting helpers used by `core/`, `cli/`, `modes/` and `extensions/`. They hold no session or agent logic.

## FILES (selected, by concern)

```
utils/
├── shell.ts                     # Resolve the shell and build the child environment for agent commands
├── child-process.ts             # Spawn helpers; wait for exit without hanging on inherited stdio
├── bundled-shell.ts, windows-bash-shell.ts  # Windows shell selection and the bundled shell
├── bundled-bun.ts, bundled-bun-shim.ts      # `bun` for agent shells inside a compiled binary
├── process-identity.ts, process-start-identity.ts  # Prove a recorded pid is still the same process
├── git.ts                       # Parse git source URLs (host, path, ref); it does not run git
├── paths.ts                     # Path normalization, canonicalization and file revisions
├── realpath-without-open.ts     # Resolve symlinks without opening the target
├── network-root.ts              # Recognize Windows network roots, which open SMB when probed
├── ensure-agent-dir.ts          # Create the agent dir as 0700 whatever the umask
├── fs-watch.ts                  # File watching with error handling and retry
├── open-browser.ts              # Open a URL or file via the platform handler; never goes through a shell
├── clipboard.ts, clipboard-image.ts, clipboard-command.ts  # Clipboard text, file paths and images
├── image-process.ts             # Entry for images read by tools
├── image-resize.ts, image-resize-core.ts, image-resize-worker.ts  # Resize in a worker, in-process fallback
├── image-convert.ts, exif-orientation.ts, photon.ts  # PNG conversion, EXIF rotation, Photon WASM loader
├── mime.ts, image-mime.ts       # Detect image types from file bytes, not from the extension
├── frontmatter.ts               # YAML frontmatter parser (skills, prompt templates, stream rules)
├── tools-manager.ts             # Locate fd/rg, and download them when missing
├── version-check.ts             # Latest-version lookup and CalVer comparison
├── management-http.ts           # Bounded-retry fetch for management requests
├── pi-user-agent.ts             # User agent from the active brand or app name
├── changelog.ts                 # Parse CHANGELOG.md entries
├── windows-self-update.ts       # Quarantine locked native files so self-update can replace them
└── changes.md                   # Fork tracker
```

## CONVENTIONS

- **Cross-platform first**: clipboard, paths and shell handling must work on macOS, Linux and Windows. Test on at least two when changing them.
- **Dependency direction**: never import from `extensions/`. A few modules import environment, brand and guard helpers from `core/` (`shell.ts`, `tools-manager.ts`, `version-check.ts`); keep new helpers free of `core/` and pass data as parameters, because a new edge can become a cycle.
- **Agent child environments** come from `shell.ts` (`getShellEnv`), which applies the credential proxy, the kill guard and the engine-only variable filter. Do not hand a raw `process.env` to an agent command.
- **Startup and streaming stay responsive**: `getToolPath` only looks for a tool, while `ensureTool` may download it. Never await `ensureTool` before the first frame or while streaming. Offline mode skips the download.
- **Senpi branding**: user-facing strings resolve through `config.ts` and the brand profile, never a hardcoded `"pi"`.
- `version-check.ts` asks npm for package installs, the brand's own channel for a branded product, and the latest GitHub Release for a standalone binary, because npm can publish before the release exists (senpi#6633). Do not point it at `pi.dev` or upstream packages.

## ANTI-PATTERNS

- Adding a native image dependency; use `photon.ts` (WASM).
- Detecting fd/rg without `tools-manager.ts`.
- Hand-editing `bundled-shell-pin.generated.ts`; `scripts/shell-pin.mjs` in the repository root owns it.

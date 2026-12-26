# packages/ai/src/tool-call-middleware

Two features share this directory:

- **Text tool protocols** for models without native function calling. They wrap `openai-completions` streams and parse text formats back into canonical `toolCall` events. `compat.toolCallFormat` on a custom model in `~/.senpi/agent/models.json` activates one.
- **Leaked-call recovery** for models that call tools natively but sometimes emit the call as text. `shouldRecoverTextToolCalls` in `index.ts` decides by API and model id, and `recoverTextToolCalls` on a model overrides it.

## WHERE TO LOOK

| Task | File |
|---|---|
| Format whitelist, recovery activation, public exports | `index.ts` (`getToolCallFormat`, `wrapStreamWithModelRecovery`) |
| Protocol interface and `ToolCallFormat` union | `types.ts` (`ToolCallProtocol`) |
| Protocol registry, prompt injection, history rewriting | `context-transformer.ts` |
| Text-protocol stream wrapper | `stream-wrapper.ts`, `stream-wrapper-shared.ts` |
| Recovery stream wrapper | `recovery-stream-wrapper.ts` and the other `recovery-*.ts` files |
| Copied tool transcripts from another model | `replay-recovery.ts` |
| Hermes, Morph XML, YAML XML, Gemma 4 parsers | `protocols/<name>.ts` |
| Kimi XTML, legacy Anthropic XML, ANTML parsers | `protocols/kimi-xtml/`, `protocols/anthropic-xml/`, `protocols/antml/` |
| JSON-inside-delimiters helper | `protocols/json-mix.ts` |
| Streaming XML tag boundaries | `protocols/xml-tool-tag-scanner.ts` |
| Manual live-API commands | `TESTING.md` |

## ADD A PROTOCOL

1. Implement `ToolCallProtocol` in `protocols/<name>.ts`, or in `protocols/<name>/index.ts` with focused helpers.
2. Register it in `protocolRegistry` in `context-transformer.ts`.
3. Add the name to the `ToolCallFormat` union in `types.ts` and to the literal whitelist in `getToolCallFormat()` in `index.ts`. `models.json` accepts any string (`packages/coding-agent/src/core/model-config-schema.ts`), so a format missing from the whitelist silently deactivates the middleware.
4. Add a manual test command to `TESTING.md` and automated tests in `packages/ai/test/tool-call-middleware/<name>*.test.ts`.

## CONVENTIONS

- **Stream-error preservation**: when a provider stream emits an error after complete tool-call blocks were reconstructed, finish the turn as `toolUse` so the agent still executes those tools. Do not fall back to the raw provider message.
- **Strict parsing**: reject malformed calls instead of coercing them into best-effort strings, which produce invalid arguments downstream. A protocol that repairs input, such as ANTML, must still pass the tool's schema validation.
- Use `json-mix.ts` for a new JSON-inside-delimiters protocol and `xml-tool-tag-scanner.ts` for an XML-tag protocol instead of duplicating either parser.
- `context-transformer.ts` returns new structures. It strips tool declarations, injects the protocol prompt, serializes assistant tool calls, and rewrites tool results as user text.
- Recovery replays sanitized calls only. Raw truncated markup never re-enters context; an incomplete call comes back as a canonical call paired with an error result.
- Replay recovery never promotes a call that the request itself showed as text. A quoted transcript is not a request to act.
- `xml` is a deprecated alias of `morph-xml`.
- Gate live OpenRouter tests through `packages/ai/test/live-api-gates.ts`, not on the presence of a key.
- This directory is fork-modified; read `changes.md` before editing.

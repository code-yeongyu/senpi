<!-- changes-log: packages/ai/src/auth/changes.md -->
## 2026-12-28 - Explain a lost OAuth renewal without signing out siblings (#PR)

### What changed

- `packages/ai/src/auth/types.ts` declares `pendingOAuthRefresh`. `packages/ai/src/auth/oauth-refresh.ts` marks a grant before exchange, removes its mark with the saved reply, and preserves interrupted renewals across inconclusive failures.
- `packages/ai/src/auth/refused-refresh.ts` retires a refused interrupted grant. `packages/ai/src/auth/credential-store.ts` and `packages/ai/src/auth/pool/slots.ts` share the sign-out projection and discard marks for removed or replaced accounts.

### Why

- When a process dies after exchanging a grant but before saving the answer, every subsequent request can retry the same spent token. The account needs a fresh sign-in; other accounts should keep working.

### Why an extension could not handle it

- The shared request and catalog refresh path owns both the exchange and the conditional credential write.

### Expected merge conflict zones

- MEDIUM: the refresh write in `packages/ai/src/auth/oauth-refresh.ts`, sign-out in `packages/ai/src/auth/credential-store.ts`, and account mutations in `packages/ai/src/auth/pool/slots.ts`.

<!-- changes-log: packages/ai/src/auth/oauth/changes.md -->
## 2026-12-28 - Pass token endpoint error codes to refresh recovery (#PR)

### What changed

- `packages/ai/src/auth/oauth/chatgpt-subscription.ts` and `packages/ai/src/auth/oauth/xai.ts` attach the OAuth error code to token endpoint failures.

### Why

- Recovery needs the grant verdict, not the response text or a guess from HTTP status.

### Why an extension could not handle it

- Only the bundled adapters see the original response body.

### Expected merge conflict zones

- LOW: `readTokenResponse` and `requestFailure`.

<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-28 - Keep renewal marks on the device (#PR)

### What changed

- `packages/coding-agent/src/core/egress/credential-fields.ts` classifies `pendingOAuthRefresh` as device-only.

### Why

- The fingerprints belong to local refresh recovery. Their presence should not make a known credential format unrecognizable.

### Why an extension could not handle it

- The engine classifies declared credential fields before egress.

### Expected merge conflict zones

- LOW: `OAUTH_CREDENTIAL_FIELDS` in `packages/coding-agent/src/core/egress/credential-fields.ts`.

<!-- changes-log: packages/ai/CHANGELOG.md -->
### Fixed
- After an interrupted renewal, a provider refusal explains which account needs a new sign-in and leaves other accounts available ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Pending renewal details remain on the device without preventing use of the rest of the credential ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))

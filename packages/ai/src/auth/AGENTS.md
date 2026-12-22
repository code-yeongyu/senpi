# packages/ai/src/auth

Credential storage contracts, auth contexts, provider auth resolution, and bundled OAuth flows.

## WHERE TO LOOK

| Task | File |
|---|---|
| Contracts: `Credential`, `CredentialStore`, `ApiKeyAuth`, `OAuthAuth`, `AuthContext` | `types.ts` |
| Request auth resolution | `resolve.ts` |
| Standard env-key auth, `lazyOAuth` | `helpers.ts` |
| Token refresh, refused refresh grants, same-sign-in checks | `oauth-refresh.ts`, `refused-refresh.ts`, `oauth-refresh-continuity.ts` |
| Default in-memory store and sign-out helpers | `credential-store.ts`, `sign-out-gate.ts` |
| Pooled accounts: slots, selection, login ids | `pool/` |
| Secrets kept in an OS keyring | `secret-store.ts` |
| Credential header detection | `headers.ts` |
| OAuth flows and their loaders | `oauth/<provider>.ts`, `oauth/load.ts` |
| Shared PKCE, device-code and callback-server code | `oauth/pkce.ts`, `oauth/device-code.ts`, `oauth/callback-server.ts` |
| Callback page HTML, ChatGPT token helpers | `../utils/oauth-page.ts`, `../utils/chatgpt-subscription-auth.ts` |

## ADD AN OAUTH FLOW

1. Implement `oauth/<provider>.ts`.
2. Add a loader to `oauth/load.ts`, including its `OAuthFlowLoaders` entry.
3. Register the static import in `../bun-oauth.ts`; the Bun binary cannot follow the dynamic import.
4. Reference it from the provider factory with `lazyOAuth`.

## INVARIANTS

- Files outside `oauth/` stay browser-safe. Many OAuth flows use Node HTTP or crypto modules, so reach them only through `oauth/load.ts`; never import a flow eagerly from browser-reachable code.
- `oauth/chatgpt-subscription.ts` carries `// NEVER convert to top-level imports - breaks browser/Vite builds` on its dynamic import. Keep both the import and the comment.
- A stored credential owns its provider. Environment auth is consulted only when nothing is stored, and there is no fallback to the environment after a failed refresh. This order is load-bearing; do not reorder it.
- `resolveProviderAuth` in `resolve.ts` is the cross-provider choke point. Raise `ModelsError` with a `ModelsErrorCode`, not a bare `Error`.
- The store holds one entry per provider id. An entry may pool sibling slots under `accounts` while its flat fields stay a valid credential, which older binaries read.
- Update a stored credential only through `CredentialStore.modify`, a serialized read-modify-write. Persistent stores are injected by the app, never assumed.
- Only sign-in paths mint a `loginId` (`pool/login-id.ts`). A token refresh must not, because a new id means a person signed in again.
- When the token endpoint refuses a refresh grant, the dead refresh token is removed from storage by comparing on the refused token, so a concurrent login is never overwritten.
- When a `SecretStore` cannot store a value, fail. Callers must not fall back to a file.
- Header names are case-insensitive; never compare raw header keys. Use the helpers in `headers.ts`.

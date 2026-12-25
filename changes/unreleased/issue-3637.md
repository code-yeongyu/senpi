<!-- changes-log: packages/ai/src/utils/changes.md -->
## 2026-12-25 - Classify Anthropic spend-limit errors as terminal quota exhaustion (senpi#3637)

### What changed

- `packages/ai/src/utils/retry.ts`: added `enforced_spend_limit_reached`, `reached your specified (?:workspace )?API usage limits`, and `reached your API usage limits` to `QUOTA_EXHAUSTION_PATTERNS` (and therefore `STRONG_QUOTA_EXHAUSTION_PATTERN`).
- `packages/ai/src/utils/retry-profile/classifiers.ts`: added `enforced_spend_limit_reached` to `SENPI_STRUCTURED_TERMINAL_PROVIDER_CODES`.

### Why

- Anthropic's three documented spend-limit responses fell through as `unknown` or `retryable`, causing futile retries and temporary fallbacks that returned to the spent key.

### Why an extension could not handle it

- Retry and structured failure classification live inside `packages/ai` before extensions observe fallback decisions.

### Expected merge conflict zones

- LOW: pattern entries beside `credits_required` in `retry.ts` and `classifiers.ts`.

<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-25 - Pin Anthropic spend-limit fallbacks as billing (senpi#3637)

### What changed

- `packages/coding-agent/src/core/retry-fallback/billing.ts`: added `enforced_spend_limit_reached`, `reached your specified (?:workspace )?API usage limits`, and `reached your API usage limits` to both `BILLING_ERROR_PATTERN` and `STRONG_BILLING_ERROR_PATTERN`.

### Why

- Keeps fallback pinning aligned with `packages/ai` so spend-limit failures are pinned as `billing` instead of falling back as `hard-error` or `transient`.

### Why an extension could not handle it

- Fallback pinning is decided by the core retry-fallback billing classifier.

### Expected merge conflict zones

- LOW: pattern entries beside `credits[-_ ]required` in `billing.ts`.

<!-- changes-log: packages/ai/CHANGELOG.md -->
### Fixed
- Classify Anthropic account, workspace, and tier spend-limit errors (`enforced_spend_limit_reached`) as non-retryable quota exhaustion (fixes [#3637](https://github.com/code-yeongyu/senpi/issues/3637))

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Classify Anthropic spend-limit errors as `billing` so fallback models stay pinned instead of returning to the spent key (fixes [#3637](https://github.com/code-yeongyu/senpi/issues/3637))

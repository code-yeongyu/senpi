<!-- changes-log: packages/coding-agent/src/core/credential-pool/changes.md -->
## 2027-01-02 - A refused free OpenCode model doesn't block the account (senpi#10275)

### What changed

- `packages/coding-agent/src/core/credential-pool/classify.ts`: OpenCode's refusal "Free models work in OpenCode" is a verdict on the model. The request fails and the account stays usable.

### Why

- The refusal comes as a 429 with the type of a spent allowance and a long `retry-after`, so the pool held the whole account, paid models included.

### Why an extension could not handle it

- The credential pool classifies a failure before any extension sees it.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/credential-pool/classify.ts` exists only in this fork.

<!-- changes-log: packages/ai/src/utils/changes.md -->
## 2027-01-02 - Say in plain words that OpenCode refused a free model (senpi#10275)

### What changed

- `packages/ai/src/utils/provider-failure-description.ts`: this refusal gets a sentence of its own, with no time to wait for.

### Why

- People saw the provider's raw JSON.

### Why an extension could not handle it

- The sentence is made where every surface reads provider failures.

### Expected merge conflict zones

- LOW: `packages/ai/src/utils/provider-failure-description.ts` exists only in this fork.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- When OpenCode refuses one of its free models, the account's other models stay usable, and senpi says what happened instead of naming a time to wait for ([#10275](https://github.com/code-yeongyu/senpi/issues/10275))

<!-- changes-log: packages/ai/CHANGELOG.md -->
### Fixed

- `describeProviderFailureForUser()` has a sentence for OpenCode's refusal of a free model ([#10275](https://github.com/code-yeongyu/senpi/issues/10275))

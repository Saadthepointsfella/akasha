# Contributing

Use Node.js 22.13 or newer (pnpm 11 needs it), Corepack, and pnpm.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run akasha:build:cli:v0
npm pack --dry-run
```

Keep scanning deterministic: do not add model inference. Unproven facts stay UNKNOWN with a typed reason. Every script and test must be run by CI, a build step or a documented command, and every figure in a document must name a result file in the tree; `python scripts/ci_local_v1.py` runs the release workflow locally.

Tests should use temporary external state, avoid network unless the test explicitly owns it, and prove repository-write boundaries. Never commit generated indexes, local receipts, third-party checkouts, credentials, or package-manager caches.

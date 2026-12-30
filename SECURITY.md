# Security policy

Security fixes target the newest Akasha release candidate and the latest stable release when one exists.

Do not open a public issue for a vulnerability. Use GitHub’s private vulnerability-reporting flow for this repository. Include the affected command, platform, package version, minimal reproduction, and expected impact. Do not include unrelated repository source or credentials.

Akasha scans locally and keeps its deterministic runtime separate from model calls. Some semantic tooling may load project configuration or execute repository-controlled build scripts; Akasha reports those paths as trust-required and does not silently authorize them. `connect` and repository execution are dry-run/preview-first and require explicit apply or approval.

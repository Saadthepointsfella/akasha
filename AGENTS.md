# AGENTS.md

Durable instructions for any agent working in this repository. Read in full before edits.

## Hard stops

- **Do NOT scan private repositories from inside this checkout.** Use public repositories pinned to a commit
  (`bench/boot/corpus.lock.json`, `bench/verified-rate/corpus.lock.json`) or synthetic fixtures in the tree.
- **Do NOT add model inference to scanning or extraction.** Scans are deterministic and mechanical. An unproven
  fact stays UNKNOWN with a typed reason; it is never guessed.
- **Do NOT fall back to a file that is not in the tree.** A missing input is a typed error, never a silent default.
- **Do NOT add code nothing runs.** Every script and test is run by CI, a build step, the shipped bundle, or a
  command a document tells the reader to run (`scripts/dead-code-gate-v1.mjs` enforces this).
- **Do NOT write a figure without its evidence.** Every number in a document names a result file in this tree,
  and no document cites a commit id (`scripts/doc-evidence-check-v1.mjs`).

If you find yourself doing any of the above, stop and report it.

## What to read

- `docs/SUPPORT-MATRIX.md`: which repositories map, and the tests behind each claim.
- `docs/SAFETY-MODEL.md`: the preview, execute and verify contract.
- `CONTRIBUTING.md`: setup and the checks CI runs.

## Checks before a commit

`.github/workflows/akasha-v1-release.yml` is the list; `python scripts/ci_local_v1.py` runs it locally.

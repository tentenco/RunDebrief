# Clean source candidate (current working tree)

This local, reversible export includes modified and untracked source from the current
working tree. It applies `export-ignore` (including ignored ancestor directories),
excludes private agent context, reports, runtime settings, credential files, databases,
logs, dependencies and build outputs, then scans every included file's bytes for
credential and personal identifier patterns. It rejects symlinks rather than following
them and never prints matched values. Any failure prevents candidate creation.

```sh
export DEBRIEF_RELEASE_DENYLIST_FILE="artifacts/private-release-denylist.json"
pnpm check:public
node --test scripts/tests/export-clean-candidate.node.mjs
node scripts/export-clean-candidate.mjs --output reports/clean-source-candidate
node scripts/check-public-release.mjs --scan-tree reports/clean-source-candidate
```

The optional `DEBRIEF_RELEASE_DENYLIST_FILE` points to a **private** JSON file. Store
it in an export-ignored directory such as `artifacts/`; never put private names in
this script, source fixtures or public documentation. The file accepts `identifiers`
(an array of literal strings) and optional `patterns` (an array of regular expression
strings for context-dependent matches). Supply the same file to the source check,
export and extracted-tree check. A missing, invalid or unreadable configured file
fails closed without printing its contents or path. Omit the environment variable
only when no private project-specific list is available; generic credential, home
path, email and dynamically detected current-host checks still run. No personal or
customer names are built into the public scanner.

Generated `reports/**` and `artifacts/**` are excluded from root Vitest discovery.
This keeps exported copies and captured artifacts from being executed as duplicate
product tests. The original tests under `packages/` remain in the normal suite.

The destination must not exist. The generated `CLEAN_SOURCE_MANIFEST.json` contains
relative paths, SHA-256 checksums and modes. It has no local absolute path or commit
identity. Exported bytes are the bytes scanned, even if source files change afterwards.
A working tree can still change between individual reads; freeze development and review
the manifest before using a candidate for a build. Do not use `git archive HEAD` for
this candidate: it would omit uncommitted work. The older `docs/PUBLIC_EXPORT.md`
procedure applies only to a separately reviewed, committed public source release.

`--scan-tree` also scans built bundles, including binary strings and image metadata.
Findings are rule IDs, relative paths and line numbers, with no matched values. For
binary files line numbers refer to the decoded content; they are diagnostic locations,
not source lines. All symlinks are rejected, including internal bundle symlinks; inspect
and audit their canonical targets separately if a future bundle needs them.

These are pattern-based hygiene gates, not proof that arbitrary secrets cannot exist.
Fictional `example.com`, `example.org`, `example.net`, `*.example`, `*.invalid`, `*.test` and GitHub no-reply
addresses, documented fixture home names and obvious dummy credential values are allowed.
A real credential must never be disguised as a placeholder. Public source still needs
human content and image review. A source candidate is **not Mac App Store ready**:
it proves no signing, entitlement, sandbox, clean-account, App Review or distribution gate.

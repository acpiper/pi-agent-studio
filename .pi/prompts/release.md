---
description: Prepare a release version
argument-hint: "<New Version>"
---

Prepare version ($@). Merging the PR to `main` releases it, so do not tag or publish:

1. Review git commit records from last version.
2. Add a `## [$@] - YYYY-MM-DD` section to CHANGELOG.md (no `[Unreleased]` section).
3. Update package.json to increase version.
4. Write about newly added features to English and Chinese README.md as needed.
5. Run `pnpm fmt` and `pnpm lint`, check no error.
6. Run git commit ($@)

Don't copy the commit record exactly, focus on newly added important features and fixed major bugs!

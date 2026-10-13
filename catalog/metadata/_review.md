# Metadata records to review

Written by `bun tools/metadata-check.mjs`: records with confidence < 0.6 or a primary category no source hint supports. Fix the record (or add a hand fix to `catalog/overrides.json`), then remember the decision: `bun tools/metadata-check.mjs --decide keep|fix|open --id <id> --note "why"` (`catalog/metadata/_reviewed.json`). A decided record leaves this list until it changes.

Reviewed and left off: keep 360 · fix 10.

No records need review.

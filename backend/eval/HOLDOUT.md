# Held-Out Evaluation Governance & Bug-to-Fixture Rule

## Eye Rule (Item 2)
- `backend/eval/fixtures/tuning/` holds the 40+ active tuning fixtures used during prompt and classifier development.
- `backend/eval/fixtures/heldout/` holds the 15 held-out fixtures authored *after* the prompt froze.
- **Strictly Prohibited:** Do NOT open, read, or tune prompts against `eval/fixtures/heldout/` while developing changes.
- **Allowed Only On Failure Triage:** Held-out fixtures may be inspected **only when `eval --suite heldout` fails a CI gate**, and **only** to triage the failing production regression.

## Fixture-Per-Bug Rule (Item 7)
Every production misclassification bug MUST add an anonymised regression fixture to `eval/fixtures/tuning/cases.json` **before** the classifier/prompt fix lands, ensuring the test corpus grows from real production failures rather than hypotheticals.

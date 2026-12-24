# Proof-boundary attestation — rattle.skin contract

`proof-boundary-bot` clones a submitted project on the amd64 worker, runs the
real `rattlec build --proved` prover inside the pinned toolchain image, and
PATCHes rattle.skin with the *attested* boundary plus a durable proof
receipt. `proof-boundary-recheck` re-verifies stale projects weekly.

This document is the contract the rattle.skin hub must implement.

## What the bot attests

| Evidence observed on the worker | `verified_boundary` sent to the hub |
| --- | --- |
| `rattlec build --proved` exits 0, a nonempty Bazel `hostbuild` theorem exists, and the emitted x86-64 ELF is byte-identical to the checked `.verdict` | `"Verified to x86"` |
| Proofs checked as above but no matching ELF was emitted | `"AnTT Kernel Checked"` |
| No `proofs/` dir or `*.antt` files, or no BUILD.bazel in a project that doesn't claim a proof | `"Unproved"` |
| There are proofs, but the proved build failed or its proof couldn't be found; the clone failed, no BUILD.bazel located, toolchain timeout/infra failure | `verified_boundary: null` + `verification_status: "failed"` (flag) |

Proofs can go unconfirmed for reasons that aren't the proof, so that is reported
as "couldn't confirm", never as `"Unproved"`.

Self-reported values (`claimed_boundary`) are `"Verified to x86"`,
`"AnTT Kernel Checked"`, `"Spec Check Only"`, `"Unproved / Utility"`, or
`"Proposed / RFC"`. They are never trusted.

## What it builds

- **Only your own repositories, by default.** Anyone can list a project on
  rattle.skin. The build starts with a clean environment, but it runs on the same
  machine as the worker process that holds this project's keys, and Rattle doesn't
  defend against hostile source or build files. `RATTLE_BOUNDARY_OWNERS` is a
  comma-separated list of the GitHub owners it may build (default `opencolin`).
  Set it to `*` only once the bot has a Trigger.dev project of its own. The check
  reads the owner in the link, so remove a listing if you transfer its repository.
- **Only links to a repository or a folder in one** (`/owner/repo` or
  `/owner/repo/tree/<ref>/<path>`, where `<ref>` is a branch without a slash, or a
  tag).
  Issues, profile pages and other links are skipped.

A skipped project is not cloned, and nothing is sent to the hub.

## PATCH `RATTLE_API_URL/api/projects/<id>`

`Authorization: Bearer $RATTLE_API_KEY`, `Content-Type: application/json`.

```json
{
  "verified_boundary": "Verified to x86",
  "verified_at": "2026-01-04T03:00:00.000Z",
  "proof_receipt_url": "s3://<bucket>/receipts/<project_id>/<run_id>.json",
  "axiom_list": ["Rattle.core.specs.Lemmas.Auto"],
  "mismatch": false,
  "verification_status": "attested"
}
```

| Field | Notes |
| --- | --- |
| `verified_boundary` | `"Verified to x86" \| "AnTT Kernel Checked" \| "Unproved" \| null`. `null` only when `verification_status` is `"failed"`. |
| `verified_at` | ISO-8601 time the attestation ran. The weekly sweep re-verifies when this is absent, unparseable, or older than 30 days. |
| `proof_receipt_url` | `s3://` URI of the receipt JSON (see below). Private bucket — display as a link only if the hub brokers access, otherwise show it as an opaque identifier. |
| `axiom_list` | Sorted, deduplicated axioms parsed from the crate's `BUILD.bazel` (`axioms`, `allowed_axioms`, `trusted_axioms` attributes). |
| `mismatch` | `false` when the check confirms the claim. `"Verified to x86"` also confirms "AnTT Kernel Checked". "Spec Check Only", "Unproved / Utility" and "Proposed / RFC" don't claim a proof, so any result confirms them. `true` when the check found less than was claimed, couldn't run, or the project had no claim: treat as "claim not confirmed". |
| `verification_status` | `"attested"` or `"failed"`. `"failed"` is a flag: the bot could not run the check — **not** a verdict that the project is unproved. |
| `verification_error` | Present on `"failed"`: a short public reason (failed build, clone error, missing BUILD.bazel, timeout, infra failure). The build log is only in the private receipt. |

Unknown fields may be added later; the hub should ignore extras.

### What the hub should display

- Show an **attested badge** distinct from the self-reported one, e.g.
  "✓ Verified to x86 — attested 2026-01-04" alongside the submitter's claim.
- `mismatch: true` → visually flag: "claimed *X*, measured *Y*".
- `verification_status: "failed"` → flag as "attestation failed" (bot could
  not reach/build the repo), not "unproved". Keep the last successful
  `verified_boundary` visible if desired; do not overwrite semantics — the
  PATCH always carries the latest run.

## Proof receipt

Written to `s3://$RATTLE_ARTIFACT_BUCKET/receipts/<project_id>/<run_id>.json`
*before* the PATCH, so `proof_receipt_url` always resolves. `schema` is
`"rattle.skin/proof-receipt@1"`; it embeds the full PATCH body plus
`project_id`, sanitized `repo_url`, `crate_path`, cloned `commit` SHA,
`claimed_boundary`, `evidence` (entry point, per-check booleans, build log
tail), `toolchain` (pinned image digest + upstream revision), and
`trigger_run_id` linking back to the durable run.

## Endpoints the hub must implement

- `GET /api/projects` → `[{ id, repo_url, crate_path?, claimed_boundary?, verified_at? }]` — bare array or `{ "projects": [...] }`. Read by the weekly sweep. Bearer auth recommended.
- `PATCH /api/projects/<id>` → accepts the payload above; `2xx` required or the run retries (max 2 attempts).

## Triggering re-verification

- **Submitters**: the hub should enqueue a `proof-boundary-bot` run when a
  project is submitted or its `repo_url`/`crate_path` changes (Trigger.dev
  task `proof-boundary-bot`, payload `{ project_id, repo_url, crate_path?,
  claimed_boundary? }`). Direct trigger: `bun scripts/proof-boundary.ts`.
- **Weekly sweep**: `proof-boundary-recheck` (`0 3 * * 0` UTC) GETs the
  project list and batch-triggers a run per stale project, idempotency-keyed
  `proof-boundary:recheck:w<week>:<project_id>` (7-day TTL) so retries never
  double-verify.

## Environment

| Variable | Required | Purpose |
| --- | --- | --- |
| `RATTLE_API_URL` | no | Hub base URL (default `https://rattle.skin`). |
| `RATTLE_API_KEY` | hub-dependent | Bearer token for GET/PATCH. Unset → requests sent unauthenticated. |
| `RATTLE_BOUNDARY_OWNERS` | no | GitHub owners whose repositories the bot may build (default `opencolin`; `*` for anyone). |
| `GITHUB_TOKEN` | for private repos | Scoped `http.extraHeader` bearer for `https://github.com` clones. |
| `RATTLE_ARTIFACT_BUCKET`, `AWS_*`, `RATTLE_S3_ENDPOINT` | yes | Receipt storage (existing settings). |

## Safety notes

- The bot never executes built binaries; it only runs `rattlec build
  --proved` and compares artifacts — same posture as the existing pipeline.
- git and the prover start from a fixed environment with no keys in it. git also
  gets its own clone token and the worker's proxy settings.
- Clone depth is 1; `.git`, `node_modules`, `bazel-*` and `vendor` dirs are
  skipped during scanning; repo URLs are credential-stripped in receipts.
- One attestation at a time (`queue.concurrencyLimit: 1`), 40-minute max
  duration, 2 attempts — same footprint as `prove-rattle`.

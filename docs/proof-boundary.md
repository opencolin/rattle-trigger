# Proof-boundary attestation — rattle.skin contract

`proof-boundary-bot` clones a submitted project on the amd64 worker, proves a
copy of its crate with the pinned toolchain, and PATCHes rattle.skin with the
*attested* boundary plus a durable proof receipt. `proof-boundary-recheck`
re-verifies stale projects weekly.

This document is the contract the rattle.skin hub must implement.

## What the bot attests

| Evidence observed on the worker | `verified_boundary` sent to the hub |
| --- | --- |
| The proved build exits 0 with a nonempty theorem, and the emitted x86-64 ELF is byte-identical to the checked `.verdict` | `"Verified to x86"` |
| The proved build exits 0 with a nonempty theorem, for a library or without a matching ELF | `"AnTT Kernel Checked"` |
| The crate sets `proved = False`; or the project doesn't claim a proof, and has no Rattle source (or is listed as "Unproved / Utility", and the bot finds no crate) | `"Unproved"` |
| The project claims a proof, or shows one from an earlier check, and the bot couldn't confirm it: the build failed or can't be reproduced, or it found no crate or no repository | `verified_boundary: null` + `verification_status: "failed"` (flag) |
| The bot couldn't confirm a proof that nobody claims | nothing is sent; the reason is in the private receipt, with `published: false` |
| Trouble that isn't the project's: the network, the toolchain, the disk, or the 30-minute limit | nothing is sent; the run fails, and the weekly sweep tries again |

A proof can go unconfirmed for reasons that aren't the proof, so that is reported
as "couldn't confirm", never as `"Unproved"`. A crate needs no proofs by hand:
Rattle also proves a program safe without any.

### What a badge means

- **"Verified to x86"**: Rattle made this exact program, and its verdict covers all
  of it. It is as good as the contracts, which the bot doesn't read. A program with
  weak contracts, or none, passes too.
- **"AnTT Kernel Checked"**: the library's theorem was checked, and no more. Rattle's
  [known holes](https://github.com/anthropics/rattle/blob/main/rattle/docs/THREAT_MODEL_DETAILS.md#known-holes)
  start with "A library that builds may still have a false contract", and only a
  program's verdict rules that out. The bot refuses the plain ways to assume a proof
  (below), not all of them.
- **Either one** is about one crate and what it is built from, at one commit.

Self-reported values (`claimed_boundary`) are `"Verified to x86"`,
`"AnTT Kernel Checked"`, `"Spec Check Only"`, `"Unproved / Utility"`, or
`"Proposed / RFC"`. They are never trusted.

## What it builds

- **A copy of the crate, under build files of its own.** A project's build files
  are code, and that code can change Rattle's rules or write its "proof" itself.
  Rattle's [threat model](https://github.com/anthropics/rattle/blob/main/rattle/docs/THREAT_MODEL_DETAILS.md)
  says to copy an untrusted library under a build file of your own instead. So
  the crate, and the crates of the project that it needs, are copied into the
  toolchain's workspace, like `rattlec` does for one crate. Nothing in the
  project's `BUILD`, `.bzl`, `MODULE.bazel` or `.bazelrc` files is run. The bot
  only reads plain values from the `BUILD` files: the crates, their files, their
  dependencies and their settings (`src/lib/build-file.ts`, `src/lib/staged-crate.ts`).
- **Not everything can be copied.** These are refused as "can't reproduce": foreign
  code (`cc_deps`, `rust_deps`), a logic of its own, crates from other Bazel modules,
  values that aren't plain, such as `select()`, a crate declared by a macro or a loop,
  a `processor` that not every machine has, `needs_type_depth`, a folder listed as a
  source, a link out of the repository, and changed limits in `.bazelrc`.
- **A library may not lean on something unproved.** It is refused if it, or a crate it
  is built from, has `unproved` modules, or the word `extern` anywhere in its source:
  the contracts in an `extern` block are assumed, so a false one lets a library prove
  anything. A program needs neither rule, since its verdict makes up for both.
- **One crate per project**, and what it is built from. It is in the folder that the
  listing's `crate_path` or link names, or else the shallowest one whose `BUILD` file
  declares a Rattle crate, with its proofs on if there is one. In a folder with
  several, it is the one named after the folder, then a program, then a library. If
  that crate turns its proofs off, `NAME.proved` or the like can stand in for `NAME`,
  as long as it is the same code. A folder without a `BUILD` file is built the way
  `rattlec` would build its `src/main.rt`, `src/lib.rt` or only `.rt` file in `src/`.
- **Rattle's own demos** (`rattle/examples/zlib` and `rattle/examples/ray_tracer` on
  the `main` branch of `anthropics/rattle`) only build inside Rattle's repository. They
  are checked in the copy that the toolchain comes with, so at its pinned revision.
- **Only your own repositories, by default.** Anyone can list a project on
  rattle.skin. No project code runs, and the build starts with a clean environment.
  But it runs on the same machine as the worker process that holds this project's
  keys, and Rattle doesn't promise to withstand hostile source. `RATTLE_BOUNDARY_OWNERS`
  is a comma-separated list of the GitHub owners it may build (default `opencolin`).
  Set it to `*` only once the bot has a Trigger.dev project of its own. The check
  reads the owner in the link, so remove a listing if you transfer its repository.
  Rattle's demos bring in nobody's code, so they need no entry.
- **Only links to a repository or a folder in one** (`/owner/repo` or
  `/owner/repo/tree/<ref>/<path>`, where `<ref>` is a branch without a slash, or a
  tag).
  Issues, profile pages and other links are skipped.

A skipped project is not cloned, and nothing is sent to the hub. Clones use no token:
anyone can list a repository, and what the bot finds in it is published.

## PATCH `RATTLE_API_URL/api/projects/<id>`

`Authorization: Bearer $RATTLE_API_KEY`, `Content-Type: application/json`.

```json
{
  "verified_boundary": "Verified to x86",
  "verified_at": "2026-01-04T03:00:00.000Z",
  "proof_receipt_url": "s3://<bucket>/receipts/<project_id>/<run_id>.json",
  "axiom_list": ["Prim.Axiom.lem"],
  "mismatch": false,
  "verification_status": "attested",
  "repo_url": "https://github.com/opencolin/rattle-101",
  "crate_path": "examples/midpoint_proved",
  "crate": "midpoint_proved",
  "commit": "bc7cca0..."
}
```

| Field | Notes |
| --- | --- |
| `verified_boundary` | `"Verified to x86" \| "AnTT Kernel Checked" \| "Unproved" \| null`. `null` only when `verification_status` is `"failed"`. |
| `verified_at` | ISO-8601 time the attestation ran. The weekly sweep re-verifies when this is absent, unparseable, or older than 30 days. |
| `proof_receipt_url` | `s3://` URI of the receipt JSON (see below). Private bucket — display as a link only if the hub brokers access, otherwise show it as an opaque identifier. |
| `axiom_list` | The `axioms` that a confirmed crate's rule lists, sorted: `Prim.Axiom.lem`, `Prim.Axiom.ac` or neither. Rattle refuses a proof that uses any other. |
| `mismatch` | `false` when the check confirms the claim. `"Verified to x86"` also confirms "AnTT Kernel Checked". "Spec Check Only", "Unproved / Utility", "Proposed / RFC" and no claim at all don't claim a proof, so any result confirms them. `true` when the check found less than was claimed, or couldn't confirm it: treat as "claim not confirmed". |
| `verification_status` | `"attested"` or `"failed"`. `"failed"` is a flag, and is only sent for a project that claims a proof or shows one from an earlier check: the bot could not confirm it — **not** a verdict that the project is unproved. |
| `verification_error` | Present on `"failed"`: a short public reason, from a fixed list (`unconfirmed` in `src/lib/proof-boundary-core.ts`). The build log and other details are only in the private receipt. |
| `repo_url`, `crate_path`, `crate`, `commit` | What was checked: the crate's name and folder, its repository, and the commit (for Rattle's demos, the toolchain's pinned revision). |

Unknown fields may be added later; the hub should ignore extras.

### What the hub should display

- Show an **attested badge** distinct from the self-reported one, e.g.
  "✓ Verified to x86 — attested 2026-01-04" alongside the submitter's claim.
- `mismatch: true` → visually flag: "claimed *X*, measured *Y*".
- **`crate`, `crate_path` and `commit` beside the badge.** A result covers one crate at
  one commit, not the whole project.
- **No badge older than 45 days.** A healthy project is checked again every 30 to 37
  days. One that isn't may never finish its build again, or may link somewhere the
  bot doesn't go, and then nothing is sent.
- **No result for something else.** Drop it when a project's `repo_url`, `crate_path`
  or claim changes.
- `verification_status: "failed"` → flag as "couldn't confirm", not "unproved".

## Proof receipt

Written to `s3://$RATTLE_ARTIFACT_BUCKET/receipts/<project_id>/<run_id>.json`
*before* the PATCH, so `proof_receipt_url` always resolves. A run that fails for
reasons of its own writes none. `schema` is
`"rattle.skin/proof-receipt@1"`; it embeds the full PATCH body plus
`project_id`, sanitized `repo_url`, `crate_path`, cloned `commit` SHA,
`claimed_boundary`, `published`, `evidence` (what was built, per-check booleans,
build log tail or the reason it can't be reproduced), `toolchain` (pinned image digest + upstream revision), and
`trigger_run_id` linking back to the durable run.

## Endpoints the hub must implement

- `GET /api/projects` → `[{ id, repo_url, crate_path?, claimed_boundary?, verified_at? }]` — bare array or `{ "projects": [...] }`. Read by the weekly sweep. Bearer auth recommended.
- `PATCH /api/projects/<id>` → accepts the payload above; `2xx` required or the run retries (max 2 attempts).

## Triggering re-verification

- **Submitters**: the hub should enqueue a `proof-boundary-bot` run when a
  project is submitted or its `repo_url`, `crate_path` or claim changes (Trigger.dev
  task `proof-boundary-bot`, payload `{ project_id, repo_url, crate_path?,
  claimed_boundary? }`). Direct trigger: `bun scripts/proof-boundary.ts`.
- **Weekly sweep**: `proof-boundary-recheck` (`0 3 * * 0` UTC, staging only) GETs the
  project list and batch-triggers a run per stale project, idempotency-keyed
  `proof-boundary:recheck:w<week>:<project_id>` (7-day TTL) so retries never
  double-verify.

## Environment

| Variable | Required | Purpose |
| --- | --- | --- |
| `RATTLE_API_URL` | no | Hub base URL (default `https://rattle.skin`). |
| `RATTLE_API_KEY` | hub-dependent | Bearer token for GET/PATCH. Unset → requests sent unauthenticated. |
| `RATTLE_BOUNDARY_OWNERS` | no | GitHub owners whose repositories the bot may build (default `opencolin`; `*` for anyone). |
| `RATTLE_ARTIFACT_BUCKET`, `AWS_*`, `RATTLE_S3_ENDPOINT` | yes | Receipt storage (existing settings). |

## Safety notes

- The bot never executes built binaries, or anything else from a project. It runs
  `bazel build` on its own build files and compares artifacts.
- Only plain files are copied, and no build files. Links are followed inside the
  clone, and a crate with one that leads out of it is refused. A copy is deleted
  after its build.
- git and the prover start from a fixed environment with no keys in it. git also
  gets the worker's proxy settings.
- Clone depth is 1; `.git`, `node_modules`, `bazel-*` and `vendor` dirs are
  skipped during scanning; repo URLs are credential-stripped in receipts.
- One attestation at a time (`queue.concurrencyLimit: 1`), 40-minute max
  duration, 2 attempts — same footprint as `prove-rattle`.

# RattleBench: model benchmark matrix for verified Rattle synthesis

RattleBench answers "which AI model writes the best verified Rattle?" A
challenge is **spec-only**: `specs/*.antt` math definitions plus a function
signature carrying a `requires`/`ensures` contract — no implementation. A
model under test must produce `src/main.rt` (implementation + `fn main()`
entry) and `proofs/Lib.antt` (AnTT proof) that the amd64 toolchain accepts
under `rattlec build --proved` (equivalently `rattle-entry --proved`).

Two Trigger.dev tasks implement it (src/trigger/rattlebench.ts):

- `bench-spec` (machine `large-2x`, queue concurrency 1): one
  (model × challenge) cell. Input `{ challenge_id, model_id,
  attempt_budget }`. Loops propose → compile → feed diagnostics back up to
  `attempt_budget` candidates and returns a cell record:
  `{ challenge_id, model_id, passed, iterations, wall_ms, input_tokens?,
  output_tokens?, axiom_count, elf_sha256?, diagnostic? }`.
- `rattlebench` (parent): input `{ models?, challenge_ids?,
  attempt_budget? }`. `models` defaults to the `RATTLEBENCH_MODELS` env
  (comma-separated Vercel AI Gateway ids); `challenge_ids` defaults to all
  directories under the benchmarks root. It `batchTriggerAndWait`s
  `bench-spec` for the full cross product with idempotency key
  `bench:<model>:<challenge>` per cell, aggregates the matrix, writes
  `bench/<runId>.json` to the artifact bucket, and POSTs the same document
  to the rattle.skin leaderboard endpoint.

## Scoring rules

- A cell **passes** only when the toolchain accepts the candidate under
  `--proved` **and** the generated proof plus compiler log contain zero
  `axiom` declarations (`axiom_count == 0`). An accepted proof that
  smuggles an assumption in as an axiom is recorded as
  `passed: false` with `diagnostic: "accepted proof reported unexpected
  axioms"`.
- **Per-challenge ranking** (`per_challenge_winners`): passed cells first,
  ties broken by `iterations` ascending, then total tokens
  (`input_tokens + output_tokens`; a cell with no reported usage sorts
  last among equals), then `wall_ms` ascending.
- **Leaderboard rows**: `passes` descending, then summed `iterations` on
  passing cells ascending, then summed tokens ascending, then summed
  `wall_ms` ascending. `rank` is 1-based.
- Failed child runs (task error, abort, retry exhaustion) become cells
  with `passed: false`, `iterations: 0` and an `error` string, so one
  crashed model does not void the matrix.

## Challenge layout

```
benchmarks/<challenge_id>/
  spec.antt      fixed specs/Lib.antt content (the model must not edit it)
  signature.rt   #[total] fn signature + requires/ensures only, no body
  README.md      obligation description, fed to the model verbatim
```

`challenge_id` must match `^[a-z0-9][a-z0-9_-]{0,63}$`. The benchmarks
root defaults to `benchmarks/` and is overridable with `RATTLEBENCH_DIR`.
Bundled challenges, easiest to hardest:

| challenge_id | obligation |
|---|---|
| `midpoint-interval-u8` | byte in `[a,b]` without u8 overflow (Rattle-101 midpoint) |
| `clamp-u8` | clamp `x` into `[lo,hi]`, three-way branch proof |
| `slice-head-nonempty` | index `xs[0]` of a provably nonempty prefix |
| `abs-diff-u16` | exact `|a − b|`, disjunctive spec, no precondition |
| `percent-floor-ghost` | `floor(part×100/whole)` exact floor ghost invariant |

To add a challenge: create the directory with the three files, keep the
signature contract-only (any `{`/`}` outside `requires {…}`/`ensures {…}`
is rejected at load), and it is picked up by the default `challenge_ids`
scan — or name it explicitly in the parent payload.

## Environment

| var | purpose |
|---|---|
| `AI_GATEWAY_API_KEY` | required on the worker for `bench-spec` model calls |
| `RATTLEBENCH_MODELS` | default model list, e.g. `anthropic/claude-sonnet-5.6,openai/gpt-5` |
| `RATTLEBENCH_DIR` | benchmarks root on the worker (default `benchmarks`) |
| `RATTLE_API_URL` | hub base URL (default `https://rattle.skin`) |
| `RATTLE_API_KEY` | bearer token for `POST /api/bench`; unset → hub push skipped |
| `RATTLE_ARTIFACT_BUCKET`, `AWS_*`, `RATTLE_S3_ENDPOINT` | existing storage env for `bench/<runId>.json` |

## rattle.skin `/api/bench` contract (assumed — hub side does not exist yet)

```
POST {RATTLE_API_URL}/api/bench
Authorization: Bearer {RATTLE_API_KEY}
Content-Type: application/json
Body: the same matrix document written to bench/<runId>.json
```

The body is the `BenchMatrix`:

```jsonc
{
  "version": 1,
  "run_id": "<trigger run id>",
  "generated_at": "<RFC 3339>",
  "models": ["anthropic/claude-sonnet-5.6"],
  "challenges": ["midpoint-interval-u8"],
  "cells": [{
    "challenge_id": "midpoint-interval-u8",
    "model_id": "anthropic/claude-sonnet-5.6",
    "passed": true,
    "iterations": 1,
    "wall_ms": 123456,
    "input_tokens": 1000,
    "output_tokens": 4000,
    "axiom_count": 0,
    "elf_sha256": "<64 hex>",
    "diagnostic": "optional failure text",
    "error": "optional child-run error"
  }],
  "leaderboard": [{ "model_id": "…", "passes": 5, "total": 5,
    "pass_rate": 1, "iterations": 7, "input_tokens": 9000,
    "output_tokens": 30000, "wall_ms": 800000, "rank": 1 }],
  "per_challenge_winners": { "midpoint-interval-u8": "anthropic/claude-sonnet-5.6" }
}
```

Assumptions the hub should honor (document and align when it is built):

- The endpoint is **upsert-by-`run_id`**: re-POSTing the same run replaces
  it, matching Trigger's run-level idempotency.
- Any 2xx is success. Non-2xx or network failure is recorded in the parent
  output under `hub` (`{ attempted, status?, error? }`) and does **not**
  fail the run — S3 `bench/<runId>.json` remains the source of truth.
- Cells with `error` should render as "run failed", distinct from
  `passed: false` proof failures.
- `input_tokens`/`output_tokens` may be absent when a provider reports no
  usage; the hub should treat them as unknown, not zero.

## Local driver

`scripts/rattlebench.ts` mirrors `scripts/trigger.ts`:

```sh
bun scripts/rattlebench.ts                                  # env models × all challenges
bun scripts/rattlebench.ts --models anthropic/claude-sonnet-5.6 \
  --challenges midpoint-interval-u8,clamp-u8 --attempts 2
```

prints the parent run handle id. The same `TRIGGER_SECRET_KEY` rules as
`demo:trigger` apply.

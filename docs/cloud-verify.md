# cloud-verify: x86-64 AnTT proof CI for `rattle-mac` users

Upstream Rattle only builds on x86-64 Linux, and `rattle-mac`
(`brew install saadfikri/tap/rattle-mac`) cannot run the real AnTT proof
kernel. `cloud-verify` closes that gap: a CI system (or rattle.skin) POSTs a
git ref to Trigger.dev, the amd64 worker clones it and runs the real prover,
and the result lands back on the PR as a GitHub check run plus a proof receipt
in the artifact bucket.

Task id: **`cloud-verify`** · machine `large-2x` · queue concurrency 1 ·
max duration 40 min (30 min proof deadline + clone/reporting headroom).

## Webhook contract

Trigger the task over the Trigger.dev REST API — no SDK needed:

```
POST https://api.trigger.dev/api/v1/tasks/cloud-verify/trigger
Authorization: Bearer $TRIGGER_SECRET_KEY     # tr_stg_sk_… / tr_prod_sk_… for that environment
Content-Type: application/json

{
  "payload": {
    "repo_url":   "https://github.com/owner/repo",        // required, https only
    "ref":        "feat/my-branch-or-40-char-sha",        // required, branch/tag/sha
    "crate_path": "crates/my_crate",                      // required, repo-relative ("." = root)
    "github": {                                            // optional; omit to skip check runs
      "check_run_id": 123456789,                           // optional: PATCH an existing check run
      "installation_notes": "Installed via rattle.skin"    // optional: rendered in the summary
    },
    "callback_url": "https://ci.example.com/rattle/done"  // optional, https only; gets the receipt JSON
  },
  "options": {
    "idempotencyKey": "rattle:owner/repo:<sha>"           // recommended: <repo>:<commit> dedupes pushes
  }
}
```

Response: `{ "id": "run_…" }`. The run's `cloudVerify` metadata (dashboard/API)
carries `status`, `conclusion`, `headSha`, `axioms`, `elfSha256`, `checkRun`,
`errors`; the full receipt is also the task output.

### What the run does

1. `git clone --depth 1 --branch <ref>` (falls back to `fetch <sha>` for
   unadvertised commits) using `GITHUB_TOKEN` via a git `extraheader` for
   github.com — the token never appears in the remote URL or logs.
2. Reads `<crate_path>/BUILD.bazel` and parses the first `rattle_*` rule for
   `name`, `axioms`, `unproved`, `proved = False` (see limitations below).
3. Proves the crate on the pinned amd64 toolchain:
   - If the repo is a Bazel module (`MODULE.bazel`/`WORKSPACE`) *and* the crate
     has a `rattle_*` rule → `bazel build --override_module=rattle=<pinned
     workspace> //<crate_path>:<name>` in the clone.
   - Otherwise → `rattlec build --proved -o out src/main.rt` in the crate dir
     (same hostbuild mechanism `prove-rattle` uses; requires `src/main.rt`).
4. Requires the proven ELF to be a valid x86-64 executable whose bytes equal a
   `*.verdict` output, alongside a non-empty `*.theorem` — the same invariant
   `createCompiler()` enforces.
5. Writes `runs/<runId>/program`, `compiler.log`, then `receipt.json` last
   (completion marker) to `RATTLE_ARTIFACT_BUCKET`.
6. Creates or updates the check run; POSTs the receipt to `callback_url`.

### Check-run conclusions

| Outcome | Conclusion |
|---|---|
| Proof passed **and** BUILD.bazel declares a **non-empty** `axioms` list | `success` |
| Proof passed but no `axioms` attribute was verified, or it is empty | `neutral` |
| Compiler/proof rejected the crate | `failure` |
| Clone failed, toolchain missing, artifacts mismatched | `neutral` |

Per the feature contract, `success` is reserved for proofs whose declared axiom
surface is verified non-empty. An `axioms = []` crate (the strongest kind of
proof in AnTT terms) therefore reports `neutral` with an explanatory summary —
if your project treats "no axioms" as ideal, relax `checkConclusion` in
`src/lib/cloud-verify-model.ts`.

The summary markdown shows the verdict, a field table (ref → sha, crate,
builder, ELF/theorem sha256, proof time), the axiom table, unproved-module and
`proved = False` warnings, a diagnostic excerpt on failure, `s3://` artifact
links, and the pinned toolchain image digest.

## GitHub permissions

Use a **GitHub App installation access token** in `GITHUB_TOKEN`:

| Permission | Access | Why |
|---|---|---|
| Checks | Read & write | Create (`POST`) and update (`PATCH`) check runs |
| Contents | Read | Clone private repos over HTTPS (`x-access-token` auth) |

A fine-grained PAT works for a single repo (Checks:write, Contents:read). The
worker needs no other scopes; keep the token scoped to the repos under test.

## Environment variables (Trigger project environment)

| Variable | Purpose |
|---|---|
| `GITHUB_TOKEN` | Check-run writes + private clone auth |
| `RATTLE_ARTIFACT_BUCKET` | Private bucket for `runs/<runId>/` artifacts |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Bucket access |
| `RATTLE_S3_ENDPOINT` | Optional S3-compatible endpoint |
| `TRIGGER_SECRET_KEY` | Caller-side only — the CI secret that triggers the task |

The task also needs the same toolchain layer as `prove-rattle` (bazel, rattlec,
`/home/ubuntu/rattle` workspace, AVX2 x86-64 runner) — already provided by the
`rattle-linux-amd64` build extension in `trigger.config.ts`.

## Sample GitHub Actions step

Trigger the task on push from a workflow in the *source* repo. Create a check
run first (with your App token) and pass its id, or omit `github` entirely and
poll run metadata / use `callback_url`.

```yaml
name: rattle-proof
on: [push]
jobs:
  prove:
    runs-on: ubuntu-latest
    permissions:
      checks: write        # for the GITHUB_TOKEN check-run creation below
    steps:
      - name: Open pending check run
        id: check
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: |
          echo "id=$(gh api repos/${{ github.repository }}/check-runs -f name='Rattle proof (cloud x86-64)' \
            -f head_sha='${{ github.sha }}' -f status=in_progress --jq .id)" >> "$GITHUB_OUTPUT"
      - name: Trigger cloud x86-64 proof
        env:
          TRIGGER_SECRET_KEY: ${{ secrets.TRIGGER_SECRET_KEY }}
        run: |
          curl -sSf -X POST https://api.trigger.dev/api/v1/tasks/cloud-verify/trigger \
            -H "Authorization: Bearer $TRIGGER_SECRET_KEY" \
            -H "Content-Type: application/json" \
            -d '{
              "payload": {
                "repo_url": "https://github.com/${{ github.repository }}",
                "ref": "${{ github.sha }}",
                "crate_path": "crates/my_crate",
                "github": { "check_run_id": ${{ steps.check.outputs.id }} }
              },
              "options": { "idempotencyKey": "rattle:${{ github.repository }}:${{ github.sha }}" }
            }'
```

Note the check-run PAT (`secrets.GITHUB_TOKEN`) only *creates* the pending run;
the worker's `GITHUB_TOKEN` (your App installation token) PATCHes it complete.
A simpler alternative: omit the check-run step and let the task **create** the
run itself — it knows `head_sha` after cloning.

## BUILD.bazel parsing limitations

`parseBuildBazel` is a regex scan, **not** a Starlark evaluator:

- reads only the *first* `rattle_binary`/`rattle_library`/`rattle_logic`/
  `rattle_test` rule in the file;
- `axioms` and `unproved` must be literal lists of quoted strings
  (`axioms = ["Prim.Axiom.lem"]`) — variables, `+` concatenation, `select()`,
  and comprehensions are not evaluated (attribute absent → `axioms: null`);
- `name` is the first literal `name = "…"` after the rule keyword; the crate
  name is `name` up to the first `.` (upstream convention);
- `proved = False` / non-empty `unproved` are surfaced as warnings, not
  evaluated.

These are deliberate: the receipt reports what was *declared*, and the real
AnTT kernel remains the source of truth for what was *proved*.

## Local CLI

```sh
TRIGGER_SECRET_KEY=tr_dev_sk_… bun scripts/cloud-verify.ts \
  https://github.com/owner/repo main crates/my_crate
```

Prints the validated payload and the run id.

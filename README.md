# Trigger.dev × Rattle: generate, prove, review, publish

An agent proposes a tiny Rattle program and its AnTT contract, Trigger.dev runs the real prover, and a human decides whether that contract actually captures the intent. This is an independent project, not an Anthropic or Trigger.dev endorsement.

The demo takes two ordered bytes and returns a byte between them. The agent can edit two bounded arithmetic fragments (implementation and postcondition) but not the compiler command, imports, tests, proof settings, or artifact destination. The bundled fixture computes the midpoint without overflowing. A proof of the interval contract does **not** prove exact midpoint rounding; the reviewer decides whether the interval contract is strong enough for the intended use.

## Quick start

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun test
bun run trigger:build
bun run demo:compile --emit
```

Tests run locally without Trigger.dev, a model key, S3, or a Rattle toolchain. `trigger:build` bundles and indexes both tasks locally using Node.js 26, without a Trigger account. The emit command writes real `src/main.rt`, `specs/Lib.antt`, and `proofs/Lib.antt` to `artifacts/fixture/`; it does not prove them. The example uses the arithmetic and `default_tactic` pattern from Rattle 101.

To compile that fixture locally, use an x86-64 Docker host with AVX2 and at least 16 GiB available to Docker (or Apple Silicon Docker Desktop with Rosetta enabled and 16 GiB allocated). The pinned third-party image is a roughly 3.3 GB download. No compiler bootstrap is needed:

```sh
mkdir -p artifacts/build
docker run --rm --platform linux/amd64 --network=none \
  --user root -e "RATTLE_OWNER=$(id -u):$(id -g)" \
  -v "$PWD/artifacts/fixture:/work:ro" -v "$PWD/artifacts/build:/out" \
  ghcr.io/burkestar/rattle@sha256:f711761b1db7fc99da22d2ed45ff060823f203950183125ad4456899525b827c \
  rattle-entry --name fixture --proved src/main.rt
```

On an x86-64 worker with the exact toolchain paths in `trigger.config.ts`, `bun run demo:compile` also checks that the ELF matches the Bazel verdict and emits local proof evidence. Neither local compile command publishes.

## Run the durable demo in Trigger.dev

1. Create a dedicated Trigger.dev project and a **private** S3 bucket. Put the project reference in `TRIGGER_PROJECT_REF` locally. Set `RATTLE_ARTIFACT_BUCKET`, AWS region and credentials, and optionally `RATTLE_S3_ENDPOINT` in the Trigger environment. Grant the worker object read/write access only to the bucket's `runs/` and `releases/` prefixes. A bucket-prefix listing grant lets S3 distinguish an absent checkpoint from access denied. For agent mode, set `AI_GATEWAY_API_KEY` and optionally `RATTLE_MODEL` there; fixture mode needs no model key. `.env.example` lists settings. Do not commit environment files.
2. From an authenticated Trigger CLI session, run `bun run trigger:deploy --env staging` (or use the team's existing release pipeline). The build extension puts the compiler, Bazel and prebuilt AnTT/Rattle proof cache from the pinned amd64 image into the worker image. It streams them in with `crane export` and leaves their timestamps alone, so the build needs about 15 GB of disk. `COPY --from` needs about twice that, and Trigger's hosted builder ran out. The `prove-rattle` task uses `large-2x`, which must provide 16 GiB RAM and an AVX2-capable x86-64 runner. Run `trigger dev` only on an x86-64 Linux host with that toolchain already installed; it does not provision the image on macOS.

   A deploy to staging also starts two schedules, `conformance-nightly` and `proof-boundary-recheck`. Production doesn't get them unless you add `"PRODUCTION"` to their `environments`.
3. With the **same environment's** server-side `TRIGGER_SECRET_KEY` loaded locally, run:

   ```sh
   bun run demo:trigger fixture   # deterministic first run
   bun run demo:trigger agent     # AI proposes and revises code and contracts
   ```

   Save the printed `RUN_ID`. The Trigger dashboard shows the `generating`, `proving`, and `waiting-for-review` phases. The parent checkpoints while its proof child runs; each compile has up to 30 minutes and interrupted work can be retried. Failed compiler diagnostics go back to the agent for up to four distinct candidates. The worker only accepts `rattlec build --proved` and does not execute generated binaries.
4. When the parent reaches `waiting-for-review`, run `bun run demo:review show "$RUN_ID"` or open the run's `review` metadata in the Trigger dashboard. Compare `brief`, `files.source`, and `files.spec` before deciding. To complete the waitpoint, use the digest shown in that packet:

   ```sh
   bun run demo:review decide "$RUN_ID" approve "$REVIEW_DIGEST" "Demo reviewer"
   # Or replace approve with reject, to demonstrate that nothing ships.
   ```

   Trigger suspends the parent during `wait.forToken()` (no active compute is billed for the suspended wait). The review expires after 48 hours. Only someone with trusted Trigger project credentials should complete a waitpoint. The reviewer name is an operator annotation, not an identity assertion. Do not expose your server key or the token URL.
5. After approval the run returns keys for the ELF and `proof-coverage.json`. Read them from the private bucket, e.g. `aws s3 cp "s3://$RATTLE_ARTIFACT_BUCKET/$BINARY_KEY" ./program`. The proof report is written last; use it as the release marker. The release directory also contains the reviewed sources and proof, and the compiler log. A rejection, expiry, malformed approval, digest mismatch, or failed proof never creates a release marker.

## What the report means

The report records the toolchain image and revision, successful AnTT theorem and linked-verdict evidence, hashes for the reviewed files and binary, and the approval. It is not a percentage or a claim that the spec expresses every security requirement. Rattle, AnTT, the compiler/toolchain, and the Linux model remain part of the trusted base. The preset deliberately exposes no agent shell, arbitrary file writes, or runtime invocation of generated code. Treat the research toolchain and its third-party distribution accordingly; do not turn this project into an arbitrary-source compilation service.

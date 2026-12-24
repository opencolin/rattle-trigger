import { AbortTaskRunError, metadata, schemaTask } from "@trigger.dev/sdk";
import { z } from "zod";
import { sha256 } from "../model.js";
import { s3Storage, writeJson } from "../storage.js";
import { requireLinuxToolchain } from "../toolchain.js";
import { proposeBenchCandidate } from "../lib/rattlebench-agent.js";
import { createBenchCompiler, type BenchCandidate } from "../lib/rattlebench-compile.js";
import { benchDir, challengeIdSchema, listChallenges, loadChallenge, modelIdSchema } from "../lib/rattlebench-manifest.js";
import {
  benchCellSchema, benchIdempotencyKey, buildMatrix, type BenchCell,
} from "../lib/rattlebench-matrix.js";

/**
 * RattleBench: which AI model writes the best verified Rattle?
 *
 * `bench-spec` runs one (model × challenge) attempt loop on a large-2x
 * worker with the amd64 toolchain: the model proposes full
 * implementation + AnTT proofs for a spec-only challenge, the compiler
 * runs `rattlec build --proved`, and a pass requires acceptance with zero
 * unexpected axioms.
 *
 * `rattlebench` is the parent: it batch-triggers the full model ×
 * challenge matrix, aggregates cells into bench/<runId>.json on S3, and
 * POSTs the same matrix to the rattle.skin leaderboard API (see
 * docs/rattlebench.md for the /api/bench contract).
 *
 * Environment:
 *   AI_GATEWAY_API_KEY   required by bench-spec for model calls (Vercel AI Gateway)
 *   RATTLEBENCH_MODELS   comma-separated gateway model ids used when
 *                        rattlebench payload omits `models`
 *   RATTLEBENCH_DIR      benchmarks root on the worker (default "benchmarks")
 *   RATTLE_API_URL       leaderboard hub base URL (default https://rattle.skin)
 *   RATTLE_API_KEY       bearer token for POST /api/bench; unset skips the hub push
 *   RATTLE_ARTIFACT_BUCKET + AWS_* / RATTLE_S3_ENDPOINT
 *                        existing object storage env for bench/<runId>.json
 */

const attemptBudgetSchema = z.number().int().min(1).max(8).default(4);

export const benchSpec = schemaTask({
  id: "bench-spec",
  schema: z.strictObject({
    challenge_id: challengeIdSchema,
    model_id: modelIdSchema,
    attempt_budget: attemptBudgetSchema,
  }),
  machine: "large-2x",
  queue: { concurrencyLimit: 1 },
  // attempt_budget x (30 min compile + generation slack) worst case.
  maxDuration: 17_000,
  retry: { maxAttempts: 2 },
  run: async ({ challenge_id, model_id, attempt_budget }): Promise<BenchCell> => {
    try { await requireLinuxToolchain(); }
    catch (error) { throw new AbortTaskRunError((error as Error).message); }

    const start = Date.now();
    const challenge = await loadChallenge(benchDir(), challenge_id);
    const compile = createBenchCompiler();
    let previous: { candidate: BenchCandidate; diagnostic: string } | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let sawUsage = false;
    let iterations = 0;

    for (let attempt = 1; attempt <= attempt_budget; attempt++) {
      metadata.set("phase", "generating");
      metadata.set("attempt", attempt);
      const proposal = await proposeBenchCandidate(model_id, challenge, previous);
      if (proposal.inputTokens !== undefined || proposal.outputTokens !== undefined) sawUsage = true;
      inputTokens += proposal.inputTokens ?? 0;
      outputTokens += proposal.outputTokens ?? 0;
      iterations++;
      metadata.set("phase", "proving");
      const result = await compile(proposal.candidate, challenge.spec);
      if (result.status === "failed") {
        previous = { candidate: proposal.candidate, diagnostic: result.diagnostic };
        continue;
      }
      const passed = result.axiomCount === 0;
      const base: BenchCell = {
        challenge_id: challenge.id,
        model_id,
        passed,
        iterations,
        wall_ms: Date.now() - start,
        input_tokens: sawUsage ? inputTokens : undefined,
        output_tokens: sawUsage ? outputTokens : undefined,
        axiom_count: result.axiomCount,
        elf_sha256: result.proof.binarySha256,
        diagnostic: passed ? undefined : "accepted proof reported unexpected axioms",
      };
      return base;
    }
    return {
      challenge_id: challenge.id,
      model_id,
      passed: false,
      iterations,
      wall_ms: Date.now() - start,
      input_tokens: sawUsage ? inputTokens : undefined,
      output_tokens: sawUsage ? outputTokens : undefined,
      axiom_count: 0,
      diagnostic: previous?.diagnostic ?? "no candidate produced",
    };
  },
});

function modelsFromEnv() {
  const raw = process.env.RATTLEBENCH_MODELS ?? "";
  return z.array(modelIdSchema).min(1).parse(
    raw.split(",").map(value => value.trim()).filter(Boolean),
  );
}

async function postToHub(matrix: unknown): Promise<{ attempted: boolean; status?: number; error?: string }> {
  const apiKey = process.env.RATTLE_API_KEY;
  if (!apiKey) return { attempted: false };
  const base = (process.env.RATTLE_API_URL || "https://rattle.skin").replace(/\/+$/, "");
  try {
    const response = await fetch(`${base}/api/bench`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(matrix),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      return { attempted: true, status: response.status, error: `hub responded ${response.status}` };
    }
    return { attempted: true, status: response.status };
  } catch (error) {
    return { attempted: true, error: (error as Error).message };
  }
}

export const rattlebench = schemaTask({
  id: "rattlebench",
  schema: z.strictObject({
    models: z.array(modelIdSchema).min(1).optional(),
    challenge_ids: z.array(challengeIdSchema).min(1).optional(),
    attempt_budget: attemptBudgetSchema.optional(),
  }),
  // Children run serially on the toolchain queue; suspended batch waiting
  // can far exceed the project default, so give the parent a day.
  maxDuration: 86_400,
  retry: { maxAttempts: 1 },
  run: async (payload, { ctx }) => {
    const models = payload.models ?? modelsFromEnv();
    const challengeIds = payload.challenge_ids ?? await listChallenges(benchDir());
    if (!challengeIds.length) throw new AbortTaskRunError(`No challenges found under ${benchDir()}`);
    const attemptBudget = payload.attempt_budget ?? 4;

    const items = models.flatMap(model => challengeIds.map(challengeId => ({
      payload: { challenge_id: challengeId, model_id: model, attempt_budget: attemptBudget },
      options: { idempotencyKey: benchIdempotencyKey(model, challengeId) },
    })));
    metadata.set("matrix", { models, challenges: challengeIds, cells: items.length });
    const batch = await benchSpec.batchTriggerAndWait(items);

    const cells: BenchCell[] = batch.runs.map((run, index) => {
      if (run.ok) return benchCellSchema.parse(run.output);
      const wanted = items[index]!.payload;
      return {
        challenge_id: wanted.challenge_id,
        model_id: wanted.model_id,
        passed: false,
        iterations: 0,
        wall_ms: 0,
        axiom_count: 0,
        error: run.error instanceof Error ? run.error.message : String(run.error),
      };
    });

    const matrix = buildMatrix({
      runId: ctx.run.id,
      generatedAt: new Date().toISOString(),
      models,
      challengeIds,
      cells,
    });

    const key = `bench/${ctx.run.id}.json`;
    await writeJson(s3Storage(), key, matrix);
    const hub = await postToHub(matrix);
    metadata.set("leaderboard", JSON.parse(JSON.stringify(matrix.leaderboard)));
    return { ...matrix, s3_key: key, matrix_sha256: sha256(JSON.stringify(matrix)), hub };
  },
});

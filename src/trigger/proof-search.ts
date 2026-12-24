// Parallel proof-branch search for the Rattle/AnTT toolchain.
//
//   prove-branch  — child task (large-2x). Runs ONE proof-strategy attempt:
//                   it splices the strategy's `tactic` into a proofs/Lib.antt
//                   template and compiles with `rattlec build --proved`.
//   proof-search  — parent task. Fans the strategy list out in waves of at most
//                   `max_parallel` via prove-branch.batchTriggerAndWait, and
//                   short-circuits: once a wave contains an AnTT pass, later
//                   waves are never triggered. The winner is chosen ONLY from
//                   compiler output (earliest pass, lowest strategy index on
//                   ties) — no LLM judges the branches.
//
// Environment: no NEW env vars are required. Branches do not call an LLM, so
// AI_GATEWAY_API_KEY / RATTLE_MODEL are not needed here. Reads/writes use the
// existing RATTLE_ARTIFACT_BUCKET (+ AWS_REGION, AWS credentials, optional
// RATTLE_S3_ENDPOINT), and proof compiles need the x86-64 Linux worker image
// with the pinned toolchain (same as prove-rattle).
//
// `crate_ref` payloads resolve sources from the artifact bucket at
//   crates/<crate_ref>/src/main.rt and crates/<crate_ref>/specs/Lib.antt.
// Inline `src` + `specs` (both required together) skip that lookup.

import { AbortTaskRunError, idempotencyKeys, metadata, schemaTask } from "@trigger.dev/sdk";
import { z } from "zod";
import {
  branchCacheKey, branchIdempotencyKey, branchResultSchema, buildProofSource, buildSearchReport, chunk,
  compileCrate, pickWinner, resolveStrategies, searchReportKey, strategySchema, winnerProofKey,
  type BranchResult,
} from "../lib/proof-search-helpers.js";
import { runIdSchema } from "../model.js";
import { s3Storage, writeJson } from "../storage.js";
import { requireLinuxToolchain } from "../toolchain.js";

const crateNameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const branchInput = z.strictObject({
  runId: runIdSchema,
  crate: crateNameSchema,
  // Crate sources materialised into a scratch dir for this attempt.
  src: z.string().min(1).max(200_000),
  specs: z.string().min(1).max(200_000),
  fn_name: z.string().min(1).max(120),
  spec_source: z.string().max(200_000).default(""),
  strategy: strategySchema,
  // Reserved for future multi-attempt branches; a branch currently performs a
  // single compile and relies on the task retry policy for infrastructure
  // failures.
  attempt_budget: z.number().int().min(1).max(10).default(1),
});

export const proveBranch = schemaTask({
  id: "prove-branch",
  schema: branchInput,
  machine: "large-2x",
  maxDuration: 1_920,
  retry: { maxAttempts: 2 },
  run: async (payload): Promise<BranchResult> => {
    try { await requireLinuxToolchain(); }
    catch (error) { throw new AbortTaskRunError((error as Error).message); }
    const { runId, src, specs, strategy } = payload;
    const store = s3Storage();
    const cacheKey = branchCacheKey(runId, strategy.name);
    const cached = await store.read(cacheKey);
    if (cached) return branchResultSchema.parse(JSON.parse(cached.toString("utf8")));
    const proof_source = buildProofSource(strategy);
    const compiled = await compileCrate({ src, specs, proof: proof_source });
    const result = branchResultSchema.parse({
      strategy,
      passed: compiled.passed,
      diagnostics: compiled.diagnostics,
      proof_source: compiled.passed ? proof_source : undefined,
      elapsed_ms: compiled.elapsed_ms,
    });
    await writeJson(store, cacheKey, result);
    return result;
  },
});

const searchInput = z.strictObject({
  // S3 prefix under crates/ holding src/main.rt and specs/Lib.antt.
  crate_ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_/.-]{0,199}$/).optional(),
  // Logical crate name for reporting; defaults to crate_ref then "proof-search".
  crate: crateNameSchema.optional(),
  // Inline sources; src and specs must be provided together.
  src: z.string().min(1).max(200_000).optional(),
  specs: z.string().min(1).max(200_000).optional(),
  fn_name: z.string().min(1).max(120),
  spec_source: z.string().max(200_000).default(""),
  strategies: z.array(strategySchema).max(12).optional(),
  max_parallel: z.number().int().min(1).max(12).default(4),
  attempt_budget: z.number().int().min(1).max(10).default(1),
}).superRefine((value, ctx) => {
  const inline = value.src !== undefined || value.specs !== undefined;
  if (inline && (value.src === undefined || value.specs === undefined)) {
    ctx.addIssue({ code: "custom", message: "src and specs must be provided together" });
  }
  if (!inline && !value.crate_ref) {
    ctx.addIssue({ code: "custom", message: "Provide crate_ref or inline src + specs" });
  }
});

function describeError(error: unknown) {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return JSON.stringify(error) ?? "unknown error";
}

export const proofSearch = schemaTask({
  id: "proof-search",
  schema: searchInput,
  maxDuration: 7_200,
  run: async (payload, { ctx }) => {
    const runId = runIdSchema.parse(ctx.run.id);
    const store = s3Storage();
    const strategies = resolveStrategies(payload.strategies);
    const crate = payload.crate ?? payload.crate_ref ?? "proof-search";

    let src = payload.src;
    let specs = payload.specs;
    if (src === undefined || specs === undefined) {
      metadata.set("phase", "resolving-crate");
      const [srcObject, specObject] = await Promise.all([
        store.read(`crates/${payload.crate_ref}/src/main.rt`),
        store.read(`crates/${payload.crate_ref}/specs/Lib.antt`),
      ]);
      if (!srcObject || !specObject) {
        throw new Error(
          `crate_ref "${payload.crate_ref}" has no src/main.rt or specs/Lib.antt in the artifact bucket`,
        );
      }
      src = srcObject.toString("utf8");
      specs = specObject.toString("utf8");
    }

    type Scored = BranchResult & { index: number };
    const outcomes: Scored[] = [];
    const startedAt = Date.now();
    let winner: Scored | undefined;

    for (const [waveIndex, wave] of chunk(strategies, payload.max_parallel).entries()) {
      if (winner) break;
      metadata.set("phase", "searching");
      metadata.set("wave", waveIndex);
      const items = await Promise.all(wave.map(async strategy => ({
        payload: {
          runId,
          crate,
          src,
          specs,
          fn_name: payload.fn_name,
          spec_source: payload.spec_source,
          strategy,
          attempt_budget: payload.attempt_budget,
        },
        options: {
          idempotencyKey: await idempotencyKeys.create(
            branchIdempotencyKey(runId, strategy.name), { scope: "global" },
          ),
        },
      })));
      const batch = await proveBranch.batchTriggerAndWait(items);
      batch.runs.forEach((run, i) => {
        const index = waveIndex * payload.max_parallel + i;
        if (run.ok) {
          outcomes.push({ index, ...run.output });
        } else {
          outcomes.push({
            index,
            strategy: wave[i]!,
            passed: false,
            diagnostics: `prove-branch run failed: ${describeError(run.error)}`.slice(0, 8_000),
            elapsed_ms: 0,
          });
        }
      });
      // Short-circuit: a passing wave ends the search; later waves never run.
      winner = pickWinner(outcomes);
    }

    const report = buildSearchReport({
      runId,
      crate,
      fn_name: payload.fn_name,
      spec_source: payload.spec_source,
      elapsed_ms: Date.now() - startedAt,
      outcomes,
      winner,
    });
    if (winner?.proof_source) {
      await store.write(winnerProofKey(runId), winner.proof_source, "text/plain; charset=utf-8");
    }
    await writeJson(store, searchReportKey(runId), report);
    metadata.set("phase", winner ? "proved" : "exhausted");
    metadata.set("proofSearch", {
      tried: outcomes.length,
      winner: winner?.strategy.name ?? null,
      report: searchReportKey(runId),
    });
    return {
      status: winner ? "proved" : "exhausted",
      winner: winner?.strategy.name ?? null,
      report: searchReportKey(runId),
    } as const;
  },
});

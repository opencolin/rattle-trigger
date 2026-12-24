/**
 * Durable Rattle verification tasks.
 *
 * Env vars:
 *   RATTLE_RECEIPT_SIGNING_KEY  (NEW) HMAC-SHA256 key used to sign proof
 *                               receipts. If unset, receipts are still
 *                               written but with signature=null.
 *   RATTLE_ARTIFACT_BUCKET      private S3 bucket (runs/ and releases/ prefixes)
 *   AWS_REGION / AWS_*          S3 credentials
 *   RATTLE_S3_ENDPOINT          optional S3-compatible endpoint
 *   AI_GATEWAY_API_KEY          required for agent mode
 *   RATTLE_MODEL                optional model override
 */
import { AbortTaskRunError, idempotencyKeys, metadata, schemaTask, wait } from "@trigger.dev/sdk";
import { z } from "zod";
import { proposeCandidate } from "../agent.js";
import { candidateId, candidateSchema, inputSchema, proofSchema, runIdSchema, type ProofResult } from "../model.js";
import { runPipeline, stagePrefix } from "../pipeline.js";
import { s3Storage, writeJson } from "../storage.js";
import { createCompiler, requireLinuxToolchain } from "../toolchain.js";

export const proveRattle = schemaTask({
  id: "prove-rattle",
  schema: z.strictObject({ runId: runIdSchema, candidate: candidateSchema }),
  machine: "large-2x",
  queue: { concurrencyLimit: 1 },
  maxDuration: 1_920,
  retry: { maxAttempts: 2 },
  run: async ({ runId, candidate }): Promise<ProofResult> => {
    try { await requireLinuxToolchain(); }
    catch (error) { throw new AbortTaskRunError((error as Error).message); }
    const store = s3Storage();
    const prefix = stagePrefix(runId, candidateId(candidate));
    const cached = await store.read(`${prefix}/proof.json`);
    if (cached) return { status: "proved", proof: proofSchema.parse(JSON.parse(cached.toString("utf8"))) };
    const result = await createCompiler()(candidate);
    if (result.status === "failed") return result;
    await Promise.all([
      store.write(`${prefix}/program`, result.binary, "application/octet-stream"),
      store.write(`${prefix}/compiler.log`, result.log, "text/plain; charset=utf-8"),
    ]);
    await writeJson(store, `${prefix}/proof.json`, result.proof);
    return { status: "proved", proof: result.proof };
  },
});

export const verifyRattle = schemaTask({
  id: "verify-rattle",
  schema: inputSchema,
  run: async ({ mode }, { ctx }) => {
    const runId = ctx.run.id;
    const storage = s3Storage();
    const result = await runPipeline(runId, mode, {
      storage,
      generate: proposeCandidate,
      progress(phase, attempt) {
        metadata.set("phase", phase);
        if (attempt !== undefined) metadata.set("candidateAttempt", attempt);
      },
      verify: async (candidate, digest) => {
        const idempotencyKey = await idempotencyKeys.create(`prove:${runId}:${digest}`, { scope: "global" });
        return proveRattle.triggerAndWait({ runId, candidate }, { idempotencyKey }).unwrap();
      },
      review: async (packet, digest, meta) => {
        const token = await wait.createToken({
          idempotencyKey: `review:${runId}:${digest}`,
          idempotencyKeyTTL: "7d",
          timeout: "48h",
        });
        meta.tokenId = token.id;
        metadata.set("review", { ...packet, digest, tokenId: token.id });
        await metadata.flush();
        const result = await wait.forToken<unknown>(token);
        return result.ok ? result.output : undefined;
      },
    });
    // Human spec gate: a negative decision is a task failure, never a release.
    // The signed receipt is already persisted under runs/ by the pipeline.
    if (
      result.status === "rejected" ||
      result.status === "invalid-review" ||
      result.status === "review-timed-out"
    ) {
      throw new AbortTaskRunError(
        `Human spec gate ${result.status} (receipt: ${result.receipt})`,
      );
    }
    return result;
  },
});

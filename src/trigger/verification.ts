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
    return runPipeline(runId, mode, {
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
      review: async (packet, digest) => {
        const token = await wait.createToken({
          idempotencyKey: `review:${runId}:${digest}`,
          idempotencyKeyTTL: "7d",
          timeout: "48h",
        });
        metadata.set("review", { ...packet, digest, tokenId: token.id });
        await metadata.flush();
        const result = await wait.forToken<unknown>(token);
        return result.ok ? result.output : undefined;
      },
    });
  },
});

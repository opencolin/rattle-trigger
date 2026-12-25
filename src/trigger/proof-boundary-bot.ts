/**
 * proof-boundary-bot — attests rattle.skin "proof boundary" badges with real
 * AnTT kernel runs, and proof-boundary-recheck — the weekly re-verification
 * sweep.
 *
 * Environment (in addition to the Trigger + AWS/S3 settings in .env.example):
 *
 *   RATTLE_API_URL   Base URL of the hub API. Default: https://rattle.skin
 *   RATTLE_API_KEY   Bearer token for PATCH /api/projects/<id>. If unset, the
 *                    PATCH is sent without an Authorization header (hub may
 *                    reject — that fails the run and Trigger retries).
 *   RATTLE_ARTIFACT_BUCKET (existing) receives the proof receipt at
 *                    receipts/<project_id>/<runId>.json.
 */
import { AbortTaskRunError, logger, metadata, schedules, schemaTask } from "@trigger.dev/sdk";
import { s3Storage, writeJson } from "../storage.js";
import { image, requireLinuxToolchain, upstreamRevision } from "../toolchain.js";
import {
  apiBaseUrl, botInputSchema, claimedBoundarySchema, dueListings, hasProvedBadge, parseProjects, readListing, recheckIdempotencyKey,
  report, type CrateAttestation, type HubProject,
} from "../lib/proof-boundary-core.js";
import { CheckFailed, checkListing, sanitizeRepoUrl } from "../lib/proof-boundary-run.js";

async function patchHub(projectId: string, body: unknown): Promise<void> {
  const apiKey = process.env.RATTLE_API_KEY;
  const response = await fetch(`${apiBaseUrl()}/api/projects/${encodeURIComponent(projectId)}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`rattle.skin PATCH /api/projects/${projectId} failed (${response.status}): ${detail}`);
  }
}

async function listProjects(): Promise<HubProject[]> {
  const response = await fetch(`${apiBaseUrl()}/api/projects`, {
    headers: {
      accept: "application/json",
      ...(process.env.RATTLE_API_KEY ? { authorization: `Bearer ${process.env.RATTLE_API_KEY}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`rattle.skin GET /api/projects failed (${response.status})`);
  return parseProjects(await response.json());
}

export const proofBoundaryBot = schemaTask({
  id: "proof-boundary-bot",
  schema: botInputSchema,
  machine: "large-2x",
  queue: { concurrencyLimit: 1 },
  maxDuration: 2_400,
  retry: { maxAttempts: 2 },
  run: async ({ project_id, repo_url, crate_path, claimed_boundary }, { ctx }) => {
    try { await requireLinuxToolchain(); }
    catch (error) { throw new AbortTaskRunError((error as Error).message); }

    const listing = readListing(repo_url, crate_path);
    if (listing.skipped !== undefined) {
      // Nothing was checked, so nothing is published.
      logger.warn("proof boundary check skipped", { projectId: project_id, reason: listing.skipped });
      metadata.set("phase", "skipped");
      return { skipped: listing.skipped };
    }

    const verifiedAt = new Date();
    let check: CrateAttestation;
    try {
      check = await checkListing({ address: listing.address, cratePath: crate_path, onPhase: phase => metadata.set("phase", phase) });
    } catch (error) {
      // The network, the disk, the toolchain or the time limit. That says nothing
      // about the project, so the hub isn't told, and the run fails instead.
      if (error instanceof CheckFailed && !error.worthRetrying) throw new AbortTaskRunError(error.message);
      throw error;
    }

    const details = {
      projectId: project_id, repoUrl: sanitizeRepoUrl(repo_url), claimedBoundary: claimed_boundary, verifiedAt,
      bucket: process.env.RATTLE_ARTIFACT_BUCKET!, runId: ctx.run.id, toolchain: { image, upstreamRevision }, check,
    };
    let { key, receipt, patch } = report(details);
    // A badge that we gave earlier mustn't outlive the proof it stands for.
    if (!patch && hasProvedBadge(await listProjects(), project_id)) ({ key, receipt, patch } = report({ ...details, hasBadge: true }));

    metadata.set("phase", "saving-receipt");
    await writeJson(s3Storage(), key, receipt);
    if (patch) {
      metadata.set("phase", "patching-hub");
      await patchHub(project_id, patch);
    }

    metadata.set("phase", !patch ? "not-published" : patch.verification_status === "failed" ? "flagged" : "attested");
    metadata.set("verifiedBoundary", receipt.verified_boundary);
    metadata.set("mismatch", receipt.mismatch);
    logger.info("proof boundary attestation", {
      projectId: project_id, verifiedBoundary: receipt.verified_boundary, mismatch: receipt.mismatch,
      status: receipt.verification_status, published: receipt.published,
    });
    const { evidence: _private, ...result } = receipt;
    return { ...result, receipt_key: key };
  },
});

export const proofBoundaryRecheck = schedules.task({
  id: "proof-boundary-recheck",
  // Weekly, Sundays 03:00 UTC. Staging only: with no environments named, a production deploy
  // would start a second sweep of the same public badges.
  cron: { pattern: "0 3 * * 0", environments: ["STAGING"] },
  maxDuration: 300,
  retry: { maxAttempts: 2 },
  run: async payload => {
    const scheduledAt = payload.timestamp instanceof Date ? payload.timestamp : new Date(payload.timestamp);
    const projects = await listProjects();
    const due = dueListings(projects, scheduledAt);
    if (!due.length) return { scanned: projects.length, triggered: 0 };

    const batch = await proofBoundaryBot.batchTrigger(
      due.map(project => {
        const claimed = claimedBoundarySchema.safeParse(project.claimed_boundary);
        return {
          payload: {
            project_id: project.id,
            repo_url: project.repo_url,
            crate_path: project.crate_path || undefined,
            claimed_boundary: claimed.success ? claimed.data : undefined,
          },
          options: {
            idempotencyKey: recheckIdempotencyKey(scheduledAt, project.id),
            idempotencyKeyTTL: "7d",
          },
        };
      }),
    );
    logger.info("proof boundary re-verification sweep", {
      scanned: projects.length, triggered: due.length, batchId: batch.batchId,
    });
    return { scanned: projects.length, triggered: due.length, batchId: batch.batchId };
  },
});

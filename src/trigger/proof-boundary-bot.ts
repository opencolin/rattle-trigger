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
 *   GITHUB_TOKEN     Optional. Injected as a scoped git http.extraHeader for
 *                    https://github.com clones, so private repos clone
 *                    without the token touching argv or logs.
 *   RATTLE_ARTIFACT_BUCKET (existing) receives the proof receipt at
 *                    receipts/<project_id>/<runId>.json.
 */
import { AbortTaskRunError, logger, metadata, schedules, schemaTask } from "@trigger.dev/sdk";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { s3Storage, writeJson } from "../storage.js";
import { image, requireLinuxToolchain, upstreamRevision } from "../toolchain.js";
import {
  apiBaseUrl, botInputSchema, buildPatchPayload, buildReceipt, claimConfirmed, claimedBoundarySchema, judge, mayBuild, parseRepoAddress,
  detectCrateDir, dirOf, needsReverification, parseAxioms, parseProjects, receiptKey, recheckIdempotencyKey,
  type VerifiedBoundary,
} from "../lib/proof-boundary-core.js";
import {
  attestCrate, collectBuildFiles, gitClone, gitHead, sanitizeRepoUrl, type CrateAttestation,
} from "../lib/proof-boundary-run.js";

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

    const address = parseRepoAddress(repo_url);
    const skipped = !address ? "The listing doesn't link to a repository."
      : !mayBuild(address) ? "The owner isn't in RATTLE_BOUNDARY_OWNERS."
      : undefined;
    if (!address || skipped) {
      // Nothing was checked, so nothing is published.
      logger.warn("proof boundary check skipped", { projectId: project_id, reason: skipped });
      metadata.set("phase", "skipped");
      return { skipped };
    }

    const runId = ctx.run.id;
    const store = s3Storage();
    const bucket = process.env.RATTLE_ARTIFACT_BUCKET!;
    const verifiedAt = new Date();
    const wantedCrate = crate_path ?? address.cratePath;
    const repoUrl = sanitizeRepoUrl(repo_url);
    const root = await mkdtemp(join(tmpdir(), "proof-boundary-"));

    let crateRel: string | undefined;
    let axioms: string[] = [];
    let commit: string | undefined;
    let evidence: CrateAttestation | undefined;
    let verifiedBoundary: VerifiedBoundary | null = null;
    let failure: string | undefined;

    try {
      metadata.set("phase", "cloning");
      const clone = await gitClone(address.cloneUrl, join(root, "repo"), {
        token: process.env.GITHUB_TOKEN, ref: address.ref,
      });
      if (clone.timedOut || clone.code !== 0) {
        failure = `git clone ${clone.timedOut ? "timed out" : `exited ${clone.code}`}: ${clone.log.slice(-1_000)}`;
      } else {
        const repoRoot = join(root, "repo");
        commit = await gitHead(repoRoot).catch(() => undefined);
        const buildFiles = await collectBuildFiles(repoRoot);
        crateRel = detectCrateDir(buildFiles, wantedCrate);
        if (!crateRel && wantedCrate) {
          // An explicit crate_path without a BUILD file is still attestable —
          // the rattlec path in attestCrate handles src/specs/proofs layouts.
          const abs = join(repoRoot, wantedCrate.replace(/^\.\//, "").replace(/\/+$/, ""));
          if ((await stat(abs).catch(() => undefined))?.isDirectory()) {
            crateRel = wantedCrate.replace(/^\.\//, "").replace(/\/+$/, "");
          }
        }
        if (!crateRel && claimConfirmed(claimed_boundary, "Unproved")) {
          // No crate, and no claim of a proof: that's an answer, not a failure.
          verifiedBoundary = "Unproved";
        } else if (!crateRel) {
          failure = wantedCrate
            ? `No BUILD.bazel found at crate_path ${wantedCrate}`
            : "No BUILD.bazel found in repository — cannot locate the Rattle crate";
        } else {
          axioms = parseAxioms(
            buildFiles.filter(f => dirOf(f.path) === crateRel).map(f => f.contents).join("\n"),
          );
          metadata.set("phase", "proving");
          try {
            evidence = await attestCrate({ repoRoot, crateRel });
            const verdict = judge({
              ...evidence, proofsChecked: evidence.buildSucceeded && evidence.theoremPresent,
            });
            verifiedBoundary = verdict.boundary;
            failure = verdict.failure;
          } catch (error) {
            failure = (error as Error).message;
          }
        }
      }
    } catch (error) {
      // Clone scan / fs errors still get reported to the hub as a flag.
      failure = (error as Error).message;
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }

    const key = receiptKey(project_id, runId);
    const receiptUrl = `s3://${bucket}/${key}`;
    const patch = buildPatchPayload({
      claimedBoundary: claimed_boundary,
      verifiedBoundary,
      verifiedAt,
      receiptUrl,
      axioms,
      error: failure,
    });

    metadata.set("phase", "publishing-receipt");
    const receipt = buildReceipt({
      projectId: project_id,
      repoUrl,
      cratePath: crateRel ?? wantedCrate,
      commit,
      claimedBoundary: claimed_boundary,
      patch,
      evidence: evidence
        ? {
            proofsPresent: evidence.proofsPresent,
            proofsChecked: evidence.buildSucceeded && evidence.theoremPresent,
            elfProduced: evidence.elfProduced,
            verdictMatches: evidence.verdictMatches,
            entry: evidence.entry,
            skippedReason: evidence.skippedReason,
            buildLogTail: evidence.buildLogTail,
          }
        : undefined,
      toolchain: { image, upstreamRevision },
      runId,
    });
    await writeJson(store, key, receipt);

    metadata.set("phase", "patching-hub");
    await patchHub(project_id, patch);

    metadata.set("phase", failure ? "flagged" : "attested");
    metadata.set("verifiedBoundary", verifiedBoundary);
    metadata.set("mismatch", patch.mismatch);
    logger.info("proof boundary attestation", {
      projectId: project_id, verifiedBoundary, mismatch: patch.mismatch, status: patch.verification_status,
    });
    return { ...patch, receipt_key: key };
  },
});

export const proofBoundaryRecheck = schedules.task({
  id: "proof-boundary-recheck",
  cron: "0 3 * * 0", // weekly, Sundays 03:00 UTC
  maxDuration: 300,
  retry: { maxAttempts: 2 },
  run: async payload => {
    const scheduledAt = payload.timestamp instanceof Date ? payload.timestamp : new Date(payload.timestamp);
    const response = await fetch(`${apiBaseUrl()}/api/projects`, {
      headers: {
        accept: "application/json",
        ...(process.env.RATTLE_API_KEY ? { authorization: `Bearer ${process.env.RATTLE_API_KEY}` } : {}),
      },
    });
    if (!response.ok) {
      throw new Error(`rattle.skin GET /api/projects failed (${response.status})`);
    }
    const projects = parseProjects(await response.json());
    const due = projects.filter(project => {
      const address = parseRepoAddress(project.repo_url);
      return address !== undefined && mayBuild(address) && needsReverification(project, scheduledAt);
    });
    if (!due.length) return { scanned: projects.length, triggered: 0 };

    const batch = await proofBoundaryBot.batchTrigger(
      due.map(project => {
        const claimed = claimedBoundarySchema.safeParse(project.claimed_boundary);
        return {
          payload: {
            project_id: project.id,
            repo_url: project.repo_url,
            crate_path: project.crate_path ?? undefined,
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

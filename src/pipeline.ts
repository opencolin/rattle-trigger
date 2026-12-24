import {
  approvalSchema, brief, candidateId, candidateSchema, digestSchema, filesFor, fixture, proofSchema, runIdSchema, sha256,
  type Candidate, type Proof, type ProofResult,
} from "./model.js";
import { runAgentLoop } from "./lib/agent-loop.js";
import {
  buildProofReceipt, enrichReviewPacket, releaseReceiptKey, runReceiptKey,
} from "./lib/proof-receipt.js";
import { releasePrefix, writeJson, type Storage } from "./storage.js";
import { image, upstreamRevision } from "./toolchain.js";

export const maxCandidates = 4;

export interface ReviewPacket {
  brief: string;
  candidateId: string;
  files: ReturnType<typeof filesFor>;
  proof: Proof;
  spec_diff: string;
  contract_source: string;
  axiom_list: string[];
  open_goal_holes: string[];
  elf_sha256: string;
  candidate_diff: string;
}

interface PipelinePorts {
  storage: Storage;
  generate(previous?: { candidate: Candidate; diagnostic: string }): Promise<Candidate>;
  verify(candidate: Candidate, id: string): Promise<ProofResult>;
  /** Returns the raw gate response; may annotate `meta` (e.g. tokenId). */
  review(packet: ReviewPacket, digest: string, meta: Record<string, unknown>): Promise<unknown>;
  progress(phase: string, detail?: number): void;
}

export function stagePrefix(runId: string, id: string) {
  return `runs/${runIdSchema.parse(runId)}/proofs/${digestSchema.parse(id)}`;
}

export async function runPipeline(runId: string, mode: "agent" | "fixture", ports: PipelinePorts) {
  runIdSchema.parse(runId);
  const { storage } = ports;

  const outcome = await runAgentLoop<Candidate, ProofResult>({
    runId,
    maxAttempts: maxCandidates,
    candidateId,
    parse: raw => candidateSchema.parse(raw),
    seed: mode === "fixture" ? fixture : undefined,
    stopOnFailure: mode === "fixture",
    isVerified: result => result.status === "proved",
    diagnosticOf: result =>
      result.status === "failed" ? result.diagnostic : "verification failed",
  }, {
    storage,
    generate: ports.generate,
    verify: ports.verify,
    progress: ports.progress,
  });
  if (outcome.status === "failed") {
    return {
      status: "proof-failed",
      reason: outcome.reason,
      diagnostic: outcome.diagnostic,
    } as const;
  }

  const { candidate, candidateId: id, result } = outcome;
  const files = filesFor(candidate);
  const proof = proofSchema.parse((result as { proof: unknown }).proof);
  if (sha256(files.source) !== proof.sourceSha256 || sha256(files.spec) !== proof.specSha256 ||
    sha256(files.proof) !== proof.proofSha256 || proof.binarySha256 !== proof.verdictSha256) {
    throw new Error("Proof evidence does not match this candidate");
  }

  const packet: ReviewPacket = {
    brief, candidateId: id, files, proof,
    ...enrichReviewPacket(candidate, proof),
  };
  const reviewDigest = sha256(JSON.stringify(packet));
  ports.progress("waiting-for-review");
  const meta: Record<string, unknown> = {};
  const response = await ports.review(packet, reviewDigest, meta);
  const reviewerTokenId = typeof meta.tokenId === "string" ? meta.tokenId : null;

  const receiptInput = {
    elf_sha256: proof.binarySha256,
    axiom_list: packet.axiom_list,
    toolchain_image_digest: image,
    trigger_run_id: runId,
    reviewer_token_id: reviewerTokenId,
  };
  const rejectionKey = runReceiptKey(runId, reviewDigest);

  if (response === undefined) {
    await writeJson(storage, rejectionKey,
      buildProofReceipt({ ...receiptInput, decision: "rejected" }));
    return { status: "review-timed-out", receipt: rejectionKey } as const;
  }
  const approval = approvalSchema.safeParse(response);
  if (!approval.success || approval.data.reviewDigest !== reviewDigest) {
    await writeJson(storage, rejectionKey,
      buildProofReceipt({ ...receiptInput, decision: "rejected" }));
    return { status: "invalid-review", receipt: rejectionKey } as const;
  }
  if (approval.data.decision === "reject") {
    await writeJson(storage, rejectionKey,
      buildProofReceipt({ ...receiptInput, decision: "rejected" }));
    return { status: "rejected", receipt: rejectionKey } as const;
  }

  ports.progress("publishing");
  const staged = stagePrefix(runId, id);
  const [binary, log] = await Promise.all([
    storage.read(`${staged}/program`),
    storage.read(`${staged}/compiler.log`),
  ]);
  if (!binary || !log || sha256(binary) !== proof.binarySha256) {
    throw new Error("Staged artifact missing or does not match the reviewed binary");
  }
  const release = releasePrefix(runId, reviewDigest);
  await Promise.all([
    storage.write(`${release}/program`, binary, "application/octet-stream"),
    storage.write(`${release}/main.rt`, files.source, "text/plain; charset=utf-8"),
    storage.write(`${release}/Spec.antt`, files.spec, "text/plain; charset=utf-8"),
    storage.write(`${release}/Proof.antt`, files.proof, "text/plain; charset=utf-8"),
    storage.write(`${release}/compiler.log`, log, "text/plain; charset=utf-8"),
  ]);
  const receiptKey = releaseReceiptKey(runId, reviewDigest);
  await writeJson(storage, receiptKey, buildProofReceipt({
    ...receiptInput, decision: "approved",
  }));
  // proof-coverage.json stays the last write: it is the release marker.
  await writeJson(storage, `${release}/proof-coverage.json`, {
    target: "x86_64-linux",
    toolchain: { image, upstreamRevision, command: "rattlec build --proved" },
    scope: "Generated arithmetic candidate and linked program; not a percentage of code covered.",
    checks: { theorem: "passed", linkedVerdict: "passed", binaryMatchesVerdict: true },
    boundary: "Proof checks the stated contracts. The reviewer checks intent. Rattle and its runtime model are trusted.",
    ...proof,
    candidateId: id,
    reviewDigest,
    approval: approval.data,
  });
  ports.progress("published");
  return {
    status: "published",
    binary: `${release}/program`,
    report: `${release}/proof-coverage.json`,
    receipt: receiptKey,
  } as const;
}

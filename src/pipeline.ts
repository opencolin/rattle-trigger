import {
  approvalSchema, brief, candidateId, candidateSchema, digestSchema, filesFor, fixture, proofSchema, runIdSchema, sha256,
  type Candidate, type Proof, type ProofResult,
} from "./model.js";
import { writeJson, type Storage } from "./storage.js";
import { image, upstreamRevision } from "./toolchain.js";

export const maxCandidates = 4;

export interface ReviewPacket {
  brief: string;
  candidateId: string;
  files: ReturnType<typeof filesFor>;
  proof: Proof;
}

interface PipelinePorts {
  storage: Storage;
  generate(previous?: { candidate: Candidate; diagnostic: string }): Promise<Candidate>;
  verify(candidate: Candidate, id: string): Promise<ProofResult>;
  review(packet: ReviewPacket, digest: string): Promise<unknown>;
  progress(phase: string, detail?: number): void;
}

export function stagePrefix(runId: string, id: string) {
  return `runs/${runIdSchema.parse(runId)}/proofs/${digestSchema.parse(id)}`;
}

export async function runPipeline(runId: string, mode: "agent" | "fixture", ports: PipelinePorts) {
  runIdSchema.parse(runId);
  const { storage } = ports;
  let previous: { candidate: Candidate; diagnostic: string } | undefined;
  const seen = new Set<string>();

  for (let attempt = 1; attempt <= maxCandidates; attempt++) {
    ports.progress("generating", attempt);
    const checkpoint = `runs/${runId}/candidates/${attempt}.json`;
    const saved = await storage.read(checkpoint);
    const candidate = candidateSchema.parse(saved ? JSON.parse(saved.toString("utf8")) :
      mode === "fixture" ? fixture : await ports.generate(previous));
    if (!saved) await writeJson(storage, checkpoint, candidate);
    const id = candidateId(candidate);
    if (seen.has(id)) return { status: "proof-failed", reason: "unchanged-candidate" } as const;
    seen.add(id);
    ports.progress("proving", attempt);
    const result = await ports.verify(candidate, id);
    if (result.status === "failed") {
      previous = { candidate, diagnostic: result.diagnostic };
      if (mode === "fixture") break;
      continue;
    }

    const files = filesFor(candidate);
    const proof = proofSchema.parse(result.proof);
    if (sha256(files.source) !== proof.sourceSha256 || sha256(files.spec) !== proof.specSha256 ||
      sha256(files.proof) !== proof.proofSha256 || proof.binarySha256 !== proof.verdictSha256) {
      throw new Error("Proof evidence does not match this candidate");
    }
    const packet: ReviewPacket = { brief, candidateId: id, files, proof };
    const reviewDigest = sha256(JSON.stringify(packet));
    ports.progress("waiting-for-review");
    const response = await ports.review(packet, reviewDigest);
    const approval = approvalSchema.safeParse(response);
    if (response === undefined) return { status: "review-timed-out" } as const;
    if (!approval.success || approval.data.reviewDigest !== reviewDigest) {
      return { status: "invalid-review" } as const;
    }
    if (approval.data.decision === "reject") return { status: "rejected" } as const;

    ports.progress("publishing");
    const staged = stagePrefix(runId, id);
    const [binary, log] = await Promise.all([
      storage.read(`${staged}/program`),
      storage.read(`${staged}/compiler.log`),
    ]);
    if (!binary || !log || sha256(binary) !== proof.binarySha256) {
      throw new Error("Staged artifact missing or does not match the reviewed binary");
    }
    const release = `releases/${runId}/${reviewDigest}`;
    await Promise.all([
      storage.write(`${release}/program`, binary, "application/octet-stream"),
      storage.write(`${release}/main.rt`, files.source, "text/plain; charset=utf-8"),
      storage.write(`${release}/Spec.antt`, files.spec, "text/plain; charset=utf-8"),
      storage.write(`${release}/Proof.antt`, files.proof, "text/plain; charset=utf-8"),
      storage.write(`${release}/compiler.log`, log, "text/plain; charset=utf-8"),
    ]);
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
    return { status: "published", binary: `${release}/program`, report: `${release}/proof-coverage.json` } as const;
  }
  return { status: "proof-failed", reason: "no-passing-candidate", diagnostic: previous?.diagnostic } as const;
}

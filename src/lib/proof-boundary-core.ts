import { z } from "zod";

/**
 * Pure helpers for the rattle.skin proof-boundary attestation bot.
 *
 * rattle.skin lists ~30 Rattle ecosystem projects, each self-reporting a
 * "proof boundary" badge. These helpers turn the evidence gathered on the
 * amd64 worker into an attested verdict and shape the PATCH payload the hub
 * consumes. No I/O lives here so every rule is unit-testable.
 */

/** Badge values a project may self-report on rattle.skin. */
export const claimedBoundarySchema = z.enum([
  "Verified to x86", "AnTT Kernel Checked", "Spec Check Only", "Unproved / Utility", "Proposed / RFC",
]);
export type ClaimedBoundary = z.infer<typeof claimedBoundarySchema>;

/**
 * Boundary values this bot can attest. "Unproved" is the verdict when the
 * crate built or scanned without any kernel-checked proof material.
 */
export const verifiedBoundarySchema = z.enum(["Verified to x86", "AnTT Kernel Checked", "Unproved"]);
export type VerifiedBoundary = z.infer<typeof verifiedBoundarySchema>;

/** rattle.skin's ids are numbers; everything here uses them as text. */
const projectIdSchema = z.union([z.string().min(1).max(256), z.number().int().positive()]).transform(String);

/** Payload schema shared by the schemaTask and the local trigger script. */
export const botInputSchema = z.strictObject({
  project_id: projectIdSchema,
  repo_url: z.string().min(1).max(2000),
  crate_path: z.string().min(1).max(512).optional(),
  claimed_boundary: claimedBoundarySchema.optional(),
});
export type BotInput = z.infer<typeof botInputSchema>;

/**
 * Observable evidence from running the real toolchain inside a cloned crate.
 * `proofsChecked` means `rattlec build --proved` exited 0 AND the Bazel
 * `hostbuild` theorem artifact exists — mirroring the rigor of
 * `createCompiler` in src/toolchain.ts.
 */
export interface BoundaryEvidence {
  /** proofs/ dir or any *.antt file exists in the crate. */
  proofsPresent: boolean;
  /** The proved build succeeded and produced a nonempty theorem artifact. */
  proofsChecked: boolean;
  /** An x86-64 ELF executable was emitted. */
  elfProduced: boolean;
  /** The emitted ELF is byte-identical to the kernel-checked .verdict. */
  verdictMatches: boolean;
}

export function classifyBoundary(evidence: BoundaryEvidence): VerifiedBoundary {
  if (evidence.proofsChecked && evidence.elfProduced && evidence.verdictMatches) return "Verified to x86";
  if (evidence.proofsChecked) return "AnTT Kernel Checked";
  return "Unproved";
}

/**
 * What to publish once a check has run. "Unproved" is only for a crate with no
 * proofs. If there are proofs and they weren't confirmed, the reason may not be
 * the proof (a missing dependency, an unusual layout), so that is "couldn't
 * confirm". The reason is public: it never quotes the build log, which stays in
 * the private receipt.
 */
export function judge(
  evidence: BoundaryEvidence & { skippedReason?: string },
): { boundary: VerifiedBoundary; failure?: undefined } | { boundary: null; failure: string } {
  if (evidence.proofsPresent && !evidence.proofsChecked) {
    return {
      boundary: null,
      failure: evidence.skippedReason === "proved-build-failed" ? "The proved build failed."
        : evidence.skippedReason === "no-rattle-source" ? "Found proofs, but no Rattle program to build."
        : "The proved build passed, but its proof wasn't where the bot looks.",
    };
  }
  return { boundary: classifyBoundary(evidence) };
}

/** Claims that don't say the code is proved, so any result confirms them. */
const unprovedClaims: ReadonlySet<string> = new Set(["Spec Check Only", "Unproved / Utility", "Proposed / RFC"]);

export function claimConfirmed(claimed: string | undefined, verified: VerifiedBoundary | null): boolean {
  if (claimed === undefined || verified === null) return false;
  return claimed === verified ||
    // A program verified down to x86 has had its proof checked on the way.
    (claimed === "AnTT Kernel Checked" && verified === "Verified to x86") ||
    unprovedClaims.has(claimed);
}

export interface RepoAddress {
  cloneUrl: string;
  /** GitHub owner; undefined for other hosts. */
  owner?: string;
  ref?: string;
  cratePath?: string;
}

/**
 * Turn a listing's link into something to clone. rattle.skin accepts any
 * http(s) link, so listings also point at folders, issues and profile pages.
 * Returns undefined when there is no repository to clone.
 */
export function parseRepoAddress(raw: string): RepoAddress | undefined {
  let url: URL;
  let parts: string[];
  try {
    url = new URL(raw);
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch { return undefined; }
  if (url.protocol !== "https:") return undefined;
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return { cloneUrl: raw };
  const [owner, rawRepo, kind, ref, ...path] = parts;
  const repo = rawRepo?.replace(/\.git$/, "");
  // Checked after decoding, so an encoded slash can't point at another owner.
  if (!owner || !/^[\w-]+$/.test(owner) || !repo || !/^(?!\.{1,2}$)[\w.-]+$/.test(repo)) return undefined;
  const cloneUrl = `https://github.com/${owner}/${repo}`;
  if (kind === undefined) return { cloneUrl, owner };
  // A branch or tag: git can't make a shallow clone of a commit by its hash.
  if (kind !== "tree" || !ref || !/^[\w.][\w.-]*$/.test(ref) || /^[0-9a-f]{40}$/.test(ref)) return undefined;
  return { cloneUrl, owner, ref, ...(path.length ? { cratePath: path.join("/") } : {}) };
}

/**
 * Whether the bot may build this repository. Anyone can list a project on
 * rattle.skin, and a build runs on a worker whose other processes hold this
 * project's keys, so the default is your own repositories only. Set
 * RATTLE_BOUNDARY_OWNERS to a comma-separated list of GitHub owners, or to "*"
 * once the bot has a Trigger.dev project of its own.
 */
export function mayBuild(address: RepoAddress, env: NodeJS.ProcessEnv = process.env): boolean {
  const owners = (env.RATTLE_BOUNDARY_OWNERS || "opencolin").split(",").map(owner => owner.trim().toLowerCase());
  return owners.includes("*") || (address.owner !== undefined && owners.includes(address.owner.toLowerCase()));
}

/** Directory portion of a repo-relative path; "." for root-level files. */
export function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "." : path.slice(0, i);
}

const axiomListPattern = /\b(?:allowed_axioms|trusted_axioms|axioms)\s*=\s*\[([^\]]*)\]/g;
const quotedString = /"([^"\n]*)"|'([^'\n]*)'/g;

/**
 * Extract the declared axiom list from BUILD.bazel contents. Matches any
 * `axioms = [...]` (plus `allowed_axioms` / `trusted_axioms`) attribute,
 * across multiple rules, and returns a sorted, deduplicated list.
 */
export function parseAxioms(buildContents: string): string[] {
  const axioms = new Set<string>();
  for (const listMatch of buildContents.matchAll(axiomListPattern)) {
    const body = listMatch[1] ?? "";
    for (const stringMatch of body.matchAll(quotedString)) {
      const value = stringMatch[1] ?? stringMatch[2] ?? "";
      if (value) axioms.add(value);
    }
  }
  return [...axioms].sort();
}

const buildFileName = /(^|\/)(BUILD(\.bazel)?)$/;
const depth = (path: string) => path.split("/").length;

/**
 * Locate the Rattle crate inside a cloned repo given the paths + contents of
 * every BUILD / BUILD.bazel file found.
 *
 * - An explicit `cratePath` wins; it must point at a directory containing a
 *   BUILD file (or at the BUILD file itself), otherwise detection fails.
 * - Otherwise prefer BUILD files whose contents reference Rattle
 *   (`rattle-entry`, `rattle_*` rules, `@rattle` loads), picking the
 *   shallowest — the "BUILD.bazel / rattle-entry" convention.
 * - With no Rattle markers, fall back to the shallowest BUILD file.
 * - No BUILD file at all → undefined.
 */
export function detectCrateDir(
  buildFiles: ReadonlyArray<{ path: string; contents: string }>,
  cratePath?: string,
): string | undefined {
  if (cratePath) {
    const wanted = cratePath.replace(/^\.\//, "").replace(/\/+$/, "");
    if (buildFileName.test(wanted)) {
      return buildFiles.some(f => f.path === wanted) ? dirOf(wanted) : undefined;
    }
    const hit = buildFiles.find(f => dirOf(f.path) === wanted);
    return hit ? dirOf(hit.path) : undefined;
  }
  if (!buildFiles.length) return undefined;
  const marked = buildFiles.filter(f => /rattle[-_]/i.test(f.contents));
  const pool = marked.length ? marked : buildFiles;
  const best = pool.reduce((a, b) => (depth(a.path) <= depth(b.path) ? a : b));
  return dirOf(best.path);
}

/** One row of the hub's GET /api/projects response (unknown keys tolerated). */
export const hubProjectSchema = z.looseObject({
  id: projectIdSchema,
  repo_url: z.string().min(1).max(2000),
  crate_path: z.string().nullish(),
  claimed_boundary: z.string().nullish(),
  verified_at: z.string().nullish(),
});
export type HubProject = z.infer<typeof hubProjectSchema>;

/**
 * Parse `GET {RATTLE_API_URL}/api/projects`. Accepts either a bare array or a
 * `{ projects: [...] }` envelope; malformed entries are dropped rather than
 * failing the whole sweep.
 */
export function parseProjects(body: unknown): HubProject[] {
  const list = Array.isArray(body)
    ? body
    : typeof body === "object" && body !== null && Array.isArray((body as { projects?: unknown }).projects)
      ? (body as { projects: unknown[] }).projects
      : [];
  const projects: HubProject[] = [];
  for (const item of list) {
    const parsed = hubProjectSchema.safeParse(item);
    if (parsed.success) projects.push(parsed.data);
  }
  return projects;
}

export const reverificationMaxAgeMs = 30 * 24 * 60 * 60 * 1000;

/**
 * A project needs re-verification when it has a repo to check and either was
 * never verified, has an unparseable verified_at, or is older than 30 days.
 */
export function needsReverification(
  project: HubProject,
  now: Date | number = new Date(),
  maxAgeMs: number = reverificationMaxAgeMs,
): boolean {
  if (!project.repo_url) return false;
  if (!project.verified_at) return true;
  const verifiedAt = Date.parse(project.verified_at);
  if (Number.isNaN(verifiedAt)) return true;
  const nowMs = now instanceof Date ? now.getTime() : now;
  return nowMs - verifiedAt > maxAgeMs;
}

const weekMs = 7 * 24 * 60 * 60 * 1000;

/**
 * Stable idempotency key for the weekly sweep: one attestation run per
 * project per calendar week, so a retried scheduled run cannot double-clone.
 */
export function recheckIdempotencyKey(timestamp: Date | string | number, projectId: string): string {
  const ms =
    timestamp instanceof Date ? timestamp.getTime()
    : typeof timestamp === "number" ? timestamp
    : Date.parse(timestamp);
  const week = Math.floor(ms / weekMs);
  return `proof-boundary:recheck:w${week}:${projectId}`;
}

/** S3 object key for the proof receipt. */
export function receiptKey(projectId: string, runId: string): string {
  return `receipts/${projectId}/${runId}.json`;
}

/** Hub base URL; RATTLE_API_URL overrides, defaulting to the public hub. */
export function apiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.RATTLE_API_URL || "https://rattle.skin").replace(/\/+$/, "");
}

/** Body of `PATCH /api/projects/<id>`. See docs/proof-boundary.md. */
export interface HubPatchPayload {
  verified_boundary: VerifiedBoundary | null;
  verified_at: string;
  proof_receipt_url: string | null;
  axiom_list: string[];
  /** True when the check didn't confirm the claim, or couldn't run. */
  mismatch: boolean;
  /** "failed" = the clone/build could not run; hub should flag the project. */
  verification_status: "attested" | "failed";
  verification_error?: string;
}

export function buildPatchPayload(args: {
  claimedBoundary?: string;
  verifiedBoundary: VerifiedBoundary | null;
  verifiedAt: Date;
  receiptUrl: string | null;
  axioms: string[];
  error?: string;
}): HubPatchPayload {
  return {
    verified_boundary: args.verifiedBoundary,
    verified_at: args.verifiedAt.toISOString(),
    proof_receipt_url: args.receiptUrl,
    axiom_list: args.axioms,
    mismatch: !claimConfirmed(args.claimedBoundary, args.verifiedBoundary),
    verification_status: args.error ? "failed" : "attested",
    ...(args.error ? { verification_error: args.error.slice(0, 2000) } : {}),
  };
}

/** Receipt stored at receipts/<project_id>/<runId>.json — the durable record. */
export interface ProofReceipt extends HubPatchPayload {
  schema: "rattle.skin/proof-receipt@1";
  project_id: string;
  repo_url: string;
  crate_path?: string;
  commit?: string;
  claimed_boundary?: string;
  evidence?: BoundaryEvidence & {
    entry: string | null;
    skippedReason?: string;
    buildLogTail: string;
  };
  toolchain: { image: string; upstreamRevision: string; compiler: string };
  trigger_run_id: string;
}

export function buildReceipt(args: {
  projectId: string;
  repoUrl: string;
  cratePath?: string;
  commit?: string;
  claimedBoundary?: string;
  patch: HubPatchPayload;
  evidence?: ProofReceipt["evidence"];
  toolchain: { image: string; upstreamRevision: string };
  runId: string;
}): ProofReceipt {
  return {
    schema: "rattle.skin/proof-receipt@1",
    ...args.patch,
    project_id: args.projectId,
    repo_url: args.repoUrl,
    ...(args.cratePath !== undefined ? { crate_path: args.cratePath } : {}),
    ...(args.commit !== undefined ? { commit: args.commit } : {}),
    ...(args.claimedBoundary !== undefined ? { claimed_boundary: args.claimedBoundary } : {}),
    ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
    toolchain: { ...args.toolchain, compiler: "rattlec build --proved" },
    trigger_run_id: args.runId,
  };
}

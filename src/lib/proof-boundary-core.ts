import { z } from "zod";
import { readCrates } from "./build-file.js";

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

/** Boundary values this bot can attest. See judge() and settle() for when it says "Unproved". */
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

/** Observable evidence from running the real toolchain on a copy of the crate. */
export interface BoundaryEvidence {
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

/** Why a crate has nothing to confirm, or wasn't confirmed. */
export type SkippedReason = "proofs-turned-off" | keyof typeof unconfirmed;

/** The public reason for each. They are fixed, so nothing from a project's files or log gets out. */
const unconfirmed = {
  "clone-failed": "The repository or its branch couldn't be found.",
  "extern-in-library": "The library's source has the word \"extern\", so this check can't tell what its proof assumes.",
  "no-crate-found": "The bot couldn't find a Rattle crate to check.",
  "no-rattle-source": "The repository has no Rattle source.",
  "partial-proof": "The library leaves some modules out of its proof.",
  "proved-build-failed": "The proved build failed.",
  "unsupported-build-file": "The crate is built in a way that this check can't reproduce.",
};

export type Judgement = { boundary: VerifiedBoundary; failure?: undefined } | { boundary: null; failure: string };

/**
 * What a check says about a crate. "Unproved" is only for one that turns its
 * proofs off. If a proof wasn't confirmed, the reason may not be the proof (a
 * foreign dependency, an unusual layout), so that is "couldn't confirm". The
 * details stay in the private receipt.
 */
export function judge(evidence: BoundaryEvidence & { skippedReason?: SkippedReason }): Judgement {
  const { skippedReason } = evidence;
  if (skippedReason && skippedReason !== "proofs-turned-off") return { boundary: null, failure: unconfirmed[skippedReason] };
  return { boundary: classifyBoundary(evidence) };
}

/** Claims that don't say the code is proved, so any result confirms them. */
const unprovedClaims: ReadonlySet<string> = new Set(["Spec Check Only", "Unproved / Utility", "Proposed / RFC"]);

/** Whether a listing says its code is proved. One that says nothing doesn't. */
export const claimsProof = (claimed: string | undefined) => claimed !== undefined && !unprovedClaims.has(claimed);

/**
 * Whether a result may go on the project's public page. "Couldn't confirm" is
 * shown as a failed attestation, which is only fair to a listing that claims a
 * proof, or that has a badge for one from an earlier check. For any other, a
 * repository without Rattle source is simply "Unproved". So is one without a
 * crate, if its listing says "Unproved" itself. The rest stays in the receipt.
 */
export function settle(
  claimed: string | undefined, judged: Judgement, { reason, hasBadge = false }: { reason?: SkippedReason; hasBadge?: boolean } = {},
): Judgement & { publish: boolean } {
  if (judged.boundary !== null || claimsProof(claimed) || hasBadge) return { ...judged, publish: true };
  const isUnproved = reason === "no-rattle-source" || (reason === "no-crate-found" && claimed === "Unproved / Utility");
  return isUnproved ? { boundary: "Unproved", publish: true } : { ...judged, publish: false };
}

export function claimConfirmed(claimed: string | undefined, verified: VerifiedBoundary | null): boolean {
  if (verified === null) return false;
  return !claimsProof(claimed) || claimed === verified ||
    // A program verified down to x86 has had its proof checked on the way.
    (claimed === "AnTT Kernel Checked" && verified === "Verified to x86");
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
 * Rattle's own demos, by their folder in its repository, with the programs that
 * each one's README says to build. They only build inside that repository, so
 * they are checked in the copy the toolchain comes with.
 */
const demos: Readonly<Record<string, readonly string[]>> = {
  "rattle/examples/ray_tracer": ["//examples/ray_tracer/demo:demo"],
  "rattle/examples/zlib": [
    "//examples/zlib/benchmark/drivers/rattle:driver", "//examples/zlib/compress:compress",
    "//examples/zlib/decompress:decompress", "//examples/zlib/reference:reference",
    "//examples/zlib/round_trip:round_trip", "//examples/zlib/sized:sized",
  ],
};

export function demoPrograms(address: RepoAddress, cratePath = address.cratePath): readonly string[] | undefined {
  if (address.cloneUrl.toLowerCase() !== "https://github.com/anthropics/rattle") return undefined;
  // GitHub also shows a fork's commits under the original's address, so only the main branch is Rattle's.
  if (address.ref !== undefined && address.ref !== "main") return undefined;
  const folder = cratePath?.replace(/^\.\//, "").replace(/\/+$/, "") ?? "";
  return Object.hasOwn(demos, folder) ? demos[folder] : undefined;
}

/**
 * Whether the bot may build this repository. Anyone can list a project on
 * rattle.skin, and a build runs on a worker whose other processes hold this
 * project's keys. None of a project's build files run, but Rattle doesn't
 * promise to withstand hostile source either, so the default is your own
 * repositories only. Set RATTLE_BOUNDARY_OWNERS to a comma-separated list of
 * GitHub owners, or to "*" once the bot has a Trigger.dev project of its own.
 */
export function mayBuild(address: RepoAddress, env: NodeJS.ProcessEnv = process.env): boolean {
  const owners = (env.RATTLE_BOUNDARY_OWNERS || "opencolin").split(",").map(owner => owner.trim().toLowerCase());
  return owners.includes("*") || (address.owner !== undefined && owners.includes(address.owner.toLowerCase()));
}

/** Where a listing's code is, or why the listing isn't checked. A demo brings in nobody's code, so it needs no permission. */
export function readListing(
  repoUrl: string, cratePath?: string | null, env?: NodeJS.ProcessEnv,
): { address: RepoAddress; skipped?: undefined } | { skipped: string } {
  const address = parseRepoAddress(repoUrl);
  if (!address) return { skipped: "The listing doesn't link to a repository." };
  if (!demoPrograms(address, cratePath ?? undefined) && !mayBuild(address, env)) return { skipped: "The owner isn't in RATTLE_BOUNDARY_OWNERS." };
  return { address };
}

/** Directory portion of a repo-relative path; "." for root-level files. */
export function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "." : path.slice(0, i);
}

const depth = (path: string) => path.split("/").length;

/**
 * Which folder of a repository to check when its listing doesn't say: the
 * shallowest one whose build file declares a Rattle crate with its proofs on, or
 * else any crate, or else mentions Rattle. With none of those, it is the top,
 * where a crate needs no build file.
 */
export function detectCrateDir(buildFiles: ReadonlyArray<{ path: string; contents: string }>): string {
  const crates = new Map(buildFiles.map(file => [file, readCrates(file.contents) ?? []]));
  const pools = [
    buildFiles.filter(file => crates.get(file)!.some(crate => crate.attributes.get("proved") !== false)),
    buildFiles.filter(file => crates.get(file)!.length),
    buildFiles.filter(file => /rattle[-_]|@rattle\b/i.test(file.contents)),
  ];
  const [first, ...rest] = pools.find(pool => pool.length) ?? [];
  return first ? dirOf(rest.reduce((a, b) => (depth(a.path) <= depth(b.path) ? a : b), first).path) : ".";
}

/** One row of the hub's GET /api/projects response (unknown keys tolerated). */
export const hubProjectSchema = z.looseObject({
  id: projectIdSchema,
  repo_url: z.string().min(1).max(2000),
  crate_path: z.string().max(512).nullish(),
  claimed_boundary: z.string().nullish(),
  verified_boundary: z.string().nullish(),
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

/** The listings that the weekly sweep should check. */
export const dueListings = (projects: readonly HubProject[], now: Date, env?: NodeJS.ProcessEnv): HubProject[] =>
  projects.filter(project => !readListing(project.repo_url, project.crate_path, env).skipped && needsReverification(project, now));

/** Whether a project's page shows a proof from an earlier check. */
export const hasProvedBadge = (projects: readonly HubProject[], projectId: string): boolean =>
  projects.some(project => project.id === projectId && ["Verified to x86", "AnTT Kernel Checked"].includes(project.verified_boundary ?? ""));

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
  /** "failed" = the bot couldn't confirm a proof that the project claims; hub should flag it. */
  verification_status: "attested" | "failed";
  verification_error?: string;
  /** What the result is about: one crate of one repository, at one commit. */
  repo_url: string;
  crate_path?: string;
  crate?: string;
  commit?: string;
}

/** Receipt stored at receipts/<project_id>/<runId>.json — the durable record. */
export interface ProofReceipt extends HubPatchPayload {
  schema: "rattle.skin/proof-receipt@1";
  project_id: string;
  claimed_boundary?: string;
  /** False when the hub wasn't told, because the listing doesn't claim a proof. See settle(). */
  published: boolean;
  evidence: BoundaryEvidence & {
    entry: string | null;
    skippedReason?: string;
    buildLogTail: string;
  };
  toolchain: { image: string; upstreamRevision: string; compiler: string };
  trigger_run_id: string;
}

/** What a check found, as src/lib/proof-boundary-run.ts reports it. */
export interface CrateAttestation extends BoundaryEvidence {
  /** The crate's folder and name in its repository, and the commit it was checked at. */
  cratePath?: string;
  crate?: string;
  commit?: string;
  /** What was built: the label Bazel was given, under our own build files. */
  entry: string | null;
  /** Axioms its proofs may use. Rattle refuses a proof that needs any other. */
  axioms: string[];
  /** Why there is nothing to confirm, or why it wasn't confirmed. */
  skippedReason?: SkippedReason;
  /** For the private receipt: the end of the build's log, or the details of the reason. */
  buildLogTail: string;
}

/**
 * Turns what a check found into the private receipt, and into what to tell the
 * hub, which is nothing if the result wouldn't be fair to publish.
 */
export function report(args: {
  projectId: string;
  repoUrl: string;
  claimedBoundary?: string;
  /** Whether the project's page shows a proof from an earlier check. */
  hasBadge?: boolean;
  verifiedAt: Date;
  bucket: string;
  runId: string;
  toolchain: { image: string; upstreamRevision: string };
  check: CrateAttestation;
}): { key: string; receipt: ProofReceipt; patch: HubPatchPayload | undefined } {
  const { check, claimedBoundary } = args;
  const { publish, boundary, failure } = settle(claimedBoundary, judge(check), { reason: check.skippedReason, hasBadge: args.hasBadge });
  const key = receiptKey(args.projectId, args.runId);
  const patch: HubPatchPayload = {
    verified_boundary: boundary,
    verified_at: args.verifiedAt.toISOString(),
    proof_receipt_url: `s3://${args.bucket}/${key}`,
    axiom_list: boundary === null ? [] : check.axioms,
    mismatch: !claimConfirmed(claimedBoundary, boundary),
    verification_status: failure === undefined ? "attested" : "failed",
    ...(failure === undefined ? {} : { verification_error: failure }),
    repo_url: args.repoUrl,
    ...(check.cratePath === undefined ? {} : { crate_path: check.cratePath }),
    ...(check.crate === undefined ? {} : { crate: check.crate }),
    ...(check.commit === undefined ? {} : { commit: check.commit }),
  };
  const receipt: ProofReceipt = {
    schema: "rattle.skin/proof-receipt@1",
    ...patch,
    project_id: args.projectId,
    ...(claimedBoundary === undefined ? {} : { claimed_boundary: claimedBoundary }),
    published: publish,
    evidence: {
      proofsChecked: check.proofsChecked, elfProduced: check.elfProduced, verdictMatches: check.verdictMatches,
      entry: check.entry, skippedReason: check.skippedReason, buildLogTail: check.buildLogTail,
    },
    toolchain: { ...args.toolchain, compiler: "bazel build, in the toolchain's own workspace" },
    trigger_run_id: args.runId,
  };
  return { key, receipt, patch: publish ? patch : undefined };
}

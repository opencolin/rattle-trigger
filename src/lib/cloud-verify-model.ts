import { z } from "zod";

/**
 * Payload + result model for the `cloud-verify` task.
 *
 * Pure validation and derivation only: no I/O, so tests can exercise it
 * without a worker, a token, or object storage.
 */

function isHttpsUrl(value: string) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** A crate path is a repo-relative directory: "." or "a/b/c", no traversal. */
export function normalizeCratePath(value: string): string | undefined {
  const cleaned = value.replace(/\/+$/, "").replace(/\/+/g, "/");
  if (cleaned === "" || cleaned === ".") return ".";
  const segments = cleaned.split("/");
  if (segments.some(segment => segment === "" || segment === "." || segment === "..")) return undefined;
  if (/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(cleaned) === false) return undefined;
  return cleaned;
}

export const githubHintSchema = z.strictObject({
  /** Existing check run to PATCH instead of creating a new one. */
  check_run_id: z.number().int().positive().optional(),
  /** Free text rendered into the check-run summary (e.g. which GitHub App installed this). */
  installation_notes: z.string().max(2_000).optional(),
});

export const cloudVerifyInputSchema = z.strictObject({
  /** HTTPS clone URL. Check runs are only reported for github.com repos. */
  repo_url: z.string().max(500).refine(isHttpsUrl, "repo_url must be an https:// URL"),
  /** Branch, tag, or commit sha. Never begins with '-' so it cannot become a git flag. */
  ref: z.string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/, "ref must look like a git ref")
    .refine(value => !value.includes(".."), "ref must not contain '..'"),
  /** Repo-relative directory holding src/, specs/, proofs/ and optionally BUILD.bazel. */
  crate_path: z.string().min(1).max(300).refine(value => normalizeCratePath(value) !== undefined,
    "crate_path must be a relative path without '.' or '..' segments"),
  github: githubHintSchema.optional(),
  /** Optional HTTPS endpoint that receives the result JSON. */
  callback_url: z.string().max(500).refine(isHttpsUrl, "callback_url must be an https:// URL").optional(),
});

export type CloudVerifyInput = z.infer<typeof cloudVerifyInputSchema>;

/** Parse "https://github.com/owner/repo(.git)" into owner/repo; undefined for other hosts. */
export function parseGitHubRepo(repoUrl: string): { owner: string; repo: string } | undefined {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com") return undefined;
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.pathname);
  if (!match) return undefined;
  return { owner: match[1]!, repo: match[2]! };
}

export type CloudVerifyStatus = "proved" | "proof-failed" | "error";
export type CheckConclusion = "success" | "failure" | "neutral";

/**
 * Map a run outcome to a GitHub check-run conclusion.
 *
 * Per the feature contract, `success` requires BOTH a passing proof and a
 * verified NON-EMPTY axiom list parsed from BUILD.bazel. A proved crate whose
 * axiom declaration is empty or could not be verified reports `neutral`:
 * unconditional proofs are strongest in AnTT terms, but this check exists to
 * surface the declared axiom surface, and silently reporting "no axioms" on a
 * parse failure would be worse than flagging it.
 * `proof-failed` maps to `failure`; infrastructure errors (clone, toolchain,
 * artifact mismatch) map to `neutral` because they do not indict the commit.
 */
export function checkConclusion(status: CloudVerifyStatus, axioms: string[] | null): CheckConclusion {
  if (status === "error") return "neutral";
  if (status === "proof-failed") return "failure";
  return axioms !== null && axioms.length > 0 ? "success" : "neutral";
}

export interface CloudVerifyReceipt {
  runId: string;
  repoUrl: string;
  ref: string;
  headSha: string | null;
  cratePath: string;
  builder: "bazel" | "rattlec" | null;
  status: CloudVerifyStatus;
  /** Tail of the compiler/bazel log when the build or infrastructure failed. */
  diagnostic?: string;
  /** Declared axioms from BUILD.bazel; null when no BUILD.bazel/axioms attr was verified. */
  axioms: string[] | null;
  /** Modules the crate's rule lists as unproved, if declared. */
  unproved?: string[];
  /** "x86" = ELF matched a checked verdict; "kernel" = theorem only (libraries). */
  proofLevel?: "x86" | "kernel";
  elfSha256?: string;
  theoremSha256?: string;
  verdictSha256?: string;
  elapsedMs?: number;
  artifacts?: { receipt: string; log: string; program?: string };
  checkRun?: { id: number | null; url: string | null; conclusion: CheckConclusion };
  callbackDelivered?: boolean;
  /** Non-fatal errors from reporting/storage/callback steps. */
  errors?: string[];
  toolchain: { image: string; upstreamRevision: string; target: "x86_64-linux" };
}

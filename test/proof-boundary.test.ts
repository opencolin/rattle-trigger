import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apiBaseUrl, botInputSchema, claimConfirmed, classifyBoundary, dirOf, judge, mayBuild, needsReverification, parseProjects,
  parseRepoAddress, recheckIdempotencyKey, receiptKey, reverificationMaxAgeMs, settle,
} from "../src/lib/proof-boundary-core.js";
import {
  attestCrate, gitClone, sanitizeRepoUrl, systemRunner, type Runner,
} from "../src/lib/proof-boundary-run.js";

/** Runs the real runner, but asks the child to print its environment instead. */
const printEnv: Runner = (_argv, _cwd, timeoutMs, env) => systemRunner(["/usr/bin/env"], ".", timeoutMs, env);

/** Every key this project can hold, each with a value that is easy to find. */
const keys = [
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "RATTLE_API_KEY",
  "RATTLE_RECEIPT_SIGNING_KEY", "AI_GATEWAY_API_KEY", "TRIGGER_SECRET_KEY", "SOME_FUTURE_KEY",
];

async function withKeys<T>(run: () => Promise<T>): Promise<T> {
  const before = { ...process.env };
  for (const key of keys) process.env[key] = `leaked-${key}`;
  try { return await run(); }
  finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
}

test("the prover never sees the worker's keys", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "badge-bot-"));
  try {
    await mkdir(join(repoRoot, "src"));
    await mkdir(join(repoRoot, "proofs"));
    await writeFile(join(repoRoot, "src/main.rt"), "fn main() -> u8 { 0 }\n");
    await writeFile(join(repoRoot, "proofs/Lib.antt"), "mod proofs\n");
    let seen = "";
    // Printing the environment proves nothing, so the check itself fails.
    await expect(withKeys(() => attestCrate({
      repoRoot, crateRel: ".", bazelWorkspace: repoRoot,
      async execute(...args) {
        const result = await printEnv(...args);
        seen = result.log;
        return result;
      },
    }))).rejects.toThrow("left no theorem");
    expect(seen).toContain("RATTLE_IN_CONTAINER=1");
    expect(seen).toContain("HOME=/home/ubuntu");
    expect(seen).not.toContain("leaked-");
    for (const key of keys) expect(seen).not.toContain(`${key}=`);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("git gets no key either, so a listing can't have a private repository published", async () => {
  const { log } = await withKeys(() => gitClone("https://github.com/a/b", "unused", { execute: printEnv }));
  expect(log).toContain("GIT_TERMINAL_PROMPT=0");
  expect(log).not.toContain("leaked-");
  expect(log).not.toMatch(/authorization|GIT_CONFIG/i);
});

test("classifies by what the prover left, and nothing else", () => {
  expect(classifyBoundary({ proofsChecked: true, elfProduced: true, verdictMatches: true })).toBe("Verified to x86");
  expect(classifyBoundary({ proofsChecked: true, elfProduced: true, verdictMatches: false })).toBe("AnTT Kernel Checked");
  expect(classifyBoundary({ proofsChecked: true, elfProduced: false, verdictMatches: false })).toBe("AnTT Kernel Checked");
  expect(classifyBoundary({ proofsChecked: false, elfProduced: true, verdictMatches: true })).toBe("Unproved");
});

test("dirOf handles root-level and nested paths", () => {
  expect(dirOf("BUILD.bazel")).toBe(".");
  expect(dirOf("a/b/BUILD.bazel")).toBe("a/b");
});

test("needsReverification covers missing, stale, fresh, and invalid verified_at", () => {
  const now = new Date("2026-02-01T00:00:00Z");
  const base = { id: "p", repo_url: "https://github.com/a/b" };
  expect(needsReverification({ ...base }, now)).toBeTrue();
  expect(needsReverification({ ...base, verified_at: null }, now)).toBeTrue();
  expect(needsReverification({ ...base, verified_at: "not-a-date" }, now)).toBeTrue();
  const stale = new Date(now.getTime() - reverificationMaxAgeMs - 1_000).toISOString();
  expect(needsReverification({ ...base, verified_at: stale }, now)).toBeTrue();
  const fresh = new Date(now.getTime() - reverificationMaxAgeMs + 60_000).toISOString();
  expect(needsReverification({ ...base, verified_at: fresh }, now)).toBeFalse();
  // No repo to check → never due.
  expect(needsReverification({ id: "p", repo_url: "" }, now)).toBeFalse();
});

test("recheck idempotency keys are stable within a week and distinct across weeks", () => {
  const sunday = new Date("2026-02-01T03:00:00Z"); // weekly cron instant
  const later = new Date("2026-02-04T12:00:00Z");
  const nextWeek = new Date("2026-02-08T03:00:00Z");
  const a = recheckIdempotencyKey(sunday, "proj-1");
  expect(recheckIdempotencyKey(later, "proj-1")).toBe(a);
  expect(recheckIdempotencyKey(nextWeek, "proj-1")).not.toBe(a);
  expect(recheckIdempotencyKey(sunday, "proj-2")).not.toBe(a);
});

test("receiptKey and apiBaseUrl follow the documented shapes", () => {
  expect(receiptKey("proj", "run_1")).toBe("receipts/proj/run_1.json");
  expect(apiBaseUrl({} as NodeJS.ProcessEnv)).toBe("https://rattle.skin");
  expect(apiBaseUrl({ RATTLE_API_URL: "https://hub.example/" } as NodeJS.ProcessEnv))
    .toBe("https://hub.example");
});

test("parseProjects accepts an array or an envelope and drops malformed rows", () => {
  const row = { id: "p1", repo_url: "https://github.com/a/b", claimed_boundary: "Verified to x86" };
  expect(parseProjects([row])).toHaveLength(1);
  expect(parseProjects({ projects: [row, { id: "bad" }, null] })).toHaveLength(1);
  expect(parseProjects({ items: [row] })).toHaveLength(0);
  expect(parseProjects("nope")).toHaveLength(0);
});

test("sanitizeRepoUrl strips embedded credentials", () => {
  expect(sanitizeRepoUrl("https://user:pass@github.com/a/b")).toBe("https://github.com/a/b");
  expect(sanitizeRepoUrl("https://github.com/a/b")).toBe("https://github.com/a/b");
  expect(sanitizeRepoUrl("not a url")).toBe("not a url");
});

test("accepts what rattle.skin sends: numeric ids and every claim it allows", () => {
  const [project] = parseProjects({
    projects: [{ id: 578, name: "rattle-101", repo_url: "https://github.com/opencolin/rattle-101", claimed_boundary: "AnTT Kernel Checked" }],
  });
  expect(project?.id).toBe("578");
  // One oversized link must not stop the weekly job for everyone else.
  expect(parseProjects([{ id: 1, repo_url: `https://github.com/opencolin/x?${"x".repeat(2000)}` }])).toEqual([]);
  for (const claimed_boundary of ["Verified to x86", "AnTT Kernel Checked", "Spec Check Only", "Unproved / Utility", "Proposed / RFC"]) {
    const input = botInputSchema.parse({ project_id: 578, repo_url: "https://github.com/a/b", claimed_boundary });
    expect(input).toMatchObject({ project_id: "578", claimed_boundary });
  }
});

test("an honest claim isn't a mismatch, and an overclaim is", () => {
  expect(claimConfirmed("Verified to x86", "Verified to x86")).toBeTrue();
  expect(claimConfirmed("AnTT Kernel Checked", "Verified to x86")).toBeTrue();
  expect(claimConfirmed("Unproved / Utility", "Unproved")).toBeTrue();
  expect(claimConfirmed("Spec Check Only", "Unproved")).toBeTrue();
  expect(claimConfirmed("Unproved / Utility", "Verified to x86")).toBeTrue();
  expect(claimConfirmed("Unproved / Utility", null)).toBeFalse();
  expect(claimConfirmed("AnTT Kernel Checked", "Unproved")).toBeFalse();
  expect(claimConfirmed("Verified to x86", "AnTT Kernel Checked")).toBeFalse();
  expect(claimConfirmed("Verified to x86", null)).toBeFalse();
  // Without a claim there is nothing to fall short of.
  expect(claimConfirmed(undefined, "Unproved")).toBeTrue();
  expect(claimConfirmed(undefined, null)).toBeFalse();
});

test("proofs that weren't confirmed are never called Unproved, and the reason is one of ours", () => {
  const evidence = { proofsChecked: false, elfProduced: false, verdictMatches: false, buildLogTail: "private source" };
  for (const skippedReason of [
    "clone-failed", "extern-in-library", "no-crate-found", "no-rattle-source", "partial-proof", "proved-build-failed", "unsupported-build-file",
  ] as const) {
    const { boundary, failure } = judge({ ...evidence, skippedReason });
    expect(boundary).toBeNull();
    expect(failure).toBeString();
    expect(failure).not.toContain("private source");
  }
  expect(judge({ ...evidence, skippedReason: "proofs-turned-off" })).toEqual({ boundary: "Unproved" });
  expect(judge({ proofsChecked: true, elfProduced: true, verdictMatches: true })).toEqual({ boundary: "Verified to x86" });
});

test("a listing that claims no proof isn't shown as a failed attestation, unless it had a badge to lose", () => {
  const couldNotConfirm = { boundary: null, failure: "The proved build failed." } as const;
  for (const claim of ["Unproved / Utility", "Spec Check Only", "Proposed / RFC", undefined]) {
    expect(settle(claim, couldNotConfirm)).toEqual({ ...couldNotConfirm, publish: false });
    expect(settle(claim, couldNotConfirm, { hasBadge: true })).toEqual({ ...couldNotConfirm, publish: true });
    // Good news is always published, and a repository without Rattle source has nothing to prove.
    expect(settle(claim, { boundary: "Verified to x86" })).toEqual({ boundary: "Verified to x86", publish: true });
    expect(settle(claim, couldNotConfirm, { reason: "no-rattle-source" })).toEqual({ boundary: "Unproved", publish: true });
    // If there is source, but no crate that the bot can find, only a listing that says "Unproved" itself is told so.
    expect(settle(claim, couldNotConfirm, { reason: "no-crate-found" }).publish).toBe(claim === "Unproved / Utility");
  }
  for (const claim of ["Verified to x86", "AnTT Kernel Checked"]) {
    for (const reason of ["no-rattle-source", "no-crate-found", undefined] as const) {
      expect(settle(claim, couldNotConfirm, { reason })).toEqual({ ...couldNotConfirm, publish: true });
    }
  }
});

test("reads a repository out of the links people list, and skips the rest", () => {
  expect(parseRepoAddress("https://github.com/opencolin/rattle-101"))
    .toEqual({ cloneUrl: "https://github.com/opencolin/rattle-101", owner: "opencolin" });
  expect(parseRepoAddress("https://github.com/a/b.git/")).toEqual({ cloneUrl: "https://github.com/a/b", owner: "a" });
  expect(parseRepoAddress("https://github.com/anthropics/rattle/tree/main/rattle/examples/zlib")).toEqual({
    cloneUrl: "https://github.com/anthropics/rattle", owner: "anthropics", ref: "main", cratePath: "rattle/examples/zlib",
  });
  for (const link of [
    "https://github.com/anthropics/rattle/issues/214#antt-mcp", "https://github.com/modulovalue",
    "https://github.com/opencolin/x%2F..%2F..%2Fsomeone%2Fcrate", "https://github.com/opencolin/%2E%2E%2Fsomeone",
    "https://github.com/opencolin/...git", "https://github.com/opencolin/.git", `https://github.com/a/b/tree/${"0".repeat(40)}/crate`,
    "http://github.com/a/b", "https://github.com/a/b/tree/--upload-pack=x", "--upload-pack=x", "not a url",
  ]) expect(parseRepoAddress(link)).toBeUndefined();
});

test("builds only your own repositories until you list other owners", () => {
  const mine = parseRepoAddress("https://github.com/OpenColin/rattle-101")!;
  const theirs = parseRepoAddress("https://github.com/someone/crate")!;
  const elsewhere = parseRepoAddress("https://gitlab.com/opencolin/crate")!;
  const env = (RATTLE_BOUNDARY_OWNERS?: string) => ({ RATTLE_BOUNDARY_OWNERS }) as NodeJS.ProcessEnv;
  expect([mine, theirs, elsewhere].map(a => mayBuild(a, env()))).toEqual([true, false, false]);
  expect([mine, theirs, elsewhere].map(a => mayBuild(a, env("opencolin, someone")))).toEqual([true, true, false]);
  expect([mine, theirs, elsewhere].map(a => mayBuild(a, env("*")))).toEqual([true, true, true]);
});

test("git can't read a listing's link as an option", async () => {
  let argv: string[] = [];
  const execute: Runner = async args => { argv = args; return { code: 0, log: "", timedOut: false }; };
  await gitClone("https://github.com/a/b", "dest", { ref: "main", execute });
  expect(argv).toEqual(["git", "clone", "--depth", "1", "--branch", "main", "--", "https://github.com/a/b", "dest"]);
});

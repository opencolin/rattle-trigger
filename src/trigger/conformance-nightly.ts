/**
 * conformance-nightly: scheduled differential fuzzing of the two Rattle
 * implementations, `anthropics/rattle` (upstream) and `punnerud/rattle`
 * (independent), plus the community's syntax-conformance goal. Every night at
 * 06:00 UTC, in staging only, the parent task batch-triggers ~50 `fuzz-seed` child runs over a
 * date-derived seed range, diffs { compiled, exit_code, stdout,
 * proof_verdict } per target, delta-minimizes any diverging program, and
 * files a GitHub issue with the minimal reproducer. A nightly summary is
 * written to `runs/<runId>/conformance.json` in the artifact bucket.
 *
 * Environment (in addition to the existing RATTLE_ARTIFACT_BUCKET + AWS_*
 * settings used by src/storage.ts):
 *
 *   GITHUB_TOKEN                    Token used to file reproducer issues via
 *                                   https://api.github.com. Optional: when
 *                                   unset, divergences are still detected and
 *                                   summarized but no issue is opened.
 *   RATTLE_CONFORMANCE_ISSUE_REPO   "owner/name" of the issue tracker repo.
 *                                   Default: "opencolin/rattle-trigger".
 *   RATTLE_CONFORMANCE_SEED_COUNT   Seeds per nightly run. Default: 50.
 *                                   Manually triggered runs may instead pass
 *                                   externalId "manual:seedCount=N".
 *   RATTLE_ANTHROPICS_RATTLEC       rattlec path for anthropics/rattle.
 *                                   Default: /usr/local/bin/rattlec.
 *   RATTLE_PUNNERUD_RATTLEC         rattlec path for punnerud/rattle.
 *                                   Default: /usr/local/bin/rattlec-punnerud.
 *
 * Both tasks run on x86-64 Linux workers that carry the pinned toolchain
 * layer (see trigger.config.ts); `fuzz-seed` aborts early elsewhere.
 */

import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbortTaskRunError, logger, metadata, schemaTask, schedules } from "@trigger.dev/sdk";
import { z } from "zod";
import { generateProgram } from "../lib/rattle-smith-gen.js";
import {
  divergenceKind, minimizeProgram, type DivergenceKind, type TargetOutcome,
} from "../lib/minimize.js";
import { runIdSchema } from "../model.js";
import { s3Storage, writeJson } from "../storage.js";
import { isX86Executable, requireLinuxToolchain } from "../toolchain.js";

export const compilerTargetSchema = z.enum(["anthropics/rattle", "punnerud/rattle"]);
export type CompilerTarget = z.infer<typeof compilerTargetSchema>;
export const allCompilerTargets: readonly CompilerTarget[] = compilerTargetSchema.options;

const DEFAULT_SEED_COUNT = 50;
const MAX_SEED_COUNT = 500;
const fuzzCompileTimeoutMs = 5 * 60 * 1000;
const fuzzRunTimeoutMs = 60 * 1000;
const ISSUE_REPO = () => {
  const repo = process.env.RATTLE_CONFORMANCE_ISSUE_REPO || "opencolin/rattle-trigger";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`RATTLE_CONFORMANCE_ISSUE_REPO must be "owner/name", got "${repo}"`);
  }
  return repo;
};

function rattlecFor(target: CompilerTarget): string {
  switch (target) {
    case "punnerud/rattle":
      return process.env.RATTLE_PUNNERUD_RATTLEC || "/usr/local/bin/rattlec-punnerud";
    default:
      return process.env.RATTLE_ANTHROPICS_RATTLEC || "/usr/local/bin/rattlec";
  }
}

/**
 * Exit codes that indicate a crash rather than a diagnostic: the signal
 * codes Trigger/toolchain treats as infrastructure failures (8, 33, 34, 36,
 * 37 — see src/toolchain.ts) plus the usual 128+signal range for
 * SIGILL/SEGV/ABRT/FPE/KILL/TERM. Signal-terminated spawns also report
 * `code: null`, which is covered separately.
 */
const crashExitCodes = new Set([8, 33, 34, 36, 37, 132, 133, 134, 136, 137, 138, 139, 143]);

interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Mirror of the sandboxed runner in src/toolchain.ts, with split stdio. */
const runCommand = (argv: string[], cwd: string, timeout: number) =>
  new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: "/home/ubuntu",
        USER: "ubuntu",
        LOGNAME: "ubuntu",
        LANG: "C.UTF-8",
        RATTLE_IN_CONTAINER: "1",
      },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout = (stdout + chunk).slice(-64_000); });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-64_000); });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
        }
      }
    }, timeout);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr, timedOut }); });
  });

function crashed(result: CommandResult) {
  return result.timedOut || result.signal !== null ||
    (result.code !== null && crashExitCodes.has(result.code));
}

/** Does the compiler log look like a contract/proof rejection? */
function classifyRejection(log: string): TargetOutcome["proof_verdict"] {
  return /proof|contract|ensur|requir|verdict|antt/i.test(log) ? "rejected" : "none";
}

/**
 * Compile `source` under `target`'s rattlec (`build --proved`, matching the
 * pipeline's invocation) and run the emitted x86-64 ELF, capturing the
 * differential-fuzz outcome. Never throws on compiler/program failure —
 * failures are the signal — but may throw on local I/O errors.
 */
async function compileAndRun(target: CompilerTarget, source: string): Promise<TargetOutcome> {
  const root = await mkdtemp(join(tmpdir(), "rattlefuzz_"));
  try {
    const src = join(root, "src");
    const out = join(root, "out");
    await mkdir(src);
    await mkdir(out);
    const sourcePath = join(src, "main.rt");
    await writeFile(sourcePath, source);
    const compiled = await runCommand(
      [rattlecFor(target), "build", "--proved", "-o", out, sourcePath], root, fuzzCompileTimeoutMs);
    const log = `${compiled.stdout}${compiled.stderr}`;
    if (crashed(compiled) || compiled.code !== 0) {
      return {
        compiled: false,
        crashed: crashed(compiled),
        exit_code: null,
        stdout: "",
        proof_verdict: crashed(compiled) ? "none" : classifyRejection(log),
        diagnostic: log.slice(-4_000) ||
          (compiled.timedOut ? "rattlec exceeded the 5-minute compile deadline" : `rattlec exited ${compiled.code ?? compiled.signal}`),
      };
    }
    // Locate the emitted executable: rattlec -o writes out/<name>; find the
    // entry that is actually a runnable x86-64 ELF.
    let binary: string | undefined;
    for (const entry of await readdir(out)) {
      const candidate = join(out, entry);
      try {
        if (isX86Executable(await readFile(candidate))) binary = candidate;
      } catch { /* not a regular file */ }
      if (binary) break;
    }
    if (!binary) {
      return {
        compiled: true,
        crashed: false,
        exit_code: null,
        stdout: "",
        proof_verdict: "proved",
        diagnostic: "build succeeded but emitted no x86-64 executable",
      };
    }
    const run = await runCommand([binary], root, fuzzRunTimeoutMs);
    return {
      compiled: true,
      crashed: crashed(run),
      exit_code: run.code,
      stdout: run.stdout.slice(-8_000),
      proof_verdict: "proved",
      diagnostic: run.stderr.slice(-4_000),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const fuzzSeedSchema = z.strictObject({
  seed: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  target_compilers: z.array(compilerTargetSchema).min(1).max(2)
    .default([...allCompilerTargets]),
  program: z.string().min(1).max(32_000).optional(),
});

export const fuzzSeed = schemaTask({
  id: "fuzz-seed",
  machine: "large-2x",
  maxDuration: 1_800,
  retry: { maxAttempts: 2 },
  schema: fuzzSeedSchema,
  run: async ({ seed, target_compilers, program }) => {
    try { await requireLinuxToolchain(); }
    catch (error) { throw new AbortTaskRunError((error as Error).message); }
    const source = program ?? generateProgram(seed);
    const targets: Record<string, TargetOutcome> = {};
    const skipped: string[] = [];
    for (const target of [...new Set(target_compilers)]) {
      // A toolchain that isn't on this worker image is "unavailable", not a
      // divergence — skip it so single-compiler nights don't file false issues.
      try { await access(rattlecFor(target)); }
      catch { skipped.push(target); continue; }
      targets[target] = await compileAndRun(target, source);
    }
    return { seed, program: source, targets, skipped_toolchains: skipped, divergence: divergenceKind(targets) ?? null };
  },
});

interface ReproReport {
  day: number;
  seed: number;
  runId: string;
  divergence: DivergenceKind;
  program: string;
  originalProgram: string;
  targets: Record<string, TargetOutcome>;
}

function issueBody(report: ReproReport): string {
  const rows = Object.entries(report.targets).map(([target, outcome]) =>
    `| \`${target}\` | ${outcome.compiled} | ${outcome.exit_code ?? "—"} | ${outcome.proof_verdict} | ${outcome.crashed} |`)
    .join("\n");
  const diagnostics = Object.entries(report.targets)
    .filter(([, outcome]) => outcome.diagnostic)
    .map(([target, outcome]) => `<details><summary>${target} diagnostic</summary>\n\n\`\`\`\n${outcome.diagnostic}\n\`\`\`\n</details>`)
    .join("\n");
  return [
    `Differential fuzzer (\`rattle-smith\` style, seed ${report.seed}, nightly ${report.day}) found a **${report.divergence}** between the two Rattle implementations.`,
    "",
    "| target | compiled | exit_code | proof_verdict | crashed |",
    "| --- | --- | --- | --- | --- |",
    rows,
    "",
    `<details><summary>Program stdout</summary>`,
    "",
    ...Object.entries(report.targets).map(([target, outcome]) =>
      `\`${target}\`:\n\`\`\`\n${outcome.stdout || "(empty)"}\n\`\`\``),
    `</details>`,
    "",
    "Minimized reproducer:",
    "",
    "```rattle",
    report.program,
    "```",
    "",
    `<details><summary>Original program (seed ${report.seed})</summary>\n\n\`\`\`rattle\n${report.originalProgram}\n\`\`\`\n</details>`,
    "",
    diagnostics,
    "",
    `_Run: ${report.runId}. Reproduce with \`tasks.trigger("fuzz-seed", { seed: ${report.seed}, target_compilers: [...] })\`._`,
  ].join("\n");
}

/**
 * file-repro-issue step: open (or dedupe against) a GitHub issue for one
 * diverging seed. Never throws — filing failures degrade to summary entries.
 */
async function fileReproIssue(report: ReproReport) {
  const title = `rattle-smith: divergence at seed ${report.seed}`;
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    logger.warn(`GITHUB_TOKEN is not set; ${title} recorded in the summary only`);
    return { seed: report.seed, title, skipped: "no GITHUB_TOKEN" };
  }
  const repo = ISSUE_REPO();
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "rattle-trigger-conformance",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  try {
    // Dedupe: do not reopen an issue that already carries this exact title.
    const query = encodeURIComponent(`repo:${repo} is:issue in:title "${title}"`);
    const found = await fetch(`https://api.github.com/search/issues?q=${query}&per_page=1`, { headers });
    if (found.ok) {
      const existing: { total_count?: number; items?: { html_url: string }[] } = await found.json();
      if ((existing.total_count ?? 0) > 0) {
        return { seed: report.seed, title, url: existing.items![0]!.html_url, deduplicated: true };
      }
    }
    const response = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title, body: issueBody(report) }),
    });
    if (!response.ok) {
      return { seed: report.seed, title, error: `GitHub ${response.status}: ${(await response.text()).slice(0, 500)}` };
    }
    const issue: { html_url?: string } = await response.json();
    return { seed: report.seed, title, url: issue.html_url };
  } catch (error) {
    return { seed: report.seed, title, error: (error as Error).message };
  }
}

function utcDayStamp(timestamp: Date) {
  return timestamp.getUTCFullYear() * 10_000 + (timestamp.getUTCMonth() + 1) * 100 + timestamp.getUTCDate();
}

/** Seed count: externalId "manual:seedCount=N" > RATTLE_CONFORMANCE_SEED_COUNT > 50. */
function seedCountFor(externalId: string | undefined) {
  const override = /seedCount=(\d+)/.exec(externalId ?? "")?.[1] ??
    process.env.RATTLE_CONFORMANCE_SEED_COUNT;
  const parsed = override === undefined ? DEFAULT_SEED_COUNT : Number.parseInt(override, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_SEED_COUNT;
  return Math.min(parsed, MAX_SEED_COUNT);
}

export const conformanceNightly = schedules.task({
  id: "conformance-nightly",
  // Staging only: with no environments named, a production deploy would start a second one.
  cron: { pattern: "0 6 * * *", environments: ["STAGING"] },
  machine: "large-2x",
  queue: { concurrencyLimit: 1 },
  maxDuration: 7_200,
  retry: { maxAttempts: 1 },
  run: async (payload, { ctx }) => {
    const runId = runIdSchema.parse(ctx.run.id);
    const day = utcDayStamp(payload.timestamp);
    const seedCount = seedCountFor(payload.externalId);
    const seedBase = day * 1_000; // date-derived range: idempotent per day
    const seeds = Array.from({ length: seedCount }, (_, i) => seedBase + i);
    logger.log(`conformance-nightly ${day}: ${seeds.length} seeds in [${seedBase}, ${seedBase + seedCount})`);

    const batch = await fuzzSeed.batchTriggerAndWait(
      seeds.map(seed => ({
        payload: { seed, target_compilers: [...allCompilerTargets] },
        options: {
          idempotencyKey: `conformance-fuzz:${day}:${seed}`,
          idempotencyKeyTTL: "24h",
        },
      })),
    );

    const results: { seed: number; program: string; targets: Record<string, TargetOutcome>; divergence: DivergenceKind | null }[] = [];
    const failures: { seed: number; error: string }[] = [];
    batch.runs.forEach((run, index) => {
      if (run.ok) results.push(run.output);
      else failures.push({ seed: seeds[index]!, error: JSON.stringify(run.error).slice(0, 2_000) });
    });
    const divergent = results.filter(result => result.divergence !== null);

    const issues = [];
    for (const result of divergent) {
      // Delta-minimize while the divergence still reproduces; if the toolchain
      // is unavailable on this worker we file the unminimized program.
      let minimized = result.program;
      try {
        await requireLinuxToolchain();
        const check = async (candidate: string) => {
          const targets: Record<string, TargetOutcome> = {};
          for (const target of allCompilerTargets) targets[target] = await compileAndRun(target, candidate);
          return divergenceKind(targets) !== undefined;
        };
        minimized = await minimizeProgram(result.program, check);
      } catch (error) {
        logger.warn(`minimization skipped for seed ${result.seed}: ${(error as Error).message}`);
      }
      issues.push(await fileReproIssue({
        day,
        seed: result.seed,
        runId,
        divergence: result.divergence!,
        program: minimized,
        originalProgram: result.program,
        targets: result.targets,
      }));
    }

    const summary = {
      date: day,
      runId,
      seedBase,
      seeds: seeds.length,
      checked: results.length,
      failures,
      divergences: divergent.map(result => ({ seed: result.seed, kind: result.divergence })),
      issues,
      results,
    };
    let summaryKey: string | null = `runs/${runId}/conformance.json`;
    try {
      await writeJson(s3Storage(), summaryKey, summary);
    } catch (error) {
      logger.warn(`conformance summary not written to object storage: ${(error as Error).message}`);
      summaryKey = null;
    }
    const headline = {
      seeds: seeds.length, checked: results.length, failed: failures.length,
      divergent: divergent.length, issuesFiled: issues.filter(issue => "url" in issue).length,
    };
    metadata.set("conformance", headline);
    logger.log(`conformance-nightly ${day} done: ${JSON.stringify(headline)}`);
    return { ...headline, summary: summaryKey };
  },
});

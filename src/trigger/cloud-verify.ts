/**
 * cloud-verify — durable x86-64 AnTT proof CI for a pushed git ref.
 *
 * Triggered by webhook (see docs/cloud-verify.md). Clones a repo ref on the
 * amd64 worker, runs the REAL Rattle/AnTT proof (bazel build when the crate is
 * inside a Bazel module, `rattlec build --proved` otherwise — the worker image
 * ships rattlec/rattle-build/bazel, the same toolchain `prove-rattle` uses),
 * parses the declared `axioms` list from the crate's BUILD.bazel, hashes the
 * proven ELF, writes a receipt + logs under `runs/<runId>/` in the artifact
 * bucket, and reports a GitHub check run (plain fetch — no octokit).
 *
 * Environment variables:
 *   GITHUB_TOKEN             required for check-run reporting and for cloning
 *                            private github.com repos (checks:write, contents:read)
 *   RATTLE_ARTIFACT_BUCKET   private bucket for runs/<runId>/ artifacts (src/storage.ts)
 *   AWS_REGION               bucket region (default us-east-1)
 *   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY   object credentials
 *   RATTLE_S3_ENDPOINT       optional S3-compatible endpoint (path-style)
 *
 * Payload: see cloudVerifyInputSchema in ../lib/cloud-verify-model.js.
 */
import { metadata, schemaTask } from "@trigger.dev/sdk";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { sha256 } from "../model.js";
import { s3Storage, writeJson } from "../storage.js";
import {
  compileTimeoutMs, image, isX86Executable, requireLinuxToolchain, upstreamRevision, workspace,
} from "../toolchain.js";
import {
  checkConclusion, cloudVerifyInputSchema, normalizeCratePath, parseGitHubRepo,
  type CloudVerifyReceipt, type CloudVerifyStatus,
} from "../lib/cloud-verify-model.js";
import {
  checkRunBody, parseBuildBazel, renderCheckSummary, upsertCheckRun, type BuildBazelInfo,
} from "../lib/cloud-verify-report.js";

const cloneTimeoutMs = 5 * 60 * 1000;

interface CommandResult {
  code: number | null;
  log: string;
  timedOut: boolean;
}

/**
 * Mirrors src/toolchain.ts's runner (same minimal env + group kill + 64 KiB log
 * tail). The toolchain runner is not exported, so this is a deliberate copy —
 * GIT_TERMINAL_PROMPT=0 added so a private repo fails fast instead of hanging.
 */
function run(argv: string[], cwd: string, timeout: number): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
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
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    let log = "";
    let timedOut = false;
    const record = (chunk: string) => { log = (log + chunk).slice(-64_000); };
    child.stdout!.setEncoding("utf8").on("data", record);
    child.stderr!.setEncoding("utf8").on("data", record);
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
    child.once("close", code => { clearTimeout(timer); resolvePromise({ code, log, timedOut }); });
  });
}

async function exists(path: string) {
  try { await stat(path); return true; }
  catch { return false; }
}

/** Token args for git http auth against github.com only; never logged. */
function gitAuthArgv(repoUrl: string): string[] {
  const token = process.env.GITHUB_TOKEN;
  if (!token || !parseGitHubRepo(repoUrl)) return [];
  const cred = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${cred}`];
}

async function cloneRepo(repoUrl: string, ref: string, dest: string): Promise<string> {
  const auth = gitAuthArgv(repoUrl);
  const clone = await run(
    ["git", ...auth, "clone", "--depth", "1", "--branch", ref, repoUrl, dest],
    tmpdir(), cloneTimeoutMs,
  );
  if (clone.code === 0) return clone.log;
  // `--branch` cannot name an unadvertised commit sha; fall back to fetch+checkout.
  if (!/^[0-9a-f]{40}$/i.test(ref)) {
    throw new Error(`git clone --branch ${ref} failed${clone.timedOut ? " (timeout)" : ""}: ${clone.log.slice(-2_000)}`);
  }
  const steps: string[][] = [
    ["git", "init", "-q", dest],
    ["git", "-C", dest, "remote", "add", "origin", repoUrl],
    ["git", ...auth, "-C", dest, "fetch", "-q", "--depth", "1", "origin", ref],
    ["git", "-C", dest, "checkout", "-q", "--detach", "FETCH_HEAD"],
  ];
  let log = clone.log;
  for (const step of steps) {
    const result = await run(step, tmpdir(), cloneTimeoutMs);
    log += result.log;
    if (result.code !== 0) throw new Error(`git ${step[1]} failed: ${result.log.slice(-2_000)}`);
  }
  return log;
}

async function revParseHead(dir: string): Promise<string | null> {
  const result = await run(["git", "-C", dir, "rev-parse", "HEAD"], dir, 15_000);
  return result.code === 0 ? result.log.trim() || null : null;
}

/** Recursively list regular files under dir (follows bazel-bin symlinks). */
async function walk(dir: string, depth = 4): Promise<string[]> {
  if (depth < 0) return [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { return []; }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path, depth - 1));
    else {
      try { if ((await stat(path)).isFile()) files.push(path); }
      catch { /* broken symlink */ }
    }
  }
  return files;
}

interface ProofArtifacts { level: "x86" | "kernel"; binary?: Buffer; theorem: Buffer; verdict?: Buffer; }

/**
 * Find (ELF, theorem, verdict) among candidate dirs. The ELF must be a valid
 * x86-64 executable whose bytes equal a `*.verdict` file, and some `*.theorem`
 * must be non-empty — the same invariant createCompiler() enforces.
 */
async function collectArtifacts(dirs: string[]): Promise<ProofArtifacts | undefined> {
  const elfs: Buffer[] = [];
  const theorems: Buffer[] = [];
  const verdicts: Buffer[] = [];
  for (const dir of dirs) {
    for (const path of (await walk(dir)).slice(0, 500)) {
      let buf: Buffer;
      try { buf = await readFile(path); }
      catch { continue; }
      if (buf.length > 256 * 1024 * 1024) continue;
      if (path.endsWith(".theorem")) { if (buf.length) theorems.push(buf); }
      else if (path.endsWith(".verdict")) verdicts.push(buf);
      else if (isX86Executable(buf)) elfs.push(buf);
    }
  }
  const binary = elfs.find(elf => verdicts.some(verdict => verdict.equals(elf)));
  if (binary && theorems.length) {
    return { level: "x86", binary, theorem: theorems[0]!, verdict: binary };
  }
  // A rattle_library emits a checked theorem but no executable — that is
  // kernel-checked proof material, not an error.
  if (theorems.length) {
    return { level: "kernel", theorem: theorems[0]!, verdict: verdicts[0] };
  }
  return undefined;
}

interface ProveOutcome {
  status: CloudVerifyStatus;
  builder: "bazel" | "rattlec" | null;
  log: string;
  artifacts?: ProofArtifacts;
  diagnostic?: string;
  elapsedMs?: number;
}

function outcomeFrom(result: CommandResult, builder: "bazel" | "rattlec"): ProveOutcome {
  if (result.timedOut) {
    return { status: "error", builder, log: result.log, diagnostic: "Build exceeded the 30-minute proof deadline" };
  }
  if (result.code === null || [8, 33, 34, 36, 37, 137, 143].includes(result.code)) {
    return {
      status: "error", builder, log: result.log,
      diagnostic: `Toolchain infrastructure failure (exit ${result.code ?? "signal"}): ${result.log.slice(-1_000)}`,
    };
  }
  if (result.code !== 0) {
    return { status: "proof-failed", builder, log: result.log, diagnostic: result.log.slice(-8_000) || `exited ${result.code}` };
  }
  return { status: "proved", builder, log: result.log, artifacts: undefined };
}

const MODULE_MARKERS = ["MODULE.bazel", "WORKSPACE", "WORKSPACE.bazel"];

/**
 * Prove the crate at <cloneRoot>/<cratePath>.
 *
 * Two paths, mirroring src/toolchain.ts read-only:
 *  - Repo is a Bazel module (MODULE.bazel/WORKSPACE) and BUILD.bazel declares a
 *    rattle_* rule → `bazel build //<crate_path>:<name>` with rattle overridden
 *    to the pinned toolchain workspace (`--override_module=rattle=...`).
 *  - Otherwise → `/usr/local/bin/rattlec build --proved -o out src/main.rt`,
 *    the same hostbuild mechanism createCompiler() drives; theorem/verdict land
 *    under <workspace>/bazel-bin/hostbuild/<crate>/.
 */
async function proveCrate(cloneRoot: string, cratePath: string, info: BuildBazelInfo | null): Promise<ProveOutcome> {
  const crateDir = cratePath === "." ? cloneRoot : join(cloneRoot, cratePath);
  if (!await exists(crateDir)) {
    return { status: "error", builder: null, log: "", diagnostic: `crate_path ${cratePath} does not exist in ${basename(cloneRoot)}` };
  }
  const hasModule = (await Promise.all(MODULE_MARKERS.map(m => exists(join(cloneRoot, m))))).some(Boolean);
  const start = Date.now();

  if (hasModule && info?.rule && info.name) {
    const label = cratePath === "." ? `//:${info.name}` : `//${cratePath}:${info.name}`;
    const moduleArg = await exists(join(cloneRoot, "MODULE.bazel"))
      ? [`--override_module=rattle=${workspace}`] : [];
    const built = await run(
      ["/usr/local/bin/bazel", "build", ...moduleArg, label], cloneRoot, compileTimeoutMs,
    );
    const outcome = outcomeFrom(built, "bazel");
    if (outcome.status !== "proved") return { ...outcome, elapsedMs: Date.now() - start };
    const binDir = await run(["/usr/local/bin/bazel", "info", "bazel-bin"], cloneRoot, 60_000);
    const binRoot = binDir.code === 0 && binDir.log.trim() ? binDir.log.trim()
      : join(cloneRoot, "bazel-bin");
    const pkgDir = cratePath === "." ? binRoot : join(binRoot, cratePath);
    const artifacts = await collectArtifacts([pkgDir]);
    if (!artifacts) {
      return { status: "error", builder: "bazel", log: built.log, elapsedMs: Date.now() - start,
        diagnostic: `bazel build passed but no theorem or (ELF, verdict) proof artifacts were found under ${pkgDir}` };
    }
    return { ...outcome, artifacts, elapsedMs: Date.now() - start };
  }

  const entry = await exists(join(crateDir, "src/main.rt")) ? join(crateDir, "src/main.rt")
    : await exists(join(crateDir, "main.rt")) ? join(crateDir, "main.rt") : null;
  if (!entry) {
    return { status: "error", builder: null, log: "",
      diagnostic: `No src/main.rt or main.rt under crate_path ${cratePath}, and no Bazel module to build` };
  }
  const out = join(crateDir, "out");
  const built = await run(
    ["/usr/local/bin/rattlec", "build", "--proved", "-o", out, entry], crateDir, compileTimeoutMs,
  );
  const outcome = outcomeFrom(built, "rattlec");
  if (outcome.status !== "proved") return { ...outcome, elapsedMs: Date.now() - start };

  const hostbuild = join(workspace, "bazel-bin", "hostbuild");
  const name = basename(crateDir);
  const dirs = [out, join(hostbuild, name), join(hostbuild, name.replace(/[^A-Za-z0-9_.]/g, "_"))];
  for (const dir of await walk(hostbuild, 1)) {
    try {
      if ((await stat(dir)).mtimeMs >= start - 1_000) dirs.push(dir);
    } catch { /* ignore */ }
  }
  const artifacts = await collectArtifacts(dirs);
  if (!artifacts) {
    return { status: "error", builder: "rattlec", log: built.log, elapsedMs: Date.now() - start,
      diagnostic: "Build passed but no nonempty theorem or matching ELF/verdict pair was found" };
  }
  return { ...outcome, artifacts, elapsedMs: Date.now() - start };
}

async function postCallback(callbackUrl: string, receipt: CloudVerifyReceipt): Promise<boolean> {
  try {
    const response = await fetch(callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "rattle-trigger-cloud-verify" },
      body: JSON.stringify(receipt),
      signal: AbortSignal.timeout(15_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export const cloudVerify = schemaTask({
  id: "cloud-verify",
  schema: cloudVerifyInputSchema,
  machine: "large-2x",
  queue: { concurrencyLimit: 1 },
  maxDuration: 2_400,
  retry: { maxAttempts: 2 },
  run: async (payload, { ctx }) => {
    const runId = ctx.run.id;
    const errors: string[] = [];
    const receipt: CloudVerifyReceipt = {
      runId,
      repoUrl: payload.repo_url,
      ref: payload.ref,
      headSha: null,
      cratePath: normalizeCratePath(payload.crate_path)!,
      builder: null,
      status: "error",
      axioms: null,
      toolchain: { image, upstreamRevision, target: "x86_64-linux" },
    };

    const root = await mkdtemp(join(tmpdir(), "rattle-cloud-verify-"));
    try {
      await requireLinuxToolchain();
      metadata.set("phase", "cloning");
      const cloneLog = await cloneRepo(payload.repo_url, payload.ref, join(root, "repo"));
      const cloneRoot = join(root, "repo");
      receipt.headSha = await revParseHead(cloneRoot);

      let buildInfo: BuildBazelInfo | null = null;
      const crateDir = receipt.cratePath === "." ? cloneRoot : join(cloneRoot, receipt.cratePath);
      for (const name of ["BUILD.bazel", "BUILD"]) {
        const path = join(crateDir, name);
        if (await exists(path)) {
          buildInfo = parseBuildBazel(await readFile(path, "utf8"));
          break;
        }
      }
      receipt.axioms = buildInfo?.axioms ?? null;
      if (buildInfo?.unproved.length) receipt.unproved = buildInfo.unproved;
      if (buildInfo?.provedDisabled) {
        errors.push("BUILD.bazel sets proved = False — proof checking is disabled for this crate");
      }

      metadata.set("phase", "proving");
      const outcome = await proveCrate(cloneRoot, receipt.cratePath, buildInfo);
      receipt.builder = outcome.builder;
      receipt.status = outcome.status;
      receipt.elapsedMs = outcome.elapsedMs;
      if (outcome.diagnostic) receipt.diagnostic = outcome.diagnostic;
      if (outcome.artifacts) {
        receipt.proofLevel = outcome.artifacts.level;
        if (outcome.artifacts.binary) receipt.elfSha256 = sha256(outcome.artifacts.binary);
        receipt.theoremSha256 = sha256(outcome.artifacts.theorem);
        if (outcome.artifacts.verdict) receipt.verdictSha256 = sha256(outcome.artifacts.verdict);
      }

      metadata.set("phase", "storing");
      try {
        const store = s3Storage();
        const prefix = `runs/${runId}`;
        let program: string | undefined;
        if (outcome.artifacts?.binary) {
          program = `${prefix}/program`;
          await store.write(program, outcome.artifacts.binary, "application/octet-stream");
        }
        const logKey = `${prefix}/compiler.log`;
        await store.write(logKey, `${cloneLog}\n${outcome.log}`, "text/plain; charset=utf-8");
        receipt.artifacts = { receipt: `${prefix}/receipt.json`, log: logKey, program };
      } catch (error) {
        errors.push(`S3 artifact write failed: ${(error as Error).message}`);
      }
    } catch (error) {
      receipt.status = "error";
      receipt.diagnostic = (error as Error).message.slice(0, 4_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    const conclusion = checkConclusion(receipt.status, receipt.axioms);
    const repo = parseGitHubRepo(payload.repo_url);
    if (payload.github) {
      metadata.set("phase", "reporting");
      if (!repo) {
        errors.push("github reporting requested but repo_url is not a github.com repository");
      } else if (!process.env.GITHUB_TOKEN) {
        errors.push("GITHUB_TOKEN is not set — cannot create/update the check run");
      } else {
        try {
          const summary = renderCheckSummary({
            receipt, conclusion,
            bucket: process.env.RATTLE_ARTIFACT_BUCKET,
            installationNotes: payload.github.installation_notes,
          });
          const body = checkRunBody({
            receipt, conclusion, summary, update: payload.github.check_run_id !== undefined,
          });
          receipt.checkRun = {
            ...await upsertCheckRun({
              token: process.env.GITHUB_TOKEN,
              ...repo,
              checkRunId: payload.github.check_run_id,
              body,
            }),
            conclusion,
          };
        } catch (error) {
          errors.push((error as Error).message);
        }
      }
    }

    if (payload.callback_url) {
      receipt.callbackDelivered = await postCallback(payload.callback_url, receipt);
      if (!receipt.callbackDelivered) errors.push("callback_url POST did not return 2xx");
    }

    if (errors.length) receipt.errors = errors;
    // Receipt is written last (after reporting) so it stays the completion marker.
    if (receipt.artifacts && process.env.RATTLE_ARTIFACT_BUCKET) {
      try {
        await writeJson(s3Storage(), receipt.artifacts.receipt, receipt);
      } catch (error) {
        errors.push(`S3 receipt write failed: ${(error as Error).message}`);
      }
    }
    metadata.set("cloudVerify", {
      status: receipt.status,
      conclusion,
      headSha: receipt.headSha,
      axioms: receipt.axioms,
      proofLevel: receipt.proofLevel ?? null,
      elfSha256: receipt.elfSha256 ?? null,
      checkRun: receipt.checkRun ?? null,
      errors: receipt.errors ?? null,
    });
    metadata.set("phase", "done");
    await metadata.flush();
    return receipt;
  },
});

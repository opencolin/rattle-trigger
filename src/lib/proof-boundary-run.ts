import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileTimeoutMs, isX86Executable, upstreamRevision, workspace } from "../toolchain.js";
import { demoPrograms, detectCrateDir, type CrateAttestation, type RepoAddress } from "./proof-boundary-core.js";
import { planCrates, stageCrates, UnsupportedCrate, type StagedCrate } from "./staged-crate.js";

/**
 * Impure helpers for the proof-boundary bot: git clone, repo scanning, and
 * the proved build of a cloned crate. Mirrors the spawn contract of
 * src/toolchain.ts (same exit-code policy) but is exported independently so the
 * task file stays thin and the runner is injectable in tests.
 */

export interface CommandResult {
  code: number | null;
  log: string;
  timedOut: boolean;
}

export type Runner = (
  argv: string[],
  cwd: string,
  timeoutMs: number,
  env?: Record<string, string>,
) => Promise<CommandResult>;

const infrastructureExitCodes = new Set([8, 33, 34, 36, 37, 137, 143]);

/**
 * What every child process starts with, and nothing else. The worker's own
 * environment holds this project's storage, GitHub, hub, model and signing
 * keys, and the crates built here are other people's code, so process.env is
 * never passed on.
 */
const cleanEnv = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/ubuntu",
  USER: "ubuntu",
  LOGNAME: "ubuntu",
  LANG: "C.UTF-8",
  GIT_TERMINAL_PROMPT: "0",
};

/** Network settings git may need to reach the host. The prover doesn't get them. */
const networkVariables = [
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO",
];

function networkEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(networkVariables.flatMap(name => {
    const value = source[name];
    return value ? [[name, value]] : [];
  }));
}

/**
 * Spawn like toolchain.ts: a clean environment, plus only what the caller
 * passes in `env`. `detached` keeps the kill-group semantics identical to the
 * compiler runner.
 */
export const systemRunner: Runner = (argv, cwd, timeoutMs, env = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...cleanEnv, ...env },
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
    }, timeoutMs);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); resolve({ code, log, timedOut }); });
  });

/** Strip embedded credentials before a repo URL is logged or receipted. */
export function sanitizeRepoUrl(repoUrl: string): string {
  try {
    const url = new URL(repoUrl);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return repoUrl;
  }
}

/**
 * Clones without a token, so only what anyone can see. A listing can come from
 * anybody, and what the bot finds in the repository is published.
 */
export function gitClone(
  repoUrl: string,
  dest: string,
  opts: { ref?: string; execute?: Runner; timeoutMs?: number } = {},
): Promise<CommandResult> {
  const execute = opts.execute ?? systemRunner;
  return execute(
    ["git", "clone", "--depth", "1", ...(opts.ref ? ["--branch", opts.ref] : []), "--", repoUrl, dest],
    ".",
    opts.timeoutMs ?? 120_000,
    networkEnv(),
  );
}

export async function gitHead(repoRoot: string, execute: Runner = systemRunner): Promise<string | undefined> {
  const result = await execute(["git", "-C", repoRoot, "rev-parse", "HEAD"], repoRoot, 15_000);
  const sha = result.log.trim();
  return result.code === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}

const skippedDirs = new Set([".git", "node_modules", "dist", "out", "vendor"]);

/** Every BUILD / BUILD.bazel file under `root` (repo-relative), contents included. */
export async function collectBuildFiles(
  root: string,
  opts: { maxEntries?: number; maxDepth?: number; maxBytes?: number } = {},
): Promise<Array<{ path: string; contents: string }>> {
  const maxEntries = opts.maxEntries ?? 50_000;
  const maxDepth = opts.maxDepth ?? 8;
  const maxBytes = opts.maxBytes ?? 1_000_000;
  const files: Array<{ path: string; contents: string }> = [];
  let seen = 0;
  async function walk(dir: string, rel: string, level: number): Promise<void> {
    if (level > maxDepth || seen >= maxEntries) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (!entries) return;
    // In a fixed order, so that a listing without a crate path always gets the same crate.
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (seen >= maxEntries) return;
      seen++;
      if (entry.isDirectory()) {
        if (skippedDirs.has(entry.name) || entry.name.startsWith("bazel-")) continue;
        await walk(join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name, level + 1);
      } else if (entry.isFile() && (entry.name === "BUILD.bazel" || entry.name === "BUILD")) {
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        const contents = (await readFile(join(dir, entry.name), "utf8")).slice(0, maxBytes);
        files.push({ path, contents });
      }
    }
  }
  await walk(root, "", 0);
  return files;
}

async function readMaybe(path: string): Promise<Buffer | null> {
  try { return await readFile(path); }
  catch { return null; }
}

const nothingBuilt = { entry: null, proofsChecked: false, elfProduced: false, verdictMatches: false, axioms: [], buildLogTail: "" };

/** Trouble that says nothing about the project, so there is no result to publish. */
export class CheckFailed extends Error {
  constructor(message: string, readonly worthRetrying: boolean) { super(message); }
}

interface Target { label: string; /** Where Bazel puts it. */ output: string; program: boolean }

/**
 * Proves targets of the pinned toolchain's workspace, and looks at what came
 * out: a nonempty theorem for each, and for a program an x86-64 executable that
 * is byte for byte the one its verdict checked.
 */
async function prove(targets: readonly Target[], execute: Runner, bazelWorkspace: string) {
  const result = await execute(
    ["/usr/local/bin/bazel", "build", ...targets.map(target => target.label)],
    bazelWorkspace, compileTimeoutMs, { RATTLE_IN_CONTAINER: "1" },
  );
  if (result.timedOut) throw new CheckFailed("Rattle proof build exceeded the 30-minute deadline", false);
  if (result.code === null || infrastructureExitCodes.has(result.code)) {
    throw new CheckFailed(`Toolchain infrastructure failure (exit ${result.code ?? "signal"}): ${result.log.slice(-1_000)}`, true);
  }
  const base = { ...nothingBuilt, entry: targets.map(target => target.label).join(" "), buildLogTail: result.log.slice(-8_000) };
  if (result.code !== 0) return { ...base, skippedReason: "proved-build-failed" as const };
  const found = await Promise.all(targets.map(async ({ output, program }) => {
    const [theorem, binary, verdict] = await Promise.all([
      readMaybe(`${output}.theorem`), program ? readMaybe(output) : null, program ? readMaybe(`${output}.verdict`) : null,
    ]);
    return {
      theorem: Boolean(theorem?.length),
      elf: Boolean(binary && isX86Executable(binary)),
      matches: Boolean(binary && verdict && binary.equals(verdict)),
    };
  }));
  // The build files are ours or Rattle's, so a missing theorem isn't the project's doing.
  if (!found.every(it => it.theorem)) throw new CheckFailed("The proved build passed, but left no theorem where the bot looks", false);
  return { ...base, proofsChecked: true, elfProduced: found.every(it => it.elf), verdictMatches: found.every(it => it.matches) };
}

interface Tools { execute?: Runner; bazelWorkspace?: string }

/**
 * Prove a crate of a cloned repository. The crate and the neighbours it needs
 * are copied into the toolchain's workspace under build files of our own (see
 * staged-crate.ts), so nothing the repository says about how to build is run,
 * and its result can't be written by its own rules.
 */
export async function attestCrate(
  { repoRoot, crateRel, execute = systemRunner, bazelWorkspace = workspace }: Tools & { repoRoot: string; crateRel: string },
): Promise<CrateAttestation> {
  let staged: StagedCrate | undefined;
  try {
    const plan = await planCrates(repoRoot, crateRel);
    staged = await stageCrates(plan, bazelWorkspace);
    const target = { label: staged.label, output: staged.output, program: plan.crates[0].kind === "program" };
    return {
      ...await prove([target], execute, bazelWorkspace), cratePath: plan.cratePath, crate: plan.crates[0].name, axioms: plan.axioms,
    };
  } catch (error) {
    if (!(error instanceof UnsupportedCrate)) throw error;
    return { ...nothingBuilt, cratePath: crateRel, skippedReason: error.reason, buildLogTail: error.message };
  } finally {
    if (staged) await rm(staged.dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Prove one of Rattle's own demos in the toolchain's copy of Rattle's
 * repository, at the pinned revision. Its build files are the ones we already
 * trust to prove everything else.
 */
export async function attestDemo(
  { cratePath, programs, execute = systemRunner, bazelWorkspace = workspace }: Tools & { cratePath?: string; programs: readonly string[] },
): Promise<CrateAttestation> {
  const targets = programs.map(label => ({
    label, program: true, output: join(bazelWorkspace, "bazel-bin", label.slice(2).replace(":", "/")),
  }));
  return { ...await prove(targets, execute, bazelWorkspace), cratePath, commit: upstreamRevision };
}

/** The name of a clone's folder. A crate without a build file is named after it, as rattlec would. */
function cloneName(url: string): string {
  const name = /([^/]+?)(?:\.git)?\/*$/.exec(url)?.[1]?.replace(/[^\w.-]/g, "_") ?? "";
  return /^\.{0,2}$/.test(name) ? "repo" : name;
}

/** Whether a repository has any .rt file, in folders that aren't somebody else's code. */
async function hasRattleSource(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isFile() ? entry.name.endsWith(".rt") : entry.isDirectory() && !skippedDirs.has(entry.name) && await hasRattleSource(join(dir, entry.name))) return true;
  }
  return false;
}

/**
 * Check a listing: clone it, find its crate and prove it, or prove one of
 * Rattle's own demos. Throws CheckFailed for trouble that isn't the project's.
 */
export async function checkListing(
  { address, cratePath = address.cratePath, onPhase = () => {}, ...tools }: Tools & {
    address: RepoAddress;
    cratePath?: string;
    onPhase?: (phase: "cloning" | "proving") => void;
  },
): Promise<CrateAttestation> {
  const programs = demoPrograms(address, cratePath);
  if (programs) {
    onPhase("proving");
    return attestDemo({ cratePath, programs, ...tools });
  }
  const root = await mkdtemp(join(tmpdir(), "proof-boundary-"));
  try {
    onPhase("cloning");
    const repoRoot = join(root, cloneName(address.cloneUrl));
    const clone = await gitClone(address.cloneUrl, repoRoot, { ref: address.ref, execute: tools.execute });
    if (clone.timedOut || clone.code !== 0) {
      const detail = `git clone ${clone.timedOut ? "timed out" : `exited ${clone.code}`}: ${clone.log.slice(-1_000)}`;
      // What git says of a branch or a repository that isn't there, or isn't public. Anything else may be the network.
      if (clone.timedOut || !/not found|could not read Username/i.test(clone.log)) throw new CheckFailed(detail, true);
      return { ...nothingBuilt, cratePath, skippedReason: "clone-failed", buildLogTail: detail };
    }
    const commit = await gitHead(repoRoot, tools.execute).catch(() => undefined);
    // An explicit path is taken as it is, with or without a build file.
    const crateRel = cratePath?.replace(/(^|\/)BUILD(\.bazel)?$/, "").replace(/^(\.\/)+|\/+$/g, "") || undefined;
    onPhase("proving");
    const evidence = await attestCrate({
      repoRoot, crateRel: crateRel ?? (cratePath ? "." : detectCrateDir(await collectBuildFiles(repoRoot))), ...tools,
    });
    const isEmpty = evidence.skippedReason === "no-crate-found" && !await hasRattleSource(repoRoot);
    return { ...evidence, commit, ...(isEmpty ? { skippedReason: "no-rattle-source" as const } : {}) };
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

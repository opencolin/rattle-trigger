import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { compileTimeoutMs, isX86Executable, workspace } from "../toolchain.js";
import { parseBuildBazel } from "./cloud-verify-report.js";

/**
 * Impure helpers for the proof-boundary bot: git clone, repo scanning, and
 * the actual `rattlec build --proved` invocation against a cloned crate.
 * Mirrors the spawn contract of src/toolchain.ts (same exit-code policy) but
 * is exported independently so the task file stays thin and the runner is
 * injectable in tests.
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

/**
 * Scoped `http.<origin>.extraHeader` git config env for authenticated clones
 * of private GitHub repos. Using env-based git config keeps the token out of
 * argv, clone URLs, and captured logs. Only applied to https://github.com*.
 */
export function githubAuthEnv(repoUrl: string, token?: string): Record<string, string> {
  if (!token) return {};
  let url: URL;
  try { url = new URL(repoUrl); }
  catch { return {}; }
  if (url.protocol !== "https:" || (url.hostname !== "github.com" && !url.hostname.endsWith(".github.com"))) {
    return {};
  }
  const cred = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${url.origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: basic ${cred}`,
  };
}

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

export function gitClone(
  repoUrl: string,
  dest: string,
  opts: { token?: string; ref?: string; execute?: Runner; timeoutMs?: number } = {},
): Promise<CommandResult> {
  const execute = opts.execute ?? systemRunner;
  return execute(
    ["git", "clone", "--depth", "1", ...(opts.ref ? ["--branch", opts.ref] : []), "--", repoUrl, dest],
    ".",
    opts.timeoutMs ?? 120_000,
    { ...networkEnv(), ...githubAuthEnv(repoUrl, opts.token) },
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

/** True when the crate has a proofs/ directory or any *.antt file. */
export async function hasProofMaterial(absCrate: string): Promise<boolean> {
  let found = false;
  async function walk(dir: string, level: number): Promise<void> {
    if (found || level > 6) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (!entries) return;
    for (const entry of entries) {
      if (found) return;
      if (entry.isDirectory()) {
        if (entry.name === "proofs") { found = true; return; }
        if (!skippedDirs.has(entry.name) && !entry.name.startsWith("bazel-")) {
          await walk(join(dir, entry.name), level + 1);
        }
      } else if (entry.isFile() && entry.name.endsWith(".antt")) {
        found = true;
        return;
      }
    }
  }
  await walk(absCrate, 0);
  return found;
}

/** Entry-point convention: src/main.rt, else first src/*.rt, else first *.rt. */
export async function findRattleEntry(absCrate: string): Promise<string | null> {
  const list = async (dir: string) => {
    try { return (await readdir(dir)).filter(n => n.endsWith(".rt")).sort(); }
    catch { return []; }
  };
  if ((await list(join(absCrate, "src"))).includes("main.rt")) return "src/main.rt";
  const inSrc = (await list(join(absCrate, "src")))[0];
  if (inSrc) return `src/${inSrc}`;
  const top = (await list(absCrate))[0];
  return top ?? null;
}

async function readMaybe(path: string): Promise<Buffer | null> {
  try { return await readFile(path); }
  catch { return null; }
}

/**
 * The name rattlec gives a program and its proof files: the crate's folder, or
 * the file itself when it isn't main.rt, made safe the way rattlec does it.
 */
export function programName(absCrate: string, entry: string): string {
  const stem = basename(entry, ".rt");
  return (stem === "main" ? basename(absCrate) : stem).replace(/[^A-Za-z0-9_]/g, "_").replace(/^(?=\d)/, "_");
}

export interface CrateAttestation {
  cratePath: string;
  entry: string | null;
  proofsPresent: boolean;
  buildSucceeded: boolean;
  theoremPresent: boolean;
  elfProduced: boolean;
  verdictMatches: boolean;
  /** Why the proof build never ran (no sources / no proof material / build failed). */
  skippedReason?: string;
  buildLogTail: string;
}

/**
 * Run the real prover inside a cloned crate. Same contract as
 * `createCompiler` in src/toolchain.ts: `rattlec build --proved` in the crate
 * dir, then compare the emitted ELF against the kernel-checked verdict and
 * theorem under `bazel-bin/hostbuild/<program name>/` — looked up in the
 * rattle toolchain workspace first (the convention `createCompiler` relies
 * on), then crate-local and repo-root layouts.
 *
 * Throws on timeout or infrastructure exit codes — the caller turns that
 * into a "failed" (flagged) attestation rather than a boundary verdict.
 */
export async function attestCrate(opts: {
  repoRoot: string;
  crateRel: string;
  execute?: Runner;
  bazelWorkspace?: string;
}): Promise<CrateAttestation> {
  const execute = opts.execute ?? systemRunner;
  const bazelWorkspace = opts.bazelWorkspace ?? workspace;
  const abs = opts.crateRel === "." ? opts.repoRoot : join(opts.repoRoot, opts.crateRel);
  let name = programName(abs, "main.rt");
  const base = {
    cratePath: opts.crateRel,
    proofsPresent: await hasProofMaterial(abs),
    buildSucceeded: false,
    theoremPresent: false,
    elfProduced: false,
    verdictMatches: false,
    buildLogTail: "",
  };
  try {
    const compileEnv = {
      RATTLE_IN_CONTAINER: "1",
      HOME: "/home/ubuntu",
      USER: "ubuntu",
      LOGNAME: "ubuntu",
      LANG: "C.UTF-8",
    };

    // Prefer the crate's own Bazel workspace when it declares a rattle_* rule —
    // multi-package repos (deps like //till) only resolve through bazel, and a
    // rattle_* rule is itself proof intent: the gate on local proof material
    // would misjudge crates whose proofs live in sibling packages.
    const buildFile = (await readMaybe(join(abs, "BUILD.bazel"))) ?? (await readMaybe(join(abs, "BUILD")));
    const info = buildFile ? parseBuildBazel(buildFile.toString("utf8")) : null;
    // The workspace root is the nearest ancestor of the crate holding a
    // Bazel module — nested monorepos (e.g. a rattle/ subdir that is its own
    // module) mean it isn't always the clone root.
    let wsRoot: string | null = null;
    for (let dir = abs; ; dir = dirname(dir)) {
      if ((await readMaybe(join(dir, "MODULE.bazel"))) !== null
        || (await readMaybe(join(dir, "WORKSPACE"))) !== null
        || (await readMaybe(join(dir, "WORKSPACE.bazel"))) !== null) { wsRoot = dir; break; }
      if (dir === opts.repoRoot || !dir.startsWith(opts.repoRoot)) break;
    }
    let bazelLogTail = "";
    let bazelAttempted = false;
    if (wsRoot && info?.rule && info.name) {
      const entry = await findRattleEntry(abs);
      const pkgRel = relative(wsRoot, abs).split(sep).join("/");
      const label = pkgRel ? `//${pkgRel}:${info.name}` : `//:${info.name}`;
      const moduleArg = (await readMaybe(join(wsRoot, "MODULE.bazel"))) !== null
        ? [`--override_module=rattle=${bazelWorkspace}`] : [];
      const bazel = await execute(
        ["/usr/local/bin/bazel", "build", ...moduleArg, label], wsRoot, compileTimeoutMs, compileEnv,
      );
      if (bazel.timedOut) throw new Error("Rattle proof build exceeded the 30-minute deadline");
      if (bazel.code === null || infrastructureExitCodes.has(bazel.code)) {
        throw new Error(`Toolchain infrastructure failure (exit ${bazel.code ?? "signal"})`);
      }
      bazelLogTail = bazel.log.slice(-8_000);
      if (bazel.code === 0) {
        const infoOut = await execute(["/usr/local/bin/bazel", "info", "bazel-bin"], wsRoot, 60_000, compileEnv);
        const binRoot = infoOut.code === 0 && infoOut.log.trim() ? infoOut.log.trim() : join(wsRoot, "bazel-bin");
        const pkgDir = pkgRel ? join(binRoot, pkgRel) : binRoot;
        const elfs: Buffer[] = [];
        const verdicts: Buffer[] = [];
        let theorem = false;
        async function scan(dir: string, level: number): Promise<void> {
          if (level > 4) return;
          for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
            const p = join(dir, ent.name);
            if (ent.isDirectory()) { await scan(p, level + 1); continue; }
            if (!ent.isFile()) continue;
            const buf = await readMaybe(p);
            if (!buf) continue;
            if (p.endsWith(".theorem")) { if (buf.length) theorem = true; }
            else if (p.endsWith(".verdict")) verdicts.push(buf);
            else if (isX86Executable(buf)) elfs.push(buf);
          }
        }
        await scan(pkgDir, 0);
        const binary = elfs.find(elf => verdicts.some(verdict => verdict.equals(elf)));
        return {
          ...base, entry,
          proofsPresent: true,
          buildSucceeded: true,
          theoremPresent: theorem,
          elfProduced: Boolean(binary),
          verdictMatches: Boolean(binary),
          buildLogTail: bazelLogTail,
        };
      }
      bazelAttempted = true;
      // Fall through: a self-contained crate (no //package deps) can still
      // attest via rattlec even when its Bazel workspace won't build.
    }

    const entry = await findRattleEntry(abs);
    if (!entry) {
      return { ...base, entry, proofsPresent: base.proofsPresent || bazelAttempted,
        skippedReason: bazelAttempted ? "proved-build-failed" : "no-rattle-source", buildLogTail: bazelLogTail };
    }
    if (!base.proofsPresent) return { ...base, entry, skippedReason: "no-proof-material" };
    name = programName(abs, entry);

    const out = join(abs, "out");
    await mkdir(out, { recursive: true });
    const result = await execute(
      ["/usr/local/bin/rattlec", "build", "--proved", "-o", out, join(abs, entry)],
      abs,
      compileTimeoutMs,
      compileEnv,
    );
    if (result.timedOut) throw new Error("Rattle proof build exceeded the 30-minute deadline");
    if (result.code === null || infrastructureExitCodes.has(result.code)) {
      throw new Error(`Toolchain infrastructure failure (exit ${result.code ?? "signal"})`);
    }
    const buildLogTail = (bazelLogTail ? `${bazelLogTail}\n--- rattlec fallback ---\n` : "") + result.log.slice(-8_000);
    if (result.code !== 0) {
      return { ...base, entry, skippedReason: "proved-build-failed", buildLogTail };
    }

    const artifactRoots = [
      join(bazelWorkspace, "bazel-bin", "hostbuild", name),
      join(abs, "bazel-bin", "hostbuild", name),
      join(opts.repoRoot, "bazel-bin", "hostbuild", name),
    ];
    let theorem: Buffer | null = null;
    let verdict: Buffer | null = null;
    for (const root of artifactRoots) {
      theorem ??= await readMaybe(join(root, `${name}.theorem`));
      verdict ??= await readMaybe(join(root, `${name}.verdict`));
    }
    const binary = await readMaybe(join(out, name));
    return {
      ...base,
      entry,
      buildSucceeded: true,
      theoremPresent: Boolean(theorem && theorem.length > 0),
      elfProduced: Boolean(binary && isX86Executable(binary)),
      verdictMatches: Boolean(binary && verdict && binary.equals(verdict)),
      buildLogTail,
    };
  } finally {
    // Same cleanup as createCompiler: drop the source-side hostbuild dir the
    // workspace materializes for this crate name.
    await rm(join(bazelWorkspace, "hostbuild", name), { recursive: true, force: true }).catch(() => {});
  }
}

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesFor, sha256, type Candidate, type Proof } from "./model.js";

export const image =
  "ghcr.io/burkestar/rattle@sha256:f711761b1db7fc99da22d2ed45ff060823f203950183125ad4456899525b827c";
export const upstreamRevision = "3237c1496bb7566637d2bacf51c67d8c984d4e56";
export const workspace = "/home/ubuntu/rattle/rattle";
export const compileTimeoutMs = 30 * 60 * 1000;

interface CommandResult {
  code: number | null;
  log: string;
  timedOut: boolean;
}

type Runner = (argv: string[], cwd: string, timeout: number) => Promise<CommandResult>;

const run: Runner = (argv, cwd, timeout) => new Promise((resolve, reject) => {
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
  child.once("close", code => { clearTimeout(timer); resolve({ code, log, timedOut }); });
});

export type LocalCompilation =
  | { status: "proved"; proof: Proof; binary: Buffer; log: string }
  | { status: "failed"; diagnostic: string };

export function isX86Executable(bytes: Buffer) {
  return bytes.length >= 64 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
    bytes[4] === 2 && bytes[5] === 1 && [2, 3].includes(bytes.readUInt16LE(16)) &&
    bytes.readUInt16LE(18) === 62 && bytes.readUInt16LE(56) > 0;
}

export function createCompiler({
  execute = run,
  bazelWorkspace = workspace,
}: { execute?: Runner; bazelWorkspace?: string } = {}) {
  return async function compile(candidate: Candidate): Promise<LocalCompilation> {
    const files = filesFor(candidate);
    const root = await mkdtemp(join(tmpdir(), "rattleproof_"));
    const name = root.slice(root.lastIndexOf("/") + 1);
    const out = join(root, "out");
    const start = Date.now();
    try {
      await Promise.all(["src", "specs", "proofs", "out"].map(path => mkdir(join(root, path))));
      await Promise.all([
        writeFile(join(root, "src/main.rt"), files.source),
        writeFile(join(root, "specs/Lib.antt"), files.spec),
        writeFile(join(root, "proofs/Lib.antt"), files.proof),
      ]);
      const result = await execute(
        ["/usr/local/bin/rattlec", "build", "--proved", "-o", out, join(root, "src/main.rt")],
        root, compileTimeoutMs,
      );
      if (result.timedOut) throw new Error("Rattle exceeded the 30-minute proof deadline");
      if (result.code === null || [8, 33, 34, 36, 37, 137, 143].includes(result.code)) {
        throw new Error(`Compiler infrastructure failure (exit ${result.code ?? "signal"})`);
      }
      if (result.code !== 0) {
        return { status: "failed", diagnostic: result.log.slice(-8_000) || `rattlec exited ${result.code}` };
      }

      const bazelOut = join(bazelWorkspace, "bazel-bin", "hostbuild", name);
      const [binary, theorem, verdict] = await Promise.all([
        readFile(join(out, name)),
        readFile(join(bazelOut, `${name}.theorem`)),
        readFile(join(bazelOut, `${name}.verdict`)),
      ]);
      if (!isX86Executable(binary) || !binary.equals(verdict) || !theorem.length) {
        throw new Error("The executable did not match the checked x86-64 verdict and nonempty theorem");
      }
      return {
        status: "proved",
        binary,
        log: result.log,
        proof: {
          binarySha256: sha256(binary),
          sourceSha256: sha256(files.source),
          specSha256: sha256(files.spec),
          proofSha256: sha256(files.proof),
          theoremSha256: sha256(theorem),
          verdictSha256: sha256(verdict),
          elapsedMs: Date.now() - start,
        },
      };
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(join(bazelWorkspace, "hostbuild", name), { recursive: true, force: true });
    }
  };
}

export async function requireLinuxToolchain() {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Proofs require x86-64 Linux. Use the Trigger worker image or the documented Docker smoke.");
  }
  if (!/\bavx2\b/.test(await readFile("/proc/cpuinfo", "utf8"))) {
    throw new Error("Rattle requires AVX2 on this runner.");
  }
}

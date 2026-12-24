import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { sha256, type Proof } from "../model.js";
import { compileTimeoutMs, isX86Executable, workspace } from "../toolchain.js";
import { countUnexpectedAxioms } from "./rattlebench-matrix.js";

/**
 * RattleBench candidate schema + compiler.
 *
 * Unlike the two-fragment demo candidate in model.ts, a bench candidate is
 * the full generated implementation (`src/main.rt`) plus the full generated
 * proof (`proofs/Lib.antt`). `specs/Lib.antt` is the fixed challenge spec
 * injected at compile time — the model never edits it.
 *
 * The compile path mirrors src/toolchain.ts exactly: write
 * src/specs/proofs/out under a fresh temp dir, run
 * `rattlec build --proved`, then require the emitted binary to be an
 * x86-64 executable byte-identical to the Bazel verdict with a nonempty
 * theorem. No generated binary is ever executed.
 */
export const benchCandidateSchema = z.strictObject({
  source: z.string().min(1).max(64_000),
  proof: z.string().min(1).max(64_000),
});

export type BenchCandidate = z.infer<typeof benchCandidateSchema>;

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

export type BenchCompilation =
  | { status: "proved"; proof: Proof; binary: Buffer; log: string; axiomCount: number }
  | { status: "failed"; diagnostic: string };

export function createBenchCompiler({
  execute = run,
  bazelWorkspace = workspace,
}: { execute?: Runner; bazelWorkspace?: string } = {}) {
  return async function compile(candidate: BenchCandidate, spec: string): Promise<BenchCompilation> {
    const { source, proof } = benchCandidateSchema.parse(candidate);
    const root = await mkdtemp(join(tmpdir(), "rattlebench_"));
    const name = root.slice(root.lastIndexOf("/") + 1);
    const out = join(root, "out");
    const start = Date.now();
    try {
      await Promise.all(["src", "specs", "proofs", "out"].map(path => mkdir(join(root, path))));
      await Promise.all([
        writeFile(join(root, "src/main.rt"), source),
        writeFile(join(root, "specs/Lib.antt"), spec),
        writeFile(join(root, "proofs/Lib.antt"), proof),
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
        axiomCount: countUnexpectedAxioms(proof, result.log),
        proof: {
          binarySha256: sha256(binary),
          sourceSha256: sha256(source),
          specSha256: sha256(spec),
          proofSha256: sha256(proof),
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

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { filesFor, fixture } from "../src/model.js";
import { createCompiler, requireLinuxToolchain } from "../src/toolchain.js";

if (process.argv.slice(2).some(arg => arg !== "--emit")) {
  throw new Error("Usage: bun run demo:compile [--emit]");
}
const output = "artifacts/fixture";
const files = filesFor(fixture);
await Promise.all(["src", "specs", "proofs"].map(dir => mkdir(join(output, dir), { recursive: true })));
await Promise.all([
  writeFile(join(output, "src/main.rt"), files.source),
  writeFile(join(output, "specs/Lib.antt"), files.spec),
  writeFile(join(output, "proofs/Lib.antt"), files.proof),
]);
if (process.argv.includes("--emit")) {
  console.log(`Fixture written to ${output}`);
} else {
  await requireLinuxToolchain();
  const result = await createCompiler()(fixture);
  if (result.status === "failed") {
    console.error(result.diagnostic);
    process.exitCode = 1;
  } else {
    await Promise.all([
      writeFile(join(output, "program"), result.binary, { mode: 0o755 }),
      writeFile(join(output, "proof-evidence.json"), `${JSON.stringify(result.proof, null, 2)}\n`),
      writeFile(join(output, "compiler.log"), result.log),
    ]);
    console.log(`Proof and local executable written to ${output} (not published)`);
  }
}

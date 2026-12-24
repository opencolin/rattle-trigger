import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { sha256 } from "../model.js";
import { EMBEDDED_CHALLENGES } from "./rattlebench-embedded.js";

/**
 * RattleBench challenge manifest loading.
 *
 * A challenge is a self-contained directory under the benchmarks root
 * (env RATTLEBENCH_DIR, default "benchmarks"):
 *
 *   benchmarks/<challenge_id>/
 *     spec.antt      fixed specs/Lib.antt content (agent must not edit)
 *     signature.rt   contract signature with requires/ensures, NO body
 *     README.md      human obligation description (fed to the model verbatim)
 *
 * challenge_id is path-safe lowercase so a manifest entry can never escape
 * the benchmarks root.
 */
export const challengeIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const modelIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/);

export function benchDir() {
  return process.env.RATTLEBENCH_DIR || "benchmarks";
}

export interface SignatureContract {
  name: string;
  requires: string[];
  ensures: string;
}

export interface Challenge {
  id: string;
  spec: string;
  signature: string;
  readme: string;
  contract: SignatureContract;
  specSha256: string;
  signatureSha256: string;
}

/** Extract the fn name, requires clauses and ensures clause from a spec-only signature. */
export function parseSignature(signature: string): SignatureContract {
  const fn = signature.match(/fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
  if (!fn) throw new Error("signature.rt has no fn declaration");
  const requires = [...signature.matchAll(/requires\s*\{\s*([^{}]*)\s*\}/g)]
    .map(match => match[1]!.trim());
  const ensures = signature.match(/ensures\s*\{\s*([^{}]*)\s*\}/);
  if (!ensures) throw new Error("signature.rt has no ensures clause");
  const stripped = signature
    .replace(/requires\s*\{[^{}]*\}/g, "")
    .replace(/ensures\s*\{[^{}]*\}/g, "");
  if (stripped.includes("{") || stripped.includes("}")) {
    throw new Error("signature.rt must be a contract only (no implementation body)");
  }
  return { name: fn[1]!, requires, ensures: ensures[1]!.trim() };
}

export async function loadChallenge(root: string, rawId: string): Promise<Challenge> {
  const id = challengeIdSchema.parse(rawId);
  const dir = join(root, id);
  let files: [string, string, string];
  try {
    files = await Promise.all([
      readFile(join(dir, "spec.antt"), "utf8"),
      readFile(join(dir, "signature.rt"), "utf8"),
      readFile(join(dir, "README.md"), "utf8"),
    ]);
  } catch (err) {
    // The deploy bundle only ships imported JS, so loose benchmarks/ files are
    // absent on the worker — fall back to the generated embedded copy.
    const embedded = EMBEDDED_CHALLENGES[id];
    if (!embedded) throw err;
    files = [embedded.spec, embedded.signature, embedded.readme];
  }
  const [spec, signature, readme] = files;
  if (!spec.trim()) throw new Error(`${id}: spec.antt is empty`);
  if (!readme.trim()) throw new Error(`${id}: README.md is empty`);
  return {
    id,
    spec,
    signature,
    readme,
    contract: parseSignature(signature),
    specSha256: sha256(spec),
    signatureSha256: sha256(signature),
  };
}

export async function listChallenges(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter(entry => entry.isDirectory() && challengeIdSchema.safeParse(entry.name).success)
      .map(entry => entry.name)
      .sort();
  } catch {
    return Object.keys(EMBEDDED_CHALLENGES).sort();
  }
}

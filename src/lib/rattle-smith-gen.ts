/**
 * Deterministic seed -> Rattle program generator for the conformance-nightly
 * differential fuzzer.
 *
 * It mimics rattle-smith's approach: a small seedable PRNG drives random-but-
 * reproducible synthesis of syntactically-plausible tiny `.rt` programs —
 * `#[total]` arithmetic functions over `u8` with optional `requires`/`ensures`
 * contract clauses, occasional fixed-size array construction and indexing, and
 * a `main` that exercises the generated functions. The output need only be
 * *plausible*: programs may be rejected by the parser, the type checker, or
 * the prover, and each of those outcomes is itself a differential signal
 * between `anthropics/rattle` and `punnerud/rattle`.
 *
 * Every byte of generated source is a pure function of `seed`; the same seed
 * always produces the same program on every worker.
 */

/**
 * mulberry32: a tiny deterministic PRNG widely used for reproducible fuzzing.
 * Returns values in [0, 1).
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;

function pickInt(rng: Rng, n: number) {
  return Math.min(n - 1, Math.floor(rng() * n));
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[pickInt(rng, items.length)]!;
}

const BINOPS = ["+", "-", "*", "/", "%", "&", "|", "^"] as const;

/** Random arithmetic expression over the given u8 parameters, bounded depth. */
function genExpr(rng: Rng, params: readonly string[], depth: number): string {
  if (depth <= 0 || rng() < 0.3) {
    if (params.length > 0 && rng() < 0.7) return pick(rng, params);
    return String(pickInt(rng, 64));
  }
  const op = pick(rng, BINOPS);
  const left = genExpr(rng, params, depth - 1);
  let right = genExpr(rng, params, depth - 1);
  // Keep divisors away from a literal zero so the interesting signal is
  // evaluation/overflow, not trivial divide-by-zero rejects.
  if (op === "/" || op === "%") right = `(${right} % 7 + 1)`;
  return `(${left} ${op} ${right})`;
}

const PARAM_NAMES = ["a", "b", "c"] as const;

interface GeneratedFn {
  /** Source text of the function. */
  text: string;
  name: string;
  arity: number;
  /** Whether the function declared a `requires` ordering contract. */
  constrained: boolean;
}

function genFn(rng: Rng, index: number): GeneratedFn {
  const name = `fuzz${index}`;
  const arity = 1 + pickInt(rng, PARAM_NAMES.length);
  const params = PARAM_NAMES.slice(0, arity) as readonly string[];

  // Optional contract clauses. `requires` constrains inputs; `ensures` may or
  // may not be provable — a rejected proof is a valid fuzz outcome.
  const constrained = arity >= 2 && rng() < 0.5;
  const requires = constrained ? `    requires { ${params[0]} ≤ ${params[1]} }\n` : "";
  const ensures = rng() < 0.5 ? `    ensures { result ≤ ${pick(rng, params)} + ${pickInt(rng, 64)} }\n` : "";

  let preamble = "";
  let body: string;
  if (rng() < 0.4) {
    // Fixed-size array fragment: build a small table and index into it.
    const n = 2 + pickInt(rng, 4); // 2..5 elements
    const elems = Array.from({ length: n }, () => String(pickInt(rng, 16))).join(", ");
    const index = rng() < 0.7 ? `${pick(rng, params)} % ${n}` : String(pickInt(rng, n));
    preamble = `    let table: [u8; ${n}] = [${elems}];\n`;
    body = `(table[${index}] ${pick(rng, BINOPS.filter(op => op !== "/" && op !== "%"))} ${genExpr(rng, params, 1)})`;
  } else {
    body = genExpr(rng, params, 1 + pickInt(rng, 3));
  }

  const signature = `#[total]\nfn ${name}(${params.map(p => `${p}: u8`).join(", ")}) -> u8\n`;
  return { text: `${signature}${requires}${ensures}{\n${preamble}    ${body}\n}\n`, name, arity, constrained };
}

/**
 * Emit the argument list for a call into a generated function. When the callee
 * declares an ordering contract, emit ascending constants so the call site
 * satisfies the precondition.
 */
function genCall(rng: Rng, target: GeneratedFn): string {
  const values = Array.from({ length: target.arity }, () => pickInt(rng, 32));
  if (target.constrained) values.sort((x, y) => x - y);
  return `${target.name}(${values.join(", ")})`;
}

/**
 * Generate the deterministic Rattle program for `seed`. The same seed always
 * produces byte-identical source; consecutive seeds produce related-but-
 * distinct programs, so a nightly run over a contiguous seed range yields a
 * stable, re-checkable corpus.
 */
export function generateProgram(seed: number): string {
  const rng = mulberry32(seed);
  const fnCount = 1 + pickInt(rng, 3); // 1..3 helper functions
  const fns = Array.from({ length: fnCount }, (_, i) => genFn(rng, i));

  // main folds calls to the generated functions into one u8 expression.
  let mainBody = genCall(rng, fns[0]!);
  for (const fn of fns.slice(1)) {
    const op = pick(rng, BINOPS.filter(o => o !== "/" && o !== "%"));
    mainBody = `(${mainBody} ${op} ${genCall(rng, fn)})`;
  }
  if (rng() < 0.4) {
    const op = pick(rng, BINOPS);
    const right = op === "/" || op === "%" ? `((${pickInt(rng, 16)}) % 7 + 1)` : String(pickInt(rng, 32));
    mainBody = `(${mainBody} ${op} ${right})`;
  }

  return `// rattle-smith style generated program, seed ${seed}\n${fns.map(fn => fn.text).join("\n")}fn main() -> u8 {\n    ${mainBody}\n}\n`;
}

/**
 * Reads the Rattle crates out of a BUILD file without running it.
 *
 * BUILD files are Starlark code, so evaluating somebody else's means trusting
 * them. This reads plain values only: strings, integers, booleans, lists, dicts,
 * glob() of literal patterns, `+`, and names given such a value earlier in the
 * same file. Anything else is reported as unreadable, never guessed.
 */

export interface Glob { glob: string[]; exclude: string[] }
export interface Dict { dict: Array<[string, Value]> }
export type Value = string | number | boolean | null | Value[] | Glob | Dict;

export interface CrateRule {
  kind: "program" | "library";
  name: string;
  attributes: Map<string, Value>;
  /** Arguments that aren't plain values, such as select(). */
  unreadable: string[];
}

const crateKinds = new Map<string, CrateRule["kind"]>([["rattle_binary", "program"], ["rattle_library", "library"]]);

interface Token { type: "string" | "int" | "name" | "op" | "end"; text: string }

class Unreadable extends Error {}

const tokenPattern = new RegExp([
  /(?<skip>[ \t\r\f]+|\\\r?\n|#[^\n]*)/,
  /(?<newline>\n)/,
  /(?<string>[rR]?(?:"""(?:[^\\]|\\[^])*?"""|'''(?:[^\\]|\\[^])*?'''|"(?:[^"\\\n]|\\[^])*"|'(?:[^'\\\n]|\\[^])*'))/,
  /(?<int>0[xX][\da-fA-F]+|0[oO][0-7]+|\d+)/,
  /(?<name>[A-Za-z_]\w*)/,
  /(?<op>[-+*/%=<>!&|^~.,:;()[\]{}])/,
].map(part => part.source).join("|"), "y");

/** Newlines end a statement only outside brackets, as in Starlark. */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let depth = 0;
  let at = 0;
  while (at < source.length) {
    tokenPattern.lastIndex = at;
    const groups = tokenPattern.exec(source)?.groups;
    if (!groups) throw new Unreadable(`unexpected character at ${at}`);
    at = tokenPattern.lastIndex;
    if (groups.newline !== undefined) {
      if (!depth) tokens.push({ type: "end", text: "\n" });
    } else if (groups.op !== undefined) {
      if ("([{".includes(groups.op)) depth++;
      if (")]}".includes(groups.op) && --depth < 0) throw new Unreadable("unbalanced brackets");
      tokens.push(groups.op === ";" && !depth ? { type: "end", text: ";" } : { type: "op", text: groups.op });
    } else {
      for (const type of ["string", "int", "name"] as const) {
        if (groups[type] !== undefined) tokens.push({ type, text: groups[type] });
      }
    }
  }
  if (depth) throw new Unreadable("unbalanced brackets");
  return tokens;
}

/** The escapes that Bazel reads, besides octal. */
const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"', "\n": "" };

function readString(text: string): string {
  const raw = /^[rR]/.test(text);
  const body = raw ? text.slice(1) : text;
  const quotes = /^("""|''')/.test(body) ? 3 : 1;
  const inner = body.slice(quotes, -quotes);
  if (raw) return inner;
  return inner.replace(/\\(?:([0-7]{1,3})|([^]))/g, (_all, octal, single) => {
    if (octal !== undefined) return String.fromCharCode(Number.parseInt(octal, 8));
    const plain = escapes[single];
    if (plain === undefined) throw new Unreadable(`unknown escape \\${single}`);
    return plain;
  });
}

const isStrings = (value: Value | undefined): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === "string");

/** Evaluates one expression that must use up all of `tokens`. */
function evaluate(tokens: readonly Token[], names: ReadonlyMap<string, Value>): Value {
  let at = 0;
  const next = (text?: string): Token => {
    const token = tokens[at++];
    if (!token || (text !== undefined && (token.type !== "op" || token.text !== text))) throw new Unreadable("not a plain value");
    return token;
  };
  const peek = (text: string) => tokens[at]?.type === "op" && tokens[at]!.text === text;
  const items = (close: string, read: () => void) => {
    while (!peek(close)) {
      read();
      if (!peek(close)) next(",");
    }
    next(close);
  };

  function term(): Value {
    const token = next();
    if (token.type === "string") return readString(token.text);
    if (token.type === "int") return Number(token.text);
    if (token.type === "op") {
      if (token.text === "-" && tokens[at]?.type === "int") return -Number(next().text);
      if (token.text === "[") {
        const list: Value[] = [];
        items("]", () => list.push(sum()));
        return list;
      }
      if (token.text === "{") {
        const dict: Array<[string, Value]> = [];
        items("}", () => {
          const key = sum();
          if (typeof key !== "string") throw new Unreadable("not a plain value");
          next(":");
          dict.push([key, sum()]);
        });
        return { dict };
      }
      if (token.text === "(") {
        const value = sum();
        next(")");
        return value;
      }
      throw new Unreadable("not a plain value");
    }
    if (token.text === "True") return true;
    if (token.text === "False") return false;
    if (token.text === "None") return null;
    if (token.text === "glob" && peek("(")) return glob();
    const known = names.get(token.text);
    if (known === undefined) throw new Unreadable(`${token.text} isn't a plain value`);
    return known;
  }

  function glob(): Glob {
    next("(");
    const given = new Map<string, Value>();
    let position = 0;
    items(")", () => {
      const isNamed = tokens[at]?.type === "name" && tokens[at + 1]?.text === "=";
      const label = isNamed ? next().text : ["include", "exclude"][position++] ?? "another argument";
      if (isNamed) next("=");
      if (!["include", "exclude", "allow_empty"].includes(label)) throw new Unreadable(`glob() with ${label}`);
      given.set(label, sum());
    });
    const [include, exclude] = [given.get("include"), given.get("exclude") ?? []];
    if (!isStrings(include) || !isStrings(exclude)) throw new Unreadable("glob() of something else");
    return { glob: include, exclude };
  }

  function sum(): Value {
    let left = term();
    while (peek("+")) {
      next();
      const right = term();
      if (typeof left === "string" && typeof right === "string") left += right;
      else if (Array.isArray(left) && Array.isArray(right)) left = [...left, ...right];
      else throw new Unreadable("+ of something else");
    }
    return left;
  }

  const value = sum();
  if (at !== tokens.length) throw new Unreadable("not a plain value");
  return value;
}

function splitArguments(tokens: readonly Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (token.type === "op" && "([{".includes(token.text)) depth++;
    if (token.type === "op" && ")]}".includes(token.text)) depth--;
    if (!depth && token.type === "op" && token.text === ",") parts.push([]);
    else parts.at(-1)!.push(token);
  }
  return parts.filter(part => part.length);
}

const isKeyword = (argument: readonly Token[]) => argument[0]?.type === "name" && argument[1]?.text === "=";

/**
 * Every rattle_binary and rattle_library in a BUILD file, in order. A crate
 * without a plain name can't be referred to, so it is left out. Returns
 * undefined when the file can't be read at all.
 */
export function readCrates(source: string): CrateRule[] | undefined {
  const statements: Token[][] = [[]];
  try {
    for (const token of tokenize(source)) {
      if (token.type === "end") statements.push([]);
      else statements.at(-1)!.push(token);
    }
  } catch (error) {
    if (error instanceof Unreadable) return undefined;
    throw error;
  }

  const names = new Map<string, Value>();
  const loaded = new Map<string, string>();
  const crates: CrateRule[] = [];
  const attempt = (tokens: readonly Token[]): Value | undefined => {
    try { return evaluate(tokens, names); }
    catch (error) {
      if (error instanceof Unreadable) return undefined;
      throw error;
    }
  };

  for (const statement of statements) {
    // A method may change its value, wherever it is called: `F.append(...)`, or `[F.append(it) for it in ...]`.
    statement.forEach((token, i) => { if (token.type === "name" && statement[i + 1]?.text === ".") names.delete(token.text); });
    const [first, second] = statement;
    if (first?.type !== "name" || second?.type !== "op") continue;
    if (second.text !== "(") {
      // Anything but a plain assignment, such as +=, leaves the name with a value we don't know.
      const value = second.text === "=" ? attempt(statement.slice(2)) : undefined;
      if (value === undefined) names.delete(first.text);
      else names.set(first.text, value);
      continue;
    }
    if (statement.at(-1)?.text !== ")") continue;
    const args = splitArguments(statement.slice(2, -1));
    if (first.text === "load") {
      for (const argument of args.slice(1).filter(isKeyword)) {
        const symbol = attempt(argument.slice(2));
        if (typeof symbol === "string") loaded.set(argument[0]!.text, symbol);
      }
      continue;
    }
    const kind = crateKinds.get(loaded.get(first.text) ?? first.text);
    if (!kind) continue;
    const attributes = new Map<string, Value>();
    const unreadable: string[] = [];
    for (const argument of args) {
      if (!isKeyword(argument)) { unreadable.push("an argument without a name"); continue; }
      const value = attempt(argument.slice(2));
      if (value === undefined) unreadable.push(argument[0]!.text);
      else attributes.set(argument[0]!.text, value);
    }
    const name = attributes.get("name");
    if (typeof name === "string") crates.push({ kind, name, attributes, unreadable });
  }
  return crates;
}

/** Bazel reads fewer escapes than JSON has, so any control character is written in octal. */
const quote = (text: string) =>
  `"${text.replace(/["\\]/g, "\\$&").replace(/[\x00-\x1f\x7f]/g, it => `\\${it.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;

/** Writes a value as Starlark. */
export function toStarlark(value: Value): string {
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return quote(value);
  if (Array.isArray(value)) return `[${value.map(toStarlark).join(", ")}]`;
  if ("dict" in value) return `{${value.dict.map(([key, item]) => `${toStarlark(key)}: ${toStarlark(item)}`).join(", ")}}`;
  return `glob(${toStarlark(value.glob)}, exclude = ${toStarlark(value.exclude)}, allow_empty = True)`;
}

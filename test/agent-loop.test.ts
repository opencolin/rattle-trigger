import { expect, test } from "bun:test";
import { runAgentLoop } from "../src/lib/agent-loop.js";
import { sha256 } from "../src/model.js";
import type { Storage } from "../src/storage.js";

type Verdict = { status: "proved"; proof: { ok: boolean } } | { status: "failed"; diagnostic: string };

function memStorage(): { storage: Storage; objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    storage: {
      async read(key) { return objects.get(key); },
      async write(key, body) { objects.set(key, Buffer.from(body)); },
    },
  };
}

function portsFor(storage: Storage): Parameters<typeof runAgentLoop<string, Verdict>>[1] {
  return {
    storage,
    async generate(previous) {
      return previous ? "good" : "bad";
    },
    async verify(candidate) {
      return candidate === "good"
        ? { status: "proved", proof: { ok: true } }
        : { status: "failed", diagnostic: `${candidate} rejected` };
    },
    progress() {},
  };
}

const opts = {
  runId: "run_loop",
  maxAttempts: 3,
  candidateId: (c: string) => sha256(c),
  parse: (raw: unknown) => String(raw),
  isVerified: (r: Verdict) => r.status === "proved",
  diagnosticOf: (r: Verdict) => (r.status === "failed" ? r.diagnostic : ""),
};

test("reusable loop works for non-Rattle candidate types", async () => {
  const { storage, objects } = memStorage();
  const out = await runAgentLoop<string, Verdict>(opts, portsFor(storage));
  expect(out.status).toBe("verified");
  if (out.status !== "verified") return;
  expect(out.candidate).toBe("good");
  expect(out.attempt).toBe(2);
  // each attempt checkpointed under runs/<runId>/candidates/
  expect(objects.has("runs/run_loop/candidates/1.json")).toBeTrue();
  expect(objects.has("runs/run_loop/candidates/2.json")).toBeTrue();
});

test("loop reports unchanged-candidate when generate repeats itself", async () => {
  const { storage } = memStorage();
  const ports = portsFor(storage);
  ports.generate = async () => "same";
  const out = await runAgentLoop<string, Verdict>(opts, ports);
  expect(out).toEqual({ status: "failed", reason: "unchanged-candidate" });
});

test("stopOnFailure + seed short-circuits without generate calls", async () => {
  const { storage } = memStorage();
  const ports = portsFor(storage);
  let calls = 0;
  ports.generate = async () => { calls++; return "x"; };
  ports.verify = async () => ({ status: "failed", diagnostic: "nope" });
  const out = await runAgentLoop<string, Verdict>(
    { ...opts, seed: "seeded", stopOnFailure: true }, ports);
  expect(out).toEqual({ status: "failed", reason: "no-passing-candidate", diagnostic: "nope" });
  expect(calls).toBe(0);
});

test("checkpoints replay after an interrupted verify", async () => {
  const { storage, objects } = memStorage();
  const ports = portsFor(storage);
  let verifies = 0;
  ports.verify = async (candidate) => {
    verifies++;
    if (verifies === 1) throw new Error("worker crashed");
    return candidate === "good"
      ? { status: "proved", proof: { ok: true } }
      : { status: "failed", diagnostic: "bad" };
  };
  await expect(runAgentLoop<string, Verdict>(opts, ports)).rejects.toThrow("worker crashed");
  // second run replays attempt-1 checkpoint instead of regenerating
  let generations = 0;
  ports.generate = async (prev) => { generations++; return prev ? "good" : "bad"; };
  const out = await runAgentLoop<string, Verdict>(opts, ports);
  expect(out.status).toBe("verified");
  expect(generations).toBe(1); // only attempt-2 generated; attempt-1 came from checkpoint
  expect(JSON.parse(objects.get("runs/run_loop/candidates/1.json")!.toString())).toBe("bad");
});

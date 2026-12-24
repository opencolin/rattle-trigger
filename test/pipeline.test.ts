import { expect, test } from "bun:test";
import { candidateSchema, filesFor, fixture, sha256, type Candidate } from "../src/model.js";
import { runPipeline, stagePrefix } from "../src/pipeline.js";
import type { Storage } from "../src/storage.js";

const runId = "run_demo";
const binary = Buffer.from("proof fixture bytes");

function harness() {
  const objects = new Map<string, Buffer>();
  const storage: Storage = {
    async read(key) { return objects.get(key); },
    async write(key, body) { objects.set(key, Buffer.from(body)); },
  };
  let generation = 0;
  const ports: Parameters<typeof runPipeline>[2] = {
    storage,
    async generate(previous) {
      generation++;
      if (!previous) return { ...fixture, expression: "(a + b) / 2" };
      expect(previous.diagnostic).toBe("u8 addition overflow");
      return fixture;
    },
    async verify(candidate: Candidate, id: string) {
      if (candidate.expression !== fixture.expression) return { status: "failed", diagnostic: "u8 addition overflow" };
      const prefix = stagePrefix(runId, id);
      const files = filesFor(candidate);
      await storage.write(`${prefix}/program`, binary, "application/octet-stream");
      await storage.write(`${prefix}/compiler.log`, "proved", "text/plain");
      return {
        status: "proved",
        proof: {
          binarySha256: sha256(binary),
          specSha256: sha256(files.spec),
          sourceSha256: sha256(files.source),
          proofSha256: sha256(files.proof),
          theoremSha256: sha256("theorem"),
          verdictSha256: sha256(binary),
          elapsedMs: 500,
        },
      };
    },
    async review(packet, reviewDigest, meta) {
      expect([...objects.keys()].filter(key => key.startsWith("releases/"))).toEqual([]);
      expect(packet.files.spec).toContain(fixture.predicate);
      expect(packet.axiom_list.length).toBeGreaterThan(0);
      expect(packet.open_goal_holes).toEqual([]);
      meta.tokenId = "tok_test_1";
      return { decision: "approve", reviewDigest, reviewer: "Demo reviewer" };
    },
    progress() {},
  };
  return { objects, ports, generations: () => generation };
}

test("feeds proof failures back to the agent and publishes only the approved candidate", async () => {
  const { objects, ports, generations } = harness();
  const result = await runPipeline(runId, "agent", ports);
  expect(result.status).toBe("published");
  if (result.status !== "published") throw new Error("Expected release");
  expect(generations()).toBe(2);
  expect(objects.get(result.binary)).toEqual(binary);
  expect(JSON.parse(objects.get(result.report)!.toString())).toMatchObject({
    binarySha256: sha256(binary),
    checks: { theorem: "passed", linkedVerdict: "passed", binaryMatchesVerdict: true },
    approval: { decision: "approve", reviewer: "Demo reviewer" },
  });
  expect([...objects.keys()].at(-1)).toBe(result.report);
  const receipt = JSON.parse(objects.get(result.receipt)!.toString());
  expect(receipt).toMatchObject({
    decision: "approved",
    elf_sha256: sha256(binary),
    trigger_run_id: runId,
    reviewer_token_id: "tok_test_1",
  });
  expect(receipt.axiom_list.length).toBeGreaterThan(0);
});

test("reuses the saved candidate after an interrupted review", async () => {
  const { ports, generations } = harness();
  const approve = ports.review;
  ports.review = async () => { throw new Error("connection lost"); };
  await expect(runPipeline(runId, "agent", ports)).rejects.toThrow("connection lost");
  ports.review = approve;
  expect((await runPipeline(runId, "agent", ports)).status).toBe("published");
  expect(generations()).toBe(2);
});

for (const outcome of ["rejected", "review-timed-out", "invalid-review"] as const) {
  test(`${outcome} never writes a release`, async () => {
    const { objects, ports, generations } = harness();
    ports.review = async (_, reviewDigest) => {
      if (outcome === "review-timed-out") return undefined;
      if (outcome === "invalid-review") return { decision: "approve", reviewDigest: "a".repeat(64), reviewer: "reviewer" };
      return { decision: "reject", reviewDigest, reviewer: "reviewer" };
    };
    const result = await runPipeline(runId, "fixture", ports);
    expect(result.status).toBe(outcome);
    expect(generations()).toBe(0);
    expect([...objects.keys()].some(key => key.startsWith("releases/"))).toBeFalse();
    // negative gate outcomes persist a rejected receipt under runs/
    const receiptKeys = [...objects.keys()].filter(key => key.includes("/receipts/"));
    expect(receiptKeys.length).toBe(1);
    expect(JSON.parse(objects.get(receiptKeys[0]!)!.toString()).decision).toBe("rejected");
  });
}

test("refuses to publish a staged binary changed after review", async () => {
  const { objects, ports } = harness();
  ports.review = async ({ candidateId }, reviewDigest) => {
    objects.set(`${stagePrefix(runId, candidateId)}/program`, Buffer.from("changed"));
    return { decision: "approve", reviewDigest, reviewer: "reviewer" };
  };
  await expect(runPipeline(runId, "fixture", ports)).rejects.toThrow("does not match the reviewed binary");
  expect([...objects.keys()].some(key => key.startsWith("releases/"))).toBeFalse();
});

test("a non-improving agent stops without a review request", async () => {
  const { ports, objects } = harness();
  ports.generate = async () => ({ ...fixture, expression: "(a + b) / 2" });
  ports.review = async () => { throw new Error("Unexpected review"); };
  expect(await runPipeline(runId, "agent", ports)).toMatchObject({
    status: "proof-failed",
    reason: "unchanged-candidate",
  });
  expect([...objects.keys()].some(key => key.startsWith("releases/"))).toBeFalse();
});

test("no proof review or release after reaching the attempt limit", async () => {
  const { ports } = harness();
  let count = 0;
  ports.generate = async () => ({ ...fixture, expression: `${++count}` });
  ports.verify = async () => ({ status: "failed", diagnostic: "unsatisfied postcondition" });
  ports.review = async () => { throw new Error("Unexpected review"); };
  expect(await runPipeline(runId, "agent", ports)).toMatchObject({ status: "proof-failed" });
  expect(count).toBe(4);
});

test("model fragments cannot introduce comments, new declarations, flags, or imports", () => {
  for (const expression of ["a // 0", "a /* 0", "a\nb", "unsafe", "a; b"]) {
    expect(candidateSchema.safeParse({ ...fixture, expression }).success).toBeFalse();
  }
  expect(candidateSchema.safeParse({ ...fixture, predicate: "m\nfrom Prim.Axiom" }).success).toBeFalse();
});

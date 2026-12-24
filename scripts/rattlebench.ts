import { tasks } from "@trigger.dev/sdk";
import { z } from "zod";
import { challengeIdSchema, modelIdSchema } from "../src/lib/rattlebench-manifest.js";
import type { rattlebench } from "../src/trigger/rattlebench.js";

// Local RattleBench driver: mirrors scripts/trigger.ts conventions.
// Usage: bun scripts/rattlebench.ts [--models a,b] [--challenges c,d] [--attempts n]
// With no flags the parent defaults to $RATTLEBENCH_MODELS × all challenges.

const args = process.argv.slice(2);
const payload: { models?: string[]; challenge_ids?: string[]; attempt_budget?: number } = {};
for (let index = 0; index < args.length; index += 2) {
  const flag = args[index];
  const value = args[index + 1];
  if (!flag?.startsWith("--") || value === undefined || value.startsWith("--")) {
    throw new Error("Usage: bun scripts/rattlebench.ts [--models a,b] [--challenges c,d] [--attempts n]");
  }
  if (flag === "--models") {
    payload.models = z.array(modelIdSchema).min(1).parse(value.split(",").map(v => v.trim()).filter(Boolean));
  } else if (flag === "--challenges") {
    payload.challenge_ids = z.array(challengeIdSchema).min(1).parse(value.split(",").map(v => v.trim()).filter(Boolean));
  } else if (flag === "--attempts") {
    payload.attempt_budget = z.number().int().min(1).max(8).parse(Number(value));
  } else {
    throw new Error(`Unknown flag ${flag}`);
  }
}

const handle = await tasks.trigger<typeof rattlebench>("rattlebench", payload);
console.log(handle.id);

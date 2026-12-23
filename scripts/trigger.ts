import { tasks } from "@trigger.dev/sdk";
import { inputSchema } from "../src/model.js";
import type { verifyRattle } from "../src/trigger/verification.js";

if (process.argv.length !== 3) throw new Error("Usage: bun run demo:trigger <fixture|agent>");
const payload = inputSchema.parse({ mode: process.argv[2] });
const handle = await tasks.trigger<typeof verifyRattle>("verify-rattle", payload);
console.log(handle.id);

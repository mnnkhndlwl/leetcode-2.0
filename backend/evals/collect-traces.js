/**
 * Stage 1: run the Architect on each topic and save one trace file per topic.
 *
 * Usage (from backend/):
 *   node evals/collect-traces.js 1    first topic only
 *   node evals/collect-traces.js      all topics
 *
 * Output: evals/traces/<runId>/<number>-<topic>.json
 * Each topic is one paid OpenAI call. Nothing is inserted into the database.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { generateProblemDraft } from "../ai-lab/agents/problem-architect.js";
import { slugify } from "../../db-explorer-mcp/lib/validate-problem.js";

const EVALS_DIR = dirname(fileURLToPath(import.meta.url));

async function collectTrace(topic, runId) {
  const startedAt = new Date();
  const steps = [];
  let draft = null;
  let error = null;

  // Steps are recorded as they happen, so a failed run still shows how far it got.
  const onStep = (name, data) =>
    steps.push({ name, atMs: Date.now() - startedAt.getTime(), data });

  try {
    draft = await generateProblemDraft(topic, { onStep });
  } catch (err) {
    error = { name: err.name, message: err.message, status: err.status ?? null };
  }

  const request = steps.find((s) => s.name === "llm_request")?.data;
  const systemPrompt = request?.messages[0].content;

  return {
    runId,
    topic,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    model: request?.model ?? null,
    // Changes whenever the system prompt changes, so runs can be compared.
    promptHash: systemPrompt
      ? createHash("sha256").update(systemPrompt).digest("hex").slice(0, 12)
      : null,
    ok: error === null,
    error,
    draft,
    steps,
  };
}

async function main() {
  const { topics } = JSON.parse(
    await readFile(join(EVALS_DIR, "topics.json"), "utf8")
  );

  const limit = process.argv[2] === undefined ? topics.length : Number(process.argv[2]);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("Usage: node evals/collect-traces.js [number of topics]");
  }

  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = join(EVALS_DIR, "traces", runId);
  await mkdir(runDir, { recursive: true });

  const selected = topics.slice(0, limit);
  let failed = 0;

  for (const [i, topic] of selected.entries()) {
    const trace = await collectTrace(topic, runId);
    if (!trace.ok) failed++;

    const number = String(i + 1).padStart(2, "0");
    const file = `${number}-${slugify(topic).slice(0, 50)}.json`;
    await writeFile(join(runDir, file), JSON.stringify(trace, null, 2), "utf8");

    const result = trace.ok ? `"${trace.draft.title}"` : `ERROR ${trace.error.message}`;
    console.log(`[${i + 1}/${selected.length}] ${file} -> ${result}`);
  }

  console.log(`\nSaved ${selected.length} traces (${failed} failed) to ${runDir}`);
}

try {
  await main();
  process.exit(0); // the Postgres pool would otherwise keep the process open
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

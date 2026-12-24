/**
 * Stage 4: does each draft's JavaScript reference solution pass its own hidden tests?
 *
 * Usage (from backend/):
 *   node evals/check-reference.js            latest run in evals/traces/
 *   node evals/check-reference.js <runId>    a specific run
 *
 * Writes evals/results/<runId>.json, then records the results in evals/eval.xlsx.
 * Without Docker this executes the generated code directly on this machine.
 */

import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runAgainstDraft } from "../ai-lab/lib/localJudge.js";

const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
const TRACES_DIR = join(EVALS_DIR, "traces");
const LANGUAGE = "javascript";

/** Returns { status: "pass" | "fail" | "skipped", detail }. */
async function checkTrace(trace) {
  if (trace.error || !trace.draft) {
    return {
      status: "skipped",
      detail: `no draft: ${trace.error?.message ?? "unknown error"}`,
    };
  }

  const { draft } = trace;
  try {
    const verdict = await runAgainstDraft({
      code: draft.referenceSolutions[LANGUAGE],
      language: LANGUAGE,
      draft,
    });
    if (verdict.status === "ACCEPTED") return { status: "pass", detail: "" };

    const failedIds = verdict.testCaseResults
      .filter((t) => !t.passed)
      .map((t) => t.id);
    return {
      status: "fail",
      detail: `${verdict.status}: failed cases ${failedIds.join(", ")} (${verdict.passedCount}/${verdict.totalCount} passed)`,
    };
  } catch (err) {
    return { status: "fail", detail: `could not run: ${err.message}` };
  }
}

async function main() {
  const runId = process.argv[2] ?? (await readdir(TRACES_DIR)).sort().at(-1);
  if (!runId) throw new Error("No runs found in evals/traces/");

  const runDir = join(TRACES_DIR, runId);
  const files = (await readdir(runDir)).filter((f) => f.endsWith(".json")).sort();

  const results = [];
  for (const file of files) {
    const trace = JSON.parse(await readFile(join(runDir, file), "utf8"));
    const result = { file, title: trace.draft?.title ?? null, ...(await checkTrace(trace)) };
    results.push(result);
    console.log(`${result.status.padEnd(7)} ${file}  ${result.detail}`);
  }

  const passed = results.filter((r) => r.status === "pass").length;
  const checked = results.filter((r) => r.status !== "skipped").length;
  const rate = checked ? Math.round((passed / checked) * 100) : 0;
  console.log(
    `\n${passed}/${checked} passed (${rate}%), ${results.length - checked} skipped`
  );

  const resultsDir = join(EVALS_DIR, "results");
  await mkdir(resultsDir, { recursive: true });
  const resultsPath = join(resultsDir, `${runId}.json`);
  await writeFile(resultsPath, JSON.stringify({ runId, results }, null, 2), "utf8");

  const sheet = spawnSync(
    "python3",
    [join(EVALS_DIR, "update_sheet.py"), resultsPath],
    { stdio: "inherit" }
  );
  if (sheet.status !== 0) {
    throw new Error(`Sheet not updated. Results are saved in ${resultsPath}`);
  }
}

try {
  await main();
  process.exit(0);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

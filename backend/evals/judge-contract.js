/**
 * Stage 5: LLM judge for one failure type, the output contract.
 *
 * Usage (from backend/):
 *   node evals/judge-contract.js
 *
 * Judges every draft listed in evals/output-contract/labels.json and compares
 * the verdicts with your labels. Label a draft BEFORE judging it.
 * Each labelled draft is one paid OpenAI call.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import { z } from "zod";

const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(EVALS_DIR, "../.env"), quiet: true });

const MODEL = process.env.OPENAI_MODEL ?? "gpt-4o-2024-08-06";

// reason comes first so the model works through the evidence before deciding.
const verdictSchema = z.object({
  reason: z.string(),
  result: z.enum(["PASS", "FAIL"]),
});

function describeDraft(draft) {
  return `<solver_visible>
<description>
${draft.description}
</description>
<starter_code>
${draft.codeTemplates.javascript}
</starter_code>
<samples>
${JSON.stringify(draft.sampleTestCases, null, 2)}
</samples>
</solver_visible>

<hidden>
<driver>
${draft.driverCode.javascript}
</driver>
</hidden>`;
}

async function judge(openai, prompt, draft) {
  const completion = await openai.chat.completions.parse({
    model: MODEL,
    messages: [
      { role: "system", content: prompt },
      { role: "user", content: describeDraft(draft) },
    ],
    response_format: zodResponseFormat(verdictSchema, "verdict"),
  });
  const { parsed, refusal } = completion.choices[0].message;
  if (!parsed) throw new Error(`Judge gave no verdict: ${refusal ?? "unknown reason"}`);
  return parsed;
}

async function main() {
  const prompt = await readFile(join(EVALS_DIR, "output-contract/prompt.md"), "utf8");
  const labels = JSON.parse(
    await readFile(join(EVALS_DIR, "output-contract/labels.json"), "utf8")
  );
  for (const { file, label } of labels) {
    if (label !== "PASS" && label !== "FAIL") {
      throw new Error(`Label must be PASS or FAIL for ${file}`);
    }
  }

  const openai = new OpenAI();
  const verdicts = [];
  for (const { file, label } of labels) {
    const { draft } = JSON.parse(await readFile(join(EVALS_DIR, file), "utf8"));
    const { result, reason } = await judge(openai, prompt, draft);
    verdicts.push({ file, label, result, reason });
    console.log(
      `${label === result ? "agree   " : "DISAGREE"} you=${label} judge=${result}  ${basename(file)}\n         ${reason}\n`
    );
  }

  const agreement = (label) => {
    const group = verdicts.filter((v) => v.label === label);
    return `${group.filter((v) => v.result === label).length}/${group.length}`;
  };
  console.log(`Your FAILs the judge caught: ${agreement("FAIL")}`);
  console.log(`Your PASSes the judge passed: ${agreement("PASS")}`);

  const resultsDir = join(EVALS_DIR, "results");
  await mkdir(resultsDir, { recursive: true });
  const promptHash = createHash("sha256").update(prompt).digest("hex").slice(0, 12);
  await writeFile(
    join(resultsDir, "output-contract.json"),
    JSON.stringify({ model: MODEL, promptHash, verdicts }, null, 2),
    "utf8"
  );
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

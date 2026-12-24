/**
 * Seed one user with thousands of submissions (for EXPLAIN ANALYZE testing).
 *
 * Usage (from backend/):
 *   node scripts/seed-submissions.js                      # 5000 rows for explain_user
 *   node scripts/seed-submissions.js --count 20000 --noise 50000
 *   node scripts/seed-submissions.js --reset              # wipe seeded data, then exit
 *
 * --count  rows for the target user (default 5000)
 * --noise  extra rows spread over 50 throwaway users, so the planner sees a
 *          realistic table (with a tiny table it picks Seq Scan over indexes)
 * --reset  delete the target user, noise users, and all their submissions
 *
 * Rows are inserted with final statuses (no PENDING), so the
 * trg_submission_judged trigger (AFTER UPDATE only) does not fire and
 * problems.totalSubmissions / userProblemStatus are left untouched.
 */
import "@dotenvx/dotenvx/config";
import bcrypt from "bcrypt";
import { sql } from "drizzle-orm";
import { db } from "../src/db/index.js";

const TARGET_USERNAME = "explain_user";
const TARGET_EMAIL = "explain_user@seed.local";
const TARGET_PASSWORD = "ExplainTest1";
const NOISE_PREFIX = "explain_noise_";
const NOISE_USERS = 50;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : Number(process.argv[i + 1]);
}
const has = (name) => process.argv.includes(`--${name}`);

const uuidArray = (ids) =>
  sql`ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::uuid[]`;

async function reset() {
  await db.execute(sql`
    delete from submissions where "userId" in (
      select id from users where username = ${TARGET_USERNAME} or username like ${NOISE_PREFIX + "%"}
    )`);
  await db.execute(sql`
    delete from "userProblemStatus" where "userId" in (
      select id from users where username = ${TARGET_USERNAME} or username like ${NOISE_PREFIX + "%"}
    )`);
  await db.execute(sql`
    delete from users where username = ${TARGET_USERNAME} or username like ${NOISE_PREFIX + "%"}`);
}

async function ensureUser(username, email, hash) {
  const found = await db.execute(sql`select id from users where username = ${username}`);
  const row = (found.rows ?? found)[0];
  if (row) return row.id;
  const ins = await db.execute(sql`
    insert into users (username, email, "passwordHash")
    values (${username}, ${email}, ${hash}) returning id`);
  return (ins.rows ?? ins)[0].id;
}

// One INSERT ... SELECT over generate_series: each row gets a random user from
// userIds, a random problem, a weighted-random status, and a createdAt spread
// over the last 90 days.
async function insertRows(userIds, count) {
  if (count <= 0) return;
  await db.execute(sql`
    with pids as (select array_agg(id) as a from problems),
    uids as (select ${uuidArray(userIds)} as a)
    insert into submissions
      ("problemId", "userId", code, status, language, "runtimeMs", "memoryUsedMb",
       "compileError", "testCaseResults", "createdAt", "updatedAt")
    select
      pids.a[1 + floor(r_problem * array_length(pids.a, 1))::int],
      uids.a[1 + floor(r_user * array_length(uids.a, 1))::int],
      '// seeded submission',
      st.status,
      (array['python3','javascript','cpp','java','go'])[1 + floor(r_lang * 5)::int],
      case when st.status in ('ACCEPTED','WRONG_ANSWER') then 5 + floor(r_rt * 800)::int end,
      case when st.status in ('ACCEPTED','WRONG_ANSWER') then 8 + floor(r_rt * 60)::int end,
      case when st.status in ('COMPILE_ERROR','RUNTIME_ERROR') then 'seeded error output' end,
      jsonb_build_array(
        jsonb_build_object('id', 1, 'passed', st.status = 'ACCEPTED', 'runtimeMs', 10),
        jsonb_build_object('id', 2, 'passed', st.status = 'ACCEPTED', 'runtimeMs', 12)
      ),
      ts, ts
    from (
      select random() r_problem, random() r_user, random() r_lang, random() r_rt,
             random() r_status,
             now() - (random() * interval '90 days') as ts
      from generate_series(1, ${count})
    ) g
    cross join pids cross join uids
    cross join lateral (
      select case
        when g.r_status < 0.35 then 'ACCEPTED'
        when g.r_status < 0.70 then 'WRONG_ANSWER'
        when g.r_status < 0.80 then 'TIME_LIMIT_EXCEEDED'
        when g.r_status < 0.90 then 'RUNTIME_ERROR'
        when g.r_status < 0.95 then 'COMPILE_ERROR'
        else 'MEMORY_LIMIT_EXCEEDED' end as status
    ) st
  `);
}

async function main() {
  if (has("reset")) {
    await reset();
    console.log("Seeded user, noise users, and their submissions deleted.");
    return;
  }

  const count = arg("count", 5000);
  const noise = arg("noise", 0);

  const [{ n }] = (await db.execute(sql`select count(*)::int n from problems`)).rows;
  if (n === 0) throw new Error("No rows in `problems` — seed problems first (npm run db:seed)");

  await reset(); // idempotent: re-running starts clean

  const hash = await bcrypt.hash(TARGET_PASSWORD, 10);
  const userId = await ensureUser(TARGET_USERNAME, TARGET_EMAIL, hash);

  const t0 = Date.now();
  await insertRows([userId], count);

  if (noise > 0) {
    const noiseIds = [];
    for (let i = 0; i < NOISE_USERS; i++) {
      noiseIds.push(await ensureUser(`${NOISE_PREFIX}${i}`, `${NOISE_PREFIX}${i}@seed.local`, hash));
    }
    await insertRows(noiseIds, noise);
  }

  await db.execute(sql`analyze submissions`); // refresh planner stats

  console.log(`Inserted ${count} rows for ${TARGET_USERNAME}${noise ? ` + ${noise} noise rows` : ""} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`  userId:   ${userId}`);
  console.log(`  login:    ${TARGET_EMAIL} / ${TARGET_PASSWORD}`);
  console.log(`  explain:  EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM submissions WHERE "userId" = '${userId}' ORDER BY "createdAt" DESC LIMIT 20;`);
}

main()
  .catch((err) => {
    console.error("Fatal:", err);
    process.exitCode = 1;
  })
  .finally(() => process.exit());

# LeetCode 2.0

A full-stack competitive-programming platform: a React Native mobile app where users solve coding problems, submit solutions, and get **live judging verdicts** streamed back over WebSockets. Submissions are executed in sandboxed Docker containers by a horizontally-scalable Node judge worker.

https://youtu.be/ho94zXWy_XA

---

## Architecture

The system is split into five independently-deployable services connected by **two SQS FIFO queues** and a **Redis pub/sub** channel.

```mermaid
flowchart LR
  M[mobile app] -- POST /submissions --> B[backend<br/>Express :3000]
  M -- socket: watch:submission --> W[ws-server<br/>Socket.IO :3001]

  B -- enqueue --> SQ[(SQS submission queue)]
  SQ --> J[judge-worker<br/>Node + Docker]
  J -- run code in<br/>per-language container --> J
  J -- fetch test cases --> S3[(S3 bucket)]
  J -- enqueue verdict --> RQ[(SQS result queue)]
  RQ --> RC[results-consumer<br/>Node]
  RC -- UPDATE submission --> DB[(PostgreSQL)]
  RC -- publish submission:&lt;id&gt; --> R[(Redis)]
  R --> W
  W -- submission:result --> M

  B -. reads/writes .-> DB
  W -. ownership check .-> DB
```

### End-to-end flow of one submission

1. **Mobile → backend:** `POST /submissions` inserts a `PENDING` row and enqueues the code (+ hidden driver code) to the **submission SQS queue**, returning a `submissionId`.
2. **Mobile → ws-server:** the app opens a Socket.IO connection (JWT in the handshake) and emits `watch:submission` with that id.
3. **judge-worker** pulls the message, downloads the problem's test cases from **S3**, runs the code inside a locked-down Docker container (`--network none`, memory/CPU limits, read-only FS) for each test case, and enqueues the verdict to the **result SQS queue**.
4. **results-consumer** writes the verdict to PostgreSQL with a single `UPDATE` (a DB trigger updates problem counters and per-user solved/attempted status), then **publishes** the verdict to Redis channel `submission:<id>`.
5. **ws-server** (subscribed to that channel) emits `submission:result` to the waiting mobile client. If the verdict landed before the client connected, ws-server serves it directly from the DB.

---

## Tech stack

| Layer | Tech |
| --- | --- |
| Mobile | React Native 0.85 (New Arch), Zustand + MMKV, TanStack Query, Socket.IO client |
| Backend API | Node/Express, Drizzle ORM, Zod, JWT, AWS SDK (SQS) |
| Judge worker | Node, Docker, AWS SDK (SQS, S3) |
| Results consumer | Node, AWS SDK (SQS), ioredis, Drizzle |
| WS server | Node, Socket.IO, ioredis, JWT, Drizzle |
| Data | PostgreSQL (Neon or local), Redis, AWS SQS (×2 FIFO), AWS S3 |

---

## Repository layout

```
leetcode-2.0/
├── backend/           Express API — auth, problems, submissions, DB migrations + seed
├── judge-worker/      Node service — runs submissions in Docker sandboxes (per-language images)
├── results-consumer/  Node — writes verdicts to DB + publishes to Redis
├── ws-server/         Node Socket.IO — streams verdicts to clients
└── mobile/            React Native app
```

---

## Prerequisites

- **Node.js ≥ 22.11**
- **Docker** (judge worker runs each submission in a container)
- **PostgreSQL** (local, or a managed Neon database)
- **Redis** (local `redis-server`, Docker, or managed)
- **AWS account** with:
  - Two **SQS FIFO** queues (submission + result), each ideally with a dead-letter queue
  - One **S3** bucket (stores problem test cases)
  - An IAM user/role with SQS + S3 access
- For the mobile app: **Android Studio** / **Xcode**, and the standard [React Native environment](https://reactnative.dev/docs/environment-setup).

---

## 1. Shared infrastructure setup

Before running the services, provision:

1. **PostgreSQL** — get a connection string (Neon: copy the pooled `postgresql://...` URL).
2. **Redis** — get a `REDIS_URL` (e.g. `redis://localhost:6379`). commands : - docker run --name my-redis -d -p 6379:6379 redis
3. **SQS** — create two **FIFO** queues, e.g. `leetcode-submission.fifo` and `leetcode-result.fifo`. Note both URLs.
4. **S3** — create a bucket for test cases; note its name and region.

---

## 2. Backend API (`backend/`)

Create `backend/.env`:

```env
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require
JWT_SECRET=replace_with_a_long_random_secret

AWS_REGION=ap-south-1
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
SQS_SUBMISSION_QUEUE_URL=https://sqs.<region>.amazonaws.com/<acct>/leetcode-submission.fifo
TEST_CASES_S3_BUCKET=your-bucket-name
# PORT=3000   # optional, defaults to 3000
```

Install, migrate the schema, and seed problems + code templates:

```bash
cd backend
npm install
npm run db:migrate      # apply Drizzle migrations
npm run db:seed         # seed tags, problems, code templates & driver code
node upload-tests.js    # upload test cases to S3 and set testCasesFileUrl in the DB
npm start               # http://localhost:3000
```

> `upload-tests.js` is a cross-platform Node uploader (no `aws` CLI / `psql` needed). It reads every `backend/test-cases/<slug>/cases.json`, uploads it to `s3://<bucket>/test-cases/<slug>/cases.json`, and updates the matching problem row.

**Key endpoints**

| Method | Route | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/auth/signup` / `/auth/login` | – | Returns `{ token, user }` |
| `GET` | `/problems` | – | List public problems |
| `GET` | `/problems/:slug` | – | Problem detail (+ code templates) |
| `POST` | `/submissions` | ✅ | Enqueue a submission → `{ submissionId, status }` |
| `GET` | `/submissions/:id` | ✅ | Fetch a submission |

---

## 3. Judge worker (`judge-worker/`)

Build the per-language sandbox images first (one-time, rebuild when a runner changes):

```bash
cd judge-worker
docker build -t judge-python3:latest   images/python3
docker build -t judge-javascript:latest images/javascript
docker build -t judge-cpp:latest        images/cpp
docker build -t judge-java:latest       images/java
docker build -t judge-go:latest         images/go
```

Create `judge-worker/.env`:

```env
AWS_REGION=ap-south-1
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
SQS_SUBMISSION_QUEUE_URL=https://sqs.<region>.amazonaws.com/<acct>/leetcode-submission.fifo
SQS_RESULT_QUEUE_URL=https://sqs.<region>.amazonaws.com/<acct>/leetcode-result.fifo
TEST_CASES_S3_BUCKET=your-bucket-name

MAX_CONCURRENT_JOBS=4
POLL_WAIT_SECONDS=20
VISIBILITY_TIMEOUT_SECONDS=60
# IMAGE_REGISTRY=<acct>.dkr.ecr.<region>.amazonaws.com   # optional; uses local judge-<lang>:latest if unset
```

Run it (Docker must be running):

```bash
npm install
npm start
```

A health endpoint is served on `:8080`.

---

## 4. Results consumer (`results-consumer/`)

Create `results-consumer/.env`:

```env
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require
REDIS_URL=redis://localhost:6379

AWS_REGION=ap-south-1
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
SQS_RESULT_QUEUE_URL=https://sqs.<region>.amazonaws.com/<acct>/leetcode-result.fifo
VISIBILITY_TIMEOUT_SECONDS=60
```

```bash
cd results-consumer
npm install
npm start
```

---

## 5. WebSocket server (`ws-server/`)

Create `ws-server/.env`:

```env
PORT=3001
JWT_SECRET=must_match_backend_JWT_SECRET
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require
REDIS_URL=redis://localhost:6379
CORS_ORIGIN=*
```

> `JWT_SECRET` **must** match the backend — the ws-server verifies the same token the backend issues.

```bash
cd ws-server
npm install
npm run dev      # http://localhost:3001
```

---

## 6. Mobile app (`mobile/`)

Set the backend + websocket URLs in `mobile/src/config.js`:

```js
export const API_URL = "http://<your-host>:3000"; // express backend
export const WS_URL  = "http://<your-host>:3001"; // ws-server
```

> On a **physical device**, `localhost` is the phone itself. Use your machine's LAN IP, or expose both ports via tunnels (e.g. two `ngrok` tunnels) and paste the URLs here.

Install and run:

```bash
cd mobile
npm install
# iOS only:
cd ios && pod install && cd ..

npm start                     # Metro bundler
# in another terminal:
npm run android               # or: npm run ios
```

This app uses native modules (MMKV, WebView, screens), so a **full native build is required** — a JS-only reload is not enough after dependency changes.

---

## Recommended startup order

1. PostgreSQL + Redis up
2. `backend` (migrate + seed + upload test cases once, then `npm start`)
3. Build judge Docker images → run `judge-worker`
4. `results-consumer`
5. `ws-server`
6. `mobile` (Metro + device/emulator)

---

## Supported languages

Canonical language keys used **everywhere** (submission API, code templates, judge images): `python3`, `javascript`, `cpp`, `java`, `go`. The mobile app currently ships starter templates + driver code for **`python3`, `javascript`, `cpp`**.

Each problem stores:
- **`codeTemplates`** — the editor starter stub shown to the user (per language).
- **`driverCode`** — a hidden stdin/stdout harness appended to the user's function before judging (function-only submission model).

---

## How judging works (function-only model)

Users only write a function/class — not a full program. At submit time the backend concatenates the user's code with the problem's hidden `driverCode[language]`. The judge feeds each test case's `input` to the program's **stdin** and compares trimmed **stdout** to the expected output. Test cases live in S3 as `test-cases/<slug>/cases.json`:

```json
[{ "id": 1, "input": "4\n2 7 11 15\n9", "expectedOutput": "0 1" }]
```

---

## Evaluating the AI problem generator (`backend/evals/`)

The Problem Architect (`backend/ai-lab/agents/problem-architect.js`) uses an LLM to write complete coding problems. These evals measure how often its drafts are good enough to publish, and why they fail.

The order matters: read real outputs first, count the failures, use code to check whatever code can decide, and use an LLM judge only for the rest.

```mermaid
flowchart LR
  T[topics.json] --> C[1. Collect traces]
  C --> R[2. Review by hand]
  R --> G[3. Group and count failures]
  G --> K[4. Code check]
  G --> J[5. LLM judge]
  J --> M[Compare with human labels]
```

### Setup

1. Complete the [backend setup](#2-backend-api-backend). The Architect reads tags and an example problem from the seeded database.
2. Add your OpenAI key to `backend/.env`:

   ```env
   OPENAI_API_KEY=...
   # OPENAI_MODEL=gpt-4o-2024-08-06   # optional, this is the default
   ```

3. Install the Python package that updates the review sheet:

   ```bash
   python3 -m pip install openpyxl
   ```

Run all the commands below from `backend/`.

### Step 1: Collect traces

List topics in `evals/topics.json`. Vary the way of asking as well as the algorithm: short phrases, detailed requests, contradictions, messy text, off-topic requests, and problems with several correct answers.

```bash
node evals/collect-traces.js 1    # first topic only, to check the setup
node evals/collect-traces.js      # all topics
```

Each topic is **one paid OpenAI call**. Nothing is inserted into the database. Every run gets its own folder, `evals/traces/<runId>/`, with one JSON file per topic holding:

- the topic, the final draft, and any error (failed runs are saved too)
- the steps: context loaded, request sent, response received
- the model, a hash of the system prompt, the duration and the token usage

### Step 2: Review the drafts by hand

Open each trace and add a row to `evals/eval.xlsx` with the trace path, pass or fail, and the **first thing wrong**. Describe what is wrong and where, for example "hidden test 4 expects 7, the correct answer is 8".

> **Pass = I would publish this problem to real users today, without edits.**

Check in this order and stop at the first "no":

1. **Request:** did it make what the topic asked for?
2. **Description:** can the problem be solved from it alone?
3. **Samples:** do they match the description and their own explanations?
4. **Hidden tests:** are two of them right when worked out by hand?
5. **Fairness:** would every correct answer be accepted?

Drafts often look polished and are still wrong, so do not skim.

### Step 3: Group and count the failures

Give each failure a short type name in the `failure type` column, then merge or split names until there are about 4 to 6. A good type is specific, can be answered yes or no, and describes the defect rather than the topic. Count them and start with the most common.

Results from the first run (21 drafts, `gpt-4o-2024-08-06`): **3 passed review and 18 failed**.

| Failure type | Drafts |
| --- | --- |
| Wrong hidden-test output | 7 |
| Wrong or contradictory sample | 5 |
| Single-answer judge on multi-answer problem | 2 |
| Ignored prompt requirement | 2 |
| Malformed test input | 1 |
| Underspecified problem contract | 1 |

The final labels and comments for this run were written by Claude, and the failure types were assigned by a person.

### Step 4: Run the code check

This checks whether each draft's JavaScript reference solution passes the draft's own hidden tests.

```bash
node evals/check-reference.js            # latest run
node evals/check-reference.js <runId>    # a specific run
```

It skips traces without a draft, saves results to `evals/results/<runId>.json`, and fills the two `Check:` columns in `eval.xlsx`. Close the sheet first. Only rows whose trace path matches the run are updated.

> **Without Docker, this runs AI-generated code directly on your machine.** Read the code in a new batch before running it.

First run: **7 of 21 passed**. Compared with the review:

| | Check passed | Check failed |
| --- | --- | --- |
| **Review passed** | 3 | 0 |
| **Review failed** | 4 | 14 |

A failure proves that the solution and the tests disagree, not which one is wrong. The 4 misses show why some failures need another check or a judge.

### Step 5: Run the LLM judge

The judge checks **one** failure type, the output contract: can a solver tell what their code must return, without seeing the hidden driver?

1. Choose a draft and decide PASS or FAIL yourself, **before** running the judge.
2. Add it to `evals/output-contract/labels.json`. Paths are relative to `evals/`:

   ```json
   {
     "file": "traces/<runId>/<trace>.json",
     "label": "FAIL",
     "why": "Driver reads .asc and .desc, but nothing tells the solver."
   }
   ```

3. Run it. Each labelled draft is one paid OpenAI call:

   ```bash
   node evals/judge-contract.js
   ```

4. For every `DISAGREE`, read the judge's reason. Then fix the prompt in `evals/output-contract/prompt.md`, or correct the label if it was really wrong. Never change a label just to improve the score.

The script reports two numbers, because overall accuracy hides a judge that always says PASS:

- **Your FAILs the judge caught**
- **Your PASSes the judge passed**

**Current status:** the judge agrees with both labelled examples, draft 14 and a repaired copy of it. That shows it runs, not that it is accurate. Label at least 10 fails and 10 passes before relying on it, and do not test on drafts used as examples in the prompt. Hand-edited drafts go in `evals/output-contract/synthetic/`.

### After changing the Architect's prompt

1. Collect a new run with the same topics.
2. Run `check-reference.js` and compare the pass rate with the previous run. The prompt hash in each trace shows which prompt produced it.
3. Review the new drafts by hand, since a fix can introduce new failure types.

With about 20 drafts, a change of one or two can be chance. Collect more before drawing conclusions.

### Files

| Path in `backend/evals/` | Purpose |
| --- | --- |
| `topics.json` | Input topics |
| `collect-traces.js` | Step 1: generates and saves drafts |
| `eval.xlsx` | Steps 2 to 4: review, failure types and check results |
| `check-reference.js` | Step 4: code check |
| `update_sheet.py` | Writes check results to the sheet (called by the check) |
| `judge-contract.js` | Step 5: LLM judge |
| `output-contract/` | Judge prompt, human labels and synthetic drafts |
| `traces/`, `results/` | Saved drafts and results |

---

## Troubleshooting

- **Verdict never arrives / stuck on "Judging…":** ensure `judge-worker`, `results-consumer`, and `ws-server` are all running, Redis is reachable, and Docker images are built. Without the full pipeline the submission stays `PENDING`.
- **Mobile logs out on reload:** MMKV must be v3 on RN's New Architecture (already set). Confirm a full native rebuild was done.
- **`watch:submission` rejected:** the ws-server `JWT_SECRET` must equal the backend's.
- **Submission rejected with "no test cases configured":** run `node backend/upload-tests.js` so `testCasesFileUrl` is populated.
- **Physical device can't reach the API:** `localhost` won't work — use a LAN IP or tunnels in `mobile/src/config.js`.

---

## Security notes

- Never commit real secrets. Each service reads its own gitignored `.env`.
- Rotate any AWS keys / DB passwords that have been shared or committed.

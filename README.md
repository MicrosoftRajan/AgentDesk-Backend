# AgentDesk API

Express 5 + TypeScript server for the AgentDesk clinic app. It handles login, doctors, patients, appointments, approval cards, notifications, prescriptions, medical records, live updates, and the AI assistant.

- **Login** is custom code in this process, backed by our own `users` table.
- **Supabase** hosts PostgreSQL only. The Expo app never connects to the database.
- **AI** runs only on the server, behind a provider interface. Cohere is the default and only enabled provider.

Design detail: [`docs/03-architecture.md`](../docs/03-architecture.md), [`docs/09-ai-architecture.md`](../docs/09-ai-architecture.md), [`docs/AUTHENTICATION.md`](../docs/AUTHENTICATION.md). This file covers how the server is built, how the AI works, and how to run and check it.

---

## Architecture

### The big picture

```mermaid
flowchart LR
  subgraph App["Expo app (iOS / Android / Web)"]
    UI[Patient, Admin, Receptionist, Doctor screens]
  end
  subgraph API["Express API (this package)"]
    G[Helmet → CORS → rate limit → JWT → role → zod]
    M[Feature modules]
    AI[modules/ai]
    LIVE[Live hub WebSocket]
  end
  subgraph LLM["services/llm (server only)"]
    P[LlmProvider interface]
    CO[Cohere adapter: default]
    HF[Hugging Face adapter: eval only]
  end
  DB[(Supabase Postgres)]
  UI -- HTTPS + Bearer token --> G --> M --> DB
  G --> AI --> P --> CO
  P -.-> HF
  AI -- read-only tools --> M
  M -- after commit --> LIVE -- events --> UI
```

### Layers inside a module

Each feature lives in `src/modules/<name>/` and is split the same way:

| File | Job |
|---|---|
| `<name>.routes.ts` | Paths, roles allowed, and the zod schema for each route |
| `<name>.controller.ts` | Reads the verified caller and input, calls the service, sends the response |
| `<name>.service.ts` | Business rules and access checks. No HTTP, no SQL. |
| `<name>.repository.ts` | Drizzle queries only. Tests swap in an in-memory fake. |
| `<name>.validation.ts` | zod schemas for body, query, and params |
| `<name>.types.ts` | Response shapes (DTOs) |

Dependencies are passed in through `createApp(deps)` in [`src/app.ts`](src/app.ts). No module creates its own database pool or HTTP client. That's why every test can run against fakes without Postgres or network access.

### Request pipeline

Every request passes these checks in order. The handler runs only if all of them pass:

1. **Helmet** security headers
2. **CORS**: `http://localhost:8081`, `http://127.0.0.1:8081`, plus anything in `EXTRA_WEB_ORIGINS`
3. **Rate limit**: 100 requests per minute per client (auth routes add tighter limits of their own)
4. **JSON body** limit of 100 KB
5. **Login token**: HS256 JWT (`requireAuth`)
6. **Role**: `admin`, `receptionist`, `doctor`, or `patient` (`protect(roles, …)`)
7. **Validation**: zod on body, query, and params
8. **Handler**

The caller's identity and role come only from the verified token, never from the request body.

Responses use `{ "success", "data" | "error", "meta" }`. Health is `{ "ok": true }`.

### Writes and live updates

- **One writer for appointments.** `appointments.writer.ts` locks the doctor's day, rechecks the slot, and saves the appointment plus an `action_history` row in one transaction. Patient changes, staff changes, and approved AI cards all go through this writer.
- **The database blocks double booking.** A unique constraint covers doctor + date + start time.
- **Free times come from code, never from the AI.** `computeFreeSlots` uses each doctor's weekly hours, days off, and existing bookings. Times are in clinic time (`Asia/Kolkata`). On the current day it hides any slot that starts within the next 15 minutes.
- **Live updates.** After a transaction commits, the service publishes an event on the live hub (`modules/live`). The other person's screen updates over the WebSocket.
- **Notifications** are saved as database rows and sent as live events. Push and WhatsApp/SMS are not built yet. Only the `AppointmentNotifier` interface exists, and a failed send never undoes a saved appointment.

### Background jobs

These are started in [`src/index.ts`](src/index.ts):

| Job | Every | What it does |
|---|---|---|
| AI retention | 15 min | Deletes `ai_conversations` 24 h after the last activity and `ai_requests` metrics after 90 days |
| Approval-card expiry | 1 min | Marks pending `ai_actions` past their 30-minute expiry as `expired` and tells the sender's app |
| Medical-records sweep | 15 min | Finishes uploads and deletes still pending or deleting after 1 hour |

The two AI jobs start only when the AI tables from migration 011 exist.

---

## AI workflow

### Core rule

**The language model parses and plans. It never executes anything, and it never writes the text the user reads.**

The model turns a message into a structured decision: an intent, entities, and the next step. Server code then decides everything that matters:

- which tool may run, and for which role;
- whether the model's references point to real records;
- whether to ask a question, show results, or prepare a draft;
- the exact words shown, built from server templates in English, Hindi, or Hinglish.

A record changes only when a person taps a button on a dedicated endpoint, never because of a chat message.

### AI surfaces

| Surface | Who | What the AI may do | How a change happens |
|---|---|---|---|
| **Staff assistant** | admin, receptionist | Read tools and draft a booking, reschedule, or cancel | The draft is sent as an **approval card**. A *different* admin approves it, and the server rechecks the slot and saves through the appointment writer. |
| **Patient assistant** (plan 70g) | patient, only when `AI_PATIENT_ASSISTANT=1` | Search doctors, check free times, list own visits, draft own booking, move, or cancel | The patient taps **Confirm**, which calls the normal appointment API. No approval card. |
| **Doctor "Ask AI" summary** (plan 39e) | doctor who cares for that patient | Read-only summary of one patient. No tools. | Never changes anything. The summary is not saved, and each request is audited in `ai_summary_requests`. |
| Doctor assistant | doctor | Not open yet: returns `403 AI_SURFACE_NOT_AVAILABLE` until plan 70f | — |

### The pipeline, step by step

```mermaid
flowchart TD
  U[Typed text or a tapped choice] --> N[1 Normalize<br/>length, control chars, language,<br/>'kal' / 'parso' / '4 baje' → ISO date and time]
  N --> A[2 Caller from JWT<br/>userId, role]
  A --> C[3 Load conversation state<br/>owner check, version check, dedupe]
  C --> O[4 Ask the model<br/>role's tools + handle table only]
  O --> D{5 Decision engine<br/>pure code}
  D -->|read| T[6 Run read tool through<br/>existing services → handles] --> O
  D -->|retry| O
  D -->|refuse| R
  D -->|settle: ask or answer| R
  D -->|fill: propose_*| V[7 Verify draft against the DB<br/>+ signed draft token]
  V --> R[8 Reply from server templates<br/>en / hi / hinglish]
  R --> F[9 App shows answer, question + choices,<br/>or a draft card]
```

1. **Normalize** ([`assistant.normalize.ts`](src/modules/ai/assistant.normalize.ts)): checks the text, detects the language, and turns relative dates and times (`kal`, `parso`, `4 baje`, weekdays) into exact clinic-time values. When the normalizer finds a date, it overrides any date from the model.
2. **Caller**: the user ID and role come from the token.
3. **Conversation state** ([`conversation.state.ts`](src/modules/ai/conversation.state.ts)): one `ai_conversations` row per user and surface. It holds the step (`idle`, `gathering`, `awaiting_choice`, `draft_ready`), the intent, and the resolved handles. **No raw message text is stored.** A version number blocks out-of-order updates.
4. **Model call** ([`assistant.service.ts`](src/modules/ai/assistant.service.ts), [`services/llm/turn.ts`](src/services/llm/turn.ts)): the model returns one JSON **decision envelope**, `{ intent, language, entities, next }`, checked by zod ([`assistant.envelope.ts`](src/modules/ai/assistant.envelope.ts)). `next` is `tool`, `clarify`, `answer`, or `out_of_scope`. The envelope has no free-text field, so the model cannot write a sentence the user would read. A bad envelope gets one repair attempt.
5. **Decision engine** ([`assistant.decision.ts`](src/modules/ai/assistant.decision.ts)): pure functions turn each model step into exactly one action:
   - `refuse`: out of scope, medical advice, or a tool this role may not use
   - `read`: an allowed read tool with valid arguments and only handles the server handed out
   - `fill`: an allowed `propose_*` tool. Its handles fill in the draft.
   - `retry`: invalid arguments or an unknown handle
   - `settle`: ask a question or show what's already been found

   There are at most 4 model rounds per message.
6. **Tools** ([`tools/`](src/modules/ai/tools)): read tools call the existing patients, doctors, and appointments services, so their own access checks still apply. Results go back to the model as **handles** only.
7. **Draft**: the server checks the draft against the database. For staff, it also issues an HMAC **draft token** ([`assistant.draft-token.ts`](src/modules/ai/assistant.draft-token.ts)). The token is tied to the conversation version and lasts 10 minutes, and one draft can create only one card.
8. **Reply** ([`assistant.replies.ts`](src/modules/ai/assistant.replies.ts)): text comes only from templates and verified data. The AI never says a change "is done".

### Tools and roles

| Tool | Type | admin / receptionist | doctor | patient |
|---|---|---|---|---|
| `find_patient` | read | ✓ | | |
| `search_doctors` | read | ✓ | ✓ | ✓ |
| `check_free_times` | read | ✓ | ✓ | ✓ |
| `list_appointments` | read (limited to the caller's scope) | ✓ | ✓ | ✓ (own only) |
| `day_summary` | read | ✓ | ✓ | |
| `propose_booking` | draft | ✓ | | ✓ |
| `propose_reschedule` | draft | ✓ | | ✓ |
| `propose_cancel` | draft | ✓ | | ✓ |

The allow-list is `TOOLS_BY_ROLE` in [`tools/specs.ts`](src/modules/ai/tools/specs.ts). The route guards and the services check access again (defence in depth). **No tool writes to the database.**

### What the model can and can't see

- **Handles only:** the model sees short handles such as `P1` (patient), `D1` (doctor), `A1` (appointment), and `S1` (slot). It never sees database IDs. The server maps handles back to real records ([`tools/handles.ts`](src/modules/ai/tools/handles.ts)), and a handle the server didn't hand out is rejected.
- **Never sent:** phone numbers, emails, dates of birth, addresses, or notes. Patient names go only to front-desk `find_patient` results.
- **Never logged:** commands, prompts, model replies, names, or phone numbers. Logs hold error codes and counts only.
- **Keys** (`COHERE_API_KEY`, `HF_TOKEN`) are read in [`config/llm-env.ts`](src/config/llm-env.ts) and never leave the server.

### Example: staff booking in Hinglish

> Receptionist: *"Ravi ko kal 4 baje Dr Mehta ke saath book karo"*

1. The normalizer resolves `kal` to tomorrow's date and `4 baje` to 16:00, and detects the language as `hinglish`.
2. The model calls `find_patient("Ravi")`, which returns `P1` and `P2`. The server asks "Which Ravi?" with both as choices.
3. The receptionist taps `P1`. A tap is applied directly to the state with no model call.
4. The model calls `search_doctors("Mehta")` (returns `D1`), then `check_free_times(D1, date)` (returns `S1`, `S2`, and so on), then `propose_booking(P1, D1, S3)`.
5. The server verifies the draft and replies with a **draft card** and a draft token.
6. The receptionist taps **Send for approval**. `POST /api/v1/ai/actions` creates a pending card that expires in 30 minutes.
7. An admin taps **Approve**. `POST /api/v1/ai/actions/:id/approve` rechecks the slot, saves the appointment and the history row, and flips the card to approved, all in one transaction. The live hub then updates both screens.

### AI endpoints

Mounted only when the assistant is configured. All responses send `Cache-Control: no-store`.

| Method | Path | Roles | Purpose |
|---|---|---|---|
| `GET` | `/api/v1/ai/status` | any signed-in user | Is the assistant available? |
| `POST` | `/api/v1/ai/conversations` | staff; patient when enabled | Start a conversation |
| `GET` | `/api/v1/ai/conversations/:id` | owner | Resume: step, version, last reply |
| `POST` | `/api/v1/ai/conversations/:id/messages` | owner | Send typed text or a tapped choice |
| `POST` | `/api/v1/ai/conversations/:id/committed` | patient owner | After Confirm, match the saved appointment to the draft |
| `DELETE` | `/api/v1/ai/conversations/:id` | owner | End the conversation |
| `POST` | `/api/v1/ai/actions` | admin, receptionist | Send a verified draft for approval |
| `GET` | `/api/v1/ai/actions` | admin (all), receptionist (own) | List cards, newest first |
| `GET` | `/api/v1/ai/actions/:id` | admin or sender | One card |
| `POST` | `/api/v1/ai/actions/:id/approve` | admin, never the sender | Save the change and approve the card |
| `POST` | `/api/v1/ai/actions/:id/reject` | admin, never the sender | Reject the card, with an optional note |
| `POST` | `/api/v1/patients/:id/ai-summary` | doctor | Read-only patient summary (plan 39e) |

Anyone other than the owner who opens a conversation gets `404`.

### Provider layer and resilience

[`src/services/llm/`](src/services/llm):

| File | Job |
|---|---|
| `provider.ts` | The `LlmProvider` interface: `complete(request) → ModelTurn`, plus capability flags (`tools`, `jsonSchema`, `jsonObject`, `thinkingControl`) |
| `cohere.adapter.ts` | Cohere v2 chat. Uses `json_object` mode, because Cohere's JSON Schema mode rejects parts of the envelope. |
| `huggingface.adapter.ts` | OpenAI-compatible router or endpoint, pinned to **one** provider. Removes `<think>` blocks. Used only by the eval today. |
| `turn.ts` | Chooses json_schema or json_object, validates with zod, and makes one repair |
| `resilience.ts` | 20 s overall deadline. One retry on timeout, network error, 429, or 5xx, after a 300–800 ms jittered wait. Circuit breaker: after 5 failures in 60 s, it returns `503 AI_UNAVAILABLE` for 30 s. |

`AI_PROVIDER` accepts only `cohere`. Switching to another provider (for example a Qwen model on Hugging Face) needs four things: the exact model and provider verified, the eval gates in `docs/09-ai-architecture.md` passed, explicit approval, and a reviewed code change. Without `COHERE_API_KEY`, the AI routes answer `503`.

### Evaluation harness

[`eval/`](eval) holds 300 synthetic cases in English, Hindi, and Hinglish (`eval/datasets/*.jsonl`) against a fixed synthetic clinic. It never touches a database.

```bash
npm run eval:ai                                   # offline oracle: free, no network
npm run eval:ai -- --lang=hi --limit=5
COHERE_API_KEY=… npm run eval:ai -- --provider=cohere          # paid run, key in shell only
npm run hf:verify -- --model=<org/model>:<provider>            # is this model/provider live?
```

See [`eval/README.md`](eval/README.md) for options and reports.

---

## Requirements

- Node.js 24.7 or newer. Password hashing uses the built-in `node:crypto` Argon2id API.
- A Supabase Postgres database and the `agentdesk_app` login role from [`sql/000-app-runtime-role.sql`](sql/000-app-runtime-role.sql).
- A Resend API key and a verified sender address. The process will not start without them.
- Optional: `COHERE_API_KEY` for the AI features.

Install dependencies from the repository root (`npm install`). This package is the `backend` workspace.

## Configure

```bash
cp .env.example .env
```

Fill in `.env`. **Never commit it.** Every variable is described in [`.env.example`](.env.example). The main ones:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | `agentdesk_app` connection string. `postgres` and `supabase_admin` are refused. No SSL parameters in the URL. |
| `DATABASE_CA_CERT_PATH` | PEM file for the database CA, relative to `backend/` |
| `JWT_SECRET` | HS256 key, at least 32 bytes (`openssl rand -base64 48`). The AI draft-token key is also derived from it. |
| `RESEND_API_KEY`, `EMAIL_FROM` | Email for password reset and verification |
| `FRONTEND_URL` | Required in production |
| `CLINIC_TIMEZONE` | `Asia/Kolkata` |
| `COHERE_API_KEY`, `COHERE_MODEL` | AI provider (default `command-a-03-2025`). If missing, AI routes return `503`. |
| `AI_PROVIDER` | `cohere` only |
| `AI_PATIENT_ASSISTANT` | `1` opens the patient assistant. Default `0` (`403 AI_SURFACE_NOT_AVAILABLE`). |
| `HF_TOKEN`, `HF_MODEL`, `HF_BASE_URL`, `HF_CAPABILITIES` | Eval and `hf:verify` only. The server doesn't use them. Prefer exporting them in your shell. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Medical-record file storage (optional; set both or neither) |
| `EXTRA_WEB_ORIGINS` | Extra browser origins, comma-separated |

`PORT` defaults to 3000. Access tokens last 15 minutes and refresh tokens 30 days.

## Run

```bash
npm run dev        # http://localhost:3000, reloads on change
npm run build && npm start
```

From the repository root, `npm run dev:backend` does the same as `npm run dev`. If a required variable is missing, the server exits and names the variable, never its value. Wait for `API listening on port 3000`.

### Docker

From the repository root. The image holds only `dist/` and production packages. `backend/.env` is passed in at start, and `backend/certs/` is mounted read-only.

```bash
docker compose up -d --build backend
docker compose logs -f backend
docker compose down
```

### Browser origins

Native apps send no `Origin`. To use the web app from a phone on the same Wi-Fi:

```bash
EXTRA_WEB_ORIGINS=http://192.168.1.7:8081
```

## Check it

```bash
curl http://localhost:3000/api/v1/health          # {"ok":true}
```

Sign up with an email that isn't registered yet:

```bash
curl -sS -X POST http://localhost:3000/api/v1/auth/signup \
  -H 'Content-Type: application/json' \
  -d '{"fullName":"Test Patient","email":"you@example.com","phone":"+919812345678","password":"test-password","confirmPassword":"test-password"}'
```

Then call `GET /api/v1/auth/me` with `Authorization: Bearer <accessToken>`. Postman collections are in [`postman/`](../postman).

## API overview

Base path `/api/v1`:

| Module | Path | Main roles |
|---|---|---|
| Auth | `/auth` (signup, signin, refresh, logout, me, password reset, email verification) | public / signed in |
| Doctors | `/doctors`, `/doctors/me`, `/doctors/:id/schedule` | any signed in; admin edits |
| Patients | `/patients`, `/patients/me`, `/patients/:id/appointments` | front desk, patient, doctor |
| Appointments | `/appointments`, `/appointments/mine`, `/:id/reschedule`, `/:id/cancel`, `/:id/status` | staff, patient, doctor |
| Change requests | `/change-requests` (doctor asks; admin reviews; patient confirms) | admin, doctor, patient |
| Favourite doctors | `/patients/me/favourite-doctors` | patient |
| Notifications | `/notifications` | any signed in |
| Prescriptions | `/prescriptions` | doctor, patient |
| Medical records | `/medical-records` | patient, doctor |
| Staff accounts | `/staff` | admin |
| AI | `/ai/...` (see [AI endpoints](#ai-endpoints)) | by surface |

## Database

- Drizzle models in [`src/models/`](src/models) define the tables. Hand-written migrations are in [`sql/`](sql), `000` to `011`, applied in order. `011-ai-assistant.sql` adds the AI tables (`ai_conversations`, `ai_requests`, and the `ai_actions` card columns). Check `sql/check-011-prerequisites.sql` first.
- The database generates the IDs, and tables link through foreign keys. Table list: [`docs/02-er-diagram.md`](../docs/02-er-diagram.md).
- The runtime role `agentdesk_app` can log in. It is not a superuser and does not bypass row-level security. TLS uses the pinned CA.
- `dev-*.sql` files are for demo data only.

## Tests

```bash
npm test             # unit and API tests with in-memory fakes; no Postgres, no network
npm run typecheck
npm run test:pg      # Postgres tests (test/pg), staging database only
```

AI tests cover the decision engine, normalizer, handles, draft tokens, replies, adapters, resilience, conversations, cards, and the patient flow (`test/ai-*.test.ts`, `test/llm-*.test.ts`). The scripted model is `test/helpers/fake-llm-provider.ts`.

## Layout

```
src/index.ts              start-up: env, database pool, AI provider, sweepers, HTTP server
src/app.ts                middleware order and route mounting
src/server.ts             HTTP + live WebSocket server, graceful shutdown
src/config/               env rules (env.ts, llm-env.ts), Postgres pool, schema check
src/middleware/           authenticate (JWT), protect (role + zod), validate
src/common/               CORS list, error handling, response envelope, shared schemas
src/models/               Drizzle tables
src/modules/<feature>/    routes → controller → service → repository
src/modules/ai/           assistant (normalize, envelope, decision, flow, replies),
                          approval cards (actions.*), retention, patient summary, tools/
src/services/llm/         LlmProvider interface, Cohere and Hugging Face adapters, resilience
src/services/cohere.ts    Cohere transport (also used by the doctor summary)
eval/                     AI evaluation harness and datasets
sql/                      migrations 000–011 and dev seed scripts
test/                     node:test suites, fakes in test/helpers
```

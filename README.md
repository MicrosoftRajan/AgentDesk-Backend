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
2. **CORS**: only the origins listed in `CORS_ALLOWED_ORIGINS`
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

## AI high-level architecture

### Design principles

1. **The AI parses and plans. It never executes.** The model turns a message into a structured decision: an intent, entities, and the next step. Server code decides what runs, and only a person's tap on a dedicated endpoint changes a record.
2. **The server writes every word the user sees.** Replies come from templates in English, Hindi, or Hinglish, filled with verified data. The model has no free-text output, so it can never say "booked" when nothing was booked.
3. **The model sees handles, not data.** It sees `P1`, `D1`, `A1`, and `S1`, never database IDs, phone numbers, emails, dates of birth, or notes.
4. **AI changes follow the same rules as manual ones.** AI reads go through the existing services, and AI writes go through the existing appointment writer, so every access check and slot check still runs.
5. **The provider can be swapped, and Cohere is the default.** One interface sits in front of every model. A switch needs a passing eval and explicit approval.
6. **Nothing personal stays on the device or in logs.** The transcript lives in app memory only. The server stores workflow state (step, intent, handles), never message text, and deletes it after 24 hours.

### System context

```mermaid
flowchart LR
  subgraph Users
    R[Receptionist / Admin]
    P[Patient]
    D[Doctor]
  end
  subgraph App["Expo app (iOS · Android · Web)"]
    SA[Staff Ask AI layer]
    AP[Approvals / My requests]
    PA[Patient assistant screen]
    DS[Doctor Ask AI summary]
    BK[Existing booking sheets]
  end
  subgraph Server["Express API (trust boundary)"]
    GW[Guards: CORS → rate limit → JWT → role → zod]
    AIM[AI module]
    DOM[Domain services<br/>patients · doctors · appointments]
    WR[Appointment writer]
    LIVE[Live hub]
  end
  LLM[LLM provider<br/>Cohere · default]
  DB[(Supabase Postgres)]

  R --> SA & AP
  P --> PA & BK
  D --> DS
  SA & AP & PA & DS & BK -- HTTPS + Bearer --> GW
  GW --> AIM & DOM
  AIM -- redacted, handle-only prompt --> LLM
  AIM -- read tools --> DOM
  AIM -- approved card --> WR
  BK --> WR
  DOM & WR --> DB
  AIM --> DB
  WR -- after commit --> LIVE -- WebSocket --> App
```

**Trust boundary:** only this server talks to the model and to the database. The app holds no AI key and makes no database connection.

### Six layers

```mermaid
flowchart TB
  subgraph L1["1 · Experience (frontend)"]
    direction LR
    F1[Assistant UIs<br/>staff · patient]
    F2[Draft cards · Confirm · Approvals]
    F3[Live session client<br/>in-memory transcript]
  end
  subgraph L2["2 · AI API (modules/ai)"]
    direction LR
    A1[Conversations API]
    A2[Approval cards API]
    A3[Patient summary API]
  end
  subgraph L3["3 · Orchestration"]
    direction LR
    O1[Normalizer<br/>language · dates · times]
    O2[Orchestrator loop<br/>≤ 4 model rounds]
    O3[Decision engine<br/>pure code]
    O4[Reply templates<br/>en · hi · hinglish]
  end
  subgraph L4["4 · Tools"]
    direction LR
    T1[Registry + role allow-list]
    T2[Handle table<br/>P/D/A/S ↔ real IDs]
    T3[5 read tools]
    T4[3 draft tools]
  end
  subgraph L5["5 · Model gateway (services/llm)"]
    direction LR
    M1[LlmProvider interface]
    M2[Resilience<br/>deadline · retry · circuit breaker]
    M3[Cohere adapter]
    M4[Hugging Face adapter<br/>eval only]
  end
  subgraph L6["6 · Domain & data"]
    direction LR
    D1[Existing services + free-slot engine]
    D2[Appointment writer<br/>one transaction + history]
    D3[(ai_conversations · ai_requests<br/>ai_actions · ai_summary_requests)]
  end
  L1 --> L2 --> L3
  L3 --> L4 --> L6
  L3 --> L5
  L2 --> L6
```

| Layer | Responsibility | Key code |
|---|---|---|
| 1 · Experience | Shows answers, choices, and draft cards. Keeps the transcript in memory only. | Frontend repo: `src/shared/assistant/`, `src/features/staff/assistant/`, `src/features/patients/assistant/` |
| 2 · AI API | Auth-guarded routes under `/api/v1/ai`, ownership checks, `Cache-Control: no-store` | [`assistant.routes.ts`](src/modules/ai/assistant.routes.ts), [`actions.routes.ts`](src/modules/ai/actions.routes.ts) |
| 3 · Orchestration | Normalizes input, calls the model, decides the next step, builds the reply | [`assistant.service.ts`](src/modules/ai/assistant.service.ts), [`assistant.normalize.ts`](src/modules/ai/assistant.normalize.ts), [`assistant.decision.ts`](src/modules/ai/assistant.decision.ts), [`assistant.replies.ts`](src/modules/ai/assistant.replies.ts) |
| 4 · Tools | Lists the tools, limits them by role, maps handles to real records | [`tools/`](src/modules/ai/tools) |
| 5 · Model gateway | Hides which provider is used. Validates JSON, handles timeouts, retries, and outages. | [`services/llm/`](src/services/llm) |
| 6 · Domain & data | Applies the existing business rules, computes free slots, writes in one transaction, and keeps the audit tables | `modules/appointments`, `modules/doctors`, [`sql/011-ai-assistant.sql`](sql/011-ai-assistant.sql) |

### One message, end to end

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant App
  participant API as AI API
  participant ORC as Orchestrator
  participant LLM as LLM provider
  participant T as Read tools / services
  participant DB as Postgres

  U->>App: "Kal 4 baje Dr Mehta free hai?"
  App->>API: POST /ai/conversations/:id/messages
  API->>ORC: caller (from JWT) + text
  ORC->>ORC: normalize: kal → date, 4 baje → 16:00, lang = hinglish
  ORC->>DB: load conversation state (owner + version)
  loop up to 4 rounds
    ORC->>LLM: role prompt + handles + state
    LLM-->>ORC: envelope {intent, entities, next}
    ORC->>ORC: decision engine: read / fill / retry / refuse / settle
    ORC->>T: search_doctors → D1, check_free_times(D1) → S1..Sn
    T->>DB: existing queries, existing access checks
  end
  ORC->>DB: save state (version+1), ai_requests metrics (no text)
  ORC-->>App: template reply + choices (handles)
  App-->>U: answer / question / draft card
```

### From draft to saved change

There are two paths. Neither lets the model change a record.

```mermaid
flowchart LR
  DR[Verified draft<br/>propose_booking / reschedule / cancel]
  DR -->|staff| TK[Signed draft token<br/>10 min, version-bound]
  TK --> CARD[POST /ai/actions<br/>pending card · 30 min expiry]
  CARD --> ADM{Admin<br/>not the sender}
  ADM -->|approve| W[Writer: recheck slot →<br/>appointment + history + card<br/>in ONE transaction]
  ADM -->|reject| X[Card rejected<br/>nothing changes]
  CARD -->|no decision| EXP[Sweeper marks expired]
  DR -->|patient| CF[Patient taps Confirm]
  CF --> API[Normal appointment API<br/>same as manual flow]
  API --> W2[Writer: recheck + history]
  API --> CM[POST /ai/conversations/:id/committed<br/>match result to draft]
  W & W2 --> LIVE[Live event → other screens]
```

### Data and storage

| Store | Contents | Lifetime |
|---|---|---|
| App memory | Visible transcript | Until the screen closes |
| `ai_conversations` | One row per user and surface: step, intent, resolved handles, version. **No message text.** | Deleted 24 h after last activity |
| `ai_requests` | Metrics per turn: provider, model, tokens, latency, outcome. **No text.** | 90 days |
| `ai_actions` | Approval cards: draft, sender, decision, decider, note | Kept as an audit record; pending cards expire after 30 min |
| `action_history` | Every saved change, including `approvedBy` and `aiActionId` | Permanent |
| `ai_summary_requests` | Audit of doctor summary requests (the summary itself is never saved) | Permanent |

### Cross-cutting concerns

**Security**
- Keys (`COHERE_API_KEY`, `HF_TOKEN`) exist only in the server's env.
- User text and tool results are passed to the model as data, never as instructions.
- No tool writes, and no confirmation can come from typed text.
- zod checks every route and every tool argument.

**Privacy**
- The model receives handles only. Patient names go only to front-desk `find_patient` results.
- Hugging Face must be pinned to one provider, with no failover between providers.

**Reliability**
- Each message has a 20 s deadline.
- A failed call is retried once, and only on timeout, network error, 429, or 5xx.
- A bad envelope gets one repair attempt.
- After 5 failures in 60 s, the circuit breaker opens and returns `503 AI_UNAVAILABLE` for 30 s. The app never falls back to demo data.

**Observability**
- Logs hold error codes, counts, and timings, written to `ai_requests`.
- Commands, prompts, model replies, names, and phone numbers are never logged.

**Quality**
- An eval harness runs 300 synthetic cases in English, Hindi, and Hinglish ([`eval/`](eval)).

### Deployment view

```mermaid
flowchart LR
  subgraph Client
    IOS[iOS] & AND[Android] & WEB[Web :8081]
  end
  subgraph Host["Docker: backend container"]
    EX[Express API + WebSocket]
    SW[Sweepers<br/>retention 15 min · cards 1 min]
  end
  CO[(Cohere API)]
  SB[(Supabase Postgres<br/>agentdesk_app role, TLS pinned CA)]
  Client -- HTTPS / WSS --> EX
  EX -- HTTPS --> CO
  EX & SW -- TLS --> SB
```

The rate limits and the circuit breaker are kept in memory, which assumes a single backend instance (true today). Scaling to several instances would need a shared store.

### What comes next

| Next | What changes | What stays |
|---|---|---|
| **70f** Doctor assistant | Opens the `doctor` surface with read tools only | Doctors' own changes still go through change requests |
| **Provider switch** (e.g. Qwen on Hugging Face) | Changes `AI_PROVIDER` and the adapter configuration, after the eval passes and you approve | Envelope, tools, templates, guards |
| **70h** Voice | Adds speech-to-text and text-to-speech adapters on the server. The transcript is shown for editing before sending. | Same orchestrator and rules |
| **RAG** (only if clinic FAQ or policy docs exist) | Adds pgvector in the same Supabase database and a read-only `search_clinic_info` tool | Retrieved text never grants tools |
| **Notifications** | Push and WhatsApp/SMS after a save (not built yet) | A failed send never undoes a save |

---

## AI workflow

The sections below zoom into layers 2–5 above: what each surface does, how one message moves through the code, and the endpoints.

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
| `POST` | `/api/v1/patients/:id/ai-question` | doctor | A question about the patient's record, answered with lines of it (plan 99). Only with `AI_DOCTOR_PROVIDER=local` |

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

Install dependencies in this folder (`npm install`). The backend has its own `package-lock.json` (plan 76).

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
| `AI_PATIENT_PROVIDER` | Which model reads patients' messages: `cohere` (default) or `local`. `local` is for development with made-up data; it is refused in production, with `ASR_URL`, with a database that isn't on this computer, and together with `AI_STAFF_PROVIDER=local`. |
| `AI_DOCTOR_PROVIDER` | The same for a doctor's Ask AI: `cohere` (default) or `local`, with the same refusals. `local` also opens questions about the patient. Only one of the three can be `local`. |
| `HF_TOKEN`, `HF_MODEL`, `HF_BASE_URL`, `HF_CAPABILITIES` | Eval and `hf:verify` only. The server doesn't use them. Prefer exporting them in your shell. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Medical-record file storage (optional; set both or neither) |
| `CORS_ALLOWED_ORIGINS` | **Required.** Browser origins for CORS and the live WebSocket, comma-separated, no path, never `*` |
| `TRUST_PROXY_HOPS` | Optional, 0–5, default 0. The exact number of reverse proxies in front of the server. 0 ignores `X-Forwarded-For`; too high lets clients choose their own address |

`PORT` defaults to 3000. Access tokens last 15 minutes and refresh tokens 30 days.

## Run

```bash
npm run dev        # http://localhost:3000, reloads on change
npm run build && npm start
```

From the repository root, `npm run dev:backend` does the same as `npm run dev`. If a required variable is missing, the server exits and names the variable, never its value. Wait for `API listening on port 3000`.

### Docker

From the repository root. The image builds from `backend/` alone, with its own lockfile (plan 76). No frontend file enters it, and `.dockerignore` is an allow-list. The image holds only `dist/` and production packages. `backend/.env` is passed in at start, and `backend/certs/` is mounted read-only at `/app/certs`. `config/env.ts` resolves `DATABASE_CA_CERT_PATH` from `/app`, so keep that value relative (`certs/…`). To build only the image, run `docker build -t agentdesk-backend ./backend`.

Starting the container connects to the hosted database.

```bash
docker compose up -d --build backend
docker compose logs -f backend
docker compose down
```

### Browser origins

`CORS_ALLOWED_ORIGINS` is the only list (plan 75). There is no built-in default: if it is missing or empty, the server refuses to start. Native apps send no `Origin`, so they don't need an entry.

```bash
# Local development
CORS_ALLOWED_ORIGINS=http://localhost:8081,http://127.0.0.1:8081
# Deployed: your real web origin(s)
CORS_ALLOWED_ORIGINS=https://app.example.com
```

To test the web app from a phone on the same Wi-Fi, add `http://<mac-lan-ip>:8081` in your local `.env` only. Never add it to a deployed configuration. The old `EXTRA_WEB_ORIGINS` variable is refused at startup.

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
| Staff accounts | `/staff`, `/staff/:id/disable`, `/staff/:id/enable` | admin |
| AI | `/ai/...` (see [AI endpoints](#ai-endpoints)) | by surface |

## Database

- Drizzle models in [`src/models/`](src/models) define the tables. Hand-written migrations are in [`sql/`](sql), `000` to `012`, applied in order. `012-account-security.sql` (plan 82) adds account disabling, token versions and `security_events`; the server refuses to start without it. `011-ai-assistant.sql` adds the AI tables (`ai_conversations`, `ai_requests`, and the `ai_actions` card columns). Check `sql/check-011-prerequisites.sql` first.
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

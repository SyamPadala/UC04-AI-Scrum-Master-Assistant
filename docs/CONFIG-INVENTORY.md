# Configuration inventory — every setting in the project

Taken from the code on 25 Nov 2026 (src/config/env.ts, scripts/, src/types.ts,
.env.example). Purpose: decide what moves to a separate configuration app.

**Where it lives today:** `.env` on the laptop → copied into Cloud Run by the
deploy script (secrets as Secret Manager references) · per-team settings in
Firestore, edited on the admin page · a few values hard-coded in the deploy script.

🔒 = secret (password, key or token).

---

## 1. Infrastructure — where and how the app runs

| Setting | Today | Notes |
|---|---|---|
| `GCP_PROJECT_ID` | api-project-631634995359 | Required at start-up even when not on Firestore |
| `GOOGLE_APPLICATION_CREDENTIALS` 🔒 | path to service-account-key.json | Laptop only; empty on Cloud Run |
| `DB_PROVIDER` | firestore | firestore / memory |
| `FIRESTORE_DATABASE` | (default) | |
| `CLOUD_RUN_REGION` | asia-south1 | Deploy script |
| `CLOUD_RUN_SERVICE` | scrum-assistant | Deploy script |
| `CLOUD_RUN_SECRETS` | secret-manager | Secrets as vault references vs plain values |
| CPU / memory | 1 CPU / 512 MiB | Hard-coded in deploy script |
| Instances min / max | 0 / 2 | Hard-coded in deploy script |
| Request timeout | 300 s | Hard-coded in deploy script |
| `PORT` | 8080 (set by Cloud Run) | |
| `NODE_ENV` | production | |
| `PUBLIC_BASE_URL` | the Cloud Run address | Must match the Entra sign-in redirect |
| Scheduler interval | every 5 min → `/tick` | Set in Cloud Scheduler, not in code |
| `TICK_SHARED_SECRET` 🔒 | | Stops strangers firing jobs |
| Alert policies (4) | Cloud Monitoring | Created by scripts/alerts.mjs; e-mail to `ADMIN_USER_IDS` |

## 2. Platform connections — the outside systems we talk to

**Microsoft 365**

| Setting | Notes |
|---|---|
| `M365_TENANT_ID` | Required |
| `BOT_APP_ID`, `BOT_APP_PASSWORD` 🔒 | Teams bot registration |
| `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET` 🔒 | Entra app for Graph (SharePoint, Excel, mail, users) |
| `SUMMARY_SENDER_USER_ID` | Mailbox the summary e-mail is sent from |
| Bot messaging endpoint | Set in the Azure bot registration, points at `PUBLIC_BASE_URL` |

**Jira (one site for the whole deployment)**

| Setting | Notes |
|---|---|
| `JIRA_BASE_URL` | |
| `JIRA_EMAIL`, `JIRA_API_TOKEN` 🔒 | The assistant's Jira login |
| `JIRA_STORY_POINTS_FIELD` | customfield_10016 on our site |
| `JIRA_PROJECT_KEY`, `JIRA_BOARD_ID`, `JIRA_STANDUP_ISSUE_KEY` | Fallbacks; each team now picks its own project on the admin page |

## 3. AI

| Setting | Default | Notes |
|---|---|---|
| `LLM_PROVIDER` | gemini | gemini / anthropic (vertex not built) |
| `LLM_MODEL` | | Summary agent's model |
| `AGENT1_MODEL` | gemini-3.5-flash | Update agent's model |
| `GEMINI_API_KEY` 🔒, `ANTHROPIC_API_KEY` 🔒 | | |
| `LLM_LIVE` | false (deploy sets it via `CLOUD_RUN_LLM_LIVE`) | Master switch for spending |
| `LLM_CACHE`, `LLM_CACHE_PATH` | true, ./.llm-cache | Dev/eval only |
| `LLM_MAX_CALLS_PER_DAY` | 200 | Daily spending ceiling |
| `LLM_USAGE_SCOPE` | (empty) | 'eval' for test runs |
| `AGENT1_MAX_TOOL_ITERATIONS` / `_TIMEOUT_MS` / `_MAX_RETRIES` / `_MAX_INPUT_CHARS` | 3 / 20000 / 2 / 4000 | |
| `AGENT2_MAX_TOOL_ITERATIONS` / `_TIMEOUT_MS` / `_MAX_RETRIES` | 4 / 45000 / 2 | |
| `STALE_PROGRESS_DAYS` | 2 | Days without progress = "at risk" in the summary |

## 4. Application behaviour — same for every team

| Setting | Default | Notes |
|---|---|---|
| `DRY_RUN` | false in production | Log instead of sending |
| `DEFAULT_TIMEZONE` | Asia/Kolkata | For new teams |
| `BLOCKER_ALERT_DEDUPE` | true | One alert per blocker per day |
| `APPROVAL_REMINDER_MINUTES` | 30 | Chase waiting approvals before the summary |
| `HANDOFF_ENABLED` | off | |
| `ADMIN_USER_IDS` | | Who may manage every team |
| `ADMIN_SESSION_SECRET` 🔒 | | Signs the admin login cookie |
| `ADMIN_SESSION_HOURS` | 8 | |

## 5. Team settings — per team, already on the admin page (Firestore `teams`)

Name · active · timezone · stand-up time · grace minutes (follow-up) · summary time ·
working days · members (+ Jira account link) · Scrum Master · flag rule (missed
days / window) · tracker (SharePoint list / Excel workbook / Jira comments) ·
stakeholder channel + e-mails · Teams team · Jira project + board.

## 6. Left over — no longer used (clean up)

| Setting | Why |
|---|---|
| `TEAMS_TEAM_ID`, `STAKEHOLDER_CHANNEL_ID` | Still **required** at start-up but nothing reads them (per team now) |
| `SHAREPOINT_SITE_ID`, `SHAREPOINT_LIST_ID` | Still **required**, used only by the smoke test (per team now) |
| `EXCEL_DRIVE_ID`, `EXCEL_ITEM_ID`, `EXCEL_WORKSHEET` | Never read; Excel is per team since 25 Nov |
| `ADO_ORG_URL`, `ADO_PROJECT`, `ADO_PAT` | Azure DevOps is out of scope |
| `DEFAULT_GRACE_MINUTES`, `SEND_CONCURRENCY`, `MOCK_TRACKER_PATH`, `M365_TENANT_DOMAIN` | In .env.example, never read by the app |
| `HABITUAL_THRESHOLD`, `HABITUAL_WINDOW_DAYS` | Only the seed script; real values are per team |

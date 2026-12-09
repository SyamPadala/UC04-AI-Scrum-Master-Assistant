# Move from Google Cloud (GCP) to AWS — checklist

Started 25 Nov 2026. Work top to bottom; tick each line when done.
Rule: no code until the spec for this move is approved (step 2).

## What moves

| Today on Google Cloud | Job | On AWS (proposed) |
|---|---|---|
| Cloud Run | runs the app (bot, /tick, admin page) | ECS Fargate *or* App Runner — decision D2 |
| Firestore | team settings, run log, participation, usage | DynamoDB — decision D1 |
| Cloud Scheduler | calls /tick every 5 minutes | EventBridge Scheduler |
| Secret Manager | passwords and keys | AWS Secrets Manager |
| Cloud Build + Artifact Registry | builds the app image | Docker build on the laptop + ECR (image store) |
| Cloud Monitoring alerts (4) | e-mails the admin when something fails | CloudWatch alarms + SNS e-mail |
| Gemini API key | the AI | unchanged — decision D3 |

Not moving: Teams, Microsoft Graph, SharePoint/Excel trackers, Jira, the Azure bot
registration. Only the addresses that point at the app change.

## 1. Decisions (before anything else)

- [ ] **D1 Database** — DynamoDB (recommended: AWS's nearest match to Firestore, no server to run, free at our size). Means a new database adapter in the code.
- [ ] **D2 Where the app runs** — App Runner (gives an https address out of the box, closest to Cloud Run) vs ECS Fargate (needs a load balancer, and a domain name + certificate for https). Check App Runner is still open to new accounts in our region before choosing it.
- [ ] **D3 AI** — keep Gemini as is (recommended; it is just an internet call) or move to a model on AWS Bedrock (new adapter + eval re-run).
- [ ] **D4 Data** — copy today's Firestore data across (recommended: keeps teams, Scrum Masters and Teams chat links, so nobody re-installs) or start empty.
- [ ] **D5 Region** — ap-south-1 Mumbai (same as today's asia-south1).
- [ ] **D6 Domain** — use AWS's own address, or a domain of ours (needed for Fargate).

## 2. Spec

- [ ] Write SPEC for the AWS move (hosting, database adapter, deploy, scheduler, alerts, data copy, rollback).
- [ ] Approved by the user.

## 3. AWS account

- [ ] AWS account ready; billing alert set (e.g. $10).
- [ ] Region chosen (D5).
- [ ] A deploy user/role for the laptop with only the rights the deploy needs.
- [ ] A runtime role for the app: read its secrets, read/write its DynamoDB tables, write logs.

## 4. Code changes (after spec approval)

- [ ] DynamoDB adapter beside the Firestore one (`DB_PROVIDER=dynamodb`), same behaviour incl. the "run each job once" lock.
- [ ] Tests for the adapter; full suite green.
- [ ] Config: Google project id no longer required when not on Firestore.
- [ ] Deploy script for AWS: build image → push to ECR → update the service → health check.
- [ ] Alerts script for CloudWatch (same 4 alerts).
- [ ] One-off data copy script: Firestore → DynamoDB (settings and metadata only — no update text, as today).

## 5. Build the AWS side

- [ ] ECR repository for the image.
- [ ] Secrets in Secrets Manager (bot, Graph, Gemini, Jira, tick secret, admin session secret).
- [ ] DynamoDB tables.
- [ ] App service (D2) with its https address; `/health` answers.
- [ ] Logs visible in CloudWatch.

## 6. Test on AWS before switching (GCP still live)

- [ ] Deploy with `DRY_RUN=true` and the scheduler off.
- [ ] Copy data (step 4 script); check both teams show on the AWS admin page.
- [ ] Add the AWS address as a second sign-in redirect in Entra; admin login works.
- [ ] Call /tick by hand: jobs run, nothing is sent (dry run).

## 7. Switch over (quiet time, outside any team's stand-up window)

- [ ] Pause Cloud Scheduler on GCP.
- [ ] Final data copy.
- [ ] Azure bot registration: messaging endpoint → AWS address.
- [ ] `PUBLIC_BASE_URL` → AWS address; `DRY_RUN=false`; redeploy.
- [ ] Turn on EventBridge Scheduler (every 5 minutes → /tick with the secret).
- [ ] Run the alerts script on AWS.

## 8. Check it works

- [ ] Run the test-case workbook (docs/test-cases/UC04-FR-Test-Cases.xlsx) against AWS.
- [ ] One full normal day: reminder, follow-up, summary, participation all ran once.

**Rollback** (until step 9): point the bot endpoint back to Cloud Run and resume Cloud Scheduler.

## 9. Shut down GCP (after ~1 week of clean running)

- [ ] Export Firestore as a backup.
- [ ] Delete Cloud Run service, Cloud Scheduler job, alert policies, secrets.
- [ ] Remove the old redirect address from Entra.
- [ ] Keep the Gemini API key (if D3 = keep Gemini).

## 10. Docs

- [ ] CLAUDE.md stack + deploy line, POC-Plan, SETUP-GUIDE, OPEN-ITEMS.

import { Firestore } from '@google-cloud/firestore'
import { config } from '../config/env.js'
import type {
  ApprovalRequest, BotTeam, ConfigChange, JobType, NonResponderFlag, ParticipationRecord, RunLog, RunOutcome, ScrumMaster, TeamConfig
} from '../types.js'
import type { ClaimOutcome, LlmCallRecord, LlmDayUsage, Store } from './types.js'

/**
 * Firestore holds configuration, conversation references and run metadata only.
 * Update content lives in the team's tracker — never here. This is the Privacy
 * NFR and a violation is a build error, not a preference.
 */
let client: Firestore | undefined

/** Connected on first use, so a run on another adapter never opens Firestore (M17). */
function db (): Firestore {
  client ??= new Firestore({
    projectId: config.gcp.projectId,
    databaseId: config.gcp.firestoreDatabase,
    ...(config.gcp.credentialsPath === '' ? {} : { keyFilename: config.gcp.credentialsPath })
  })
  return client
}

export async function firestoreReachable (): Promise<boolean> {
  try {
    await db().collection('teams').limit(1).get()
    return true
  } catch {
    return false
  }
}

export async function activeTeams (): Promise<TeamConfig[]> {
  const snapshot = await db().collection('teams').where('active', '==', true).get()
  return snapshot.docs.map((doc) => doc.data() as TeamConfig)
}

/**
 * Finds the team a person belongs to (FR-10).
 *
 * A one-to-one Teams message carries no team, so the roster is what resolves
 * it. A person in no team, or in two, is a configuration error and is reported
 * as such rather than guessed at.
 */
export async function teamForMember (memberId: string): Promise<TeamConfig | undefined> {
  const snapshot = await db().collection('teams').get()
  const matches = snapshot.docs
    .map((doc) => doc.data() as TeamConfig)
    .filter((team) => team.members.some((m) => m.memberId === memberId))

  if (matches.length > 1) {
    throw new Error(
      `${memberId} is on more than one team (${matches.map((t) => t.name).join(', ')}); rosters must not overlap`
    )
  }
  return matches[0]
}

/**
 * Finds the team whose stakeholder channel this is (FR-08, FR-10).
 *
 * Matched on the configured channel id, so the assistant seeing a message in
 * some other channel cannot make it that team's summary destination.
 */
export async function teamForChannel (channelId: string): Promise<TeamConfig | undefined> {
  const snapshot = await db().collection('teams').get()
  return snapshot.docs
    .map((doc) => doc.data() as TeamConfig)
    .find((team) => (team.stakeholders.channelId ?? '') === channelId)
}

export async function getTeam (teamId: string): Promise<TeamConfig | undefined> {
  const doc = await db().collection('teams').doc(teamId).get()
  return doc.exists ? (doc.data() as TeamConfig) : undefined
}

export async function saveTeam (team: TeamConfig): Promise<void> {
  await db().collection('teams').doc(team.teamId).set(team)
}

/** Stores the reference that lets the app message this person directly. */
export async function saveConversationRef (
  teamId: string, memberId: string, displayName: string | undefined, reference: string
): Promise<void> {
  const ref = db().collection('teams').doc(teamId)
  await db().runTransaction(async (tx) => {
    const doc = await tx.get(ref)
    if (!doc.exists) return
    const team = doc.data() as TeamConfig
    const existing = team.members.find((m) => m.memberId === memberId)
    if (existing === undefined) {
      team.members.push({ memberId, displayName: displayName ?? 'Unknown', conversationRef: reference })
    } else {
      existing.conversationRef = reference
      // Some Teams events carry no sender name; keeping the stored one stops
      // the roster, alerts and summary showing "Unknown".
      if (displayName !== undefined && displayName !== '') existing.displayName = displayName
    }
    tx.set(ref, team)
  })
}

/**
 * The team's Scrum Master and their chat (SPEC-008 10f–10g).
 *
 * The chat is stored once per person in `scrumMasters/`, because one person
 * may run several teams. A team migrated from the old model may still have its
 * Scrum Master on the roster; that entry is used when nothing else is stored.
 */
export async function scrumMasterOf (team: TeamConfig): Promise<ScrumMaster | undefined> {
  if ((team.scrumMasterId ?? '') === '') return undefined
  const doc = await db().collection('scrumMasters').doc(team.scrumMasterId).get()
  const stored = doc.exists ? doc.data() as Partial<ScrumMaster> : undefined
  const legacy = team.members.find((m) => m.memberId === team.scrumMasterId)
  const reference = (stored?.conversationRef ?? '') !== '' ? stored?.conversationRef : legacy?.conversationRef
  const email = stored?.email ?? team.scrumMasterEmail ?? legacy?.email
  const scrumMaster: ScrumMaster = {
    memberId: team.scrumMasterId,
    displayName: stored?.displayName ?? team.scrumMasterName ?? legacy?.displayName ?? 'Scrum Master'
  }
  if (email !== undefined) scrumMaster.email = email
  if (reference !== undefined && reference !== '') scrumMaster.conversationRef = reference
  return scrumMaster
}

/** Stores a Scrum Master's chat, for every team they run (10g). No update content. */
export async function saveScrumMasterRef (memberId: string, displayName: string | undefined, reference: string): Promise<void> {
  await db().collection('scrumMasters').doc(memberId).set({
    memberId,
    ...(displayName === undefined || displayName === '' ? {} : { displayName }),
    conversationRef: reference,
    seenAt: new Date()
  }, { merge: true })
}

/** Forgets a Scrum Master's chat after Teams says it is gone (10e), wherever it was kept. */
export async function forgetScrumMasterChat (team: TeamConfig): Promise<void> {
  await db().collection('scrumMasters').doc(team.scrumMasterId).set({ conversationRef: '' }, { merge: true })
  await clearConversationRef(team.teamId, team.scrumMasterId)
}

/** Every team this person is Scrum Master of (10g). */
export async function teamsRunBy (memberId: string): Promise<TeamConfig[]> {
  if (memberId === '') return []
  const snapshot = await db().collection('teams').where('scrumMasterId', '==', memberId).get()
  return snapshot.docs.map((doc) => doc.data() as TeamConfig)
}

/**
 * Forgets a member's chat after Teams says it no longer exists (SPEC-008 10e).
 *
 * Keeping a dead reference made every send to that person fail quietly while
 * the page still said "Can be messaged". Cleared, the page says App not
 * installed, and their next message to the assistant stores a fresh one.
 */
export async function clearConversationRef (teamId: string, memberId: string): Promise<void> {
  const ref = db().collection('teams').doc(teamId)
  await db().runTransaction(async (tx) => {
    const doc = await tx.get(ref)
    if (!doc.exists) return
    const team = doc.data() as TeamConfig
    const member = team.members.find((m) => m.memberId === memberId)
    if (member === undefined || (member.conversationRef ?? '') === '') return
    delete member.conversationRef
    tx.set(ref, team)
  })
}

function runId (teamId: string, localDate: string, jobType: JobType): string {
  return `${teamId}_${localDate}_${jobType}`
}

/**
 * Claims a job for this team, date and job type.
 *
 * Returns false if it is already claimed. /tick fires the same window more than
 * once, so the claim must be atomic — a read followed by a write would let two
 * overlapping ticks both decide the job had not run.
 */
export async function claimRun (teamId: string, localDate: string, jobType: JobType): Promise<boolean> {
  const ref = db().collection('runs').doc(runId(teamId, localDate, jobType))
  try {
    await db().runTransaction(async (tx) => {
      const doc = await tx.get(ref)
      if (doc.exists) throw new Error('already-claimed')
      tx.create(ref, {
        teamId, jobType, localDate, outcome: 'claimed', startedAt: new Date()
      })
    })
    return true
  } catch {
    return false
  }
}

/**
 * Records the outcome.
 *
 * The log is a separate document from the claim on purpose. Writing the log
 * back onto the claim would re-create a claim that a failure had just
 * released, and the job would never be retried.
 */
export async function completeRun (
  teamId: string, localDate: string, jobType: JobType,
  outcome: RunOutcome, startedAt: Date, detail?: string
): Promise<void> {
  const entry: RunLog = {
    teamId, jobType, localDate, outcome, startedAt,
    durationMs: Date.now() - startedAt.getTime(),
    ...(detail === undefined ? {} : { detail })
  }
  await db().collection('runLogs').add(entry)

  const claim = db().collection('runs').doc(runId(teamId, localDate, jobType))
  const doc = await claim.get()
  if (doc.exists) await claim.update({ outcome })
}

/**
 * Records the outcome of a job run by hand with the `run` command.
 *
 * Touches no claim: a manual run must neither use up the scheduled job nor
 * close the stand-up. Marked `trigger: 'manual'` so the status card, which
 * reports the scheduled cycle, can leave it out.
 */
export async function logManualRun (
  teamId: string, localDate: string, jobType: JobType,
  outcome: RunOutcome, startedAt: Date, detail?: string
): Promise<void> {
  const entry: RunLog = {
    teamId, jobType, localDate, outcome, startedAt,
    durationMs: Date.now() - startedAt.getTime(),
    trigger: 'manual',
    ...(detail === undefined ? {} : { detail })
  }
  await db().collection('runLogs').add(entry)
}

/**
 * Releases a claim so a later tick retries the job.
 *
 * Used when a job threw before completing: without this the day's reminder
 * would be marked as done and never sent.
 */
export async function releaseRun (teamId: string, localDate: string, jobType: JobType): Promise<void> {
  await db().collection('runs').doc(runId(teamId, localDate, jobType)).delete()
}

export async function saveParticipation (record: ParticipationRecord): Promise<void> {
  await db().collection('participation')
    .doc(`${record.teamId}_${record.localDate}`)
    .set(record)
}

/**
 * The most recent days of participation for a team, newest first.
 *
 * Fetched by document name rather than with a where+orderBy query: that
 * combination needs a composite index, and the document id already encodes
 * team and date, so the ids can simply be computed.
 */
export async function recentParticipation (
  teamId: string, days: number, timeZone: string, endingOn: Date = new Date()
): Promise<ParticipationRecord[]> {
  const dates: string[] = []
  for (let back = 0; back < days; back++) {
    const day = new Date(endingOn.getTime() - back * 86_400_000)
    dates.push(new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(day))
  }

  const refs = dates.map((date) => db().collection('participation').doc(`${teamId}_${date}`))
  const docs = await db().getAll(...refs)
  return docs.filter((doc) => doc.exists).map((doc) => doc.data() as ParticipationRecord)
}

function flagId (teamId: string, memberId: string, missedDates: string[]): string {
  // Keyed on the streak's first missed date, so one flag per streak rather
  // than one per day (SPEC-007 behaviour 5).
  return `${teamId}_${memberId}_${missedDates[0]}`
}

export async function alreadyFlagged (
  teamId: string, memberId: string, missedDates: string[]
): Promise<boolean> {
  const doc = await db().collection('flags').doc(flagId(teamId, memberId, missedDates)).get()
  return doc.exists
}

export async function saveFlag (flag: NonResponderFlag): Promise<void> {
  await db().collection('flags')
    .doc(flagId(flag.teamId, flag.memberId, flag.missedDates))
    .set(flag)
}

/**
 * Whether the day's summary has already run for this team (A14).
 *
 * The claim is written when the summary starts, so this is true whether it
 * built successfully or not. That is deliberate: the day's record has been
 * taken either way, and a closing time that depends on whether a job
 * succeeded cannot be explained to a team.
 */
export async function summaryHasRun (teamId: string, localDate: string): Promise<boolean> {
  return (await standupState(teamId, localDate)).closed
}

/**
 * Whether today's stand-up is closed (A14), and whether someone reopened it
 * (SPEC-008 10l). Reopening marks the summary's claim rather than deleting it,
 * so the scheduler still sees the summary as done and does not send it again.
 */
export async function standupState (teamId: string, localDate: string): Promise<{
  closed: boolean, closedAt: Date | null, reopenedAt: Date | null, reopenedBy: string | null
}> {
  const doc = await db().collection('runs').doc(runId(teamId, localDate, 'summary')).get()
  if (!doc.exists) return { closed: false, closedAt: null, reopenedAt: null, reopenedBy: null }
  const data = doc.data() as { startedAt?: { toDate: () => Date }, reopenedAt?: { toDate: () => Date }, reopenedBy?: string }
  const reopenedAt = data.reopenedAt?.toDate() ?? null
  return { closed: reopenedAt === null, closedAt: data.startedAt?.toDate() ?? null, reopenedAt, reopenedBy: data.reopenedBy ?? null }
}

/** SPEC-008 10l. False when there was nothing to reopen. */
export async function reopenStandup (teamId: string, localDate: string, by: string): Promise<boolean> {
  const ref = db().collection('runs').doc(runId(teamId, localDate, 'summary'))
  if (!(await ref.get()).exists) return false
  await ref.set({ reopenedAt: new Date(), reopenedBy: by }, { merge: true })
  return true
}

/** Today's job outcomes for the status card. */
export async function runsForDate (
  teamId: string, localDate: string
): Promise<Array<{ jobType: string, outcome: string, detail?: string }>> {
  const jobTypes: JobType[] = ['reminder', 'followup', 'approvals', 'summary', 'participation']
  const refs = jobTypes.map((jobType) => db().collection('runs').doc(runId(teamId, localDate, jobType)))
  const docs = await db().getAll(...refs)
  const claimed = docs.filter((doc) => doc.exists).map((doc) => doc.data() as { jobType: JobType })

  const results: Array<{ jobType: string, outcome: string, detail?: string }> = []
  for (const claim of claimed) {
    const logs = await db().collection('runLogs')
      .where('teamId', '==', teamId)
      .where('localDate', '==', localDate)
      .where('jobType', '==', claim.jobType)
      .get()
    const latest = logs.docs
      .map((doc) => doc.data() as RunLog)
      .filter((log) => log.trigger !== 'manual')
      .sort((a, b) => Number(b.startedAt) - Number(a.startedAt))[0]
    results.push({
      jobType: claim.jobType,
      outcome: latest?.outcome ?? 'running',
      ...(latest?.detail === undefined ? {} : { detail: latest.detail })
    })
  }
  return results
}

export async function recordConfigChange (change: ConfigChange): Promise<void> {
  await db().collection('configChanges').add(change)
}

export async function allTeams (): Promise<TeamConfig[]> {
  const snapshot = await db().collection('teams').get()
  return snapshot.docs.map((doc) => doc.data() as TeamConfig)
}

/**
 * The most recent configuration changes for one team, newest first.
 *
 * Sorted here rather than in the query: ordering on a second field would need
 * a composite index, and the history of one team is small.
 */
export async function configChangesFor (teamId: string, limit = 25): Promise<ConfigChange[]> {
  const snapshot = await db().collection('configChanges').where('teamId', '==', teamId).get()
  return snapshot.docs
    .map((doc) => {
      // Firestore hands dates back as Timestamps, not Date objects.
      const data = doc.data() as Omit<ConfigChange, 'changedAt'> & { changedAt: { toDate: () => Date } }
      return { ...data, changedAt: data.changedAt.toDate() }
    })
    .sort((a, b) => b.changedAt.getTime() - a.changedAt.getTime())
    .slice(0, limit)
}

/**
 * Claims one LLM call against the day's ceiling.
 *
 * Counted in Firestore rather than in memory because Cloud Run scales to zero
 * and a restarted instance would start counting from nothing. Returns false
 * when the ceiling is reached; the caller must then fail rather than spend.
 *
 * Counts only — no prompt, no completion, no member text. The Privacy NFR
 * applies to this document like any other.
 */
export async function reserveLlmCall (localDate: string, maxPerDay: number): Promise<boolean> {
  const ref = db().collection('llmUsage').doc(localDate)
  try {
    return await db().runTransaction(async (tx) => {
      const doc = await tx.get(ref)
      const calls = doc.exists ? Number((doc.data() as { calls?: number }).calls ?? 0) : 0
      if (calls >= maxPerDay) return false
      tx.set(ref, { localDate, calls: calls + 1 }, { merge: true })
      return true
    })
  } catch (error) {
    // A counter that cannot be read must not become a free pass to spend.
    console.error(JSON.stringify({ event: 'llm.reserve.failed', localDate, error: String(error) }))
    return false
  }
}

/**
 * Records what a completed call actually cost (SPEC-008 10u): one record per
 * call under its day, and the day's running totals per agent, in one
 * transaction. Numbers and the team only — never prompt or reply text.
 */
export async function recordLlmUsage (localDate: string, call: LlmCallRecord): Promise<void> {
  const ref = db().collection('llmUsage').doc(localDate)
  const tokens = call.inputTokens + call.outputTokens + call.thinkingTokens
  try {
    await db().runTransaction(async (tx) => {
      const doc = await tx.get(ref)
      const data = (doc.exists ? doc.data() : {}) as Record<string, number | string | undefined>
      const add = (field: string, amount: number): number => Number(data[field] ?? 0) + amount
      tx.set(ref, {
        localDate,
        inputTokens: add('inputTokens', call.inputTokens),
        outputTokens: add('outputTokens', call.outputTokens),
        thinkingTokens: add('thinkingTokens', call.thinkingTokens),
        [`calls_${call.label}`]: add(`calls_${call.label}`, 1),
        [`tokens_${call.label}`]: add(`tokens_${call.label}`, tokens)
      }, { merge: true })
      tx.create(ref.collection('calls').doc(), { ...call })
    })
  } catch (error) {
    console.error(JSON.stringify({ event: 'llm.usage.failed', localDate, error: String(error) }))
  }
}

/**
 * Daily model usage for a list of dates, for the admin page (SPEC-008 10u).
 * `calls` counts completed calls; the separate `calls` field on the document
 * is the daily ceiling's counter and includes failed attempts.
 */
export async function llmUsageForDates (dates: string[]): Promise<LlmDayUsage[]> {
  if (dates.length === 0) return []
  const docs = await db().getAll(...dates.map((date) => db().collection('llmUsage').doc(date)))
  return docs.map((doc, index) => {
    const data = (doc.exists ? doc.data() : {}) as Record<string, number | string | undefined>
    const tokensByLabel: Record<string, number> = {}
    let calls = 0
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith('tokens_')) tokensByLabel[key.slice(7)] = Number(value ?? 0)
      if (key.startsWith('calls_')) calls += Number(value ?? 0)
    }
    const totalTokens = Object.values(tokensByLabel).reduce((sum, n) => sum + n, 0)
    return { localDate: dates[index], calls, tokensByLabel, totalTokens }
  })
}

/** A day's completed calls, oldest first (SPEC-008 10u). */
export async function llmCallsFor (localDate: string): Promise<LlmCallRecord[]> {
  const snap = await db().collection('llmUsage').doc(localDate).collection('calls').orderBy('at').get()
  return snap.docs.map((doc) => {
    const data = doc.data()
    return {
      at: data.at.toDate(),
      label: String(data.label ?? ''),
      teamId: String(data.teamId ?? ''),
      inputTokens: Number(data.inputTokens ?? 0),
      outputTokens: Number(data.outputTokens ?? 0),
      thinkingTokens: Number(data.thinkingTokens ?? 0)
    }
  })
}

/** Today's spend, for the status card and the run report. */
export async function llmUsageFor (localDate: string): Promise<{
  calls: number, inputTokens: number, outputTokens: number
}> {
  const doc = await db().collection('llmUsage').doc(localDate).get()
  const data = (doc.exists ? doc.data() : {}) as Record<string, number | undefined>
  return {
    calls: Number(data.calls ?? 0),
    inputTokens: Number(data.inputTokens ?? 0),
    outputTokens: Number(data.outputTokens ?? 0)
  }
}

/**
 * Remembers that a blocker has already been alerted on (SPEC-005).
 *
 * The key is a hash of the normalised blocker text, never the text itself:
 * a blocker description is update content and must not be stored outside the
 * tracker (Privacy NFR).
 *
 * SPEC-005 item 2b (M1): 'already' only when the claim really exists. Any other
 * failure is 'error', and the caller sends anyway: a rare duplicate alert is
 * better than a blocker nobody hears about.
 */
export async function claimBlockerAlert (
  teamId: string, memberId: string, localDate: string, blockerHash: string
): Promise<ClaimOutcome> {
  return await claimOnce(db().collection('blockerAlerts').doc(`${teamId}_${memberId}_${localDate}_${blockerHash}`),
    { teamId, memberId, localDate, blockerHash, alertedAt: new Date() })
}

/** SPEC-005 item 2b: the alert was not sent, so the next mention tries again. */
export async function releaseBlockerAlert (teamId: string, memberId: string, localDate: string, blockerHash: string): Promise<void> {
  await db().collection('blockerAlerts').doc(`${teamId}_${memberId}_${localDate}_${blockerHash}`).delete()
}

/** Creates the document only if it does not exist yet; says which happened. */
async function claimOnce (ref: FirebaseFirestore.DocumentReference, data: Record<string, unknown>): Promise<ClaimOutcome> {
  try {
    await ref.create(data)
    return 'claimed'
  } catch (error) {
    // Firestore answers ALREADY_EXISTS (gRPC code 6) when the claim is there.
    if ((error as { code?: unknown }).code === 6) return 'already'
    console.error(JSON.stringify({ event: 'store.claimFailed', collection: ref.parent.id, error: String(error) }))
    return 'error'
  }
}

/**
 * Claims a once-a-day notice for a team, such as "no active sprint" (SPEC-004
 * item 12). Idempotent on teamId + date + kind: 'claimed' only for the first caller.
 */
export async function claimDailyNotice (teamId: string, localDate: string, kind: string): Promise<ClaimOutcome> {
  return await claimOnce(db().collection('notices').doc(`${teamId}_${localDate}_${kind}`), { teamId, localDate, kind, sentAt: new Date() })
}

/** The notice was not sent; a later update may try again (M1). */
export async function releaseDailyNotice (teamId: string, localDate: string, kind: string): Promise<void> {
  await db().collection('notices').doc(`${teamId}_${localDate}_${kind}`).delete()
}

// ------------------------------------------------- approvals (SPEC-004 item 43)

const approvalDoc = (teamId: string, localDate: string, memberId: string, key: string): FirebaseFirestore.DocumentReference =>
  db().collection('approvals').doc(`${teamId}_${localDate}_${memberId}_${key}`)

function toApproval (data: FirebaseFirestore.DocumentData): ApprovalRequest {
  const date = (value: unknown): Date | undefined =>
    value === undefined || value === null ? undefined : typeof (value as { toDate?: unknown }).toDate === 'function' ? (value as { toDate: () => Date }).toDate() : new Date(value as string)
  const decidedAt = date(data.decidedAt)
  return {
    teamId: data.teamId, localDate: data.localDate, memberId: data.memberId, memberName: data.memberName,
    key: data.key, owner: data.owner, requestId: data.requestId, state: data.state,
    requestedAt: date(data.requestedAt) ?? new Date(0),
    ...(decidedAt === undefined ? {} : { decidedAt })
  }
}

/** Who, which story and when only — never what the member said (Privacy NFR). */
export async function requestApproval (request: ApprovalRequest): Promise<ClaimOutcome> {
  const ref = approvalDoc(request.teamId, request.localDate, request.memberId, request.key)
  try {
    return await db().runTransaction(async (tx) => {
      const doc = await tx.get(ref)
      if (doc.exists && doc.data()?.state === 'waiting') return 'already'
      tx.set(ref, { ...request })
      return 'claimed'
    })
  } catch (error) {
    console.error(JSON.stringify({ event: 'store.approvalRequestFailed', error: String(error) }))
    return 'error'
  }
}

export async function decideApproval (
  teamId: string, localDate: string, memberId: string, key: string, requestId: string, state: 'approved' | 'rejected' | 'expired'
): Promise<{ outcome: 'decided' | 'already' | 'missing', current?: ApprovalRequest }> {
  const ref = approvalDoc(teamId, localDate, memberId, key)
  // A transaction, so two presses at once decide it once.
  return await db().runTransaction(async (tx) => {
    const doc = await tx.get(ref)
    if (!doc.exists) return { outcome: 'missing' as const }
    const current = toApproval(doc.data() as FirebaseFirestore.DocumentData)
    if (current.state !== 'waiting' || current.requestId !== requestId) return { outcome: 'already' as const, current }
    const decidedAt = new Date()
    tx.update(ref, { state, decidedAt })
    return { outcome: 'decided' as const, current: { ...current, state, decidedAt } }
  })
}

export async function waitingApprovals (teamId: string, localDate: string): Promise<ApprovalRequest[]> {
  const docs = await db().collection('approvals')
    .where('teamId', '==', teamId).where('localDate', '==', localDate).where('state', '==', 'waiting').get()
  return docs.docs.map((doc) => toApproval(doc.data()))
}

export async function releaseApproval (teamId: string, localDate: string, memberId: string, key: string): Promise<void> {
  await approvalDoc(teamId, localDate, memberId, key).delete()
}

/**
 * Remembers the channel the app was installed into, so the summary can be
 * posted there later (FR-08).
 *
 * The bot posts to the channel itself rather than through Graph:
 * `ChannelMessage.Send` is delegated-only, so a background service with no
 * signed-in user can never use it (checklist item 8). A stored conversation
 * reference is the only route a scheduled job has.
 */
export async function saveChannelRef (teamId: string, reference: string): Promise<void> {
  await db().collection('teams').doc(teamId).set({ channelRef: reference }, { merge: true })
}

/** Disconnects the stakeholder channel; the summary then goes by email only. */
export async function clearChannelRef (teamId: string): Promise<void> {
  await db().collection('teams').doc(teamId).set({ channelRef: '' }, { merge: true })
}

/**
 * Remembers a Teams team the app is installed in (SPEC-008 behaviour 6), so
 * its channels can be offered on the admin page. Holds no message content.
 */
export async function saveBotTeam (team: BotTeam): Promise<void> {
  await db().collection('botTeams').doc(encodeURIComponent(team.teamThreadId)).set(team)
}

export async function botTeams (): Promise<BotTeam[]> {
  const snapshot = await db().collection('botTeams').get()
  return snapshot.docs.map((doc) => {
    const data = doc.data() as Omit<BotTeam, 'seenAt'> & { seenAt: { toDate: () => Date } }
    return { ...data, seenAt: data.seenAt.toDate() }
  })
}

export async function getChannelRef (teamId: string): Promise<string | undefined> {
  const doc = await db().collection('teams').doc(teamId).get()
  const value = (doc.data() as { channelRef?: string } | undefined)?.channelRef
  return value === undefined || value === '' ? undefined : value
}

/** The Firestore adapter of the database contract (M17). */
export const firestoreStore: Store = {
  reachable: firestoreReachable,
  activeTeams,
  teamForMember,
  teamForChannel,
  getTeam,
  saveTeam,
  saveConversationRef,
  scrumMasterOf,
  saveScrumMasterRef,
  forgetScrumMasterChat,
  teamsRunBy,
  clearConversationRef,
  claimRun,
  completeRun,
  logManualRun,
  releaseRun,
  saveParticipation,
  recentParticipation,
  alreadyFlagged,
  saveFlag,
  summaryHasRun,
  standupState,
  reopenStandup,
  runsForDate,
  recordConfigChange,
  allTeams,
  configChangesFor,
  reserveLlmCall,
  recordLlmUsage,
  llmUsageForDates,
  llmCallsFor,
  llmUsageFor,
  claimBlockerAlert,
  releaseBlockerAlert,
  claimDailyNotice,
  releaseDailyNotice,
  requestApproval,
  decideApproval,
  waitingApprovals,
  releaseApproval,
  saveChannelRef,
  clearChannelRef,
  saveBotTeam,
  botTeams,
  getChannelRef
}

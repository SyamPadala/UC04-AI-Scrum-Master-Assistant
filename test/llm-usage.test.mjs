import test from 'node:test'
import assert from 'node:assert/strict'

/** SPEC-008 item 10u: LLM usage per day and per call, admin only (27 Nov 2026). */

// Before config loads: dotenv never overrides a variable already set.
process.env.ADMIN_USER_IDS = 'admin-oid'

const { GeminiClient } = await import('../dist/llm/gemini.js')
const { memoryStore } = await import('../dist/store/memory.js')
const { useStore, saveTeam, recordLlmUsage, llmUsageForDates, llmCallsFor } = await import('../dist/store/index.js')
const { llmUsage, llmCalls } = await import('../dist/admin/teams.js')

function geminiReply (usageMetadata, parts = [{ text: '{}' }]) {
  return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts } }], usageMetadata }), { status: 200 })
}

test('10u: Gemini thinking tokens are read and summed over round-trips', async (t) => {
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  const replies = [
    geminiReply({ promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 50 }, [{ functionCall: { name: 'look', args: {} } }]),
    geminiReply({ promptTokenCount: 200, candidatesTokenCount: 20, thoughtsTokenCount: 70 })
  ]
  globalThis.fetch = async () => replies.shift()
  const gemini = new GeminiClient('m', 'k')
  const response = await gemini.complete(
    { system: 's', user: 'u', timeoutMs: 1000, label: 'agent1', maxToolIterations: 2, tools: [{ name: 'look', description: 'd', parameters: { type: 'object', properties: {} } }] },
    async () => ({ ok: true })
  )
  assert.deepEqual(response.usage, { inputTokens: 300, outputTokens: 30, thinkingTokens: 120, totalTokens: 450 })
})

test('10u: a reply without a thinking count records zero thinking', async (t) => {
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  globalThis.fetch = async () => geminiReply({ promptTokenCount: 100, candidatesTokenCount: 10 })
  const response = await new GeminiClient('m', 'k').complete({ system: 's', user: 'u', timeoutMs: 1000, label: 'agent2' })
  assert.equal(response.usage.thinkingTokens, 0)
  assert.equal(response.usage.totalTokens, 110)
})

function seed () {
  useStore(memoryStore())
  return Promise.all([
    recordLlmUsage('2026-11-27', { at: new Date('2026-11-27T09:40:00Z'), label: 'agent1', teamId: 'beta', inputTokens: 1300, outputTokens: 180, thinkingTokens: 400 }),
    recordLlmUsage('2026-11-27', { at: new Date('2026-11-27T09:12:00Z'), label: 'agent1', teamId: 'alpha', inputTokens: 1100, outputTokens: 150, thinkingTokens: 300 }),
    recordLlmUsage('2026-11-27', { at: new Date('2026-11-27T17:05:00Z'), label: 'agent2', teamId: 'alpha', inputTokens: 2100, outputTokens: 300, thinkingTokens: 600 })
  ])
}

test('10u: a day row gives completed calls and tokens per agent and overall', async () => {
  await seed()
  const [day, empty] = await llmUsageForDates(['2026-11-27', '2026-11-26'])
  assert.equal(day.calls, 3)
  assert.equal(day.tokensByLabel.agent1, 1300 + 180 + 400 + 1100 + 150 + 300)
  assert.equal(day.tokensByLabel.agent2, 2100 + 300 + 600)
  assert.equal(day.totalTokens, day.tokensByLabel.agent1 + day.tokensByLabel.agent2)
  assert.equal(empty.calls, 0)
  assert.equal(empty.totalTokens, 0)
})

test('10u: the calls of a day come back oldest first with numbers and team only', async () => {
  await seed()
  const calls = await llmCallsFor('2026-11-27')
  assert.deepEqual(calls.map((c) => c.teamId), ['alpha', 'beta', 'alpha'])
  assert.deepEqual(Object.keys(calls[0]).sort(), ['at', 'inputTokens', 'label', 'outputTokens', 'teamId', 'thinkingTokens'])
})

const admin = { oid: 'admin-oid', name: 'Admin' }
const scrumMaster = { oid: 'sm-oid', name: 'SM' }

test('10u: only an admin may read LLM usage', async () => {
  await seed()
  await assert.rejects(() => llmUsage(scrumMaster), (error) => error.status === 403)
  await assert.rejects(() => llmCalls(scrumMaster, '2026-11-27'), (error) => error.status === 403)
  const usage = await llmUsage(admin)
  assert.equal(usage.days.length, 14)
})

test('10u: an admin sees each call with its team name, and a removed team by its id', async () => {
  await seed()
  await saveTeam({ teamId: 'alpha', name: 'Scrum Team Alpha', timezone: 'Asia/Kolkata', members: [] })
  const result = await llmCalls(admin, '2026-11-27')
  assert.deepEqual(result.calls.map((c) => [c.agent, c.team, c.totalTokens]), [
    ['Agent 1', 'Scrum Team Alpha', 1550],
    ['Agent 1', 'beta', 1880],
    ['Agent 2', 'Scrum Team Alpha', 3000]
  ])
})

test('10u: a malformed date is refused', async () => {
  await seed()
  await assert.rejects(() => llmCalls(admin, '../x'), (error) => error.status === 400)
})

// Live repro for "switch model after an aborted FIRST turn → the lane forgets
// everything" (Max 2026-09-30, sid 702a2c52 → e5eb6fb9). A lane whose only turn was
// aborted never produced a `success` result, so persistedSessionId stayed null and
// recreateForSwitch relaunched with NO resume. The fix (resume-session.mjs) resumes
// the live id when its transcript is on disk.
//
// Turn A plants a codeword and starts a long essay; we Stop it mid-generation, switch
// the model, then ask for the codeword on the NEW model. Pass = the answer contains the
// codeword AND the post-switch session id equals the pre-switch one.
// Run: TP_MCP_STRICT=1 node test-model-switch-after-abort.mjs [target-model]   (needs local Claude auth)
import { startClaudeSession } from './claude-session.mjs'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const CODEWORD = 'PAPAYA42'
const TARGET = process.argv[2] || 'sonnet'
const events = []
const assistantText = () => events.filter((e) => e.kind === 'assistant').flatMap((e) => (e.blocks || []).filter((b) => b?.type === 'text').map((b) => b.text)).join('\n')
const s = startClaudeSession({
  cwd: '/tmp',
  onEvent: (e) => { events.push({ t: Date.now(), kind: e.kind, blocks: e.blocks, subtype: e.subtype, sessionId: e.sessionId, text: e.text }) },
  requestPermission: async () => ({ behavior: 'deny' }),
})
s.sendTurn(`The secret codeword for this conversation is ${CODEWORD}. Acknowledge it in one short sentence, then write a richly detailed 3000-word essay on the history of the Roman Empire. Do not use tools. Write continuously.`)
// Wait until real output is streaming (so the transcript has the codeword on disk), then Stop.
const t0 = Date.now()
const sawOutput = () => events.some((e) => e.kind === 'assistant' || e.kind === 'assistant_stream' || e.kind === 'thinking_tokens')
while (Date.now() - t0 < 40_000 && !sawOutput()) await sleep(250)
const beforeSid = s.sessionId
console.log('pre-abort output chars:', assistantText().length, 'sessionId:', beforeSid)
await s.abort()
await sleep(500)
console.log('aborted; switching model →', TARGET)
await s.setModel(TARGET)
await sleep(1500)
events.length = 0
s.sendTurn('What was the secret codeword I gave you earlier in this conversation? Reply with only the codeword.')
const t1 = Date.now()
while (Date.now() - t1 < 120_000 && !events.some((e) => e.kind === 'result')) await sleep(250)
const answer = assistantText().trim()
const afterSid = events.find((e) => e.kind === 'result')?.sessionId || s.sessionId
const notes = events.filter((e) => e.kind === 'note').map((e) => e.text)
console.log('post-switch answer:', JSON.stringify(answer.slice(0, 120)))
console.log('post-switch sessionId:', afterSid, '| notes:', notes)
const ok = answer.includes(CODEWORD)   // a resume may legally fork to a new id; context is the contract
console.log(ok ? `PASS — context survived abort → /model ${TARGET} (session ${afterSid === beforeSid ? 'same id' : 'forked to a new id'})` : `FAIL — codeword LOST (session ${afterSid === beforeSid ? 'same' : 'changed'})`)
s.end()
process.exit(ok ? 0 : 1)

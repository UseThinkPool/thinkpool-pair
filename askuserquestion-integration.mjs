// AUTH-GATED integration proof (NOT in the offline CI suite — needs a logged-in
// Claude + network). Drives the REAL bridge factory (startClaudeSession) in
// bypassPermissions mode with a mocked room requestPermission, coaxes the model
// into an AskUserQuestion tool call, and proves the full path end to end:
//   tool enabled → tool_use emitted → card handler fires requestPermission(risk:'ask')
//   → answer fed back via deny-reason → model acts on the human's pick.
// Run:  NODE_PATH=<npx-cache>/node_modules node bridge/askuserquestion-integration.mjs
import os from 'node:os'
import { startClaudeSession } from './claude-session.mjs'

const events = []
let askCall = null
const session = startClaudeSession({
  cwd: os.tmpdir(),
  mode: 'bypassPermissions',
  onEvent: (e) => events.push(e),
  requestPermission: async (req) => {
    if (req.toolName === 'AskUserQuestion') { askCall = req; return 'answer:TypeScript' }
    return 'allow'
  },
})

const done = new Promise((resolve) => {
  const iv = setInterval(() => {
    if (events.some((e) => e.kind === 'result')) { clearInterval(iv); resolve('result') }
  }, 250)
  setTimeout(() => { clearInterval(iv); resolve('timeout') }, 120000)
})

session.sendTurn(
  'Use the AskUserQuestion tool RIGHT NOW to ask me exactly one multiple-choice question: ' +
  'header "Language", question "Which language should we use?", with two options: "TypeScript" and "Python". ' +
  'Ask via the AskUserQuestion tool, NOT in prose. After I choose, reply with exactly one short sentence naming my choice.'
)

const how = await done
session.end()

const blob = JSON.stringify(events)
const namedChoice = /TypeScript/.test(blob)
console.log('--- ASKUSERQUESTION INTEGRATION PROOF ---')
console.log('turn ended via:', how)
console.log('card handler fired (requestPermission risk=ask):', !!askCall, askCall ? `risk=${askCall.risk}` : '')
console.log('questions payload present:', !!(askCall && askCall.questions))
if (askCall) console.log('questions:', JSON.stringify(askCall.questions).slice(0, 300))
console.log('model acted on the answer (mentions "TypeScript" after):', namedChoice)
const pass = !!askCall && askCall.risk === 'ask' && namedChoice
console.log('RESULT:', pass ? 'PASS ✅' : 'FAIL ❌')
process.exit(pass ? 0 : 1)

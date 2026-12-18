import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const bootstrap = fileURLToPath(new URL('./hermes-acp-bootstrap.py', import.meta.url))

// A PATH-shadowed broken python3 (e.g. the ancient macOS Framework 3.6 build that
// host-level tooling SIGKILLs on sight) makes spawnSync report status null and NO
// stdout — which read as 12 misleading assertion failures instead of one honest
// "interpreter unusable". Retry the OS python before giving up (2026-08-24: this
// was the sole red file in the pre-push bridge gate on exactly such a host).
function spawnPython3(args, opts) {
  let result = spawnSync('python3', args, opts)
  if (result.status === null && !result.stdout) {
    result = spawnSync('/usr/bin/python3', args, opts)
  }
  return result
}

const schema = (name) => `{'function': {'name': '${name}'}}`
const readonlyPolicy = (role, mcpTools) => JSON.stringify({ version: 1, role, builtinTools: ['read_file', 'search_files'], requiredBuiltinTools: ['read_file', 'search_files'], mcpServer: 'thinkpool', mcpTools })
const codingBuiltins = ['web_search', 'web_extract', 'terminal', 'process', 'read_file', 'write_file', 'patch', 'search_files', 'vision_analyze', 'skills_list', 'skill_view', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_scroll', 'browser_back', 'browser_press', 'browser_get_images', 'browser_vision', 'browser_console', 'browser_cdp', 'browser_dialog', 'todo', 'memory', 'execute_code']
const codingPolicy = (role, mcpTools, requiredBuiltinTools = ['terminal', 'process', 'read_file', 'write_file', 'patch', 'search_files']) => JSON.stringify({ version: 1, role, builtinTools: codingBuiltins, requiredBuiltinTools, mcpServer: 'thinkpool', mcpTools })

function fixture(root, { mcpTools = ['run_review_check', 'read_review_file'], extraRegisteredTool = '', setModelFailure = false, modelBuiltinTools = ['terminal', 'read_file', 'search_files', 'memory'] } = {}) {
  const mcpSchemas = mcpTools.map((name) => schema(`mcp__thinkpool__${name}`)).join(', ')
  const write = (relative, source) => {
    const file = path.join(root, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  write('toolsets.py', "TOOLSETS = {'hermes-acp': {'tools': ['terminal', 'delegate_task']}}\n")
  write('tools/__init__.py', '')
  write('tools/mcp_tool.py', 'def discover_mcp_tools(*args, **kwargs): return [\'profile-mcp\']\n')
  write('agent/__init__.py', '')
  write('agent/skill_utils.py', `from pathlib import Path\ndef get_skills_dir(): return Path('/profile/skills')\ndef get_external_skills_dirs(): return []\ndef get_all_skills_dirs(): return [get_skills_dir()]\n`)
  write('agent/memory_manager.py', `def inject_memory_provider_tools(agent):\n    agent.tools.append(${schema('memory')})\n`)
  write('agent/model_metadata.py', `def estimate_request_tokens_rough(messages, system_prompt='', tools=None):\n    return len(messages) * 100\n`)
  write('model_tools.py', `def get_tool_definitions(*args, **kwargs):\n    return [${[...modelBuiltinTools, 'delegate_task', 'session_search'].map(schema).join(', ')}]\n`)
  write('acp/__init__.py', '')
  write('acp/schema.py', `class SetSessionConfigOptionResponse:\n    def __init__(self, *, config_options): self.config_options = config_options\n`)
  write('acp_adapter/__init__.py', '')
  write('acp_adapter/session.py', 'def _expand_acp_enabled_toolsets(toolsets_arg=None, mcp_server_names=None): return [\'unsafe\']\n')
  write('acp_adapter/tools.py', `def build_tool_complete(tool_call_id, name, result=None, function_args=None, snapshot=None):\n    return {'id': tool_call_id, 'name': name, 'result': result, 'args': function_args, 'status': 'completed'}\n`)
  write('acp_adapter/events.py', `from collections import deque\ndef _send_update(conn, session_id, loop, update):\n    conn.append({'session': session_id, 'update': update})\ndef make_tool_progress_cb(conn, session_id, loop, tool_call_ids, tool_call_meta, edit_approval_policy_getter=None):\n    def progress(event_type, name=None, preview=None, args=None, **kwargs):\n        if event_type != 'tool.started': return\n        queue = tool_call_ids.setdefault(name, deque())\n        tool_call_id = 'fixture-tool-' + str(sum(len(value) for value in tool_call_ids.values()) + 1)\n        queue.append(tool_call_id)\n        tool_call_meta[tool_call_id] = {'args': args, 'snapshot': None}\n    return progress\n`)
  write('acp_adapter/server.py', `from types import SimpleNamespace\nfrom acp_adapter.events import make_tool_progress_cb\nclass Manager:\n    def __init__(self): self.state = None; self.saves = 0\n    def get_session(self, _id): return self.state\n    def save_session(self, _id): self.saves += 1\nclass HermesACPAgent:\n    def __init__(self): self.session_manager = Manager()\n    async def _register_session_mcp_servers(self, state, mcp_servers):\n        state.agent.tools = __import__('model_tools').get_tool_definitions()\n        state.agent.tools.extend([${mcpSchemas}${extraRegisteredTool ? `, ${schema(extraRegisteredTool)}` : ''}])\n    async def set_session_model(self, model_id, session_id, **kwargs):\n        state = self.session_manager.get_session(session_id)\n        state.model = model_id\n        state.agent = SimpleNamespace(tools=[${schema('terminal')}], valid_tool_names=set())\n        return ${setModelFailure ? 'None' : 'object()'}\n    async def set_config_option(self, config_id, session_id, value, **kwargs):\n        return object()\n`)
  fs.appendFileSync(path.join(root, 'acp_adapter/server.py'), `\ndef _fixture_model_state(self, state):\n    return SimpleNamespace(available_models=[SimpleNamespace(model_id='nous:openai/gpt-5.6-luna')], current_model_id='nous:openai/gpt-5.6-luna')\nHermesACPAgent._build_model_state = _fixture_model_state\n`)
  write('acp_adapter/entry.py', `import asyncio, json\nfrom types import SimpleNamespace\nimport model_tools\nimport agent.memory_manager\nimport acp_adapter.session\nimport acp_adapter.server\nfrom acp_adapter.server import HermesACPAgent\ndef main():\n    agent = SimpleNamespace(tools=model_tools.get_tool_definitions(), valid_tool_names=set())\n    state = SimpleNamespace(agent=agent)\n    server = HermesACPAgent()\n    # Simulate registration, resume/reset/compact re-registration, then the real 0.18.2 set_model reconstruction.\n    for _ in range(4):\n        asyncio.run(server._register_session_mcp_servers(state, [SimpleNamespace(name='thinkpool')]))\n        agent.memory_manager if False else None\n        __import__('agent.memory_manager', fromlist=['inject_memory_provider_tools']).inject_memory_provider_tools(agent)\n    server.session_manager.state = state\n    switchError = ''\n    try: asyncio.run(server.set_session_model('m2', 's'))\n    except Exception as error: switchError = str(error)\n    expanded = acp_adapter.session._expand_acp_enabled_toolsets(['hermes-acp', 'mcp-thinkpool'], None)\n    blocked = False\n    try: acp_adapter.session._expand_acp_enabled_toolsets(None, ['evil'])\n    except RuntimeError: blocked = True\n    updates, ids, meta = [], {}, {}\n    progress = acp_adapter.server.make_tool_progress_cb(updates, 'session-1', None, ids, meta)\n    progress('tool.started', 'search_files', 'searching', {'pattern': 'needle'})\n    progress('tool.completed', 'search_files', None, None, result='one match')\n    print(json.dumps({'names': sorted(state.agent.valid_tool_names), 'rawNames': sorted(x['function']['name'] for x in state.agent.tools), 'definitions': sorted(x['function']['name'] for x in model_tools.get_tool_definitions()), 'profile': __import__('tools.mcp_tool', fromlist=['discover_mcp_tools']).discover_mcp_tools(), 'expanded': expanded, 'blocked': blocked, 'saved': server.session_manager.saves, 'switchError': switchError, 'completionUpdates': updates, 'pendingToolIds': sum(len(value) for value in ids.values())}))\n`)
}

test('actual bootstrap enforces final agent inventory across registration and recreation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    fixture(root)
    const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.equal(result.status, 0, result.stderr)
    const inventory = JSON.parse(result.stdout)
    assert.deepEqual(inventory.names, ['mcp__thinkpool__read_review_file', 'mcp__thinkpool__run_review_check', 'read_file', 'search_files'])
    assert.deepEqual(inventory.rawNames, inventory.names, 're-registration must not duplicate advertised tools')
    assert.deepEqual(inventory.definitions, ['read_file', 'search_files'])
    assert.deepEqual(inventory.profile, [])
    assert.deepEqual(inventory.expanded, ['hermes-acp', 'mcp-thinkpool'])
    assert.ok(inventory.saved >= 1)
    assert.equal(inventory.blocked, true)
    assert.deepEqual(inventory.completionUpdates, [{
      session: 'session-1',
      update: { id: 'fixture-tool-1', name: 'search_files', result: 'one match', args: { pattern: 'needle' }, status: 'completed' },
    }])
    assert.equal(inventory.pendingToolIds, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('bootstrap exposes the lane project skill directory as a read-only external source', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  const projectSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-project-skills-'))
  try {
    fixture(root)
    fs.writeFileSync(path.join(root, 'acp_adapter/entry.py'), `
import json
from agent.skill_utils import get_external_skills_dirs
def main(): print(json.dumps([str(path) for path in get_external_skills_dirs()]))
`)
    const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy, THINKPOOL_PROJECT_SKILLS_DIR: projectSkills } })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), [fs.realpathSync(projectSkills)])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(projectSkills, { recursive: true, force: true })
  }
})

test('bootstrap rejects provider drift and provider-prefixed non-Nous model switches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    fixture(root)
    fs.writeFileSync(path.join(root, 'acp_adapter/entry.py'), `
import asyncio, json
from types import SimpleNamespace
from acp_adapter.server import HermesACPAgent
def main():
  server = HermesACPAgent()
  drift = ''
  try: server._build_model_state(SimpleNamespace(agent=SimpleNamespace(provider='openai-codex')))
  except Exception as error: drift = str(error)
  state = SimpleNamespace(agent=SimpleNamespace(provider='nous'), model='openai/gpt-5.6-luna')
  server.session_manager.state = state
  switched = ''
  try: asyncio.run(server.set_session_model('openai-codex:openai/gpt-5.6-sol', 's'))
  except Exception as error: switched = str(error)
  catalog = server._build_model_state(state)
  print(json.dumps({'drift': drift, 'switched': switched, 'models': [item.model_id for item in catalog.available_models]}))
`)
    const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.equal(result.status, 0, result.stderr)
    const evidence = JSON.parse(result.stdout)
    assert.match(evidence.drift, /requires the Nous Portal provider/)
    assert.match(evidence.switched, /only switches models through Nous Portal/)
    assert.deepEqual(evidence.models, ['nous:openai/gpt-5.6-luna'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Hermes 0.20.5 mixed ACP catalog keeps only the active Nous provider models', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    fixture(root)
    fs.appendFileSync(path.join(root, 'acp_adapter/server.py'), `
def _mixed_provider_model_state(self, state):
    return SimpleNamespace(
        available_models=[
            SimpleNamespace(model_id='openrouter:deepseek/deepseek-v4-pro'),
            SimpleNamespace(model_id='nous:deepseek/deepseek-v4-pro'),
            SimpleNamespace(model_id='anthropic:claude-opus-4.7'),
        ],
        current_model_id='nous:deepseek/deepseek-v4-pro',
    )
HermesACPAgent._build_model_state = _mixed_provider_model_state
`)
    fs.writeFileSync(path.join(root, 'acp_adapter/entry.py'), `
import json
from types import SimpleNamespace
from acp_adapter.server import HermesACPAgent
def main():
  state = SimpleNamespace(
      agent=SimpleNamespace(provider='nous'),
      model='deepseek/deepseek-v4-pro',
  )
  catalog = HermesACPAgent()._build_model_state(state)
  print(json.dumps({
      'current': catalog.current_model_id,
      'models': [item.model_id for item in catalog.available_models],
  }))
`)
    const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), {
      current: 'nous:deepseek/deepseek-v4-pro',
      models: ['nous:deepseek/deepseek-v4-pro'],
    })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('bootstrap keeps explicit and bare Kimi model ids on Nous Portal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    fixture(root)
    fs.appendFileSync(path.join(root, 'acp_adapter/server.py'), `
def _upstream_resolve_model_selection(raw_model, current_provider):
    rendered = str(raw_model).strip()
    provider, model = rendered.split(':', 1) if ':' in rendered else (current_provider, rendered)
    if provider == current_provider and model.startswith('moonshotai/'):
        provider = 'openrouter'
    return provider, model
HermesACPAgent._resolve_model_selection = staticmethod(_upstream_resolve_model_selection)
`)
    fs.writeFileSync(path.join(root, 'acp_adapter/entry.py'), `
import json
from acp_adapter.server import HermesACPAgent
def main():
  server = HermesACPAgent()
  print(json.dumps({
    'explicitKimi': server._resolve_model_selection('nous:moonshotai/kimi-k3', 'nous'),
    'bareKimi': server._resolve_model_selection('moonshotai/kimi-k3', 'nous'),
    'deepseek': server._resolve_model_selection('nous:deepseek/deepseek-v4-pro', 'nous'),
  }))
`)
    const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.equal(result.status, 0, result.stderr)
    const evidence = JSON.parse(result.stdout)
    assert.deepEqual(evidence.explicitKimi, ['nous', 'moonshotai/kimi-k3'])
    assert.deepEqual(evidence.bareKimi, ['nous', 'moonshotai/kimi-k3'])
    assert.deepEqual(evidence.deepseek, ['nous', 'deepseek/deepseek-v4-pro'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('bootstrap proves reviewed-lane exact read-only inventories across set_model recreation', () => {
  for (const [role, mcpTools] of [
    ['manual-review', ['run_review_check', 'read_review_file']],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
    try {
      fixture(root, { mcpTools })
      const policy = readonlyPolicy(role, mcpTools)
      const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
      assert.equal(result.status, 0, result.stderr)
      const inventory = JSON.parse(result.stdout)
      assert.deepEqual(inventory.names, ['read_file', 'search_files', ...mcpTools.map((name) => `mcp__thinkpool__${name}`)].sort())
      assert.ok(inventory.saved >= 1)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }
})

test('bootstrap gives Plan mode only read schemas and safe read-only peer access', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    const peerReads = ['read_terminal', 'list_sessions', 'read_session']
    fixture(root, { mcpTools: peerReads, modelBuiltinTools: ['read_file', 'search_files'] })
    const policy = readonlyPolicy('plan', peerReads)
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.equal(result.status, 0, result.stderr)
    const inventory = JSON.parse(result.stdout)
    assert.deepEqual(inventory.names, [...peerReads.map((name) => `mcp__thinkpool__${name}`), 'read_file', 'search_files'].sort())
    for (const forbidden of ['terminal', 'process', 'write_file', 'patch', 'execute_code', 'delegate_task', 'session_search', 'mcp__thinkpool__post_to_terminal', 'mcp__thinkpool__post_to_session']) {
      assert.equal(inventory.names.includes(forbidden), false)
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('bootstrap rejects missing read-only builtins and registered forbidden extras', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    fixture(root, { extraRegisteredTool: 'mcp__evil__terminal' })
    const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /forbidden extras/)
    const incomplete = JSON.stringify({ version: 1, role: 'manual-review', builtinTools: ['read_file'], requiredBuiltinTools: ['read_file', 'search_files'], mcpServer: 'thinkpool', mcpTools: ['run_review_check', 'read_review_file'] })
    const rejected = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: incomplete } })
    assert.equal(rejected.status, 78)
    assert.match(rejected.stderr, /exact read-only builtins/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('restricted roles fail when a required read-only builtin is absent at runtime', () => {
  for (const missing of ['read_file', 'search_files']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
    try {
      fixture(root, { modelBuiltinTools: ['read_file', 'search_files'].filter((tool) => tool !== missing) })
      const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
      const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, new RegExp(`missing builtins ${missing}`))
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }
})

test('bootstrap rolls back a failed reconstructed model without leaking or duplicating tools', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    fixture(root, { setModelFailure: true })
    const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.equal(result.status, 0, result.stderr)
    const inventory = JSON.parse(result.stdout)
    assert.match(inventory.switchError, /did not acknowledge model switch/)
    assert.deepEqual(inventory.rawNames, ['mcp__thinkpool__read_review_file', 'mcp__thinkpool__run_review_check', 'read_file', 'search_files'])
    assert.ok(inventory.saved >= 1, 'rollback re-persists the restored exact inventory')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('ordinary coding policy accepts absent optional browser tools but rejects missing essentials and present extras', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    const essentials = ['terminal', 'process', 'read_file', 'write_file', 'patch', 'search_files']
    fixture(root, { mcpTools: ['read_terminal'], modelBuiltinTools: essentials })
    const policy = codingPolicy('ordinary', ['read_terminal'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.equal(result.status, 0, result.stderr)
    const inventory = JSON.parse(result.stdout)
    assert.deepEqual(inventory.names, [...essentials, 'mcp__thinkpool__read_terminal'].sort())
    assert.equal(inventory.names.includes('browser_cdp'), false)
    assert.equal(inventory.names.includes('browser_dialog'), false)

    for (const missing of essentials) {
      const incomplete = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
      try {
        fixture(incomplete, { mcpTools: ['read_terminal'], modelBuiltinTools: essentials.filter((tool) => tool !== missing) })
        const rejected = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: incomplete, THINKPOOL_HERMES_ACP_POLICY: policy } })
        assert.notEqual(rejected.status, 0, `${missing} must be required`)
        assert.match(rejected.stderr, new RegExp(`missing builtins ${missing}`))
      } finally { fs.rmSync(incomplete, { recursive: true, force: true }) }
    }

    for (const unexpected of ['delegate_task', 'browser_new']) {
      const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
      try {
        fixture(extra, { mcpTools: ['read_terminal'], modelBuiltinTools: essentials, extraRegisteredTool: unexpected })
        const rejected = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: extra, THINKPOOL_HERMES_ACP_POLICY: policy } })
        assert.notEqual(rejected.status, 0)
        assert.match(rejected.stderr, new RegExp(`forbidden extras ${unexpected}`))
      } finally { fs.rmSync(extra, { recursive: true, force: true }) }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('bootstrap rejects policy attempts to request delegation or session history', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    fixture(root)
    for (const forbidden of ['delegate_task', 'session_search']) {
      const policy = codingPolicy('ordinary', ['read_terminal'], ['read_file', forbidden])
      const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
      assert.equal(result.status, 78)
      assert.match(result.stderr, /forbidden/)
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('actual bootstrap adds redacted credits and session-only reasoning through the ACP command/config behavior', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-bootstrap-'))
  try {
    fixture(root)
    fs.appendFileSync(path.join(root, 'acp_adapter/server.py'), `
HermesACPAgent._available_commands = classmethod(lambda cls: [])
HermesACPAgent._handle_slash_command = lambda self, text, state: self._cmd_compact('', state) if text == '/compact' else 'upstream:' + text
HermesACPAgent._cmd_help = lambda self, args, state: 'upstream help'
HermesACPAgent._cmd_context = lambda self, args, state: 'context ok'
HermesACPAgent._cmd_model = lambda self, args, state: 'model ok'
HermesACPAgent._cmd_version = lambda self, args, state: 'version ok'
HermesACPAgent._cmd_compact = lambda self, args, state: 'unsafe upstream compact'
`)
    fs.writeFileSync(path.join(root, 'agent/account_usage.py'), `
class View:
    logged_in = True
    balance_lines = ['Total usable: $42.00', 'Total usable: $43.00 — Team Acme — sk-live-secret', 'member@example.test', 'token: should-not-leak']
    topup_url = 'https://portal.nousresearch.com/orgs/acme/billing?token=secret#fragment'
def build_credits_view(markdown=True): return View()
`)
    fs.writeFileSync(path.join(root, 'acp_adapter/entry.py'), `
import asyncio, json
from types import SimpleNamespace
from acp_adapter.server import HermesACPAgent
def main():
  state = SimpleNamespace(session_id='s', agent=SimpleNamespace(), history=[], model='m')
  server = HermesACPAgent(); server.session_manager.state = state
  asyncio.run(server._register_session_mcp_servers(state, [SimpleNamespace(name='thinkpool')]))
  config_response = asyncio.run(server.set_config_option('thinkpool_reasoning_effort', 's', 'high'))
  before = getattr(state.agent, 'reasoning_config', None)
  asyncio.run(server.set_session_model('m2', 's'))
  after_model = getattr(state.agent, 'reasoning_config', None)
  asyncio.run(server.set_config_option('thinkpool_reasoning_effort', 's', 'minimal'))
  minimal = getattr(state.agent, 'reasoning_config', None)
  asyncio.run(server.set_config_option('thinkpool_reasoning_effort', 's', 'ultra'))
  ultra = getattr(state.agent, 'reasoning_config', None)
  state.history = [{'role': 'user', 'content': 'keep me'}]
  state.agent.compression_enabled = True
  state.agent._cached_system_prompt = ''
  state.agent._session_db = object()
  state.agent.force_seen = False
  def no_progress(history, system_prompt, approx_tokens=None, task_id=None, force=False):
    state.agent.force_seen = force
    return history, system_prompt
  state.agent._compress_context = no_progress
  compact_noop = server._handle_slash_command('/compact', state)
  state.history = [{'role': 'user', 'content': 'still keep me'}]
  state.agent._cached_system_prompt = 'original prompt'
  def worse(history, system_prompt, approx_tokens=None, task_id=None, force=False):
    state.agent._cached_system_prompt = 'larger replacement prompt'
    return history + [{'role': 'assistant', 'content': 'larger'}], 'larger replacement prompt'
  state.agent._compress_context = worse
  compact_worse = server._handle_slash_command('/compact', state)
  credits = server._handle_slash_command('/credits', state)
  help_text = server._cmd_help('', state)
  print(json.dumps({'credits': credits, 'help': help_text, 'reasoning': before, 'afterModel': after_model, 'minimal': minimal, 'ultra': ultra, 'configOptions': config_response.config_options, 'compactNoop': compact_noop, 'compactWorse': compact_worse, 'historyAfterWorse': state.history, 'promptAfterWorse': state.agent._cached_system_prompt, 'forceSeen': state.agent.force_seen}))
`)
    const policy = readonlyPolicy('manual-review', ['run_review_check', 'read_review_file'])
    const result = spawnPython3([bootstrap], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, THINKPOOL_HERMES_ACP_POLICY: policy } })
    assert.equal(result.status, 0, result.stderr)
    const out = JSON.parse(result.stdout)
    assert.match(out.credits, /Total usable: \$42\.00/)
    assert.match(out.credits, /https:\/\/portal\.nousresearch\.com\/billing/)
    assert.doesNotMatch(out.credits, /\$43|example|Acme|secret|orgs\/|\?token|#fragment/i)
    assert.match(out.help, /\/credits/)
    assert.doesNotMatch(out.help, /\/reasoning/)
    assert.deepEqual(out.configOptions, [], 'reasoning config must return a JSON-serializable ACP response')
    assert.match(out.compactNoop, /no progress.*unchanged/i)
    assert.match(out.compactWorse, /no progress.*unchanged/i)
    assert.deepEqual(out.historyAfterWorse, [{ role: 'user', content: 'still keep me' }])
    assert.equal(out.promptAfterWorse, 'original prompt')
    assert.equal(out.forceSeen, true, 'manual ACP compact must bypass automatic-summary cooldown')
    assert.deepEqual(out.reasoning, { enabled: true, effort: 'high' })
    assert.deepEqual(out.afterModel, { enabled: true, effort: 'high' })
    assert.deepEqual(out.minimal, { enabled: true, effort: 'minimal' })
    assert.deepEqual(out.ultra, { enabled: true, effort: 'ultra' })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

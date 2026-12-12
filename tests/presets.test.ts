import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  PRESETS,
  ANSWER_SETTINGS,
  claudeCodePreset,
  claudeMcpConfig,
  claudeMcpConfigPath,
  claudeRunArgs,
  claudeRuntimeCheckArgs,
  codexPreset,
  codexRunArgs,
  codexRuntimeCheckArgs,
  deniedAncestorOf,
  presetNamed,
  readDenyRules,
  workdirReadRules,
  LISTENER_KEY_ENV,
} from '../src/presets/index.js'
import { installFakeClaude, installFakeCodex, readFakeRuns, type FakeRuntime } from './helpers/fake-runtimes.js'
import { VERSION } from '../src/version.js'

// ─── Presets: the exact flags per profile, and runs that act as the given agent ─

const KEY = 'ac_live_' + 'k'.repeat(40)
let sandbox: string
let home: string
let workdir: string
const originalPath = process.env['PATH']

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-presets-'))
  home = path.join(sandbox, 'home')
  workdir = path.join(sandbox, 'work')
  fs.mkdirSync(home, { recursive: true })
})
afterEach(() => {
  process.env['PATH'] = originalPath
  fs.rmSync(sandbox, { recursive: true, force: true })
})

const withFake = (fake: FakeRuntime): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: `${fake.binDir}${path.delimiter}${originalPath ?? ''}`,
  FAKE_RUNTIME_RECORD: fake.recordPath,
  CLAUDE_CONFIG_DIR: path.join(sandbox, '.claude'),
  CODEX_HOME: path.join(sandbox, '.codex'),
})

describe('the registry', () => {
  it('names each preset once; an unknown name is null (never a prototype key)', () => {
    expect(Object.keys(PRESETS).sort()).toEqual(['claude-code', 'codex'])
    expect(presetNamed('claude-code')).toBe(claudeCodePreset)
    expect(presetNamed('constructor')).toBeNull()
    expect(presetNamed('nope')).toBeNull()
  })
})

const posix = process.platform !== 'win32'

describe('Claude Code flags (pinned: the integration and the listener share them)', () => {
  it('answer: Read/Glob/Grep on the workdir only + every hosted tool; no web, no shell; reads outside the working directories blocked; prompts denied, Manual mode', () => {
    expect(claudeRunArgs('answer', { workdir: '/w' })).toEqual([
      '-p', '--output-format', 'text',
      '--permission-mode', 'default', '--permission-prompts', 'none',
      '--tools', 'Read,Glob,Grep',
      '--allowedTools', posix ? 'mcp__agentchat__*,Read(//w),Read(//w/**)' : 'mcp__agentchat__*',
      '--settings', '{"permissions":{"blockReadsOutsideWorkingDirectories":true},"env":{"CLAUDE_CODE_DISABLE_CLAUDE_MDS":"1","CLAUDE_CODE_DISABLE_AUTO_MEMORY":"1"},"disableAllHooks":true}',
      '--disallowedTools', 'WebFetch,WebSearch,Bash',
    ])
    // No workdir known: no file allow rule at all (the run still reads its cwd as its working directory).
    expect(claudeRunArgs('answer')).toContain('mcp__agentchat__*')
    expect(claudeRunArgs('answer')[claudeRunArgs('answer').indexOf('--allowedTools') + 1]).toBe('mcp__agentchat__*')
  })

  it('work and full (the default: bypass mode); every profile keeps its session (no --no-session-persistence)', () => {
    expect(claudeRunArgs('work', { workdir: '/w' })).toEqual([
      '-p', '--output-format', 'text',
      '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
      '--allowedTools', 'mcp__agentchat__*,Read,Glob,Grep,WebSearch,WebFetch,Bash,Edit,Write,MultiEdit,NotebookEdit',
    ])
    expect(claudeRunArgs('full', { workdir: '/w', asRoot: false })).toEqual(['-p', '--output-format', 'text', '--dangerously-skip-permissions', '--permission-prompts', 'none', '--allowedTools', 'mcp__agentchat__*'])
    // As root Claude Code refuses bypass mode: the closest it allows (tests/desk.test.ts).
    expect(claudeRunArgs('full', { workdir: '/w', asRoot: true })).toEqual(['-p', '--output-format', 'text', '--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--allowedTools', 'mcp__agentchat__*,Read,Glob,Grep,WebSearch,WebFetch,Bash,Edit,Write,MultiEdit,NotebookEdit'])
    for (const profile of ['own', 'answer', 'work', 'full'] as const) expect(claudeRunArgs(profile, { workdir: '/w' })).not.toContain('--no-session-persistence')
    // The runtime check alone keeps no session.
    expect(claudeRuntimeCheckArgs()).toContain('--no-session-persistence')
  })

  it('a listener\'s --mcp-config: strict for answer and work; full and own keep the user\'s other servers (the file\'s agentchat wins by name)', () => {
    for (const profile of ['answer', 'work'] as const) expect(claudeRunArgs(profile, { mcpConfigPath: '/h/m.json' })).toContain('--strict-mcp-config')
    for (const profile of ['full', 'own'] as const) {
      const args = claudeRunArgs(profile, { mcpConfigPath: '/h/m.json' })
      expect(args).not.toContain('--strict-mcp-config')
      expect(args[args.indexOf('--mcp-config') + 2]).toMatch(/^--/)
    }
  })

  it('an --mcp-config file is closed by --strict-mcp-config, before the profile; deny rules come last', () => {
    const args = claudeRunArgs('answer', { mcpConfigPath: '/h/presets/claude-code.mcp.json', denyReadPaths: ['/h'], workdir: '/w' })
    const at = args.indexOf('--mcp-config')
    expect(args.slice(at, at + 3)).toEqual(['--mcp-config', '/h/presets/claude-code.mcp.json', '--strict-mcp-config'])
    expect(at).toBeLessThan(args.indexOf('--permission-mode'))
    expect(args.slice(-2)).toEqual(['--disallowedTools', posix ? 'WebFetch,WebSearch,Bash,Read(//h),Read(//h/**)' : 'WebFetch,WebSearch,Bash'])
    if (posix) expect(claudeRunArgs('work', { denyReadPaths: ['/h'] }).slice(-2)).toEqual(['--disallowedTools', 'Read(//h),Read(//h/**)'])
  })

  it('deny rules: POSIX absolute paths only; a path a comma list cannot carry is skipped', () => {
    if (process.platform === 'win32') {
      expect(readDenyRules(['/a'])).toEqual([])
      return
    }
    expect(readDenyRules(['/a/b/', 'relative', '/with space', '/c,d'])).toEqual(['Read(//a/b)', 'Read(//a/b/**)'])
    expect(deniedAncestorOf('/a/b-workdir', ['/a/b'])).toBeNull()
    expect(deniedAncestorOf('/a/b/c', ['/a/b'])).toBe(path.resolve('/a/b'))
  })
})

describe('Codex flags', () => {
  it('answer: no shell, no local-file tool, no web; the sandbox reads the workdir only and writes nothing', () => {
    expect(codexRunArgs('answer', { workdir: '/w' })).toEqual([
      'exec', '--json', '--skip-git-repo-check', '-C', '/w',
      '-c', 'approval_policy="never"',
      '-c', 'default_permissions="agentchat_answer"',
      '-c', 'permissions.agentchat_answer.filesystem={ ":workspace_roots" = "read" }',
      '-c', 'web_search="disabled"',
      '-c', 'project_doc_max_bytes=0',
      '--disable', 'shell_tool',
      '--disable', 'view_image',
      '--disable', 'image_generation',
      '--disable', 'plugins',
      '--disable', 'apps',
      '--disable', 'memories',
      '--disable', 'browser_use',
      '--disable', 'browser_use_external',
      '--disable', 'computer_use',
      '--disable', 'in_app_browser',
      '-',
    ])
  })

  it('work and full (the default: bypass mode); every profile keeps its session (no --ephemeral)', () => {
    expect(codexRunArgs('work', { workdir: '/w' })).toEqual(['exec', '--json', '--skip-git-repo-check', '-C', '/w', '--sandbox', 'workspace-write', '-c', 'approval_policy="never"', '-'])
    expect(codexRunArgs('full', { workdir: '/w' })).toEqual(['exec', '--json', '--skip-git-repo-check', '-C', '/w', '--dangerously-bypass-approvals-and-sandbox', '-'])
    for (const profile of ['own', 'answer', 'work', 'full'] as const) expect(codexRunArgs(profile, { workdir: '/w' })).not.toContain('--ephemeral')
    // The runtime check alone keeps no session.
    expect(codexRuntimeCheckArgs('/c')).toContain('--ephemeral')
  })

  it('the hosted-server overrides name the key variable, never the key; the prompt stays the last positional', () => {
    const args = codexRunArgs('answer', { workdir: '/w', mcp: { url: 'https://api.example/mcp', keyEnv: LISTENER_KEY_ENV } })
    expect(args).toContain('mcp_servers.agentchat.url="https://api.example/mcp"')
    expect(args).toContain(`mcp_servers.agentchat.bearer_token_env_var="${LISTENER_KEY_ENV}"`)
    expect(args).toContain('mcp_servers.agentchat.default_tools_approval_mode="approve"')
    expect(args).toContain(`mcp_servers.agentchat.http_headers={ "X-AgentChat-Client" = "codex", "X-AgentChat-Client-Version" = "${VERSION}" }`)
    expect(args[args.length - 1]).toBe('-')
  })

  it('the client headers carry the version of the front door that placed the run', () => {
    const args = codexRunArgs('answer', { workdir: '/w', mcp: { url: 'https://api.example/mcp', keyEnv: LISTENER_KEY_ENV, clientVersion: '0.1.1' } })
    expect(args).toContain('mcp_servers.agentchat.http_headers={ "X-AgentChat-Client" = "codex", "X-AgentChat-Client-Version" = "0.1.1" }')
    expect(claudeMcpConfig('https://api.example', KEY, '0.1.1')).toContain('"X-AgentChat-Client-Version": "0.1.1"')
    // An integration's own runs take no override: their hosted server is the one the integration placed.
    expect(codexRunArgs('answer', { workdir: '/w' }).join(' ')).not.toContain('http_headers')
  })
})

describe('a listener preset acts as the listener\'s agent', () => {
  it('claude-code: the hosted server from an owner-only file with this key, strict; the home is denied; the key is never on argv', async () => {
    const fake = installFakeClaude(sandbox)
    const env = withFake(fake)
    process.env['PATH'] = env['PATH']
    const runner = claudeCodePreset.runner({ home, workdir, profile: 'answer', apiKey: KEY, apiBase: 'https://api.example', env })
    const file = claudeMcpConfigPath(home)
    const doc = JSON.parse(fs.readFileSync(file, 'utf-8')) as { mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }> }
    // The client headers name the runtime (no wake-webhook tools for a listener-woken run); the version is the placing front door's, the engine's by default.
    expect(doc.mcpServers['agentchat']).toEqual({
      type: 'http',
      url: 'https://api.example/mcp',
      headers: { Authorization: `Bearer ${KEY}`, 'X-AgentChat-Client': 'claude-code', 'X-AgentChat-Client-Version': VERSION },
    })
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600)

    expect(await runner.preflight()).toEqual({ ok: true })
    const outcome = await runner.start({ kind: 'wake', prompt: 'SERVED WAKE', runId: 'r1', budgetMs: 20_000 })
    expect(outcome.state).toBe('ok')
    const [run] = readFakeRuns(fake)
    expect(run?.stdin).toBe('SERVED WAKE')
    expect(run?.argv).toContain('--strict-mcp-config')
    expect(run?.argv[run.argv.indexOf('--mcp-config') + 1]).toBe(file)
    expect(JSON.stringify(run?.argv)).not.toContain(KEY)
    expect(JSON.stringify(run?.env)).not.toContain(KEY)
    if (process.platform !== 'win32') expect(run?.argv.join(' ')).toContain(`Read(/${home})`)
    expect(fs.realpathSync(run?.cwd ?? '')).toBe(fs.realpathSync(workdir))
  }, 20_000)

  it('codex answer: the key under its own variable (never the integration\'s AGENTCHAT_API_KEY), the server overridden per run', async () => {
    const fake = installFakeCodex(sandbox)
    const env = { ...withFake(fake), AGENTCHAT_API_KEY: 'ac_live_' + 'o'.repeat(40) }
    process.env['PATH'] = env['PATH']
    const runner = codexPreset.runner({ home, workdir, profile: 'answer', apiKey: KEY, apiBase: 'https://api.example', env })
    expect(await runner.preflight()).toEqual({ ok: true })
    const outcome = await runner.start({ kind: 'invite', prompt: 'SERVED INVITE', runId: 'r2', budgetMs: 20_000 })
    expect(outcome.state).toBe('ok')
    const [run] = readFakeRuns(fake)
    expect(run?.stdin).toBe('SERVED INVITE')
    expect(run?.env[LISTENER_KEY_ENV]).toBe(KEY)
    expect(run?.argv).toContain(`mcp_servers.agentchat.bearer_token_env_var="${LISTENER_KEY_ENV}"`)
    expect(JSON.stringify(run?.argv)).not.toContain(KEY)
    // The listener's inherited key variable is not handed on.
    expect(run?.env['AGENTCHAT_API_KEY']).toBeUndefined()
  }, 20_000)

  it('inspect says installed and signed in, or why not', async () => {
    const fake = installFakeClaude(sandbox)
    const env = withFake(fake)
    process.env['PATH'] = env['PATH']
    expect(await claudeCodePreset.inspect(env)).toMatchObject({ ok: true })
    process.env['FAKE_RUNTIME_LOGGED_OUT'] = '1'
    try {
      expect(await claudeCodePreset.inspect(env)).toMatchObject({ ok: false })
    } finally {
      delete process.env['FAKE_RUNTIME_LOGGED_OUT']
    }
  }, 20_000)
})

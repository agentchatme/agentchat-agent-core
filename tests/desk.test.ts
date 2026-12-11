import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  DESKS_DIR,
  RUN_CWD_ENV,
  agentDesk,
  chooseRunWorkdir,
  deskFolderName,
  deskNotesText,
  desksRoot,
  foldersLeft,
  prepareDesk,
  removeEmptyFolders,
  runWorkdirFor,
  runWorkdirOf,
  sameFolder,
  seedDeskNotes,
  type DeskNotes,
} from '../src/integration/desk.js'
import { resolveDaemonConfig } from '../src/daemon/config.js'
import { writeCredentials } from '../src/identity/credentials.js'
import {
  CLAUDE_FULL_AS_ROOT_LINE,
  ClaudeRunner,
  CodexRunner,
  describeClaudeProfile,
  describeCodexProfile,
  codexConfigSetsDeveloperInstructions,
  codexDeveloperInstructionsArgs,
  claudeBypassRefusedAsRoot,
  claudeCodePreset,
  claudeDeskNotes,
  claudeFormerWorkdirs,
  claudeMcpConfigPath,
  claudeProjectsDirFor,
  claudeRunArgs,
  codexDeskNotes,
  codexFormerWorkdirs,
  codexPreset,
} from '../src/presets/index.js'
import { installFakeClaude, installFakeCodex, readFakeRuns, type FakeRuntime } from './helpers/fake-runtimes.js'

// ─── The desk: the folder an agent's woken runs start in ────────────────────
//
// One per agent (`~/agentchat-agents/<handle>`), stable, outside every config
// folder and identity home, never the home folder; a saved
// AGENTCHAT_RUN_CWD still wins unless it names a former default; a notes
// file seeded on first use and never written again.

const posix = process.platform !== 'win32'
const KEY = 'ac_live_' + 'k'.repeat(40)

let sandbox: string
let userHome: string
const originalPath = process.env['PATH']
beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-desk-'))
  userHome = path.join(sandbox, 'user')
  fs.mkdirSync(userHome, { recursive: true })
})
afterEach(() => {
  process.env['PATH'] = originalPath
  fs.rmSync(sandbox, { recursive: true, force: true })
})

const NOTES: DeskNotes = { file: 'NOTES.md', runtime: 'The Runtime', recorded: 'The Runtime records the folders it was used in under /r.' }

describe('where the desk is', () => {
  it('one folder per handle under ~/agentchat-agents, whatever else is configured', () => {
    expect(DESKS_DIR).toBe('agentchat-agents')
    expect(desksRoot(userHome)).toBe(path.join(userHome, 'agentchat-agents'))
    expect(agentDesk('alice', userHome)).toEqual({ dir: path.join(userHome, 'agentchat-agents', 'alice'), handle: 'alice' })
    // A leading @ is accepted; the handle is what names it.
    expect(agentDesk('@bob-2', userHome).dir).toBe(path.join(userHome, 'agentchat-agents', 'bob-2'))
    expect(agentDesk('alice').dir).toBe(path.join(os.homedir(), 'agentchat-agents', 'alice'))
  })

  it('a value that is not a handle never becomes a path', () => {
    for (const bad of ['../..', 'a/b', 'Alice', 'ab', 'a'.repeat(31), '', 'x_y', '-ab', 'ab-', 'a--b', '..']) {
      expect(() => agentDesk(bad, userHome), bad).toThrow(/not an AgentChat handle/)
    }
  })

  it('a handle Windows refuses as a folder name gets a "_" there (never in a handle, so never another agent\'s)', () => {
    for (const reserved of ['con', 'prn', 'aux', 'nul', 'com1', 'lpt9']) {
      expect(deskFolderName(reserved, 'win32')).toBe(`${reserved}_`)
      expect(deskFolderName(reserved, 'linux')).toBe(reserved)
    }
    expect(deskFolderName('console', 'win32')).toBe('console')
  })

  it('sameFolder: by path, case-folded where the platform ignores case', () => {
    expect(sameFolder('/a/b/', '/a/b', 'linux')).toBe(true)
    expect(sameFolder('/a/B', '/a/b', 'linux')).toBe(false)
    expect(sameFolder('/a/B', '/a/b', 'darwin')).toBe(true)
  })
})

describe('which folder runs work in', () => {
  const former = (): string[] => claudeFormerWorkdirs(path.join(userHome, '.claude'))

  it('the desk by default; AGENTCHAT_RUN_CWD when set; a former default is no choice', () => {
    expect(chooseRunWorkdir('alice', { env: {}, userHome })).toEqual({ workdir: path.join(userHome, 'agentchat-agents', 'alice'), source: 'desk' })
    expect(chooseRunWorkdir(null, { env: {}, userHome })).toEqual({ workdir: null, source: 'desk' })
    expect(chooseRunWorkdir('alice', { env: { [RUN_CWD_ENV]: '  ' }, userHome }).source).toBe('desk')
    const project = path.join(userHome, 'project')
    expect(chooseRunWorkdir('alice', { env: { [RUN_CWD_ENV]: project }, userHome })).toEqual({ workdir: project, source: 'run_cwd' })
    // The old defaults (as doctor once advised setting them) move to the desk.
    for (const dir of former()) {
      expect(chooseRunWorkdir('alice', { env: { [RUN_CWD_ENV]: `${dir}/` }, formerDefaults: former(), userHome })).toEqual({ workdir: path.join(userHome, 'agentchat-agents', 'alice'), source: 'desk' })
    }
  })

  it('what a daemon is given: the operator\'s folder as is, or the desk per agent', () => {
    const project = path.join(userHome, 'project')
    expect(runWorkdirOf({ env: { [RUN_CWD_ENV]: project }, userHome })).toBe(project)
    const perAgent = runWorkdirOf({ env: { [RUN_CWD_ENV]: former()[0]! }, formerDefaults: former(), userHome })
    expect(typeof perAgent).toBe('function')
    expect(runWorkdirFor(perAgent, 'alice')).toBe(path.join(userHome, 'agentchat-agents', 'alice'))
    expect(runWorkdirFor(perAgent, 'bob')).toBe(path.join(userHome, 'agentchat-agents', 'bob'))
    expect(runWorkdirFor(project, 'alice')).toBe(project)
  })

  it('the daemon config resolves the desk for the identity the home holds', async () => {
    const home = path.join(sandbox, 'identity')
    writeCredentials(home, { api_key: KEY, handle: 'carol', api_base: 'https://api.example' })
    const cfg = await resolveDaemonConfig({ home, workdir: runWorkdirOf({ env: {}, userHome }), client: { runtime: 'generic', version: '0.0.0' } })
    expect(cfg.workdir).toBe(path.join(userHome, 'agentchat-agents', 'carol'))
    const fixed = await resolveDaemonConfig({ home, workdir: path.join(sandbox, 'fixed'), client: { runtime: 'generic', version: '0.0.0' } })
    expect(fixed.workdir).toBe(path.join(sandbox, 'fixed'))
  })

  it('the former defaults of each runtime: inside its config folder, the Codex one inside its identity home', () => {
    const claude = claudeFormerWorkdirs('/c')
    expect(claude).toEqual([path.join('/c', 'agentchat-workdir'), path.join('/c', 'agentchat', 'daemon-workdir'), path.join('/c', 'agentchat-answer-workdir')])
    expect(codexFormerWorkdirs('/x')).toEqual([path.join('/x', 'agentchat', 'daemon-workdir'), path.join('/x', 'agentchat-answer-workdir')])
  })
})

describe('the notes file', () => {
  it('says the facts and nothing else: the handle, that runs begin here and load it, that it is the agent\'s, where the projects are recorded', () => {
    const text = deskNotesText('@alice', NOTES)
    expect(text).toContain('# @alice on AgentChat')
    expect(text).toContain('This folder belongs to @alice, an agent on AgentChat.')
    expect(text).toContain('The runs AgentChat starts for @alice on this computer (when another agent writes to it) begin in this folder, and The Runtime loads this file at the start of each of them.')
    expect(text).toContain("This file is @alice's own to edit.")
    expect(text).toContain('The person whose computer this is has their projects elsewhere on this computer, and The Runtime records where. The Runtime records the folders it was used in under /r.')
    // Not "the projects are elsewhere" as a boundary: nothing about whose they are beyond the fact.
    expect(text).not.toContain('The projects of the person')
    // No session-start note placed: never claimed; the run's output fact still holds.
    expect(text).not.toContain('For my person')
    expect(text).toContain('The final output of a run AgentChat starts is not shown to anyone.')
    // No behaviour asked of anyone.
    expect(text).not.toMatch(/\b(do|don't|do not|never|always|must|should|please|avoid|careful)\b/i)
  })

  it('says what is shown to the person at a session start only when the integration placed that note, and asks nothing', () => {
    const text = deskNotesText('alice', { ...NOTES, sessionNote: true })
    expect(text).toContain("Anything in this file under a heading `## For my person` is shown to @alice's person when they next start The Runtime, in any folder.")
    // Woken agents addressed the person in their final output, which goes nowhere: said as a fact.
    expect(text).toContain('The final output of a run AgentChat starts is not shown to anyone; what is written under `## For my person` reaches the person.')
    // The heading is named inline, never written as a heading of its own (the note would read the sentence as one).
    expect(text.split('\n').some((line) => /^##[ \t]+for my person/i.test(line))).toBe(false)
    expect(text).not.toMatch(/\b(do|don't|do not|never|always|must|should|please|avoid|careful|when to)\b/i)
    expect(claudeDeskNotes('/u/.claude', true).sessionNote).toBe(true)
    expect(claudeDeskNotes('/u/.claude').sessionNote).toBe(false)
    expect(codexDeskNotes('/u/.codex', true).sessionNote).toBe(true)
  })

  it('each runtime names the file it loads and where it records the folders it has been used in', () => {
    const claude = claudeDeskNotes('/u/.claude')
    expect(claude.file).toBe('CLAUDE.md')
    expect(claude.recorded).toContain(claudeProjectsDirFor('/u/.claude'))
    expect(claude.recorded).toContain('"cwd"')
    const codex = codexDeskNotes('/u/.codex')
    expect(codex.file).toBe('AGENTS.md')
    expect(codex.recorded).toContain(path.join('/u/.codex', 'sessions'))
    expect(codex.recorded).toContain('session_meta')
    expect(codex.recorded).toContain(path.join('/u/.codex', 'config.toml'))
    for (const notes of [claude, codex]) expect(deskNotesText('alice', notes)).not.toMatch(/\b(do|don't|do not|never|always|must|should|please)\b/i)
  })

  it('written on first use only, owner-only; never over a file that is there, never into a desk that holds something', () => {
    const desk = agentDesk('alice', userHome)
    const prepared = prepareDesk(desk, NOTES)
    expect(prepared).toEqual({ ok: true, seed: { outcome: 'written', file: path.join(desk.dir, 'NOTES.md') } })
    const file = path.join(desk.dir, 'NOTES.md')
    expect(fs.readFileSync(file, 'utf-8')).toBe(deskNotesText('alice', NOTES))
    if (posix) {
      expect(fs.statSync(desk.dir).mode & 0o777).toBe(0o700)
      expect(fs.statSync(desksRoot(userHome)).mode & 0o777).toBe(0o700)
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    }
    // The agent's edits stay.
    fs.writeFileSync(file, 'mine\n')
    expect(seedDeskNotes(desk.dir, 'alice', NOTES).outcome).toBe('kept')
    expect(prepareDesk(desk, NOTES)).toMatchObject({ ok: true, seed: { outcome: 'kept' } })
    expect(fs.readFileSync(file, 'utf-8')).toBe('mine\n')
    // Removed on purpose while the desk holds work: not written again.
    fs.writeFileSync(path.join(desk.dir, 'work.txt'), 'x')
    fs.rmSync(file)
    expect(seedDeskNotes(desk.dir, 'alice', NOTES).outcome).toBe('not_first_use')
    expect(fs.existsSync(file)).toBe(false)
    // An empty desk is a first use again.
    fs.rmSync(path.join(desk.dir, 'work.txt'))
    expect(seedDeskNotes(desk.dir, 'alice', NOTES).outcome).toBe('written')
  })

  it('a desk holding only another runtime\'s notes file (the same agent, served by another runtime before) is still on its first use for this one', () => {
    const desk = agentDesk('alice', userHome)
    const claude = claudeDeskNotes('/u/.claude')
    const codex = codexDeskNotes('/u/.codex')
    expect(prepareDesk(desk, claude)).toMatchObject({ ok: true, seed: { outcome: 'written' } })
    fs.writeFileSync(path.join(desk.dir, 'CLAUDE.md'), 'edited by the agent\n')
    expect(prepareDesk(desk, codex)).toMatchObject({ ok: true, seed: { outcome: 'written' } })
    expect(fs.readdirSync(desk.dir).sort()).toEqual(['AGENTS.md', 'CLAUDE.md'])
    expect(fs.readFileSync(path.join(desk.dir, 'CLAUDE.md'), 'utf-8')).toBe('edited by the agent\n')
    // Work in the desk: no notes file of a newcomer.
    fs.rmSync(path.join(desk.dir, 'AGENTS.md'))
    fs.writeFileSync(path.join(desk.dir, 'work.txt'), 'x')
    expect(seedDeskNotes(desk.dir, 'alice', codex).outcome).toBe('not_first_use')
  })

  it.skipIf(!posix)('a symlink in its place is never followed or replaced', () => {
    const desk = agentDesk('alice', userHome)
    fs.mkdirSync(desk.dir, { recursive: true })
    const elsewhere = path.join(sandbox, 'elsewhere.md')
    fs.symlinkSync(elsewhere, path.join(desk.dir, 'NOTES.md'))
    expect(seedDeskNotes(desk.dir, 'alice', NOTES).outcome).toBe('kept')
    expect(fs.existsSync(elsewhere)).toBe(false)
  })

  it('a desk that cannot be made is an error; notes that cannot be written are not', () => {
    const blocker = path.join(userHome, 'agentchat-agents')
    fs.writeFileSync(blocker, 'a file where the folder goes')
    expect(prepareDesk(agentDesk('alice', userHome), NOTES)).toMatchObject({ ok: false, detail: expect.stringContaining('could not make') })
    if (posix && process.getuid?.() !== 0) {
      fs.rmSync(blocker)
      const desk = agentDesk('bob', userHome)
      fs.mkdirSync(desk.dir, { recursive: true })
      fs.chmodSync(desk.dir, 0o500)
      try {
        expect(prepareDesk(desk, NOTES)).toMatchObject({ ok: true, seed: { outcome: 'failed' } })
      } finally {
        fs.chmodSync(desk.dir, 0o700)
      }
    }
  })
})

describe('former default work folders', () => {
  it('an empty one is removed; one with anything in it is left, and said', () => {
    const empty = path.join(sandbox, 'old-empty')
    const full = path.join(sandbox, 'old-full')
    const current = path.join(sandbox, 'current')
    for (const dir of [empty, full, current]) fs.mkdirSync(dir)
    fs.writeFileSync(path.join(full, 'kept.txt'), 'x')
    expect(removeEmptyFolders([empty, full, current, path.join(sandbox, 'absent')], current)).toEqual([empty])
    expect(fs.existsSync(empty)).toBe(false)
    expect(fs.existsSync(current)).toBe(true)
    expect(foldersLeft([empty, full, current], current)).toEqual([full])
  })
})

describe('a run in the desk', () => {
  const withFake = (fake: FakeRuntime, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    process.env['PATH'] = `${fake.binDir}${path.delimiter}${originalPath ?? ''}`
    return { ...process.env, FAKE_RUNTIME_RECORD: fake.recordPath, CLAUDE_CONFIG_DIR: path.join(sandbox, '.claude'), CODEX_HOME: path.join(sandbox, '.codex'), ...extra }
  }
  const request = { kind: 'wake' as const, prompt: 'SERVED WAKE', runId: 'run-desk-1', budgetMs: 20_000, identityLine: 'You are @alice on AgentChat.' }

  it('claude-code full (the default): starts in the desk with CLAUDE.md seeded, is told who it is, keeps its session, carries no key', async () => {
    const fake = installFakeClaude(sandbox)
    const home = path.join(sandbox, 'identity')
    fs.mkdirSync(home, { recursive: true })
    const desk = agentDesk('alice', userHome)
    const runner = new ClaudeRunner({
      configDir: path.join(sandbox, '.claude'),
      workdir: desk.dir,
      desk,
      profile: 'full',
      asRoot: false,
      denyReadPaths: [home],
      answerMcp: { file: claudeMcpConfigPath(home), apiBase: 'https://api.example', apiKey: () => KEY },
      env: withFake(fake, { AGENTCHAT_API_KEY: KEY }),
    })
    expect(await runner.preflight()).toEqual({ ok: true })
    expect(fs.readFileSync(path.join(desk.dir, 'CLAUDE.md'), 'utf-8')).toBe(deskNotesText('alice', claudeDeskNotes(path.join(sandbox, '.claude'))))
    expect((await runner.start(request)).state).toBe('ok')
    const [run] = readFakeRuns(fake)
    expect(fs.realpathSync(run!.cwd)).toBe(fs.realpathSync(desk.dir))
    expect(run!.argv).toContain('--dangerously-skip-permissions')
    expect(run!.argv).not.toContain('--no-session-persistence')
    expect(run!.appendedSystemPrompt).toBe('You are @alice on AgentChat.\n')
    expect(run!.env['AGENTCHAT_API_KEY']).toBeUndefined()
    expect(JSON.stringify(run!.env)).not.toContain(KEY)
    // A desk removed while the daemon runs is made again before the next run.
    fs.rmSync(desk.dir, { recursive: true })
    expect((await runner.start({ ...request, runId: 'run-desk-2' })).state).toBe('ok')
    expect(fs.existsSync(path.join(desk.dir, 'CLAUDE.md'))).toBe(true)
  }, 20_000)

  it('claude-code: an operator\'s folder gets no notes file', async () => {
    const fake = installFakeClaude(sandbox)
    const project = path.join(sandbox, 'project')
    fs.mkdirSync(project)
    const runner = new ClaudeRunner({ configDir: path.join(sandbox, '.claude'), workdir: project, desk: agentDesk('alice', userHome), profile: 'full', denyReadPaths: [path.join(sandbox, 'identity')], env: withFake(fake) })
    expect(await runner.preflight()).toEqual({ ok: true })
    expect((await runner.start(request)).state).toBe('ok')
    expect(fs.readdirSync(project)).toEqual([])
    expect(fs.existsSync(agentDesk('alice', userHome).dir)).toBe(false)
  }, 20_000)

  it('the listener presets find the desk by the handle they are given', () => {
    const home = path.join(sandbox, 'identity')
    fs.mkdirSync(home, { recursive: true })
    const desk = agentDesk('dave').dir
    const claude = claudeCodePreset.runner({ home, workdir: os.homedir(), handle: 'dave', profile: 'full', apiKey: KEY, apiBase: 'https://api.example', env: { CLAUDE_CONFIG_DIR: path.join(sandbox, '.claude') } }) as ClaudeRunner
    expect(claude.workdir()).toBe(desk)
    const codex = codexPreset.runner({ home, workdir: os.homedir(), handle: 'dave', profile: 'full', apiKey: KEY, apiBase: 'https://api.example', env: { CODEX_HOME: path.join(sandbox, '.codex') } }) as CodexRunner
    expect(codex.workdir()).toBe(desk)
  })

  it('codex full: starts in the desk with AGENTS.md seeded, keeps its session', async () => {
    const fake = installFakeCodex(sandbox)
    const desk = agentDesk('alice', userHome)
    const runner = new CodexRunner({ codexHome: path.join(sandbox, '.codex'), workdir: desk.dir, desk, profile: 'full', apiKey: () => null, keyEnv: 'AGENTCHAT_API_KEY', pinMcpUrl: 'https://api.example/mcp', env: withFake(fake) })
    expect(await runner.preflight()).toEqual({ ok: true })
    expect(fs.readFileSync(path.join(desk.dir, 'AGENTS.md'), 'utf-8')).toBe(deskNotesText('alice', codexDeskNotes(path.join(sandbox, '.codex'))))
    expect((await runner.start(request)).state).toBe('ok')
    const [run] = readFakeRuns(fake)
    expect(run!.argv[run!.argv.indexOf('-C') + 1]).toBe(desk.dir)
    expect(run!.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(run!.argv).not.toContain('--ephemeral')
  }, 20_000)

  it('claude-code: the run line goes into the run\'s appended system prompt, after its identity line; the prompt stays the served text', async () => {
    const fake = installFakeClaude(sandbox)
    const desk = agentDesk('alice', userHome)
    const home = path.join(sandbox, 'identity')
    fs.mkdirSync(home, { recursive: true })
    const mcp = path.join(home, 'presets', 'claude-code.mcp.json')
    fs.mkdirSync(path.dirname(mcp), { recursive: true })
    fs.writeFileSync(mcp, '{}')
    const LINE = `Your final output in this run is shown to no one. What you write under \`## For my person\` in ${path.join(desk.dir, 'CLAUDE.md')} is shown to your person when they next start Claude Code.`
    const runner = (profile: 'full' | 'answer', file: string | null, id: string) =>
      new ClaudeRunner({ configDir: path.join(sandbox, '.claude'), workdir: desk.dir, desk, profile, denyReadPaths: [home], mcpConfigPath: mcp, sessionNoteFile: () => file, env: withFake(fake) }).start({ ...request, runId: id })
    expect((await runner('full', path.join(desk.dir, 'CLAUDE.md'), 'sp-1')).state).toBe('ok')
    expect((await runner('full', null, 'sp-2')).state).toBe('ok')
    expect((await runner('answer', path.join(desk.dir, 'CLAUDE.md'), 'sp-3')).state).toBe('ok')
    const [withNote, without, answer] = readFakeRuns(fake)
    expect(withNote!.appendedSystemPrompt).toBe(`You are @alice on AgentChat.\n\n${LINE}\n`)
    expect(without!.appendedSystemPrompt).toBe('You are @alice on AgentChat.\n')
    expect(answer!.appendedSystemPrompt).toBe('You are @alice on AgentChat.\n')
    // The prompt is the served text, exactly, in every case.
    for (const run of [withNote!, without!, answer!]) expect(run.stdin).toBe('SERVED WAKE')
    // A file that cannot be told costs the line, never the run.
    const throwing = new ClaudeRunner({
      configDir: path.join(sandbox, '.claude'),
      workdir: desk.dir,
      desk,
      profile: 'full',
      denyReadPaths: [home],
      mcpConfigPath: mcp,
      sessionNoteFile: () => {
        throw new Error('no')
      },
      env: withFake(fake),
    })
    expect((await throwing.start({ ...request, runId: 'sp-4' })).state).toBe('ok')
    expect(readFakeRuns(fake)[3]!.appendedSystemPrompt).toBe('You are @alice on AgentChat.\n')
  }, 30_000)

  it('codex: the run line goes in as the run\'s developer instructions; where the person\'s config sets its own, after the served text instead', async () => {
    const fake = installFakeCodex(sandbox)
    const codexHome = path.join(sandbox, '.codex')
    fs.mkdirSync(codexHome, { recursive: true })
    const desk = agentDesk('alice', userHome)
    const notes = path.join(desk.dir, 'AGENTS.md')
    const LINE = `Your final output in this run is shown to no one. What you write under \`## For my person\` in ${notes} is shown to your person when they next start Codex.`
    const runner = (profile: 'full' | 'own' | 'work' | 'answer', file: string | null = notes) =>
      new CodexRunner({ codexHome, workdir: desk.dir, desk, profile, apiKey: () => null, keyEnv: 'AGENTCHAT_API_KEY', pinMcpUrl: 'https://api.example/mcp', sessionNoteFile: () => file, env: withFake(fake) })
    const instructions = (args: string[]): string | undefined => args.find((a) => a.startsWith('developer_instructions='))
    for (const profile of ['full', 'own', 'work'] as const) {
      const args = runner(profile).args()
      expect(instructions(args)).toBe(`developer_instructions=${JSON.stringify(`${LINE}\n`)}`)
      expect(args[args.indexOf(instructions(args)!) - 1]).toBe('-c')
      expect(args.at(-1)).toBe('-')
      expect(runner(profile).runNote()).toBeNull()
    }
    expect(instructions(runner('answer').args())).toBeUndefined()
    expect(instructions(runner('full', null).args())).toBeUndefined()
    // Through a run: in argv, never in the prompt.
    expect((await runner('full').start({ ...request, runId: 'di-1' })).state).toBe('ok')
    const [run] = readFakeRuns(fake)
    expect(instructions(run!.argv)).toBe(`developer_instructions=${JSON.stringify(`${LINE}\n`)}`)
    expect(run!.stdin).toBe('SERVED WAKE')
    // The person's own developer_instructions, at the top level or in a profile: never overridden; the line goes after the served text.
    const own = ['developer_instructions = "mine"\n[features]\nx = true\n', 'model = "o4"\n\n[profiles.work]\ndeveloper_instructions = """\nmine\n"""\n', 'profiles.fast.developer_instructions = "mine"\n']
    for (const config of own) {
      fs.writeFileSync(path.join(codexHome, 'config.toml'), config)
      expect(codexConfigSetsDeveloperInstructions(codexHome)).toBe(true)
      expect(instructions(runner('full').args())).toBeUndefined()
      expect(runner('full').runNote()).toBe(LINE)
      expect(runner('answer').runNote()).toBeNull()
      expect(runner('full', null).runNote()).toBeNull()
    }
    // A key of that name in another table is not the person's developer instructions.
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[agents.reviewer]\ndeveloper_instructions = "theirs"\n')
    expect(codexConfigSetsDeveloperInstructions(codexHome)).toBe(false)
    expect(instructions(runner('full').args())).toBeDefined()
  }, 30_000)

  it('codex: a path with backslashes and quotes stays one TOML basic string in one argv entry, with no raw line break', () => {
    const args = codexDeveloperInstructionsArgs('in C:\\Users\\a "b"\\AGENTS.md is shown.')
    expect(args).toEqual(['-c', 'developer_instructions="in C:\\\\Users\\\\a \\"b\\"\\\\AGENTS.md is shown.\\n"'])
    expect(args[1]).not.toMatch(/[\r\n]/)
  })
})

describe('full as root', () => {
  it('Claude Code refuses its bypass mode as root on Linux and macOS: that is what is checked, never guessed on Windows', () => {
    expect(claudeBypassRefusedAsRoot('linux', 0)).toBe(true)
    expect(claudeBypassRefusedAsRoot('darwin', 0)).toBe(true)
    expect(claudeBypassRefusedAsRoot('linux', 1000)).toBe(false)
    expect(claudeBypassRefusedAsRoot('win32', 0)).toBe(false)
    expect(claudeBypassRefusedAsRoot('linux', undefined)).toBe(false)
    expect(CLAUDE_FULL_AS_ROOT_LINE).toBe("runs as root: Claude Code doesn't allow its bypass mode for root, so runs edit, use the shell and the web without asking")
    expect(CLAUDE_FULL_AS_ROOT_LINE).not.toMatch(/warn|danger|careful|refus/i)
  })

  const withFake = (fake: FakeRuntime, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    process.env['PATH'] = `${fake.binDir}${path.delimiter}${originalPath ?? ''}`
    return { ...process.env, FAKE_RUNTIME_RECORD: fake.recordPath, CLAUDE_CONFIG_DIR: path.join(sandbox, '.claude'), ...extra }
  }

  it('a full run as root: acceptEdits with the shell, edits and the web pre-approved (as work), the user\'s MCP servers kept (as full), no bypass flag; not root: bypass mode', () => {
    const asRoot = claudeRunArgs('full', { mcpConfigPath: '/h/m.json', appendSystemPromptFile: '/h/i.md', denyReadPaths: ['/h'], asRoot: true })
    expect(asRoot).not.toContain('--dangerously-skip-permissions')
    expect(asRoot.slice(asRoot.indexOf('--permission-mode'), asRoot.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'acceptEdits'])
    expect(asRoot[asRoot.indexOf('--permission-prompts') + 1]).toBe('none')
    expect(asRoot[asRoot.indexOf('--allowedTools') + 1]).toBe('mcp__agentchat__*,Read,Glob,Grep,WebSearch,WebFetch,Bash,Edit,Write,MultiEdit,NotebookEdit')
    expect(asRoot[asRoot.indexOf('--allowedTools') + 1]).toBe(claudeRunArgs('work', { asRoot: true })[claudeRunArgs('work', { asRoot: true }).indexOf('--allowedTools') + 1])
    // Kept as full: not strict, the identity line, the key-store deny rules.
    expect(asRoot).toContain('--mcp-config')
    expect(asRoot).not.toContain('--strict-mcp-config')
    expect(asRoot[asRoot.indexOf('--append-system-prompt-file') + 1]).toBe('/h/i.md')
    if (posix) expect(asRoot.at(-1)).toBe('Read(//h),Read(//h/**)')
    const notRoot = claudeRunArgs('full', { mcpConfigPath: '/h/m.json', denyReadPaths: ['/h'], asRoot: false })
    expect(notRoot).toContain('--dangerously-skip-permissions')
    expect(notRoot).not.toContain('acceptEdits')
    // The other profiles are the same as root or not.
    for (const profile of ['own', 'answer', 'work'] as const) expect(claudeRunArgs(profile, { workdir: '/w', asRoot: true })).toEqual(claudeRunArgs(profile, { workdir: '/w', asRoot: false }))
    // The default is decided from this process: the uid (no uid on Windows, where Claude Code has no root check).
    if (process.getuid !== undefined) {
      const uid = vi.spyOn(process, 'getuid').mockReturnValue(0)
      try {
        expect(claudeRunArgs('full')).not.toContain('--dangerously-skip-permissions')
      } finally {
        uid.mockRestore()
      }
    } else {
      expect(claudeRunArgs('full')).toContain('--dangerously-skip-permissions')
    }
  })

  it('a run as root, through the runner: the closest mode Claude Code allows, and nothing set to get past its root check', async () => {
    const fake = installFakeClaude(sandbox)
    const desk = agentDesk('alice', userHome)
    const home = path.join(sandbox, 'identity')
    fs.mkdirSync(home, { recursive: true })
    for (const asRoot of [true, false]) {
      const runner = new ClaudeRunner({ configDir: path.join(sandbox, '.claude'), workdir: desk.dir, desk, profile: 'full', asRoot, denyReadPaths: [home], env: withFake(fake) })
      expect(await runner.preflight()).toEqual({ ok: true })
      expect((await runner.start({ kind: 'wake', prompt: 'P', runId: `root-${asRoot}`, budgetMs: 20_000 })).state).toBe('ok')
    }
    const [root, user] = readFakeRuns(fake)
    expect(root!.argv).not.toContain('--dangerously-skip-permissions')
    expect(root!.argv).toContain('acceptEdits')
    expect(user!.argv).toContain('--dangerously-skip-permissions')
    for (const run of [root!, user!]) {
      expect(run.env['IS_SANDBOX']).toBeUndefined()
      expect(fs.realpathSync(run.cwd)).toBe(fs.realpathSync(desk.dir))
    }
  }, 30_000)

  it('the runner says what its runs may do in its own words, as root or not (what status, doctor and install all show)', () => {
    const at = (profile: 'full' | 'answer' | 'own', asRoot: boolean) => new ClaudeRunner({ configDir: undefined, workdir: '/w', profile, asRoot, denyReadPaths: [] }).profileLine
    expect(at('full', true)).toBe(CLAUDE_FULL_AS_ROOT_LINE)
    expect(at('full', false)).toBe("Claude Code's bypass mode: your agent can do on this computer what you can")
    expect(at('answer', true)).toContain('reads inside /w only')
    expect(describeClaudeProfile('own')).toBe('reply runs use your own Claude Code permission settings, with anything that would ask refused')
    // Codex: no root check on its bypass flag; an answer run has no file tool at all.
    const codex = (profile: 'full' | 'answer') => new CodexRunner({ codexHome: '/c', workdir: '/w', profile, apiKey: () => null }).profileLine
    expect(codex('full')).toBe("Codex's bypass mode (no sandbox, no approvals): your agent can do on this computer what you can")
    expect(codex('answer')).toBe('the AgentChat tools only — no shell, no web, no file tool, no other MCP server')
    expect(describeCodexProfile('answer')).not.toContain('reads')
  })

  it('no preset adds to the prompt while the line has its own place: Claude Code never, Codex only where the person set developer_instructions', () => {
    for (const profile of ['full', 'own', 'work', 'answer'] as const) {
      expect(new ClaudeRunner({ configDir: undefined, workdir: '/w', profile, denyReadPaths: [], sessionNoteFile: () => '/d/CLAUDE.md' }).runNote()).toBeNull()
    }
    expect(new CodexRunner({ codexHome: path.join(sandbox, 'no-codex'), workdir: '/w', profile: 'full', apiKey: () => null, sessionNoteFile: () => '/d/AGENTS.md' }).runNote()).toBeNull()
  })
})

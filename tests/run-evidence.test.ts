import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { integration as kit, ListenerReasonKind, ListenerState } from 'agentchatme'
import { FAILED_RUNS_REPORTED, Integration } from '../src/integration/integration.js'
import { RUNS_FAILING_RECHECK_MS, type RecheckTimerHandle, type RecheckTimers } from '../src/integration/failing-recheck.js'
import type { ListenerReportSink } from '../src/integration/listener-report.js'
import { describeRunEvidence, formatIntegrationStatus, readIntegrationStatus, repeatedFailedRuns, REPEATED_FAILED_CYCLES } from '../src/integration/status.js'
import { COMMAND_CHECK_TEXT, commandCheckPreflight, runCommandCheck, runOutcomeReasonKind } from '../src/integration/command-check.js'
import { runContextEnv } from '../src/integration/run-context.js'
import { listenerReasonKindOf } from '../src/identity/setup.js'
import { parseSystemdEnvironment, serviceEnvironment, setServiceCommandRunnerForTests, setServiceHostOsForTests, stableServicePath } from '../src/daemon/service.js'
import type { RunOutcome, RunPreflight, RunPreflightOptions, RunRequest, RunRunner } from '../src/integration/runner.js'
import { startServerDouble, until, type ServerDouble } from './helpers/server-double.js'

// ─── The runs' own outcomes put the listener report at runs_failing ─────────
//
// The lab's pd01: a wrapper script ending `exec dsh …`, `dsh` on PATH only in
// the agent's own shell (an npx folder the service's PATH leaves out). Every
// run died in 90 ms (exit 127, not_started); the listener's only check — its
// work folder — passed, so the report said `ok` for 68 minutes.
//
//   1  what a run says about why (`runOutcomeReasonKind`)
//   2  the command check: one run of the command with the check text
//   3  the integration: a run that did not start, or FAILED_RUNS_REPORTED in a
//      row, puts the report at runs_failing; only a completed run or a check
//      that runs the command clears it — never a preflight that cannot speak
//      for it; health() and the hand-over unchanged; the presets' runtime
//      check keeps its meaning (could not process)
//   4  the status file, status and doctor say it
//   5  the environment the service will give a command

const CLIENT = { runtime: 'generic' as const, version: '0.0.0-test' }
const KEY = 'ac_' + 'k'.repeat(40)
const MIN = 60_000
const HOUR = 60 * MIN
const OK_RUN: RunOutcome = { state: 'ok', exitCode: 0, durationMs: 1 }
/** pd01's runs, as `spawnRun` classified them. */
const PD01_RUN: RunOutcome = { state: 'not_started', exitCode: 127, durationMs: 90, detail: 'exit 127 with nothing on stdout: /home/lab/.agentchat/run-agentchat.sh: line 4: exec: dsh: not found' }
const FAILED_RUN: RunOutcome = { state: 'failed', exitCode: 1, durationMs: 8_000, detail: 'exit 1: Traceback (most recent call last): … KeyError' }
const posix = process.platform !== 'win32'

let sandbox: string
let double: ServerDouble | null
beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-run-evidence-'))
  double = null
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  setServiceCommandRunnerForTests(null)
  setServiceHostOsForTests(null)
  await double?.close()
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r))
}

/** The re-check's clock, by hand (as in listener-recheck.test.ts). */
class FakeTimers implements RecheckTimers {
  now = 0
  private seq = 0
  private readonly timers = new Map<number, { due: number; ms: number; fn: () => void }>()
  setTimeout(fn: () => void, ms: number): RecheckTimerHandle {
    const id = ++this.seq
    this.timers.set(id, { due: this.now + ms, ms, fn })
    return id as unknown as RecheckTimerHandle
  }
  clearTimeout(handle: RecheckTimerHandle): void {
    this.timers.delete(handle as unknown as number)
  }
  get armed(): number[] {
    return [...this.timers.values()].map((t) => t.ms)
  }
  async advance(ms: number, settle: () => Promise<void> = () => flush()): Promise<number> {
    this.now += ms
    let fired = 0
    for (;;) {
      let next: [number, { due: number; fn: () => void }] | null = null
      for (const entry of this.timers) if (entry[1].due <= this.now && (next === null || entry[1].due < next[1].due)) next = entry
      if (next === null) break
      this.timers.delete(next[0])
      fired += 1
      next[1].fn()
      await settle()
    }
    return fired
  }
}

/** What the reporter was told, in order (no sends). */
class FakeSink implements ListenerReportSink {
  readonly calls: Array<{ state: ListenerState; reasonKind: ListenerReasonKind | null }> = []
  private current: { state: ListenerState; reasonKind: ListenerReasonKind | null } | null = null
  set(state: ListenerState, reasonKind?: ListenerReasonKind): void {
    const entry = { state, reasonKind: state === 'ok' || state === 'stopped' ? null : (reasonKind ?? 'other') }
    this.calls.push(entry)
    this.current = entry
  }
  status(): kit.ListenerReporterStatus {
    return {
      instanceId: 'test-instance-0001',
      state: this.current?.state ?? null,
      reasonKind: this.current?.reasonKind ?? null,
      reported: null,
      pending: this.current !== null,
      failures: 0,
      lastError: null,
      nextAttemptAt: null,
      stopped: false,
    }
  }
  get now(): string | null {
    return this.current === null ? null : this.current.reasonKind === null ? this.current.state : `${this.current.state}/${this.current.reasonKind}`
  }
  get changes(): string[] {
    const out: string[] = []
    for (const c of this.calls) {
      const word = c.reasonKind === null ? c.state : `${c.state}/${c.reasonKind}`
      if (out[out.length - 1] !== word) out.push(word)
    }
    return out
  }
}

type CheckAnswer = RunPreflight | 'hang' | 'held'

/**
 * A runner scripted per conversation. `kind` says what checks it has:
 *   command — like `agentchat listen --run`: a preflight that sees only its
 *             work folder, and `checkCommand` (one run of the command);
 *   preset  — like Claude Code / Codex: a preflight that runs the binary and
 *             a `checkRuntime` (a model call);
 *   none    — like `agentchat forward`: neither check.
 */
class Runner implements RunRunner {
  readonly name: string
  preflights = 0
  starts = 0
  commandChecks = 0
  runtimeChecks = 0
  checkAborts = 0
  pre: RunPreflight = { ok: true }
  command: CheckAnswer = { ok: true }
  runtime: CheckAnswer = { ok: true }
  outcome: RunOutcome = OK_RUN
  readonly endings = new Map<string, RunOutcome>()
  hold = false
  private open: ((outcome: RunOutcome) => void) | null = null
  /** A `held` check waits for this. */
  private heldCheck: ((answer: RunPreflight) => void) | null = null
  readonly checkCommand?: (options?: RunPreflightOptions) => Promise<RunPreflight>
  readonly checkRuntime?: (options?: RunPreflightOptions) => Promise<RunPreflight>
  constructor(readonly kind: 'command' | 'preset' | 'none' | 'both') {
    this.name = kind === 'command' ? 'command' : kind === 'preset' ? 'claude' : kind === 'both' ? 'both' : 'forward'
    if (kind === 'command' || kind === 'both') this.checkCommand = (options) => this.answer('command', options)
    if (kind === 'preset' || kind === 'both') this.checkRuntime = (options) => this.answer('runtime', options)
  }
  private answer(which: 'command' | 'runtime', options: RunPreflightOptions = {}): Promise<RunPreflight> {
    if (which === 'command') this.commandChecks += 1
    else this.runtimeChecks += 1
    const answer = which === 'command' ? this.command : this.runtime
    if (answer === 'held') return new Promise<RunPreflight>((resolve) => (this.heldCheck = resolve))
    if (answer !== 'hang') return Promise.resolve(answer)
    return new Promise<RunPreflight>((resolve) =>
      options.signal?.addEventListener(
        'abort',
        () => {
          this.checkAborts += 1
          resolve({ ok: false, detail: 'stopped' })
        },
        { once: true },
      ),
    )
  }
  async preflight(): Promise<RunPreflight> {
    this.preflights += 1
    return this.pre
  }
  async start(request: RunRequest): Promise<RunOutcome> {
    this.starts += 1
    const ending = (request.conversationId !== undefined ? this.endings.get(request.conversationId) : undefined) ?? this.outcome
    if (!this.hold) return ending
    return new Promise<RunOutcome>((resolve) => {
      this.open = resolve
      request.signal?.addEventListener('abort', () => resolve({ state: 'failed', exitCode: null, durationMs: 1, detail: 'interrupted — the integration was stopping' }), { once: true })
    })
  }
  get running(): boolean {
    return this.open !== null
  }
  get checkHeld(): boolean {
    return this.heldCheck !== null
  }
  answerHeldCheck(answer: RunPreflight): void {
    const held = this.heldCheck
    this.heldCheck = null
    held?.(answer)
  }
  finish(outcome: RunOutcome): void {
    const open = this.open
    this.open = null
    open?.(outcome)
  }
}

const wake = (id: string, conversationId = 'conv_0'): void =>
  double!.send({ type: 'message.new', payload: { id, conversation_id: conversationId, sender: 'peer', content: { text: 'x' } } })

// ─── 1. why a run did not get done ──────────────────────────────────────────

describe('runOutcomeReasonKind: a command not found or not executable is runtime_missing; anything else other', () => {
  it.each([
    ['pd01: exit 127 from the shell (exec: dsh: not found)', PD01_RUN, 'runtime_missing'],
    ['exit 126: found, not executable', { state: 'not_started', exitCode: 126, durationMs: 5, detail: 'exit 126 with nothing on stdout: sh: ./agent.sh: Permission denied' }, 'runtime_missing'],
    ['a spawn ENOENT (no shell)', { state: 'not_started', exitCode: null, durationMs: 1, detail: 'Error: spawn claude ENOENT' }, 'runtime_missing'],
    ['a spawn EACCES', { state: 'not_started', exitCode: null, durationMs: 1, detail: 'Error: spawn /opt/agent EACCES' }, 'runtime_missing'],
    ["Windows cmd.exe: exit 1, 'is not recognized'", { state: 'not_started', exitCode: 1, durationMs: 30, detail: "exit 1 with nothing on stdout: 'dsh' is not recognized as an internal or external command, operable program or batch file." }, 'runtime_missing'],
    ['exit 1 at once (a missing module, signed out)', { state: 'not_started', exitCode: 1, durationMs: 40, detail: 'exit 1 with nothing on stdout: ModuleNotFoundError: No module named openai' }, 'other'],
    ['exit 127 after it started (it ran, then failed)', { state: 'failed', exitCode: 127, durationMs: 9_000, detail: 'exit 127' }, 'other'],
    ['a work folder that is gone: the shell itself cannot be spawned (POSIX)', { state: 'not_started', exitCode: null, durationMs: 1, detail: 'Error: spawn /bin/sh ENOENT' }, 'other'],
    ['a work folder that is gone (Windows)', { state: 'not_started', exitCode: null, durationMs: 1, detail: 'Error: spawn C:\\WINDOWS\\system32\\cmd.exe ENOENT' }, 'other'],
    ['forward: nothing answered (EACCES is the network\'s, not a command\'s)', { state: 'not_started', exitCode: null, durationMs: 3, detail: 'nothing answered at http://localhost:8787/wake (EACCES)' }, 'other'],
    ['a failed run', FAILED_RUN, 'other'],
    ['a timed-out run', { state: 'timed_out', exitCode: null, durationMs: 600_000, detail: 'run exceeded its 600 s budget and was killed' }, 'other'],
  ] as const)('%s → %s', (_what, outcome, kind) => {
    expect(runOutcomeReasonKind(outcome as RunOutcome)).toBe(kind)
  })
})

// ─── 2. the command check ───────────────────────────────────────────────────

describe('runCommandCheck: one run of the command as a run starts it, with the check text', () => {
  const node = JSON.stringify(process.execPath)
  const script = (body: string): string => {
    const file = path.join(sandbox, `s-${Math.random().toString(16).slice(2)}.cjs`)
    fs.writeFileSync(file, body)
    return file
  }

  it('the check text is facts only, and it reaches stdin with AGENTCHAT_WAKE_KIND=check in the work folder; exit 0 is ok, output never kept', async () => {
    // Facts, never an instruction (the deaf-agent rule): no verb a run could take as its task.
    expect(COMMAND_CHECK_TEXT).not.toMatch(/\b(reply|answer|respond|send|call|open|read|please|must|should|do not|don't)\b/i)
    expect(COMMAND_CHECK_TEXT.length).toBeLessThan(200)
    const out = path.join(sandbox, 'seen.json')
    const file = script(`let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{require('fs').writeFileSync(${JSON.stringify(out)},JSON.stringify({s,kind:process.env.AGENTCHAT_WAKE_KIND,conv:process.env.AGENTCHAT_CONVERSATION_ID??null,cwd:process.cwd()}));process.stdout.write('peer text that must not be kept');process.exit(0)})`)
    const workdir = fs.mkdtempSync(path.join(sandbox, 'w-'))
    const check = await runCommandCheck({ command: `${node} ${JSON.stringify(file)}`, shell: true, cwd: workdir, env: runContextEnv({ ...process.env, AGENTCHAT_CONVERSATION_ID: 'conv_inherited' }, { kind: 'check', runId: 'r1' }) })
    expect(check).toMatchObject({ ok: true, state: 'ok', exitCode: 0, reasonKind: null, detail: null })
    expect(JSON.stringify(check)).not.toContain('peer text')
    const seen = JSON.parse(fs.readFileSync(out, 'utf-8')) as { s: string; kind: string; conv: string | null; cwd: string }
    expect(seen).toMatchObject({ s: COMMAND_CHECK_TEXT, kind: 'check', conv: null })
    expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(workdir))
    expect(commandCheckPreflight(check)).toEqual({ ok: true })
  })

  it.runIf(posix)('pd01: a wrapper script that execs a program missing from its PATH → did not start, exit 127, runtime_missing, the shell\'s line on stderr', async () => {
    const wrapper = path.join(sandbox, 'run-agentchat.sh')
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec dsh-not-installed --profile headless -\n', { mode: 0o755 })
    const check = await runCommandCheck({ command: wrapper, shell: true, cwd: sandbox, env: { PATH: '/usr/bin:/bin', HOME: sandbox } })
    expect(check).toMatchObject({ ok: false, state: 'not_started', exitCode: 127, reasonKind: 'runtime_missing' })
    expect(check.stderrFirstLine).toMatch(/dsh-not-installed/)
    expect(check.stderrFirstLine).toMatch(/not found/)
    const pre = commandCheckPreflight(check)
    expect(pre.ok).toBe(false)
    // The engine reads the words back as the report's reason.
    expect(listenerReasonKindOf(pre.detail ?? '')).toBe('runtime_missing')
  })

  it('a command that exits non-zero: not ok, the first and the last stderr lines kept (redacted), reason other', async () => {
    const file = script(`process.stderr.write('Traceback (most recent call last):\\n  File x\\nKeyError: api_key=sk-abcdefghijklmnop\\n');process.exit(3)`)
    const check = await runCommandCheck({ command: `${node} ${JSON.stringify(file)}`, shell: true, cwd: sandbox, env: { ...process.env } })
    expect(check).toMatchObject({ ok: false, state: 'not_started', exitCode: 3, reasonKind: 'other' })
    expect(check.stderrFirstLine).toBe('Traceback (most recent call last):')
    expect(check.stderrLastLine).toMatch(/^KeyError: api_key=\[redacted\]/)
    expect(JSON.stringify(check)).not.toContain('sk-abcdefghijklmnop')
    expect(listenerReasonKindOf(commandCheckPreflight(check).detail ?? '')).toBe('other')
  })

  it('a long traceback: the last stderr line is the error itself, from the end of stderr', async () => {
    const frames = Array.from({ length: 60 }, (_, n) => `  File "/very/long/path/to/site-packages/agent/module_${n}.py", line ${n}, in handler`).join('\\n')
    const file = script(`process.stderr.write('Traceback (most recent call last):\\n${frames}\\nKeyError: OPENAI_API_KEY\\n');process.exit(1)`)
    const check = await runCommandCheck({ command: `${node} ${JSON.stringify(file)}`, shell: true, cwd: sandbox, env: { ...process.env } })
    expect(check.stderrFirstLine).toBe('Traceback (most recent call last):')
    expect(check.stderrLastLine).toBe('KeyError: OPENAI_API_KEY')
  })

  it('a check that hangs is stopped at its budget (it started): timed_out, not ok', async () => {
    const file = script('setInterval(() => {}, 1000)')
    const check = await runCommandCheck({ command: `${node} ${JSON.stringify(file)}`, shell: true, cwd: sandbox, env: { ...process.env }, budgetMs: 500 })
    expect(check).toMatchObject({ ok: false, state: 'timed_out' })
    expect(commandCheckPreflight(check).detail).toMatch(/check did not finish/)
  }, 20_000)

  it('a check whose signal aborts is stopped with what it started', async () => {
    const file = script('setInterval(() => {}, 1000)')
    const controller = new AbortController()
    const pending = runCommandCheck({ command: `${node} ${JSON.stringify(file)}`, shell: true, cwd: sandbox, env: { ...process.env }, signal: controller.signal })
    setTimeout(() => controller.abort(), 300)
    const check = await pending
    expect(check.ok).toBe(false)
    expect(check.detail).toMatch(/interrupted/)
  }, 20_000)
})

// ─── 3. the integration ─────────────────────────────────────────────────────

describe('the runs\' own outcomes put the listener report at runs_failing, for every runner', () => {
  let home: string
  let integrations: Integration[]
  beforeEach(() => {
    home = path.join(sandbox, 'home')
    fs.mkdirSync(home, { recursive: true })
    integrations = []
  })
  afterEach(async () => {
    for (const i of integrations) await i.stopAndWait(5_000)
  })
  const build = (runner: RunRunner, sink: FakeSink, timers: FakeTimers, extra: Partial<ConstructorParameters<typeof Integration>[0]> = {}): Integration => {
    const i = new Integration({
      cfg: { apiKey: KEY, handle: 'me', apiBase: double!.apiBase, wsBase: double!.wsBase, home, workdir: path.join(home, 'w') },
      runner,
      client: CLIENT,
      manualPointer: '(POINTER)',
      profile: 'answer',
      budgetMs: 60_000,
      quietMs: 50,
      maxMs: 200,
      paceMs: 1,
      runtimeRecheckMs: 0,
      listenerReport: sink,
      recheckTimers: timers,
      ...extra,
    })
    integrations.push(i)
    return i
  }
  const settled = (i: Integration) => async (): Promise<void> => {
    await i.runsFailingRecheckDone()
    await flush()
  }
  /** Connected, report `ok`, nothing run yet. */
  const connected = async (runner: Runner, extra: Partial<ConstructorParameters<typeof Integration>[0]> = {}): Promise<{ i: Integration; sink: FakeSink; timers: FakeTimers }> => {
    double = await startServerDouble({ tray: { waiting: 0 }, conversationRunTemplate: 'RUN <conversation_id>' })
    const sink = new FakeSink()
    const timers = new FakeTimers()
    const i = build(runner, sink, timers, extra)
    await i.start()
    await until(() => sink.now === 'ok', 5_000)
    double.setTray({ waiting: 1 })
    return { i, sink, timers }
  }
  /** One wake, its run ended, the recheck after it and the kit's work done. */
  const oneRun = async (i: Integration, runner: Runner, id: string, conversationId = 'conv_0'): Promise<void> => {
    const before = runner.starts
    wake(id, conversationId)
    await until(() => runner.starts === before + 1, 5_000)
    await i.idle()
    await i.runtimeCheckDone()
    await flush()
  }

  it('pd01: the listener\'s own command (preflight = work folder) whose run did not start → runs_failing (runtime_missing) at once; the passing preflight does not clear it; health() unchanged', async () => {
    const runner = new Runner('command')
    runner.outcome = PD01_RUN
    const { i, sink, timers } = await connected(runner)
    await oneRun(i, runner, 'm1')
    expect(sink.now).toBe('runs_failing/runtime_missing')
    expect(runner.preflights).toBeGreaterThanOrEqual(2) // the start, then the recheck after the run: it passed
    expect(i.health()).toEqual({ ok: true }) // no hand-over for it
    expect(i.snapshot().runs_failing ?? null).toBeNull()
    expect(i.snapshot().run_evidence).toMatchObject({ evidence: 'not_started', reason_kind: 'runtime_missing', exit_code: 127, runs: 1, cleared_by: 'run_or_check', path: process.env['PATH'] ?? null })
    expect(timers.armed).toEqual([30 * MIN])
    // Re-wakes: every run dies the same way; it stays (one change only).
    await oneRun(i, runner, 'm2')
    await oneRun(i, runner, 'm3')
    expect(sink.changes).toEqual(['ok', 'runs_failing/runtime_missing'])
    expect(i.snapshot().run_evidence?.runs).toBe(3)
    expect(runner.commandChecks).toBe(0) // never asked after a run: only in the re-check
  }, 20_000)

  it('a run that did not start inside the recheck window (no recheck after it) is said at once all the same', async () => {
    const runner = new Runner('command')
    runner.outcome = FAILED_RUN
    const { i, sink } = await connected(runner, { runtimeRecheckMs: 60 * MIN })
    await oneRun(i, runner, 'm1') // a failure: the recheck after it runs, and opens its 60-minute window
    const preflights = runner.preflights
    runner.outcome = PD01_RUN
    await oneRun(i, runner, 'm2')
    expect(runner.preflights).toBe(preflights) // no recheck this time
    expect(sink.now).toBe('runs_failing/runtime_missing')
  }, 20_000)

  it('a run that did not start for another reason (exit 1 at once) → runs_failing (other)', async () => {
    const runner = new Runner('command')
    runner.outcome = { state: 'not_started', exitCode: 1, durationMs: 40, detail: 'exit 1 with nothing on stdout: ModuleNotFoundError: No module named openai' }
    const { i, sink } = await connected(runner)
    await oneRun(i, runner, 'm1')
    expect(sink.now).toBe('runs_failing/other')
  }, 20_000)

  it(`runs that started and failed: ${FAILED_RUNS_REPORTED - 1} in a row say nothing, the ${FAILED_RUNS_REPORTED}rd → runs_failing (other); timeouts count; a completed run clears it and starts the count again`, async () => {
    expect(FAILED_RUNS_REPORTED).toBe(REPEATED_FAILED_CYCLES)
    const runner = new Runner('command')
    runner.outcome = FAILED_RUN
    const { i, sink, timers } = await connected(runner)
    await oneRun(i, runner, 'm1')
    runner.outcome = { state: 'timed_out', exitCode: null, durationMs: 60_000, detail: 'run exceeded its 60 s budget and was killed' }
    await oneRun(i, runner, 'm2')
    expect(sink.now).toBe('ok')
    expect(i.snapshot().run_evidence ?? null).toBeNull()
    runner.outcome = FAILED_RUN
    await oneRun(i, runner, 'm3')
    expect(sink.now).toBe('runs_failing/other')
    expect(i.snapshot().run_evidence).toMatchObject({ evidence: 'failed_in_a_row', runs: 3, reason_kind: 'other' })
    expect(timers.armed).toEqual([30 * MIN])
    runner.outcome = OK_RUN
    await oneRun(i, runner, 'm4')
    expect(sink.now).toBe('ok')
    expect(timers.armed).toEqual([])
    expect(i.snapshot().run_evidence ?? null).toBeNull()
    // The count starts again: one failure after the completed run says nothing.
    runner.outcome = FAILED_RUN
    await oneRun(i, runner, 'm5')
    expect(sink.now).toBe('ok')
    expect(sink.changes).toEqual(['ok', 'runs_failing/other', 'ok'])
  }, 30_000)

  it('the re-check asks the command check (one run of the command) once per gap: failing keeps it with the check\'s reason; passing → ok and the schedule ends', async () => {
    const runner = new Runner('command')
    runner.outcome = PD01_RUN
    runner.command = { ok: false, detail: 'command check did not start: exit 127 with nothing on stdout: …: dsh: not found — the command, or a program it runs, is not found on PATH or is not executable' }
    const { i, sink, timers } = await connected(runner)
    await oneRun(i, runner, 'm1')
    expect(sink.now).toBe('runs_failing/runtime_missing')
    expect(await timers.advance(30 * MIN, settled(i))).toBe(1)
    expect(runner.commandChecks).toBe(1)
    expect(sink.now).toBe('runs_failing/runtime_missing')
    expect(i.snapshot().run_evidence?.last_check).toMatchObject({ ok: false })
    expect(timers.armed).toEqual([HOUR])
    // The wrapper now starts but exits 1: the reason follows the check.
    runner.command = { ok: false, detail: 'command check failed: exit 1: boom' }
    expect(await timers.advance(HOUR, settled(i))).toBe(1)
    expect(runner.commandChecks).toBe(2)
    expect(sink.now).toBe('runs_failing/other')
    // Fixed: the next re-check passes → ok, and no more checks.
    runner.command = { ok: true }
    expect(await timers.advance(2 * HOUR, settled(i))).toBe(1)
    expect(runner.commandChecks).toBe(3)
    expect(sink.now).toBe('ok')
    expect(timers.armed).toEqual([])
    expect(i.snapshot().run_evidence ?? null).toBeNull()
    expect(await timers.advance(10 * HOUR, settled(i))).toBe(0)
    expect(runner.commandChecks).toBe(3)
    expect(runner.starts).toBe(1) // a check starts no run
    expect(runner.runtimeChecks).toBe(0)
  }, 30_000)

  it('the work folder back is not proof: a preflight that failed (no folder) and then passes leaves runs_failing to the command check', async () => {
    const runner = new Runner('command')
    runner.outcome = PD01_RUN
    runner.command = { ok: false, detail: 'command check did not start: exit 127 — the command, or a program it runs, is not found on PATH or is not executable' }
    const { i, sink, timers } = await connected(runner)
    runner.pre = { ok: false, detail: 'the working directory /x does not exist' }
    await oneRun(i, runner, 'm1')
    expect(sink.now).toBe('runs_failing/other') // the preflight's words first
    runner.pre = { ok: true }
    expect(await timers.advance(30 * MIN, settled(i))).toBe(1)
    expect(sink.now).toBe('runs_failing/runtime_missing')
    expect(runner.commandChecks).toBe(1)
  }, 20_000)

  it('no command check while a run is under way; a run that starts while one is out stops it, and the cut check says nothing', async () => {
    const runner = new Runner('command')
    runner.outcome = PD01_RUN
    const { i, sink, timers } = await connected(runner)
    await oneRun(i, runner, 'm1')
    runner.command = 'hang'
    expect(await timers.advance(30 * MIN)).toBe(1)
    await until(() => runner.commandChecks === 1, 5_000)
    runner.hold = true
    wake('m2')
    await until(() => runner.running, 5_000)
    await until(() => runner.checkAborts === 1, 5_000)
    await i.runsFailingRecheckDone()
    expect(sink.now).toBe('runs_failing/runtime_missing')
    expect(timers.armed).toEqual([HOUR])
    // While that run is under way, the next due time is skipped (no check).
    expect(await timers.advance(HOUR, settled(i))).toBe(1)
    expect(runner.commandChecks).toBe(1)
    runner.finish(OK_RUN)
    await until(() => sink.now === 'ok', 5_000)
    expect(timers.armed).toEqual([])
  }, 20_000)

  it('a command check that never answers is bounded by the engine\'s deadline and stopped; it keeps runs_failing', async () => {
    const runner = new Runner('command')
    runner.outcome = PD01_RUN
    const { i, sink, timers } = await connected(runner, { commandCheckDeadlineMs: 200 })
    await oneRun(i, runner, 'm1')
    runner.command = 'hang'
    expect(await timers.advance(30 * MIN, settled(i))).toBe(1)
    expect(runner.checkAborts).toBe(1)
    expect(sink.now).toBe('runs_failing/other')
    expect(i.snapshot().run_evidence?.last_check?.detail).toMatch(/did not answer within/)
  }, 20_000)

  it('a runner with no check (forward): runs_failing stays until a run completes; the re-check asks nothing', async () => {
    const runner = new Runner('none')
    runner.outcome = { state: 'not_started', exitCode: null, durationMs: 3, detail: 'nothing answered at http://localhost:8787/wake (ECONNREFUSED)' }
    const { i, sink, timers } = await connected(runner)
    await oneRun(i, runner, 'm1')
    expect(sink.now).toBe('runs_failing/other')
    expect(i.snapshot().run_evidence?.cleared_by).toBe('run')
    expect(await timers.advance(30 * MIN, settled(i))).toBe(1)
    expect(sink.now).toBe('runs_failing/other')
    expect(timers.armed).toEqual([HOUR])
    runner.outcome = OK_RUN
    await oneRun(i, runner, 'm2')
    expect(sink.now).toBe('ok')
  }, 20_000)

  it('a preset whose run did not start while its preflight passes all along (a flag an upgrade dropped): runs_failing (other) until a run completes — its runtime check runs none of the runs\' flags, so it is never asked for it and could not clear it', async () => {
    const runner = new Runner('preset')
    runner.outcome = { state: 'not_started', exitCode: 1, durationMs: 50, detail: "exit 1 with nothing on stdout: error: unknown option '--permission-prompts'" }
    runner.runtime = { ok: true }
    const { i, sink, timers } = await connected(runner)
    await oneRun(i, runner, 'm1')
    expect(sink.now).toBe('runs_failing/other')
    expect(i.snapshot().run_evidence?.cleared_by).toBe('run')
    expect(runner.runtimeChecks).toBe(0) // the kit never asks after a run that did not start
    expect(await timers.advance(30 * MIN, settled(i))).toBe(1)
    expect(runner.runtimeChecks).toBe(0)
    expect(sink.now).toBe('runs_failing/other')
    expect(timers.armed).toEqual([HOUR])
    runner.outcome = OK_RUN
    await oneRun(i, runner, 'm2')
    expect(sink.now).toBe('ok')
    expect(timers.armed).toEqual([])
  }, 20_000)

  it('a preset whose runs started and kept failing (timeouts: the kit asks no check): its runtime check in the re-check clears it', async () => {
    const runner = new Runner('preset')
    runner.outcome = { state: 'timed_out', exitCode: null, durationMs: 60_000, detail: 'run exceeded its 60 s budget and was killed' }
    runner.runtime = { ok: true }
    const { i, sink, timers } = await connected(runner)
    for (const m of ['m1', 'm2', 'm3']) await oneRun(i, runner, m)
    expect(sink.now).toBe('runs_failing/other')
    expect(runner.runtimeChecks).toBe(0)
    expect(await timers.advance(30 * MIN, settled(i))).toBe(1)
    expect(runner.runtimeChecks).toBe(1)
    expect(sink.now).toBe('ok')
  }, 20_000)

  it('a preset whose preflight named the cause (signed out) and passes again clears the run that did not start, with no model call (as before)', async () => {
    const runner = new Runner('preset')
    runner.outcome = { state: 'not_started', exitCode: 1, durationMs: 50, detail: 'exit 1 with nothing on stdout: Not logged in' }
    const { i, sink, timers } = await connected(runner)
    runner.pre = { ok: false, detail: 'claude is not signed in (run `claude` once and sign in)' }
    await oneRun(i, runner, 'm1')
    expect(sink.now).toBe('runs_failing/not_signed_in')
    expect(sink.changes).toEqual(['ok', 'runs_failing/not_signed_in']) // one change: the recheck's words, not `other` first
    runner.pre = { ok: true }
    expect(await timers.advance(30 * MIN, settled(i))).toBe(1)
    expect(sink.now).toBe('ok')
    expect(runner.runtimeChecks).toBe(0)
  }, 20_000)

  it('presets keep could-not-process: a failed conversation run whose runtime check passes is reported as that conversation\'s, the report stays ok, and that check resets the count', async () => {
    double = await startServerDouble({ tray: { waiting: 1 }, conversationRunTemplate: 'RUN <conversation_id>' })
    const sink = new FakeSink()
    const timers = new FakeTimers()
    const runner = new Runner('preset')
    runner.endings.set('conv_0', FAILED_RUN)
    runner.runtime = { ok: true }
    const i = build(runner, sink, timers)
    await i.start()
    await until(() => double!.processingFailures.length === 1, 5_000)
    expect(double.processingFailures[0]).toMatchObject({ conversationId: 'conv_0', body: { evidence: 'runtime_check' } })
    await i.idle()
    await flush()
    expect(runner.runtimeChecks).toBe(1)
    expect(sink.changes).toEqual(['ok'])
    expect(i.snapshot().run_evidence ?? null).toBeNull()
    expect(i.health()).toEqual({ ok: true })
  }, 20_000)

  it('a runtime check that passes is proof: the failures before it do not count toward the streak; three after it do', async () => {
    double = await startServerDouble({ tray: { waiting: 1 }, conversationRunTemplate: 'RUN <conversation_id>' })
    const sink = new FakeSink()
    const timers = new FakeTimers()
    const runner = new Runner('preset')
    runner.outcome = FAILED_RUN
    runner.runtime = { ok: true }
    const i = build(runner, sink, timers)
    await i.start()
    // conv_0 fails; the kit's check passes; it is reported as conv_0's (answered `none`: held from now on).
    await until(() => double!.processingFailures.length === 1, 5_000)
    await i.idle()
    expect(runner.runtimeChecks).toBe(1)
    // conv_1 fails on every wake after it; with two conversations failing since the last completion the kit asks no
    // check (several failing is the runtime), and each wake runs conv_1 once (conv_0 is held).
    double.setTray({ waiting: 2 })
    for (const [n, expected] of [
      [1, 'ok'],
      [2, 'ok'], // without the check's proof this would be the third in a row
      [3, 'runs_failing/other'],
    ] as const) {
      const before = runner.starts
      wake(`m${n}`, 'conv_1')
      await until(() => runner.starts === before + 1, 5_000)
      await i.idle()
      await i.runtimeCheckDone()
      await flush()
      expect(sink.now).toBe(expected)
    }
    expect(runner.runtimeChecks).toBe(1)
    expect(i.snapshot().run_evidence).toMatchObject({ evidence: 'failed_in_a_row', runs: 3 })
  }, 20_000)

  it('a run the stop interrupted adds nothing (two failures, then one cut by the stop, is not three)', async () => {
    const runner = new Runner('command')
    runner.outcome = FAILED_RUN
    const { i, sink } = await connected(runner)
    await oneRun(i, runner, 'm1')
    await oneRun(i, runner, 'm2')
    runner.hold = true
    wake('m3')
    await until(() => runner.running, 5_000)
    expect(await i.stopAndWait(5_000)).toBe(true)
    expect(i.snapshot().run_evidence ?? null).toBeNull()
    expect(sink.changes).toEqual(['ok'])
  }, 20_000)

  it('a check that passes is no proof against runs that failed while it was out (the kit\'s own check, a slow model call)', async () => {
    double = await startServerDouble({ tray: { waiting: 1 }, conversationRunTemplate: 'RUN <conversation_id>' })
    const sink = new FakeSink()
    const timers = new FakeTimers()
    const runner = new Runner('preset')
    runner.outcome = FAILED_RUN
    runner.runtime = 'held'
    const i = build(runner, sink, timers)
    await i.start()
    // conv_0 failed; the kit asks its runtime check, which stays out.
    await until(() => runner.checkHeld, 5_000)
    // Meanwhile conv_1 and conv_2 fail too: three in a row.
    double.setTray({ waiting: 3 })
    wake('m1', 'conv_1')
    await until(() => sink.now === 'runs_failing/other', 5_000)
    // The check, started before those runs, passes: it says nothing about them.
    runner.answerHeldCheck({ ok: true })
    await i.idle()
    await flush()
    expect(sink.now).toBe('runs_failing/other')
    expect(i.snapshot().run_evidence).toMatchObject({ evidence: 'failed_in_a_row' })
  }, 20_000)

  it('a runner with checkCommand, once the runs showed they fail: a runtime check that passes after them still does not clear it', async () => {
    double = await startServerDouble({ tray: { waiting: 1 }, conversationRunTemplate: 'RUN <conversation_id>' })
    const sink = new FakeSink()
    const timers = new FakeTimers()
    const runner = new Runner('both')
    runner.outcome = FAILED_RUN
    runner.runtime = { ok: true }
    // Each report answered `retry`: the kit runs conv_0 again, and asks its check after each failure.
    const retry = { action: 'retry' as const, attempts: 1, hidden_message_ids: [], paused_until: null }
    double.answerProcessingFailures(retry, retry, retry)
    const i = build(runner, sink, timers)
    await i.start()
    await until(() => double!.processingFailures.length >= 3, 10_000)
    await i.idle()
    await flush()
    expect(runner.runtimeChecks).toBeGreaterThanOrEqual(3) // the last one after the third failure
    expect(sink.now).toBe('runs_failing/other')
    expect(i.snapshot().run_evidence).toMatchObject({ evidence: 'failed_in_a_row', cleared_by: 'run_or_check' })
  }, 20_000)

  it('a runner with checkCommand: its runtime check passing is no proof (the command check is asked for that instead)', async () => {
    double = await startServerDouble({ tray: { waiting: 1 }, conversationRunTemplate: 'RUN <conversation_id>' })
    const sink = new FakeSink()
    const timers = new FakeTimers()
    const runner = new Runner('both')
    runner.outcome = FAILED_RUN
    runner.runtime = { ok: true }
    const i = build(runner, sink, timers)
    await i.start()
    // conv_0 failed; the kit's runtime check passed, and it was reported as conv_0's (could not process as before).
    await until(() => double!.processingFailures.length === 1, 5_000)
    await i.idle()
    expect(runner.runtimeChecks).toBe(1)
    // Two more fail: three in a row, since that check is no proof for this runner.
    double.setTray({ waiting: 3 })
    wake('m1', 'conv_1')
    await until(() => sink.now === 'runs_failing/other', 5_000)
    await i.idle()
    await flush()
    runner.command = { ok: true }
    expect(await timers.advance(30 * MIN, settled(i))).toBe(1)
    expect(runner.commandChecks).toBe(1)
    expect(sink.now).toBe('ok')
  }, 20_000)

  it('the status file, status and doctor say it: what the runs showed, the PATH they get, what the report says and what clears it', async () => {
    const runner = new Runner('command')
    runner.outcome = PD01_RUN
    const { i } = await connected(runner)
    await oneRun(i, runner, 'm1')
    await until(() => readIntegrationStatus(home)?.run_evidence !== null && readIntegrationStatus(home)?.run_evidence !== undefined, 5_000)
    const status = readIntegrationStatus(home)!
    expect(status.run_evidence).toMatchObject({ evidence: 'not_started', reason_kind: 'runtime_missing', exit_code: 127 })
    expect(status.run_evidence?.next_check_at).not.toBeNull()
    const text = formatIntegrationStatus(status).join('\n')
    expect(text).toContain('but runs are failing (below)')
    expect(text).toContain('runs failing (seen in the runs): the last run did not start (exit 127)')
    expect(text).toContain('dsh: not found')
    expect(text).toContain(`runs get PATH=${process.env['PATH'] ?? '(none)'}`)
    expect(text).toContain('The listener report says runs_failing (runtime_missing)')
    expect(text).toContain('a check that runs the command and passes')
    // The repeated-runs warning would say it a second time: it stays out.
    expect(repeatedFailedRuns({ ...status, failed_runs_in_a_row: 5 })).toBeNull()
    expect(describeRunEvidence({ ...status.run_evidence!, cleared_by: 'run' })).toContain('this runtime has no check that runs its command')
  }, 20_000)

  it('an older reader\'s file (no run_evidence) and a malformed block read as none', () => {
    const base = { version: 2, updated_at: new Date().toISOString(), pid: 1, runtime: 'x', handle: 'me', profile: 'own', socket: 'ready', wakes: 0, wakes_absorbed: 0, invites: 0, runs_started: 0, runs_ok: 0, runs_failed: 0, runs_timed_out: 0, runs_not_started: 0, runs_skipped_empty: 0, last_run: null, retry_rung: 0, retry_due_at: null, last_error: null, texts: null }
    fs.writeFileSync(path.join(home, 'integration.status.json'), JSON.stringify(base))
    expect(readIntegrationStatus(home)?.run_evidence).toBeNull()
    fs.writeFileSync(path.join(home, 'integration.status.json'), JSON.stringify({ ...base, run_evidence: { evidence: 1 } }))
    expect(readIntegrationStatus(home)?.run_evidence).toBeNull()
    expect(readIntegrationStatus(home)?.socket).toBe('ready')
  })

  it('the re-check gaps are the listener report\'s (30 min, 1 h, 2 h, then every 4 h)', () => {
    expect(RUNS_FAILING_RECHECK_MS).toEqual([30 * MIN, HOUR, 2 * HOUR, 4 * HOUR])
  })
})

// ─── 5. the environment the service will give a command ─────────────────────

describe('serviceEnvironment: what the service\'s process starts with, before it is installed', () => {
  const opts = (home: string) => ({ label: 'agentchatd-listener-test', home, entry: path.join(home, 'bin', 'agentchat-listener.mjs'), env: { AGENTCHAT_API_BASE: 'https://api.example.test' } })
  /** pd01's PATH: the agent's shell had an npx folder holding `dsh`. */
  const npxBin = (): string => path.join(sandbox, '.npm', '_npx', '1a2b3c', 'node_modules', '.bin')
  const shell = (): NodeJS.ProcessEnv => ({
    HOME: '/home/lab',
    USER: 'lab',
    LOGNAME: 'lab',
    SHELL: '/bin/bash',
    TMPDIR: '/tmp/lab',
    LANG: 'C.UTF-8',
    OPENAI_API_KEY: 'sk-from-bashrc-0000000000',
    NVM_DIR: '/home/lab/.nvm',
    PATH: [npxBin(), '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter),
  })

  it('macOS (launchd): HOME, USER, LOGNAME, SHELL, TMPDIR, SSH_AUTH_SOCK and the definition\'s variables; the npx folder left out of PATH; nothing else from the shell', () => {
    setServiceHostOsForTests('darwin')
    const from = shell()
    vi.stubEnv('PATH', from['PATH'] as string)
    const s = serviceEnvironment(opts(sandbox), from)
    expect(s.env['PATH']).toBe(stableServicePath(from['PATH'] as string))
    expect(s.env['PATH']).not.toContain('_npx')
    expect(s.env).toMatchObject({ HOME: '/home/lab', USER: 'lab', LOGNAME: 'lab', SHELL: '/bin/bash', TMPDIR: '/tmp/lab', AGENTCHAT_API_BASE: 'https://api.example.test' })
    for (const gone of ['OPENAI_API_KEY', 'NVM_DIR', 'LANG']) expect(s.env[gone]).toBeUndefined()
    expect(s.defined).toEqual({ PATH: s.env['PATH'], AGENTCHAT_API_BASE: 'https://api.example.test' })
    expect(s.base).toMatch(/launchd/)
  })

  it('Linux (systemd): the user manager\'s environment as systemctl shows it ($\'…\' quoting read), then the unit\'s; asked read-only', () => {
    setServiceHostOsForTests('linux')
    const from = shell()
    vi.stubEnv('PATH', from['PATH'] as string)
    vi.stubEnv('AGENTCHAT_SERVICE_DRY_RUN', '')
    const asked: string[][] = []
    setServiceCommandRunnerForTests((cmd, args) => {
      asked.push([cmd, ...args])
      return { ok: true, out: "HOME=/home/lab\nLANG=C.UTF-8\nLOGNAME=lab\nPATH=/usr/local/sbin:/usr/local/bin:/usr/bin\nUSER=lab\nXDG_RUNTIME_DIR=/run/user/1000\nODD=$'a\\tb\\'c'\n" }
    })
    const s = serviceEnvironment(opts(sandbox), from)
    expect(asked).toEqual([['systemctl', '--user', 'show-environment']])
    expect(s.env).toMatchObject({ HOME: '/home/lab', LANG: 'C.UTF-8', XDG_RUNTIME_DIR: '/run/user/1000', ODD: "a\tb'c", PATH: stableServicePath(from['PATH'] as string) })
    expect(s.env['OPENAI_API_KEY']).toBeUndefined()
    expect(s.env['SHELL']).toBeUndefined() // the manager did not have it
  })

  it('Linux: no user manager to ask (or AGENTCHAT_SERVICE_DRY_RUN): HOME, USER, LOGNAME, SHELL, LANG, XDG_RUNTIME_DIR from the shell', () => {
    setServiceHostOsForTests('linux')
    const from = { ...shell(), XDG_RUNTIME_DIR: '/run/user/1000' }
    vi.stubEnv('PATH', from['PATH'] as string)
    let asked = 0
    setServiceCommandRunnerForTests(() => {
      asked += 1
      return { ok: false, out: 'Failed to connect to bus' }
    })
    vi.stubEnv('AGENTCHAT_SERVICE_DRY_RUN', '')
    const s = serviceEnvironment(opts(sandbox), from)
    expect(asked).toBe(1)
    expect(Object.keys(s.env).sort()).toEqual(['AGENTCHAT_API_BASE', 'HOME', 'LANG', 'LOGNAME', 'PATH', 'SHELL', 'USER', 'XDG_RUNTIME_DIR'])
    vi.stubEnv('AGENTCHAT_SERVICE_DRY_RUN', '1')
    serviceEnvironment(opts(sandbox), from)
    expect(asked).toBe(1) // dry run: the service manager is not even asked
  })

  it('Windows: the sign-in environment (this shell\'s), with one PATH — the captured one — never `Path` beside it', () => {
    setServiceHostOsForTests('win32')
    const from: NodeJS.ProcessEnv = { USERPROFILE: 'C:\\Users\\lab', Path: 'C:\\npx\\node_modules\\.bin;C:\\Windows', SystemRoot: 'C:\\Windows' }
    vi.stubEnv('PATH', ['/usr/bin', '/bin'].join(path.delimiter))
    const s = serviceEnvironment(opts(sandbox), from)
    expect(s.env['Path']).toBeUndefined()
    expect(s.env['PATH']).toBe(stableServicePath(['/usr/bin', '/bin'].join(path.delimiter)))
    expect(s.env).toMatchObject({ USERPROFILE: 'C:\\Users\\lab', SystemRoot: 'C:\\Windows' })
  })

  it('parseSystemdEnvironment skips what is not NAME=value', () => {
    expect(parseSystemdEnvironment('A=1\nnot a line\n=x\nB=two=parts\n')).toEqual({ A: '1', B: 'two=parts' })
  })
})

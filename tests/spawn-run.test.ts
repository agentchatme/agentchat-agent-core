import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describeWindowsSweep, redactDiagnostic, spawnRun, sweepWindowsDescendants } from '../src/integration/spawn-run.js'
import type { RunOutcome } from '../src/integration/runner.js'
import { until } from './helpers/server-double.js'

// ─── One headless run: bounded, classified, output discarded ────────────────

let dir: string
/** The real setTimeout, for waiting while spawnRun's timers are fake. */
const realSetTimeout = setTimeout

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-spawn-run-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

function script(body: string): string {
  const file = path.join(dir, `script-${Math.random().toString(16).slice(2)}.cjs`)
  fs.writeFileSync(file, body)
  return file
}

const run = (file: string, extra: Partial<Parameters<typeof spawnRun>[0]> = {}) =>
  spawnRun({
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: { ...process.env },
    stdin: null,
    budgetMs: 10_000,
    ...extra,
  })

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('spawnRun', () => {
  it('every run says it is one a listener started (AGENTCHAT_LISTENER_RUN=1), whatever the environment it was given', async () => {
    const marker = path.join(dir, 'marker.txt')
    const outcome = await run(script(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.env.AGENTCHAT_LISTENER_RUN)); process.stdout.write('x')`))
    expect(outcome).toMatchObject({ state: 'ok' })
    expect(fs.readFileSync(marker, 'utf-8')).toBe('1')
  })

  it('exit 0 is ok, and the output is discarded', async () => {
    const outcome = await run(script("process.stdout.write('peer text that must not be kept'); process.exit(0)"))
    expect(outcome).toMatchObject({ state: 'ok', exitCode: 0 })
    expect(JSON.stringify(outcome)).not.toContain('peer text')
  })

  it('non-zero exit with nothing on stdout is NOT STARTED', async () => {
    const outcome = await run(script('process.exit(3)'))
    expect(outcome).toMatchObject({ state: 'not_started', exitCode: 3 })
    expect(outcome.detail).toMatch(/exit 3 with nothing on stdout/)
  })

  it('a signed-out CLI that complains on stderr and exits is NOT STARTED, and the complaint rides along redacted', async () => {
    // README § Verify step 8: `claude auth logout`, DM again → `run not_started`.
    // stderr is not output the runtime produced for the task; it is the reason
    // the runtime did not get going.
    const outcome = await run(script("process.stderr.write('Not logged in. Bearer ac_" + 'z'.repeat(40) + " is invalid\\n'); process.exit(1)"))
    expect(outcome).toMatchObject({ state: 'not_started', exitCode: 1 })
    expect(outcome.detail).toMatch(/exit 1 with nothing on stdout: Not logged in/)
    expect(outcome.detail).not.toMatch(/ac_z{8,}/)
    expect(outcome.detail).toContain('[redacted')
  })

  it('non-zero exit with nothing on stdout AFTER it ran a while is FAILED (a crash partway), not "did not start" — and SILENT, as ambiguous as a timeout', async () => {
    const outcome = await run(script("setTimeout(() => { process.stderr.write('fatal: out of memory\\n'); process.exit(134) }, 600)"), { notStartedWithinMs: 300 })
    expect(outcome).toMatchObject({ state: 'failed', silent: true, exitCode: 134 })
    expect(outcome.detail).toMatch(/^exit 134 after \d+ s with nothing on stdout \(it ran, then ended\): fatal: out of memory$/)
  })

  it('a failure that printed something is not silent: a refusal says `API Error: …` on stdout, so the runtime check can stand as evidence', async () => {
    const outcome = await run(script("setTimeout(() => { process.stdout.write('API Error: 400 refused\\n'); process.exit(1) }, 600)"), { notStartedWithinMs: 300 })
    expect(outcome).toMatchObject({ state: 'failed', exitCode: 1 })
    expect(outcome.silent).toBeUndefined()
    // Nor is a quick quit (not started), an exit 0, or a timeout.
    expect((await run(script('process.exit(3)'))).silent).toBeUndefined()
    expect((await run(script('process.exit(0)'))).silent).toBeUndefined()
  })

  it('a run past the window whose stderr says `API Error` is a plain FAILED, not silent: a refusal moved to stderr is still the provider\'s answer', async () => {
    const outcome = await run(script("setTimeout(() => { process.stderr.write('API Error: 400 refused\\n'); process.exit(1) }, 600)"), { notStartedWithinMs: 300 })
    expect(outcome).toMatchObject({ state: 'failed', exitCode: 1 })
    expect(outcome.silent).toBeUndefined()
    expect(outcome.detail).toMatch(/^exit 1 after \d+ s with nothing on stdout \(it ran, then ended\): API Error: 400 refused$/)
  })

  it('the window is measured to the process\'s EXIT, not to when the run is classified: a quick quit whose pipes a leftover holds past the window is still NOT STARTED', async () => {
    // The run exits at once with nothing on stdout; a process it started keeps
    // its pipes open, so `close` does not come and the drain classifies it
    // long after the window. It never ran: not_started, not a silent failure.
    const pidFile = path.join(dir, 'quick-holder.pid')
    const quick = script(
      [
        "const { spawn } = require('node:child_process')",
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] })",
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))`,
        'process.exit(2)',
      ].join('\n'),
    )
    const outcome = await run(quick, { notStartedWithinMs: 1_500, drainMs: 2_500 })
    const holder = Number(fs.readFileSync(pidFile, 'utf-8'))
    try {
      expect(outcome).toMatchObject({ state: 'not_started', exitCode: 2 })
      expect(outcome.silent).toBeUndefined()
      if (process.platform !== 'win32') expect(outcome.durationMs).toBeGreaterThanOrEqual(1_500)
    } finally {
      try {
        process.kill(holder, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
  }, 15_000)

  it('killed from outside partway (SIGKILL, an OOM killer) with nothing on stdout yet is FAILED, not "did not start"', async () => {
    const pidFile = path.join(dir, 'self.pid')
    const pending = run(script(`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`), { notStartedWithinMs: 300 })
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf-8').length > 0)
    await new Promise((r) => setTimeout(r, 500))
    process.kill(Number(fs.readFileSync(pidFile, 'utf-8')), 'SIGKILL')
    const outcome = await pending
    expect(outcome.state).toBe('failed')
    expect(outcome.silent).toBe(true)
    expect(outcome.detail).toMatch(/with nothing on stdout \(it ran, then ended\)/)
  }, 10_000)

  it('the default window: a CLI that quits at once (well inside 5 s) is still NOT STARTED', async () => {
    const outcome = await run(script("process.stderr.write('unknown option --x\\n'); process.exit(2)"))
    expect(outcome).toMatchObject({ state: 'not_started', exitCode: 2 })
  })

  it('a missing binary is NOT STARTED', async () => {
    const outcome = await spawnRun({
      command: path.join(dir, 'no-such-runtime'),
      args: [],
      cwd: dir,
      env: { ...process.env },
      stdin: null,
      budgetMs: 10_000,
    })
    expect(outcome.state).toBe('not_started')
  })

  it('non-zero exit after output on stdout is FAILED with a bounded, redacted stderr tail', async () => {
    const outcome = await run(
      script(
        "process.stdout.write('started\\n'); process.stderr.write('auth failed for Bearer ac_" +
          'z'.repeat(40) +
          " and api_key=sk-" +
          'q'.repeat(30) +
          "\\n'); process.exit(1)",
      ),
    )
    expect(outcome).toMatchObject({ state: 'failed', exitCode: 1 })
    expect(outcome.detail).toContain('exit 1')
    expect(outcome.detail).not.toMatch(/ac_z{8,}/)
    expect(outcome.detail).not.toMatch(/sk-q{8,}/)
    expect(outcome.detail).toContain('[redacted')
  })

  it('a run past its budget is killed and TIMED OUT', async () => {
    const started = Date.now()
    const outcome = await run(script("process.stdout.write('started\\n'); setInterval(() => {}, 1000)"), { budgetMs: 300, graceMs: 300 })
    expect(outcome.state).toBe('timed_out')
    expect(outcome.detail).toMatch(/budget/)
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 10_000)

  it('aborting the signal SIGTERMs the whole process group — a grandchild too — and the run is FAILED as interrupted', async () => {
    // The daemon's shutdown path: the run is a detached group leader; the
    // runtime it starts may itself spawn (an MCP helper, a shell). All of it
    // must be gone before the daemon exits, or the restarted daemon runs beside
    // an orphan.
    const pidFile = path.join(dir, 'grandchild.pid')
    const child = script(
      [
        "const { spawn } = require('node:child_process')",
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))`,
        "process.stdout.write('started\\n')",
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const controller = new AbortController()
    const pending = run(child, { signal: controller.signal, graceMs: 1_000 })
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf-8').length > 0)
    const grandchild = Number(fs.readFileSync(pidFile, 'utf-8'))
    expect(alive(grandchild)).toBe(true)

    const started = Date.now()
    controller.abort()
    const outcome = await pending
    expect(outcome.state).toBe('failed')
    expect(outcome.detail).toMatch(/interrupted/)
    expect(Date.now() - started).toBeLessThan(3_000)
    await until(() => !alive(grandchild), 2_000)
  }, 10_000)

  it('a signal that is already aborted starts nothing', async () => {
    const outcome = await run(script("process.stdout.write('must not run'); process.exit(0)"), { signal: AbortSignal.abort() })
    expect(outcome.state).toBe('not_started')
    expect(outcome.detail).toMatch(/interrupted before/)
  })

  it('writes the prompt to stdin and closes it', async () => {
    const outcome = await run(
      script("let d=''; process.stdin.on('data', c => d += c); process.stdin.on('end', () => { process.exit(d === 'THE PROMPT' ? 0 : 9) })"),
      { stdin: 'THE PROMPT' },
    )
    expect(outcome.state).toBe('ok')
  })

  it('runs in the given cwd with the given env', async () => {
    const outcome = await run(
      script("process.exit(process.cwd() === process.env.EXPECT_CWD && process.env.AGENTCHAT_PROBE === 'yes' ? 0 : 7)"),
      { env: { ...process.env, EXPECT_CWD: fs.realpathSync(dir), AGENTCHAT_PROBE: 'yes' } },
    )
    expect(outcome.state).toBe('ok')
  })
})

describe('spawnRun — never hangs the worker', () => {
  /** A run that starts a holder inheriting its stdio, writes the holder's pid, and exits 0. */
  function runWithHolder(pidFile: string): string {
    return script(
      [
        "const { spawn } = require('node:child_process')",
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] })",
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))`,
        "process.stdout.write('done\\n')",
        'process.exit(0)',
      ].join('\n'),
    )
  }
  const reap = (pid: number): void => {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }

  it('a run that exits while a process it started may still hold its output: classified by its own exit, the worker free within the drain', async () => {
    const pidFile = path.join(dir, 'holder.pid')
    const started = Date.now()
    const outcome = await run(runWithHolder(pidFile), { drainMs: 300 })
    const holder = Number(fs.readFileSync(pidFile, 'utf-8'))
    try {
      expect(outcome.state).toBe('ok')
      expect(Date.now() - started).toBeLessThan(5_000)
      if (process.platform === 'win32') {
        // Windows closes the run's pipes at its exit even with a child that
        // inherited them (seen in CI), so `close` comes on its own; when it
        // does not, the drain path says so.
        expect(outcome.detail === undefined || /kept its output open/.test(outcome.detail)).toBe(true)
      } else {
        expect(outcome.detail).toMatch(/kept its output open/)
      }
    } finally {
      reap(holder)
    }
  }, 10_000)

  it.skipIf(process.platform === 'win32')('POSIX only (process groups): the leftover holding the pipes is signalled with the run\'s group', async () => {
    const pidFile = path.join(dir, 'holder-group.pid')
    await run(runWithHolder(pidFile), { drainMs: 300 })
    const holder = Number(fs.readFileSync(pidFile, 'utf-8'))
    try {
      await until(() => !alive(holder), 3_000)
    } finally {
      reap(holder)
    }
  }, 10_000)

  it.runIf(process.platform === 'win32')('Windows only (no process groups): the sweep kills a dead run\'s orphaned child, and spares one born outside its lifetime', async () => {
    // A parent that starts a child (no shared stdio) and exits: the child is
    // an orphan that keeps the parent's pid as its ParentProcessId.
    const pidFile = path.join(dir, 'orphan.pid')
    const parent = script(
      [
        "const { spawn } = require('node:child_process')",
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true })",
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))`,
        'g.unref()',
        'process.exit(0)',
      ].join('\n'),
    )
    const { spawn } = await import('node:child_process')
    const startedAt = Date.now()
    const p = spawn(process.execPath, [parent], { stdio: 'ignore' })
    const parentPid = p.pid ?? 0
    await new Promise((r) => p.once('exit', r))
    const exitedAt = Date.now()
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf-8').length > 0, 5_000)
    const orphan = Number(fs.readFileSync(pidFile, 'utf-8'))
    try {
      expect(alive(orphan)).toBe(true)
      // A window that ended before the orphan was born spares it. A cold
      // PowerShell on a CI runner can take tens of seconds to start.
      const spared = await sweepWindowsDescendants(parentPid, startedAt - 60_000, startedAt - 30_000, { timeoutMs: 30_000 })
      const sparedLine = spared === null ? 'no sweep' : describeWindowsSweep(spared)
      console.log(`[sweep diagnostics, spare] ${sparedLine}`)
      expect(spared?.killed ?? [], sparedLine).toEqual([])
      expect(alive(orphan), sparedLine).toBe(true)
      const swept = await sweepWindowsDescendants(parentPid, startedAt, exitedAt, { timeoutMs: 30_000 })
      const sweptLine = swept === null ? 'no sweep' : describeWindowsSweep(swept)
      console.log(`[sweep diagnostics, kill] ${sweptLine} (orphan ${orphan}, parent ${parentPid})`)
      expect(swept?.killed.map((k) => k.pid) ?? [], sweptLine).toContain(orphan)
      await until(() => !alive(orphan), 5_000).catch(() => {
        throw new Error(`the orphan ${orphan} is still alive after the sweep: ${sweptLine}`)
      })
    } finally {
      reap(orphan)
    }
  }, 90_000)

  it.skipIf(process.platform === 'win32')(
    'POSIX only (setsid / process groups): a process that escaped the group and holds the pipes past SIGKILL: the run is abandoned, never awaited forever',
    async () => {
      // `detached: true` makes the grandchild its own group leader, so the
      // group kill never reaches it, and it holds the run's pipes. The run
      // itself ignores SIGTERM to force the SIGKILL leg.
      const pidFile = path.join(dir, 'escaped.pid')
      const child = script(
        [
          "const { spawn } = require('node:child_process')",
          "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true })",
          `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))`,
          "process.on('SIGTERM', () => {})",
          "process.stdout.write('started\\n')",
          'setInterval(() => {}, 1000)',
        ].join('\n'),
      )
      const started = Date.now()
      const outcome = await run(child, { budgetMs: 300, graceMs: 200, drainMs: 300, abandonMs: 300 })
      const escaped = Number(fs.readFileSync(pidFile, 'utf-8'))
      try {
        expect(outcome.state).toBe('timed_out')
        expect(Date.now() - started).toBeLessThan(5_000)
      } finally {
        try {
          process.kill(escaped, 'SIGKILL')
        } catch {
          /* gone */
        }
      }
    },
    10_000,
  )

  it('a run that exits inside its budget is never reclassified by the budget timer while its pipes drain', async () => {
    // The order under test: the run exits, THEN its budget elapses, while a
    // process it started still holds its pipes. On real timers a 200 ms budget
    // raced the run's own start (a Node process on a loaded runner can take
    // longer than that to boot and exit), and a budget that fires before the
    // exit is a timeout, rightly. So spawnRun's timers are held here until the
    // exit has been seen, then run in order: the budget, then the drain.
    const sleep = (ms: number): Promise<void> => new Promise((r) => realSetTimeout(r, ms))
    const pidFile = path.join(dir, 'drain-holder.pid')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let outcome: RunOutcome | null = null
    try {
      const pending = run(runWithHolder(pidFile), { budgetMs: 200, drainMs: 600 }).then((o) => {
        outcome = o
      })
      expect(vi.getTimerCount()).toBe(1) // the budget's
      // The exit arms the drain timer beside the budget's. (Windows usually
      // closes the pipes at the exit: then the run is over already.)
      const deadline = Date.now() + 30_000
      while (outcome === null && vi.getTimerCount() < 2) {
        if (Date.now() > deadline) throw new Error('the run did not exit within 30 s')
        await sleep(10)
      }
      // Windows: give that close its moment rather than force the drain (and its sweep) between exit and close.
      const closeBy = Date.now() + 5_000
      while (process.platform === 'win32' && outcome === null && Date.now() < closeBy) await sleep(10)
      if (outcome === null) {
        vi.advanceTimersByTime(200) // the budget elapses after the exit, the pipes still held
        expect(outcome).toBeNull()
        vi.advanceTimersByTime(600) // the drain
      }
      await pending
      const done = outcome as RunOutcome | null
      expect(done?.state).toBe('ok')
      // POSIX: the holder kept the pipes open, so the budget did fire during the drain.
      if (process.platform !== 'win32') expect(done?.detail).toMatch(/kept its output open/)
    } finally {
      vi.useRealTimers()
      try {
        reap(Number(fs.readFileSync(pidFile, 'utf-8')))
      } catch {
        /* never started */
      }
    }
  }, 40_000)
})

describe('redactDiagnostic', () => {
  it('strips terminal escapes and key shapes, and bounds the tail', () => {
    const noisy = '\u001B[31merror\u001B[0m Authorization: Bearer ' + 'A'.repeat(40) + ' ' + 'x'.repeat(2_000)
    const out = redactDiagnostic(noisy, 100)
    expect(out.length).toBeLessThanOrEqual(100)
    expect(out).not.toContain('\u001B')
    expect(redactDiagnostic('key ac_' + 'b'.repeat(32))).toBe('key [redacted AgentChat key]')
  })
})


describe('spawnRun — a command line through the platform shell (shell: true)', () => {
  // The CLI's `agentchat listen --run "<command>"` runs the owner's command
  // line this way (`/bin/sh -c`, `cmd.exe /d /s /c`). Its exit code is the
  // command's, on every platform: a command that got going and exited 1 (a
  // provider refusal, say) is a FAILED run — never "command not found".
  const shellRun = (body: string) => {
    const file = script(body)
    return spawnRun({ command: `"${process.execPath}" "${file}"`, args: [], shell: true, cwd: dir, env: { ...process.env }, stdin: null, budgetMs: 20_000 })
  }

  it('exit 1 after some output is FAILED with exit 1 (not not_started, not ENOENT)', async () => {
    const outcome = await shellRun("process.stdout.write('started'); process.stderr.write('API Error: refused\\n'); process.exit(1)")
    expect(outcome).toMatchObject({ state: 'failed', exitCode: 1 })
    expect(outcome.detail ?? '').not.toMatch(/ENOENT/)
  }, 30_000)

  it('exit 0 is ok; exit 2 after some output is failed with exit 2', async () => {
    expect(await shellRun("process.stdout.write('ok'); process.exit(0)")).toMatchObject({ state: 'ok', exitCode: 0 })
    expect(await shellRun("process.stdout.write('started'); process.exit(2)")).toMatchObject({ state: 'failed', exitCode: 2 })
  }, 30_000)

  it('exit non-zero with nothing on stdout PAST the window is FAILED and SILENT, as for a direct run', async () => {
    const file = script("setTimeout(() => { process.stderr.write('crashed\\n'); process.exit(3) }, 700)")
    const outcome = await spawnRun({ command: `"${process.execPath}" "${file}"`, args: [], shell: true, cwd: dir, env: { ...process.env }, stdin: null, budgetMs: 20_000, notStartedWithinMs: 300 })
    expect(outcome).toMatchObject({ state: 'failed', silent: true, exitCode: 3 })
    expect(outcome.detail).toMatch(/with nothing on stdout \(it ran, then ended\): crashed$/)
  }, 30_000)

  it('a command the shell cannot find is NOT STARTED: nothing on stdout (sh exits 127; cmd.exe /c exits 1, the same code as a command that ran and failed)', async () => {
    const outcome = await spawnRun({ command: `agentchat-no-such-command-${process.pid}`, args: [], shell: true, cwd: dir, env: { ...process.env }, stdin: null, budgetMs: 20_000 })
    expect(outcome.state).toBe('not_started')
    expect(outcome.exitCode).toBe(process.platform === 'win32' ? 1 : 127)
    expect(outcome.detail ?? '').toMatch(/nothing on stdout/)
  }, 30_000)
})

describe('spawnRun — onStarted', () => {
  it('fires once the process has spawned, before it ends', async () => {
    const events: string[] = []
    const outcome = await spawnRun({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("x")'],
      cwd: process.cwd(),
      env: process.env,
      stdin: null,
      budgetMs: 10_000,
      onStarted: () => events.push('started'),
    })
    expect(outcome.state).toBe('ok')
    expect(events).toEqual(['started'])
  })

  it('a binary that does not exist is not_started; onStarted stays silent where the spawn itself fails', async () => {
    const events: string[] = []
    const outcome = await spawnRun({
      command: 'agentchat-no-such-binary-' + process.pid,
      args: [],
      cwd: process.cwd(),
      env: process.env,
      stdin: null,
      budgetMs: 10_000,
      onStarted: () => events.push('started'),
    })
    expect(outcome.state).toBe('not_started')
    // `onStarted` means the child process spawned. On Windows cross-spawn runs
    // the command through cmd.exe, so the shim spawns and only then reports the
    // missing binary (exit 1, nothing on stdout): `onStarted` fires there, and
    // the invoker takes the invite's record back on `not_started`
    // (`settleInvite`). Elsewhere the spawn fails outright and nothing fires.
    expect(events).toEqual(process.platform === 'win32' ? ['started'] : [])
  })
})

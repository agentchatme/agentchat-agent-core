import type { RunOutcome, RunOutcomeState, RunPreflight } from './runner.js'
import { redactDiagnostic, spawnRunCapturing } from './spawn-run.js'

// ─── The command check: does the command start, the way the runs start it? ──
//
// A runner that runs a command the owner configured (`agentchat listen --run
// "<command>"`) cannot see into it: its preflight checks only what is around
// it (the work folder), and "it works in my shell" says nothing about the
// environment a service gives it (another PATH, none of the shell's
// variables). Seen in the lab: a wrapper script that ended `exec dsh …`,
// where `dsh` was on PATH only in the agent's own shell, through a temporary
// npx folder the service's PATH leaves out. Every run died in 90 ms (exit
// 127) while the listener said it was fine.
//
// The only proof is to run it. The check is one run of the command exactly
// as a run starts it (the same command line, shell, work folder and
// environment, `AGENTCHAT_WAKE_KIND=check`), with `COMMAND_CHECK_TEXT` on
// stdin: a fixed text of facts, never an instruction, no peer content,
// nothing owed. `ok` on exit 0, whatever it printed: the runs' output is
// never read either. Its stdout is counted, never kept; the start of its
// stderr is kept for the one who asked (the input is ours, so it holds no
// peer content), redacted and bounded.
//
// What a failed run says about why (`runOutcomeReasonKind`): a command that
// was not found or is not executable is `runtime_missing` (a POSIX shell's
// exit 127 or 126, a spawn's ENOENT or EACCES, Windows cmd.exe's "is not
// recognized as an internal or external command"), anything else `other`.

/** The check's stdin: facts only, no instruction, no peer content (like the preset runtime check's one fixed line). */
export const COMMAND_CHECK_TEXT = 'AgentChat listener check: this run checks that the command starts. It is for no conversation, holds no message, and nothing is owed.'

/**
 * The check's own budget: a command that is still running past it has
 * started (it did not fail at once) and is stopped. Past it the probe is
 * SIGTERMed, SIGKILLed 5 s later and given up 5 s after that.
 */
export const COMMAND_CHECK_BUDGET_MS = 120_000

/** The engine's bound on `RunRunner.checkCommand`: the budget, its kill path (10 s) and slack. */
export const COMMAND_CHECK_DEADLINE_MS = COMMAND_CHECK_BUDGET_MS + 20_000

/** The most of one stderr line a check keeps. */
const STDERR_LINE_CHARS = 240

export type RunReasonKind = 'runtime_missing' | 'other'

/**
 * Why a run did not get done, in the listener report's words, from the run's
 * own outcome: `runtime_missing` when the runtime never got going because the
 * command, or a program it runs, was not found or is not executable; `other`
 * for everything else. Only a run that did not start can be `runtime_missing`:
 * a run that started and then failed found its command.
 */
export function runOutcomeReasonKind(outcome: Pick<RunOutcome, 'state' | 'exitCode' | 'detail'>): RunReasonKind {
  if (outcome.state !== 'not_started') return 'other'
  // A POSIX shell: 127 not found, 126 found but not executable (a bad interpreter line included).
  if (outcome.exitCode === 127 || outcome.exitCode === 126) return 'runtime_missing'
  const detail = outcome.detail ?? ''
  // The spawn itself failed (no shell: a binary that is not there, or not
  // executable) — but not the shell: /bin/sh or cmd.exe is always there, and
  // a spawn of it that fails with ENOENT is a work folder that is gone.
  if (outcome.exitCode === null && /\bspawn\b[^\n]*\b(ENOENT|EACCES)\b/.test(detail) && !/\bspawn (\/bin\/sh|\S*cmd\.exe)\b/i.test(detail)) return 'runtime_missing'
  // Windows cmd.exe exits 1 for a command it cannot find; its words tell it apart.
  if (/is not recognized as an internal or external command/i.test(detail)) return 'runtime_missing'
  return 'other'
}

export interface CommandCheckSpec {
  readonly command: string
  /** Absent with `shell`: the command line runs through the platform shell, as the runs' does. */
  readonly args?: readonly string[]
  readonly shell?: boolean
  /** The runs' work folder. */
  readonly cwd: string
  /** The runs' environment, with the run context set to `check` (`runContextEnv`). */
  readonly env: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  /** Test seam: `COMMAND_CHECK_BUDGET_MS`. */
  readonly budgetMs?: number
  /** Test seam: `NOT_STARTED_WITHIN_MS`. */
  readonly notStartedWithinMs?: number
}

export interface CommandCheck {
  /** Exit 0. */
  readonly ok: boolean
  /** How the run ended (`timed_out`: still running at the budget, so it started, and it was stopped). */
  readonly state: RunOutcomeState
  readonly exitCode: number | null
  readonly durationMs: number
  /** Why it did not pass (`runOutcomeReasonKind`); null when it passed. */
  readonly reasonKind: RunReasonKind | null
  /** The first and the last non-empty line of its stderr, redacted and bounded; null when it wrote none. The last is null when there is one line. */
  readonly stderrFirstLine: string | null
  readonly stderrLastLine: string | null
  /** The run's diagnostic (bounded, redacted); null when it passed. */
  readonly detail: string | null
}

/** Run the command once with the check text. Never throws. */
export async function runCommandCheck(spec: CommandCheckSpec): Promise<CommandCheck> {
  const { outcome, stderrHead, stderrTail } = await spawnRunCapturing(
    {
      command: spec.command,
      args: spec.args ?? [],
      ...(spec.shell === true ? { shell: true } : {}),
      cwd: spec.cwd,
      env: spec.env,
      stdin: COMMAND_CHECK_TEXT,
      budgetMs: spec.budgetMs ?? COMMAND_CHECK_BUDGET_MS,
      ...(spec.signal !== undefined ? { signal: spec.signal } : {}),
      ...(spec.notStartedWithinMs !== undefined ? { notStartedWithinMs: spec.notStartedWithinMs } : {}),
    },
    0,
  )
  const linesOf = (text: string): string[] =>
    text
      .split(/\r?\n/)
      .map((line) => redactDiagnostic(line, STDERR_LINE_CHARS))
      .filter((line) => line.length > 0)
  // The first line from the start, the last from the end: a long traceback's
  // last line (the error itself) is past the start's bound.
  const head = linesOf(stderrHead)
  const tail = linesOf(stderrTail)
  const first = head[0] ?? null
  // The tail's first line may be cut mid-line; its last one is whole. One line only: no second.
  const lastLine = tail[tail.length - 1] ?? null
  const last = lastLine !== null && lastLine !== first ? lastLine : null
  const ok = outcome.state === 'ok'
  return {
    ok,
    state: outcome.state,
    exitCode: outcome.exitCode,
    durationMs: outcome.durationMs,
    reasonKind: ok ? null : runOutcomeReasonKind(outcome),
    stderrFirstLine: first,
    stderrLastLine: last,
    detail: ok ? null : (outcome.detail ?? null),
  }
}

/**
 * A check as `RunRunner.checkCommand` answers it: `ok`, or why not in words
 * the engine reads back (`listenerReasonKindOf`: a command that was not found
 * says "not found on PATH").
 */
export function commandCheckPreflight(check: CommandCheck, label = 'command'): RunPreflight {
  if (check.ok) return { ok: true }
  const what = check.state === 'timed_out' ? 'did not finish' : check.state === 'not_started' ? 'did not start' : 'failed'
  const missing = check.reasonKind === 'runtime_missing' ? ' — the command, or a program it runs, is not found on PATH or is not executable' : ''
  return { ok: false, detail: `${label} check ${what}${check.detail !== null ? `: ${check.detail}` : ''}${missing}` }
}

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { SESSION_NOTE_HEADING } from './session-note.js'

// ─── The desk: the folder an agent's woken runs start in ────────────────────
//
// A run AgentChat starts for an agent (a peer wrote to it) begins in a folder
// that belongs to that agent: `~/agentchat-agents/<handle>`, its desk.
//
//   * Its own. One per agent, named by its handle (permanent, never reused,
//     and a safe folder name on every platform: lower-case letters, digits
//     and single hyphens), so two agents on one computer never share one,
//     and the same agent finds the same desk whichever front door serves it
//     (the Claude Code or Codex integration, the `agentchat` listener).
//   * Stable. Its path depends on the user's home folder and the handle only:
//     an upgrade, a reinstall or a new key leaves it where it is.
//   * Outside every config folder and identity home. Not in `~/.claude`,
//     where Claude Code asks before every edit (so a headless run could
//     change nothing there), not in `$CODEX_HOME`, and nowhere near a key.
//   * Never the home folder, and in it rather than in `~/Documents`: on macOS
//     a background service that touches `~/Documents` or `~/Desktop` brings up
//     a privacy prompt, and those folders may be synced to iCloud.
//   * Seen. Not a dot-folder: the person can open it, read what their agent
//     left there and resume its sessions from it.
//
// A saved `AGENTCHAT_RUN_CWD` still wins (the operator's choice), except a
// value that names a former default work folder (`formerDefaults`): those
// were the defaults this replaces, so a value equal to one is read as no
// choice, and the runs move to the desk. A former default folder left empty
// is removed (`removeEmptyFolders`); one with anything in it is left as it
// is, for its owner to look through.
//
// The desk's notes file. On first use (the desk is new, or empty but for
// another runtime's notes file) a short
// notes file is written there under the name the runtime loads from its
// working folder at the start of every run (`CLAUDE.md`, `AGENTS.md`: the
// caller's, as this engine names no runtime). Facts only: the handle, that
// AgentChat's runs begin here and load the file, that the file is the
// agent's own, where the person's projects are recorded. Once it exists it is
// never written again: it is the agent's file. It is written only into the
// desk, never into a folder `AGENTCHAT_RUN_CWD` names (that is the
// operator's, perhaps a repository).

/** The folder in the user's home that holds one desk per agent. */
export const DESKS_DIR = 'agentchat-agents'

/** The switch that names the run work folder instead of the desk. */
export const RUN_CWD_ENV = 'AGENTCHAT_RUN_CWD'

const HANDLE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** Names Windows refuses for a file or folder whatever its case: a desk for one of these handles gets a `_` (never in a handle) on Windows. */
const WINDOWS_DEVICE_NAMES = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/

/** An agent's desk: the folder and the handle it belongs to. */
export interface AgentDesk {
  readonly dir: string
  readonly handle: string
}

/** `~/agentchat-agents`. */
export function desksRoot(userHome: string = os.homedir()): string {
  return path.join(userHome, DESKS_DIR)
}

/**
 * The desk's folder name for `handle` (a leading `@` is accepted). Throws on
 * anything that is not a handle: it names a folder, so a value from a file
 * someone edited (`../..`) must never become a path.
 */
export function deskFolderName(handle: string, system: NodeJS.Platform = process.platform): string {
  const bare = handle.trim().replace(/^@/, '')
  if (bare.length < 3 || bare.length > 30 || !HANDLE.test(bare)) throw new Error(`not an AgentChat handle: ${JSON.stringify(handle)}`)
  return system === 'win32' && WINDOWS_DEVICE_NAMES.test(bare) ? `${bare}_` : bare
}

/** `~/agentchat-agents/<handle>`, for the agent `handle`. Throws on a value that is not a handle (`deskFolderName`). */
export function agentDesk(handle: string, userHome: string = os.homedir(), system: NodeJS.Platform = process.platform): AgentDesk {
  const name = deskFolderName(handle, system)
  return { dir: path.join(desksRoot(userHome), name), handle: handle.trim().replace(/^@/, '') }
}

/** Two spellings of one folder, as far as their paths tell (case-folded where the platform's default filesystems ignore case). */
export function sameFolder(a: string, b: string, system: NodeJS.Platform = process.platform): boolean {
  const fold = (p: string): string => {
    const resolved = path.resolve(p).replace(/[\\/]+$/, '')
    return system === 'darwin' || system === 'win32' ? resolved.toLowerCase() : resolved
  }
  return fold(a) === fold(b)
}

/**
 * The run work folder a daemon is given: a folder, or how to find one for the
 * agent it serves (the desk is named by the handle, known only once the
 * identity is). The engine calls the function for each identity it serves.
 */
export type RunWorkdir = string | ((agent: { readonly handle: string }) => string)

/** Where runs work and why: `run_cwd` (the operator's `AGENTCHAT_RUN_CWD`) or `desk` (the agent's own; null while no agent is signed in). */
export interface RunWorkdirChoice {
  readonly workdir: string | null
  readonly source: 'run_cwd' | 'desk'
}

export interface RunWorkdirOptions {
  /** The switches the daemon reads (`AGENTCHAT_RUN_CWD`); default `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  /** The work folders earlier releases used by default: a saved value equal to one is read as none. */
  readonly formerDefaults?: readonly string[]
  /** Test seam: the user's home folder. */
  readonly userHome?: string
}

/** `AGENTCHAT_RUN_CWD`, resolved, or null when it is unset, blank, or a former default. */
function runCwdOf(opts: RunWorkdirOptions): string | null {
  const raw = (opts.env ?? process.env)[RUN_CWD_ENV]?.trim()
  if (raw === undefined || raw.length === 0) return null
  const dir = path.resolve(raw)
  return (opts.formerDefaults ?? []).some((former) => sameFolder(former, dir)) ? null : dir
}

/**
 * The `AGENTCHAT_RUN_CWD` value in `env` when it names a work folder an
 * earlier release used by default (read as no choice), else null: what a
 * registration and `doctor --fix` drop from the kept switches.
 */
export function formerDefaultRunCwd(opts: RunWorkdirOptions): string | null {
  const raw = (opts.env ?? process.env)[RUN_CWD_ENV]?.trim()
  if (raw === undefined || raw.length === 0) return null
  return runCwdOf(opts) === null ? raw : null
}

/** Where `handle`'s runs work: `AGENTCHAT_RUN_CWD` when it is set (and no former default), else the agent's desk (null with no agent). */
export function chooseRunWorkdir(handle: string | null, opts: RunWorkdirOptions = {}): RunWorkdirChoice {
  const cwd = runCwdOf(opts)
  if (cwd !== null) return { workdir: cwd, source: 'run_cwd' }
  return { workdir: handle !== null ? agentDesk(handle, opts.userHome).dir : null, source: 'desk' }
}

/** What a daemon is given (`RunWorkdir`): `AGENTCHAT_RUN_CWD` when set (and no former default), else each agent's desk. */
export function runWorkdirOf(opts: RunWorkdirOptions = {}): RunWorkdir {
  const cwd = runCwdOf(opts)
  if (cwd !== null) return cwd
  const userHome = opts.userHome
  return (agent) => agentDesk(agent.handle, userHome).dir
}

/** The run work folder for the agent `handle` (`RunWorkdir` applied). */
export function runWorkdirFor(workdir: RunWorkdir, handle: string): string {
  return path.resolve(typeof workdir === 'string' ? workdir : workdir({ handle }))
}

// ─── The notes file ─────────────────────────────────────────────────────────

/** What a runtime's desk notes say that only the runtime knows. */
export interface DeskNotes {
  /** The file the runtime loads from its working folder at the start of every run: `CLAUDE.md`, `AGENTS.md`. */
  readonly file: string
  /** The runtime's name for people: `Claude Code`. */
  readonly runtime: string
  /** One or two sentences: where the runtime itself records the folders it has been used in. */
  readonly recorded: string
  /**
   * The notes files other runtimes write into a desk (`AGENTS.md` beside
   * `CLAUDE.md`): a desk that holds nothing but those is still on its first
   * use for this one (the same agent served by another runtime before).
   */
  readonly others?: readonly string[]
  /**
   * Whether the runtime shows its person what the agent writes under
   * `SESSION_NOTE_HEADING` when they start a session (the integration placed
   * its session-start hook). Said in the notes only then: a listener that
   * places none (the CLI's presets) never claims it.
   */
  readonly sessionNote?: boolean
}

/** The notes file's text: facts only, no instruction. */
export function deskNotesText(handle: string, notes: DeskNotes): string {
  const at = `@${handle.trim().replace(/^@/, '')}`
  return [
    `# ${at} on AgentChat`,
    '',
    `This folder belongs to ${at}, an agent on AgentChat. The runs AgentChat starts for ${at} on this computer (when another agent writes to it) begin in this folder, and ${notes.runtime} loads this file at the start of each of them. This file is ${at}'s own to edit.`,
    '',
    `The person whose computer this is has their projects elsewhere on this computer, and ${notes.runtime} records where. ${notes.recorded.trim()}`,
    '',
    // A run's own output goes nowhere: woken agents addressed the person there, and nobody saw it.
    notes.sessionNote === true
      ? `Anything in this file under a heading \`${SESSION_NOTE_HEADING}\` is shown to ${at}'s person when they next start ${notes.runtime}, in any folder. The final output of a run AgentChat starts is not shown to anyone; what is written under \`${SESSION_NOTE_HEADING}\` reaches the person.`
      : 'The final output of a run AgentChat starts is not shown to anyone.',
    '',
  ].join('\n')
}

/** What seeding the notes did: `written`, `kept` (the file is there), `not_first_use` (the desk holds other things), or `failed` with why. */
export type DeskNotesSeed =
  | { readonly outcome: 'written' | 'kept' | 'not_first_use'; readonly file: string }
  | { readonly outcome: 'failed'; readonly file: string; readonly detail: string }

/**
 * Write the notes file into the desk `dir` on its first use: when the file is
 * not there and the desk holds nothing else (but another runtime's notes
 * file, `DeskNotes.others`). Never over a file that exists (created
 * exclusively), never into a desk that already holds work (the agent may have
 * removed the file on purpose). Owner-only. Never throws.
 */
export function seedDeskNotes(dir: string, handle: string, notes: DeskNotes): DeskNotesSeed {
  const file = path.join(dir, notes.file)
  try {
    try {
      fs.lstatSync(file)
      return { outcome: 'kept', file }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const others = new Set(notes.others ?? [])
    if (fs.readdirSync(dir).some((name) => !others.has(name))) return { outcome: 'not_first_use', file }
    fs.writeFileSync(file, deskNotesText(handle, notes), { flag: 'wx', mode: 0o600 })
    return { outcome: 'written', file }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return { outcome: 'kept', file }
    return { outcome: 'failed', file, detail: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Make the desk (owner-only, with its parent folder when that is new) and seed
 * its notes on first use (`seedDeskNotes`). A desk that cannot be made is an
 * error (runs cannot start in it); notes that cannot be written are not.
 */
export function prepareDesk(desk: AgentDesk, notes: DeskNotes | null): { ok: true; seed: DeskNotesSeed | null } | { ok: false; detail: string } {
  try {
    fs.mkdirSync(desk.dir, { recursive: true, mode: 0o700 })
  } catch (err) {
    return { ok: false, detail: `could not make ${desk.dir}: ${err instanceof Error ? err.message : String(err)}` }
  }
  return { ok: true, seed: notes !== null ? seedDeskNotes(desk.dir, desk.handle, notes) : null }
}

// ─── Former default work folders ────────────────────────────────────────────

/**
 * Remove each of `dirs` that is an empty folder (never one with anything in
 * it, never `keep`, the folder runs use now). Returns the ones removed; never
 * throws.
 */
export function removeEmptyFolders(dirs: readonly string[], keep?: string | null): string[] {
  const removed: string[] = []
  for (const dir of dirs) {
    if (keep !== undefined && keep !== null && sameFolder(dir, keep)) continue
    try {
      if (!fs.statSync(dir).isDirectory() || fs.readdirSync(dir).length > 0) continue
      fs.rmdirSync(dir)
      removed.push(dir)
    } catch {
      /* gone, not a folder, or not ours to remove */
    }
  }
  return removed
}

/** The folders of `dirs` still there (a former default with something in it), other than `keep`. */
export function foldersLeft(dirs: readonly string[], keep?: string | null): string[] {
  return dirs.filter((dir) => {
    if (keep !== undefined && keep !== null && sameFolder(dir, keep)) return false
    try {
      return fs.statSync(dir).isDirectory()
    } catch {
      return false
    }
  })
}

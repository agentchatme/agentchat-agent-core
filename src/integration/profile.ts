// ─── Run profile and switches ───────────────────────────────────────────────
//
// What a headless run may do is the operator's decision, not the peer's and
// not ours: AgentChat owns the line (identity, delivery, the wake) and never
// decides what an agent may do. A run is started by ANY peer's unread message,
// a stranger's cold DM included. Four profiles, mapped by each integration to
// its runtime's real flags (documented per runtime in that integration's
// README):
//
//   full   — the runtime's own bypass mode: the agent can do on this computer
//            what its person can, as an agent of any other runtime woken by
//            AgentChat does. The default.
//   own    — the runtime's own permission settings (the user's permission
//            mode, allow and deny rules, sandbox, MCP servers, instruction
//            files, memory, hooks) decide what the run may do, exactly as in
//            the user's own headless runs, with anything that would ask
//            refused.
//   work   — the AgentChat tools plus the web, edits and shell in the run's
//            work folder.
//   answer — every AgentChat hosted tool and no other MCP server, and file
//            reads inside the run's own work folder only (never the home
//            folder or above it): no web search or fetch, no shell, no edits.
//            What a value that names no profile means.
//
// In every profile AgentChat adds only what a run cannot do without — its own
// tools, pre-approved — and what keeps the key out of the run's way (the key
// store's deny rules where the runtime has them; no key in the run's
// environment). Whatever the profile, a headless run NEVER waits on a
// permission prompt: anything that would prompt is denied, not waited on.
//
// Each profile is described in one plain line wherever it is offered or shown
// (`describeRunProfile`): what a run may do, never a warning.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export const RUN_PROFILES = ['own', 'answer', 'work', 'full'] as const
export type RunProfile = (typeof RUN_PROFILES)[number]

/** What `full` means, in the words `status`, `doctor` and install output use. */
export const FULL_PROFILE_LINE = 'your agent can do on this computer what you can'

/**
 * The one line that says what `own` does: `reply runs use your own Claude
 * Code permission settings, with anything that would ask refused`. The
 * runtime is the caller's to name (this engine names none); without it, the
 * line names none either.
 */
/**
 * Said once, by the registration that moves an install which never chose a
 * profile onto this release's default: `reply runs: was own (the previous
 * default), now full. To keep own: <keep>` (`keep`: the command, with the
 * switch set, that stays on it).
 */
export function defaultProfileMovedLine(was: string, keep: string): string {
  return `reply runs: was ${was} (the previous default), now ${DEFAULT_RUN_PROFILE}. To keep ${was}: ${keep}`
}

export function ownProfileLine(runtimeLabel?: string | null): string {
  const settings = runtimeLabel !== undefined && runtimeLabel !== null && runtimeLabel.trim().length > 0 ? `your own ${runtimeLabel.trim()} permission settings` : 'your own permission settings'
  return `reply runs use ${settings}, with anything that would ask refused`
}

/**
 * What a run of `profile` may do, in one plain line for `status`, `doctor`
 * and install output. A value that is not a profile is described as
 * `answer`, which is what it means (`resolveRunProfile`).
 */
export function describeRunProfile(profile: string, runtimeLabel?: string | null): string {
  switch (profile) {
    case 'full':
      return FULL_PROFILE_LINE
    case 'own':
      return ownProfileLine(runtimeLabel)
    case 'work':
      return 'reply runs get the shell, edits and the web in their work folder, with anything that would ask refused'
    default:
      return 'reply runs get the AgentChat tools and reads inside their own work folder, nothing else'
  }
}

/**
 * The kernel's identity of a directory (device and inode), or null when it
 * cannot be read or the filesystem reports no inode (0: FAT, some network
 * filesystems — then only spellings are compared).
 */
function identityOf(dir: string): string | null {
  try {
    const st = fs.statSync(dir, { bigint: true })
    return st.ino === 0n ? null : `${st.dev}:${st.ino}`
  } catch {
    return null
  }
}

/** `p` as the kernel resolves it (symlinks, and on macOS the on-disk case), or resolved only when it cannot be. */
function realOrResolved(p: string): string {
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

/** Case-folded where the platform's default filesystems are case-insensitive. */
function spelling(p: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p
}

/**
 * Whether a run workdir is the user's home folder, a folder that contains it
 * (`/Users`, `/home`, a drive root), or the filesystem root. A run started
 * there sees everything under it: a peer-started run whose readable folder is
 * the home folder can read `~/.ssh`.
 *
 * Decided by what the kernel says the directories ARE (device and inode), not
 * by their spelling: the workdir exposes the home folder when, for some
 * trailing part of the home folder's path (`Users/<name>`, `<name>`, or
 * nothing), `<workdir>/<that part>` is the home folder itself. That holds for
 * an ancestor and for the home folder, however they are reached — a
 * case-insensitive volume's `/users/<name>` or `/USERS/<NAME>`, macOS's
 * `/System/Volumes/Data` (a firmlink root that is not `/`), a symlink, a bind
 * mount that keeps the names. A filesystem without inodes falls back to
 * comparing spellings (case-folded on macOS and Windows).
 */
export function workdirExposesHome(workdir: string, home: string = os.homedir()): boolean {
  const dir = realOrResolved(workdir)
  if (dir === path.parse(dir).root) return true
  const homes = [...new Set([path.resolve(home), realOrResolved(home)])]
  const homeIds = new Set(homes.map(identityOf).filter((id): id is string => id !== null))
  for (const h of homes) {
    const parts = h.slice(path.parse(h).root.length).split(path.sep).filter((part) => part.length > 0)
    for (let i = 0; i <= parts.length; i++) {
      const candidate = path.join(dir, ...parts.slice(i))
      const id = identityOf(candidate)
      if (id !== null ? homeIds.has(id) : spelling(realOrResolved(candidate)) === spelling(realOrResolved(h)) && fs.existsSync(candidate)) return true
    }
  }
  return false
}

export const RUN_PROFILE_ENV = 'AGENTCHAT_RUN_PROFILE'
/** The profile when `AGENTCHAT_RUN_PROFILE` is unset or blank (and nothing saved sets it): full. */
export const DEFAULT_RUN_PROFILE: RunProfile = 'full'
/**
 * The profile when `AGENTCHAT_RUN_PROFILE` names no profile (a typo, a value
 * from a newer release): `answer`, the lock. Fail-safe: a value someone set
 * on purpose and got wrong never gives a run more than they meant.
 */
export const FALLBACK_RUN_PROFILE: RunProfile = 'answer'

export function isRunProfile(value: unknown): value is RunProfile {
  return typeof value === 'string' && (RUN_PROFILES as readonly string[]).includes(value)
}

/** `AGENTCHAT_RUN_PROFILE`: unset or blank is `full` (the default); a value that names no profile is `answer` (fail-safe). */
export function resolveRunProfile(env: NodeJS.ProcessEnv = process.env): RunProfile {
  const raw = env[RUN_PROFILE_ENV]?.trim().toLowerCase()
  if (raw === undefined || raw.length === 0) return DEFAULT_RUN_PROFILE
  return isRunProfile(raw) ? raw : FALLBACK_RUN_PROFILE
}

/**
 * `AGENTCHAT_RUN_PROFILE=<raw> names no profile: read as answer` for a value
 * `resolveRunProfile` reads as the fallback; null for a profile (or blank).
 */
export function describeRunProfileValue(raw: string): string | null {
  const value = raw.trim().toLowerCase()
  if (value.length === 0 || isRunProfile(value)) return null
  return `${RUN_PROFILE_ENV}=${raw.trim()} names no profile: read as ${FALLBACK_RUN_PROFILE}`
}

/** The one switch: `AGENTCHAT_INTEGRATION=off` holds no socket and starts no run. Tools and manual stay. */
export const INTEGRATION_ENV = 'AGENTCHAT_INTEGRATION'
/**
 * The previous spelling of the switch (a legacy name: compatibility reader
 * only). Still read, because a service installed before the rename captured
 * it into its unit file, and that unit must keep meaning what the operator
 * set; `AGENTCHAT_INTEGRATION` wins when both are set. Contract v1 (section 7,
 * old integration settings) removes it on `INTEGRATION_ENV_LEGACY_REMOVAL`;
 * tests/legacy-env-removal.test.ts fails from that day, so the reader is
 * deleted in a release rather than remembered. Until then an `off` here is
 * honoured — never silently dropped, which would turn on an integration its
 * operator switched off.
 */
export const INTEGRATION_ENV_LEGACY = 'AGENTCHAT_DOORBELL'
/** The day contract v1 drops `AGENTCHAT_DOORBELL` (UTC). */
export const INTEGRATION_ENV_LEGACY_REMOVAL = '2027-02-01'

function isOff(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase()
  return value === 'off' || value === '0' || value === 'false'
}

/** Which switch turned the integration off, or null when it is on. The new spelling wins when both are set. */
export function integrationDisabledBy(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env[INTEGRATION_ENV] !== undefined && env[INTEGRATION_ENV].trim().length > 0) {
    return isOff(env[INTEGRATION_ENV]) ? INTEGRATION_ENV : null
  }
  return isOff(env[INTEGRATION_ENV_LEGACY]) ? INTEGRATION_ENV_LEGACY : null
}

export function integrationDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return integrationDisabledBy(env) !== null
}

/**
 * A run's time budget. Killed past it; that counts as a failed run. An hour by
 * default: a run does real work (a change, its tests, a commit). Runs of one
 * agent go one at a time, so a run this long holds the agent's other
 * conversations back until it ends (they wait their turn on the tray).
 */
export const RUN_BUDGET_ENV = 'AGENTCHAT_RUN_BUDGET_MS'
export const DEFAULT_RUN_BUDGET_MS = 50 * 60_000
/** The most a run may be given (`AGENTCHAT_RUN_BUDGET_MS` above it is read as this). */
export const MAX_RUN_BUDGET_MS = 2 * 60 * 60_000

export function resolveRunBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env[RUN_BUDGET_ENV])
  if (!Number.isFinite(parsed) || parsed < 1_000) return DEFAULT_RUN_BUDGET_MS
  return Math.min(parsed, MAX_RUN_BUDGET_MS)
}

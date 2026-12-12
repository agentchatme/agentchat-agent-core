import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import { atomicWriteFile } from '../util/fsutil.js'
import { DEFAULT_RUN_PROFILE, FALLBACK_RUN_PROFILE, RUN_PROFILE_ENV, defaultProfileMovedLine, describeRunProfileValue } from '../integration/profile.js'
import { RUN_CWD_ENV } from '../integration/desk.js'

// ─── The listener's switches are kept ───────────────────────────────────────
//
// A launchd/systemd service does not inherit the login shell, so the switches
// the listener reads (the run profile, the off switch, the run budget, the
// work folder …) are written into the service definition. Every command that
// registers the service again (install, login, register, recover,
// `daemon install`, `doctor --fix`; the CLI's `listen --install`) used to write
// them from the shell it ran in. So a profile set once (`answer`) went back to
// the default (`own`) the first time one of those ran from a shell without the
// variable: runs started by peers' messages then had the computer's own
// permissions, and nothing said so.
//
// So each switch is kept in the identity home, `service-switches.json`
// (owner-only, like `credentials`; switch values only, never a key), and every
// registration writes the definition from it:
//
//   set here   a value the shell running the command sets (not blank) is an
//              explicit change: it is saved, and the definition gets it.
//   saved      otherwise the saved value, whatever the shell has.
//   installed  with no file yet (a service an earlier release registered), the
//              value the installed definition carries: whoever installed it set it.
//   default    nothing set, saved or installed: the definition leaves it out,
//              and the engine's default applies.
//
// A switch changes only when a shell sets it. Back to the default is an
// explicit act too: set the default's own value (`AGENTCHAT_RUN_PROFILE=own`).
// A blank value is no value (as it always was): it never clears one.
//
// A saved value is written into the definition as it was set, so the engine
// reads it exactly as it reads the variable: a value that names no profile is
// `answer` (`FALLBACK_RUN_PROFILE`). A file that cannot be read, or an entry
// that is not a value, is read the same way: the run profile is `answer` until
// a shell sets one, and every other switch keeps what the installed definition
// carries (the last one written), never its default (an `off` stays off); the
// next registration writes the file again. A file a newer release wrote is
// read that way too, and never written over.
//
// `resolveServiceSwitches` only reads (status, doctor and the definition check
// call it); `saveServiceSwitches` writes, and only a registration calls it
// (`installService`, before the definition is written; `uninstallService`,
// which keeps what the definition it removes carried when nothing is saved
// yet). A save writes only what this command decided (a value set here, one
// adopted from the installed definition, the fail-safe profile): a value
// another command saved meanwhile is never written back over.

export const SERVICE_SWITCHES_FILE = 'service-switches.json'
/** The `service-switches.json` version this release writes. */
export const SERVICE_SWITCHES_VERSION = 1 as const

/** Never kept here, whatever a caller asks: a key, a secret, a token or a password stays where it is. */
const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/
const SWITCH_NAME = /^AGENTCHAT_[A-Z0-9_]+$/
/** A switch value is short (a profile, a number, a path); anything longer is not one. */
const MAX_VALUE_LENGTH = 4096

/** Where a switch's value comes from. */
export type SwitchSource = 'set_here' | 'saved' | 'installed' | 'unreadable' | 'default'

export interface SwitchReading {
  readonly name: string
  /** What the service definition carries, or null: left out, so the engine's default applies. */
  readonly value: string | null
  readonly source: SwitchSource
  /** When the saved value was set (ISO), for `saved`; otherwise null. */
  readonly setAt: string | null
}

export interface ServiceSwitches {
  /** The switches the definition carries: name → value. */
  readonly env: Readonly<Record<string, string>>
  /** One reading per switch, in the order asked. */
  readonly readings: readonly SwitchReading[]
  /** `<home>/service-switches.json`. */
  readonly file: string
  /** Why the file could not be read, or null (none there counts as readable). */
  readonly unreadable: string | null
  /**
   * Values read as unset because they mean nothing any more
   * (`ResolveSwitchesOptions.dropped`), with where each came from: a
   * registration takes a saved one out of the file, and the definition no
   * longer carries it.
   */
  readonly dropped?: readonly { readonly name: string; readonly value: string; readonly source: SwitchSource }[]
}

const Entry = z.object({ value: z.string().min(1).max(MAX_VALUE_LENGTH), set_at: z.string() })
type Entry = z.infer<typeof Entry>

const FileSchema = z.object({
  version: z.literal(SERVICE_SWITCHES_VERSION, {
    errorMap: () => ({ message: `expected version ${SERVICE_SWITCHES_VERSION} (a newer release wrote it)` }),
  }),
  switches: z.record(z.string(), z.unknown()),
  updated_at: z.string().optional(),
})

type Saved =
  | { kind: 'none' }
  /** `entries`: the values; `invalid`: switches whose entry is not a value; `others`: what this release does not read, kept as it is on a save. */
  | { kind: 'ok'; entries: Record<string, Entry>; invalid: ReadonlySet<string>; others: Record<string, unknown> }
  /** `newer`: a newer release wrote it (a higher version): read as unreadable, never written over. */
  | { kind: 'unreadable'; error: string; newer: boolean }

export function serviceSwitchesPath(home: string): string {
  return path.join(home, SERVICE_SWITCHES_FILE)
}

/** Throws on a name that is not an `AGENTCHAT_*` switch, or that names a key or secret: a caller's mistake, never kept. */
export function assertSwitchName(name: string): void {
  if (!SWITCH_NAME.test(name)) throw new Error(`not a service switch: ${name} (switches are AGENTCHAT_* names)`)
  if (SECRET_NAME.test(name)) throw new Error(`${name} is never kept with the service switches: a key or secret stays where it is`)
}

function readSaved(home: string): Saved {
  const file = serviceSwitchesPath(home)
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf-8')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'unreadable', error: (err as Error).message, newer: false }
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (err) {
    return { kind: 'unreadable', error: `not JSON (${(err as Error).message})`, newer: false }
  }
  const version = typeof json === 'object' && json !== null ? (json as { version?: unknown }).version : undefined
  if (typeof version === 'number' && version > SERVICE_SWITCHES_VERSION) {
    return { kind: 'unreadable', error: `version ${version}, written by a newer release (this one reads ${SERVICE_SWITCHES_VERSION})`, newer: true }
  }
  const parsed = FileSchema.safeParse(json)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { kind: 'unreadable', error: issue ? `${issue.path.join('.') || 'root'}: ${issue.message}` : 'invalid', newer: false }
  }
  const entries: Record<string, Entry> = {}
  const invalid = new Set<string>()
  const others: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(parsed.data.switches)) {
    // A key or secret written in by hand is not read, and not written back.
    if (SECRET_NAME.test(name)) continue
    const entry = Entry.safeParse(value)
    if (entry.success && SWITCH_NAME.test(name)) entries[name] = entry.data
    else {
      if (SWITCH_NAME.test(name)) invalid.add(name)
      others[name] = value
    }
  }
  return { kind: 'ok', entries, invalid, others }
}

/** A value a shell sets: present and not blank. */
function shellValue(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim()
  return value !== undefined && value.length > 0 ? value : null
}

/**
 * The one rule for a kept setting, wherever it is kept: a value the shell sets
 * (not blank) is an explicit change (`set_here`; `saved` when it is the value
 * already kept); otherwise the kept value (`saved`); otherwise none
 * (`default`). `resolveServiceSwitches` applies it to the switches file; a
 * front door that keeps a setting in its own file (the CLI's `listener.json`
 * profile) applies it there.
 */
export function keptSetting(shell: string | undefined, kept: string | null): { value: string | null; source: 'set_here' | 'saved' | 'default' } {
  const here = shell?.trim()
  if (here !== undefined && here.length > 0) return { value: here, source: kept !== null && kept === here ? 'saved' : 'set_here' }
  return kept !== null ? { value: kept, source: 'saved' } : { value: null, source: 'default' }
}

export interface ResolveSwitchesOptions {
  readonly home: string
  /** The switches this listener reads, `AGENTCHAT_*` names. */
  readonly names: readonly string[]
  /** The shell the command runs in (default `process.env`). */
  readonly from?: NodeJS.ProcessEnv
  /** What the installed definition carries (read only when no file is there yet, or it cannot be read); null when there is none. */
  readonly installed?: () => Readonly<Record<string, string>> | null
  /**
   * A value that means nothing any more, wherever it comes from (an
   * `AGENTCHAT_RUN_CWD` naming a work folder an earlier release used by
   * default): read as unset, and listed in `ServiceSwitches.dropped`.
   */
  readonly dropped?: (name: string, value: string) => boolean
}

/**
 * The switches a registration from `from` writes into the definition, each
 * with where its value comes from (see above). Reads only.
 */
export function resolveServiceSwitches(opts: ResolveSwitchesOptions): ServiceSwitches {
  for (const name of opts.names) assertSwitchName(name)
  const from = opts.from ?? process.env
  const saved = readSaved(opts.home)
  let installed: Readonly<Record<string, string>> | null | undefined
  const installedValue = (name: string): string | null => {
    if (installed === undefined) installed = opts.installed?.() ?? null
    const value = installed?.[name]?.trim()
    return value !== undefined && value.length > 0 ? value : null
  }
  const readings: SwitchReading[] = []
  const dropped: { name: string; value: string; source: SwitchSource }[] = []
  const env: Record<string, string> = {}
  for (const name of [...new Set(opts.names)]) {
    const kept = saved.kind === 'ok' ? (saved.entries[name] ?? null) : null
    const rule = keptSetting(shellValue(from, name) ?? undefined, kept?.value ?? null)
    let reading: SwitchReading
    if (rule.source !== 'default') {
      // Setting the value that is saved changes nothing: it stays saved, with its date.
      reading = { name, value: rule.value, source: rule.source, setAt: rule.source === 'saved' ? (kept?.set_at ?? null) : null }
    } else if (name === RUN_PROFILE_ENV && (saved.kind === 'unreadable' || (saved.kind === 'ok' && saved.invalid.has(name)))) {
      // An unreadable file, or an entry that is not a value, is an invalid saved value: the run profile is the fail-safe one.
      reading = { name, value: FALLBACK_RUN_PROFILE, source: 'unreadable', setAt: null }
    } else if ((saved.kind === 'none' || saved.kind === 'unreadable' || (saved.kind === 'ok' && saved.invalid.has(name))) && installedValue(name) !== null) {
      // Nothing saved for it (no file yet, or one that cannot be read): what the installed definition carries, the last one written.
      reading = { name, value: installedValue(name), source: 'installed', setAt: null }
    } else {
      reading = { name, value: null, source: 'default', setAt: null }
    }
    if (reading.value !== null && opts.dropped?.(name, reading.value) === true) {
      dropped.push({ name, value: reading.value, source: reading.source })
      reading = { name, value: null, source: 'default', setAt: null }
    }
    readings.push(reading)
    if (reading.value !== null) env[name] = reading.value
  }
  const unreadable = saved.kind === 'unreadable' ? saved.error : saved.kind === 'ok' && saved.invalid.size > 0 ? `not a value: ${[...saved.invalid].sort().join(', ')}` : null
  return { env, readings, file: serviceSwitchesPath(opts.home), unreadable, dropped }
}

/**
 * Keep what this command decided: a value set here (with this moment as its
 * date), a value adopted from the installed definition, the fail-safe profile
 * for an invalid one. A switch read as saved or default is left exactly as the
 * file has it now, so a value another command saved meanwhile is never
 * written back over; an entry that is not a value is replaced or removed.
 * Names this call was not asked about stay as they were (a newer release's).
 * A file a newer release wrote is never written. Owner-only, written whole
 * (tmp + rename); nothing is written when nothing would change, except that a
 * home with no file gets one (from then on the file, not the definition, is
 * what is kept).
 */
export function saveServiceSwitches(home: string, switches: ServiceSwitches, now: Date = new Date()): void {
  const saved = readSaved(home)
  if (saved.kind === 'unreadable' && saved.newer) return
  const entries: Record<string, unknown> = saved.kind === 'ok' ? { ...saved.others, ...saved.entries } : {}
  let changed = saved.kind !== 'ok'
  // A value that means nothing any more goes from the file (only that value: one saved meanwhile stays).
  for (const gone of switches.dropped ?? []) {
    const before = saved.kind === 'ok' ? saved.entries[gone.name] : undefined
    if (before !== undefined && before.value === gone.value) {
      delete entries[gone.name]
      changed = true
    }
  }
  for (const reading of switches.readings) {
    assertSwitchName(reading.name)
    const before = saved.kind === 'ok' ? saved.entries[reading.name] : undefined
    const invalid = saved.kind === 'ok' && saved.invalid.has(reading.name)
    if (reading.source === 'set_here') {
      if (before !== undefined && before.value === reading.value) continue
    } else if (reading.source === 'installed' || reading.source === 'unreadable') {
      // Adopted or fail-safe: only where nothing valid is saved now.
      if (before !== undefined) continue
    } else {
      // Read as saved or default: the file as it is now, but an entry that is not a value goes.
      if (invalid) {
        delete entries[reading.name]
        changed = true
      }
      continue
    }
    if (reading.value === null) continue
    entries[reading.name] = { value: reading.value, set_at: now.toISOString() }
    changed = true
  }
  if (!changed) return
  const body = { version: SERVICE_SWITCHES_VERSION, switches: entries, updated_at: now.toISOString() }
  atomicWriteFile(serviceSwitchesPath(home), `${JSON.stringify(body, null, 2)}\n`, 0o600)
}

/**
 * What a registration changes that the person should hear once, in plain
 * lines, read before it writes: an install that never chose a run profile
 * moving from the default of the release that registered it last (`before`;
 * `formerDefault` says what that default was, or null when it was this
 * release's) to this one's, with `keep(was)`, the command that stays on it;
 * and a kept value that means nothing any more (`dropped`), taken out.
 */
export function registrationNotes(opts: {
  readonly before: string | null
  readonly switches: ServiceSwitches
  readonly formerDefault: (before: string) => string | null
  readonly keep: (was: string) => string
}): string[] {
  const notes: string[] = []
  const was = opts.before !== null ? opts.formerDefault(opts.before) : null
  if (was !== null && was !== DEFAULT_RUN_PROFILE && switchReading(opts.switches, RUN_PROFILE_ENV).source === 'default') notes.push(defaultProfileMovedLine(was, opts.keep(was)))
  for (const gone of opts.switches.dropped ?? []) {
    const what = gone.source === 'set_here' ? 'not kept' : 'dropped from the kept switches'
    notes.push(
      gone.name === RUN_CWD_ENV
        ? `${gone.name}=${gone.value} ${what}: it names a work folder earlier releases used by default, so runs start in each agent's own folder (~/agentchat-agents/<handle>)`
        : `${gone.name}=${gone.value} ${what}: it means nothing to this release`,
    )
  }
  return notes
}

/** The day part of an ISO time (`2026-12-02`), or the text as it is. */
function day(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}/.exec(iso)?.[0] ?? iso
}

/**
 * Where one switch's value comes from, in a few words for `status`, `doctor`
 * and install output: `AGENTCHAT_RUN_PROFILE=answer, saved 2026-12-02`; `set
 * in this shell`; `the default (none saved)`.
 */
export function describeSwitchOrigin(reading: SwitchReading): string {
  const named = `${reading.name}=${reading.value ?? ''}`
  switch (reading.source) {
    case 'set_here':
      return `${named}, set in this shell`
    case 'saved':
      return `${named}, saved ${reading.setAt !== null ? day(reading.setAt) : ''}`.trimEnd()
    case 'installed':
      return `${named}, from the service installed before (saved at the next registration)`
    case 'unreadable':
      return `${reading.name} could not be read from ${SERVICE_SWITCHES_FILE}, so it is read as ${reading.value ?? FALLBACK_RUN_PROFILE}`
    case 'default':
      return `the default: no ${reading.name} is saved`
  }
}

/** The reading for `name`, or a default one when it was not asked about. */
export function switchReading(switches: ServiceSwitches, name: string): SwitchReading {
  return switches.readings.find((r) => r.name === name) ?? { name, value: null, source: 'default', setAt: null }
}

/**
 * The run profile a service with these switches runs, and where it comes
 * from, in one line: `answer (AGENTCHAT_RUN_PROFILE=answer, saved
 * 2026-12-02)`; a value that names no profile says it is read as `answer`.
 */
export function describeRunProfileOrigin(switches: ServiceSwitches): string {
  const reading = switchReading(switches, RUN_PROFILE_ENV)
  const invalid = reading.value !== null ? describeRunProfileValue(reading.value) : null
  return `${describeSwitchOrigin(reading)}${invalid !== null ? `; ${invalid}` : ''}`
}

/**
 * How a kept switch changes, said once wherever the switches are shown: only
 * a command run from a shell that sets one changes it, and back to the
 * default is setting the default's value.
 */
export const SWITCH_CHANGE_HINT = 'only a command run from a shell that sets a switch changes it; back to the default is setting its default value'

/**
 * The kept switches that have a value, one `NAME=value (origin)` each; empty
 * when every switch is at its default. A file that cannot be read (or an entry
 * that is not a value) comes first, with what that means.
 */
export function describeServiceSwitches(switches: ServiceSwitches): string[] {
  const lines = switches.readings.filter((r) => r.value !== null).map((r) => describeSwitchOrigin(r))
  if (switches.unreadable !== null) {
    const profile = switches.readings.some((r) => r.name === RUN_PROFILE_ENV) ? `${RUN_PROFILE_ENV} is read as ${FALLBACK_RUN_PROFILE} and ` : ''
    lines.unshift(`${switches.file} could not be read (${switches.unreadable}): ${profile}the other switches keep what the installed service carries, until a command writes it again`)
  }
  return lines
}

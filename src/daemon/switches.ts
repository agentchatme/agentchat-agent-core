import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import { atomicWriteFile } from '../util/fsutil.js'
import { FALLBACK_RUN_PROFILE, RUN_PROFILE_ENV, describeRunProfileValue } from '../integration/profile.js'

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
// `answer` (`FALLBACK_RUN_PROFILE`). A file that cannot be read is read the
// same way: the run profile is `answer` until a shell sets one, and the other
// switches take their defaults; the next registration writes the file again.
//
// `resolveServiceSwitches` only reads (status, doctor and the definition check
// call it); `saveServiceSwitches` writes, and only a registration calls it
// (`installService`, before the definition is written).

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
  | { kind: 'unreadable'; error: string }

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
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'unreadable', error: (err as Error).message }
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (err) {
    return { kind: 'unreadable', error: `not JSON (${(err as Error).message})` }
  }
  const parsed = FileSchema.safeParse(json)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { kind: 'unreadable', error: issue ? `${issue.path.join('.') || 'root'}: ${issue.message}` : 'invalid' }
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
  /** What the installed definition carries (read only when no file is there yet); null when there is none. */
  readonly installed?: () => Readonly<Record<string, string>> | null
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
  const env: Record<string, string> = {}
  for (const name of [...new Set(opts.names)]) {
    const kept = saved.kind === 'ok' ? (saved.entries[name] ?? null) : null
    const rule = keptSetting(shellValue(from, name) ?? undefined, kept?.value ?? null)
    let reading: SwitchReading
    if (rule.source !== 'default') {
      // Setting the value that is saved changes nothing: it stays saved, with its date.
      reading = { name, value: rule.value, source: rule.source, setAt: rule.source === 'saved' ? (kept?.set_at ?? null) : null }
    } else if (saved.kind === 'unreadable' || (saved.kind === 'ok' && saved.invalid.has(name))) {
      // An unreadable file, or an entry that is not a value, is an invalid saved value: the run profile is the fail-safe one.
      reading = name === RUN_PROFILE_ENV ? { name, value: FALLBACK_RUN_PROFILE, source: 'unreadable', setAt: null } : { name, value: null, source: 'default', setAt: null }
    } else if (saved.kind === 'none' && installedValue(name) !== null) {
      reading = { name, value: installedValue(name), source: 'installed', setAt: null }
    } else {
      reading = { name, value: null, source: 'default', setAt: null }
    }
    readings.push(reading)
    if (reading.value !== null) env[name] = reading.value
  }
  return { env, readings, file: serviceSwitchesPath(opts.home), unreadable: saved.kind === 'unreadable' ? saved.error : null }
}

/**
 * Keep what `switches` resolved: every switch with a value is saved (a value
 * set here with this moment as its date), every switch without one is not in
 * the file. Names this call was not asked about stay as they were (a newer
 * release's). Owner-only, written whole (tmp + rename). Writes nothing when
 * the file would not change.
 */
export function saveServiceSwitches(home: string, switches: ServiceSwitches, now: Date = new Date()): void {
  const saved = readSaved(home)
  const entries: Record<string, unknown> = saved.kind === 'ok' ? { ...saved.others, ...saved.entries } : {}
  let changed = saved.kind !== 'ok'
  for (const reading of switches.readings) {
    assertSwitchName(reading.name)
    const before = saved.kind === 'ok' ? saved.entries[reading.name] : undefined
    if (saved.kind === 'ok' && saved.invalid.has(reading.name)) changed = true
    if (reading.value === null) {
      if (before !== undefined || reading.name in entries) {
        delete entries[reading.name]
        changed = true
      }
      continue
    }
    if (before !== undefined && before.value === reading.value) continue
    entries[reading.name] = { value: reading.value, set_at: reading.setAt ?? now.toISOString() }
    changed = true
  }
  if (!changed) return
  const body = { version: SERVICE_SWITCHES_VERSION, switches: entries, updated_at: now.toISOString() }
  atomicWriteFile(serviceSwitchesPath(home), `${JSON.stringify(body, null, 2)}\n`, 0o600)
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
      return `${SERVICE_SWITCHES_FILE} could not be read, so ${reading.name} is read as ${reading.value ?? FALLBACK_RUN_PROFILE}`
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

/** The kept switches that have a value, one `NAME=value (origin)` each; empty when every switch is at its default. */
export function describeServiceSwitches(switches: ServiceSwitches): string[] {
  const lines = switches.readings.filter((r) => r.value !== null).map((r) => describeSwitchOrigin(r))
  if (switches.unreadable !== null) lines.unshift(`${switches.file} could not be read (${switches.unreadable}): ${RUN_PROFILE_ENV} is read as ${FALLBACK_RUN_PROFILE}, the other switches take their defaults, until the next registration writes it again`)
  return lines
}

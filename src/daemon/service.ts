import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { log } from '../util/log.js'
import { atomicWriteFile } from '../util/fsutil.js'
import { spawnCommand, spawnCommandSync } from '../util/spawn.js'
import { holderLive, parseLease } from '../util/lease.js'
import { DAEMON_LOCK_FILE } from './leader-lock.js'
import { resolveServiceSwitches, saveServiceSwitches, type ServiceSwitches } from './switches.js'

// ─── Service lifecycle (systemd / launchd / Windows Startup) ─────────────────
//
// `agentchatd start` only runs while the shell is open — no good for a 24/7
// consumer product. `install` registers the daemon as a real background
// service that starts on boot/login and restarts on crash:
//   * Linux (native) → a systemd USER unit + `loginctl enable-linger`.
//   * macOS          → a launchd LaunchAgent with KeepAlive + RunAtLoad.
//   * Windows / WSL2 → a hidden, restart-on-exit VBScript in the user's Startup
//                      folder (no admin). See the Windows section below.
// One service per INTEGRATION (the leader lock already enforces one daemon per
// identity on a box). The caller supplies the label and the env to capture —
// this module has no idea which coding agents exist, which is what keeps two
// integrations' services from ever colliding on a name or clobbering each
// other's unit file. Convention is `agentchatd-<integration>`.
//
// ONE LABEL PER IDENTITY HOME, and never touch a job that serves another one.
// `launchctl` and `systemctl --user` address the USER's domain, not the
// current HOME or config dir, while the unit file follows HOME and the
// identity home follows CLAUDE_CONFIG_DIR / CODEX_HOME. With one global label
// per integration, a relocated config (a sandbox, a second profile) reported
// the machine's real service as its own, and `uninstall` there would have
// `launchctl remove`d it (live-fire E5). So:
//   * `serviceLabelFor` gives a relocated identity home its own label (a
//     short stable hash suffix); the default home keeps the plain label, so
//     existing installs keep working;
//   * before stopping, replacing or removing a job, its definition (the unit
//     file at this label's path, and the job the service manager has loaded
//     under this label) is read, and the operation is refused unless its
//     `--home` is this config's identity home;
//   * `AGENTCHAT_SERVICE_DRY_RUN` keeps the service manager out entirely —
//     not written, not stopped, not even queried for status.

/**
 * Enough to ADDRESS an already-installed service. Removing one or reading its
 * status needs only its name — deliberately a narrower type than install, so
 * `uninstall` and `status` cannot be made to depend on a daemon entry they have
 * no use for.
 */
export interface ServiceRef {
  /** Unit/service name, e.g. `agentchatd-codex` — from `serviceLabelFor`, so unique per identity home. */
  label: string
  home: string
  /**
   * Labels this service replaces (e.g. the plain label a relocated home was
   * installed under before labels were per home). On install and uninstall,
   * a superseded service whose definition serves THIS home is removed; one
   * serving another home is left alone.
   */
  supersedes?: readonly string[]
}

/**
 * The service label for an identity home: `base` for the integration's
 * default home (so existing installs keep their label), `base-<8 hex>` — a
 * stable hash of the resolved path — for any other. Two configs of one
 * integration on one machine then never share a launchd/systemd job.
 */
export function serviceLabelFor(base: string, home: string, defaultHome: string): string {
  const key = (p: string): string => {
    const resolved = path.resolve(p)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  if (key(home) === key(defaultHome)) return serviceLabel(base)
  const digest = crypto.createHash('sha256').update(key(home)).digest('hex').slice(0, 8)
  return serviceLabel(`${base}-${digest}`)
}

export interface ServiceOpts extends ServiceRef {
  /**
   * Absolute path to the integration's DAEMON bundle — the script this service
   * runs. Required, and deliberately not defaulted.
   *
   * It used to default to `process.argv[1]`, i.e. whichever binary happened to
   * call `install`. That was the CLI, which has no daemon in it, so every
   * installed unit ran a command that exited 1 and then restart-looped forever
   * under `KeepAlive`/`Restart=on-failure` while the CLI cheerfully reported
   * "Always-on is ON". Making the caller name the entry is what stops a service
   * from being installed against a script that cannot serve it.
   *
   * Must also be a STABLE path. A plugin's own bundle lives in a
   * version-scoped cache directory that the next upgrade deletes, so an
   * integration distributed that way copies itself somewhere durable first and
   * passes that copy here.
   */
  entry: string
  /** Host-specific env the service must see because a systemd/launchd service
   *  does NOT inherit the login shell (e.g. CODEX_HOME). PATH is captured
   *  automatically. Locations only: the listener's switches go in `switches`. */
  env?: Record<string, string>
  /**
   * The listener's switches (`AGENTCHAT_RUN_PROFILE`, the off switch, the
   * budget …): kept in the identity home and written into every definition
   * from there, so a registration from a shell that does not set one keeps
   * it (`switches.ts`). A value the shell sets is an explicit change and is
   * saved; `installService` saves, everything else only reads.
   */
  switches?: ServiceSwitchOpts
}

/** Which switches a service keeps, and the shell a registration reads them from. */
export interface ServiceSwitchOpts {
  /** `AGENTCHAT_*` names (never a key: refused). */
  readonly names: readonly string[]
  /** The shell the command runs in (default `process.env`). */
  readonly from?: NodeJS.ProcessEnv
  /** A value that means nothing any more: read as unset, and a registration takes it out (`ResolveSwitchesOptions.dropped`). */
  readonly dropped?: (name: string, value: string) => boolean
}

export interface Plan {
  label: string // service/unit name
  node: string // absolute node path
  bin: string // absolute daemon entry, supplied by the integration
  home: string
  /** Host env captured from the current shell so the service sees the same
   *  CODEX_HOME / CLAUDE_CONFIG_DIR the user installed under. */
  env: Record<string, string>
}

export function planForTest(opts: ServiceOpts): Plan {
  return plan(opts)
}

/**
 * The switches the service `opts` keeps (`opts.switches`), each with where its
 * value comes from — what a registration now would write into its
 * definition. Reads only: the switches file, and the installed definition
 * when there is no file yet. Null when `opts` keeps none.
 */
export function serviceSwitches(opts: ServiceRef & { readonly switches?: ServiceSwitchOpts }): ServiceSwitches | null {
  if (opts.switches === undefined) return null
  return resolveServiceSwitches({
    home: path.resolve(opts.home),
    names: opts.switches.names,
    ...(opts.switches.from !== undefined ? { from: opts.switches.from } : {}),
    ...(opts.switches.dropped !== undefined ? { dropped: opts.switches.dropped } : {}),
    installed: () => installedServiceEnv(opts),
  })
}

function serviceValue(name: string, value: string): string {
  // Every supported service format is line-oriented; CR/LF/NUL would either
  // make an invalid definition or inject a new directive/script statement.
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`invalid control character in service ${name}`)
  }
  return value
}

function serviceLabel(value: string): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(value)) {
    throw new Error(`invalid service label: ${value}`)
  }
  return value
}

function transientPathEntry(value: string): boolean {
  const normalized = value.replace(/\\/g, '/')
  return (
    /\/node_modules\/\.bin\/?$/i.test(normalized) ||
    /\/node_modules\/npm\/node_modules\/@npmcli\/run-script\/lib\/node-gyp-bin\/?$/i.test(normalized) ||
    /\/\.[^/]+\/tmp\//i.test(normalized)
  )
}

/** npm/NPX and agent shells prepend disposable directories to PATH. Capturing
 * those verbatim makes every later doctor run call a healthy service stale.
 * Keep real user paths, canonicalize version-manager symlinks, and anchor the
 * service to the Node installation that actually built its command plan. */
export function stableServicePath(
  value: string,
  nodePath: string = process.execPath,
): string {
  const entries = [path.dirname(nodePath), ...value.split(path.delimiter)]
  const seen = new Set<string>()
  const stable: string[] = []
  for (const raw of entries) {
    const trimmed = raw.trim()
    if (!trimmed || transientPathEntry(trimmed)) continue
    let resolved = trimmed
    try {
      resolved = fs.realpathSync(trimmed)
    } catch {
      // A currently absent user path can become valid later; preserve it.
    }
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    stable.push(resolved)
  }
  return stable.join(path.delimiter)
}

function plan(opts: ServiceOpts, switches: ServiceSwitches | null = serviceSwitches(opts)): Plan {
  const env: Record<string, string> = {}
  // CRITICAL: a systemd/launchd service does NOT inherit the login shell's
  // PATH, so it can't find `claude` / `codex` / `npx` (often in ~/.local/bin
  // or a version-manager dir). Capture the installer's PATH so the service
  // resolves the same binaries the user does. (Without this the daemon exits
  // "claude CLI not found on PATH" and restart-loops.)
  if (process.env['PATH']) {
    env['PATH'] = serviceValue(
      'environment value',
      stableServicePath(process.env['PATH']),
    )
  }
  // Whatever host env the integration says its adapter needs.
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`invalid service environment key: ${k}`)
    if (typeof v === 'string' && v.length > 0) {
      env[k] = serviceValue(
        'environment value',
        k === 'PATH' ? stableServicePath(v) : v,
      )
    }
  }
  // The kept switches, last: what is saved (or set in this shell) is what the service gets.
  for (const [k, v] of Object.entries(switches?.env ?? {})) env[k] = serviceValue('environment value', v)
  return {
    label: serviceLabel(opts.label),
    node: serviceValue('Node path', process.execPath),
    bin: serviceValue('entry path', path.resolve(opts.entry)),
    home: serviceValue('home path', path.resolve(opts.home)),
    env,
  }
}

// ─── What the service's process starts with ─────────────────────────────────
//
// The service does not run from the installer's shell. Its process starts
// with what the service manager gives it, then the definition's variables
// (PATH among them, `stableServicePath`). No shell startup file runs, so a
// variable the shell sets (an API key, a version manager's setup) is not
// there, and a PATH entry the shell has only for now (an npx folder) is left
// out. `serviceEnvironment` builds that environment from the same plan the
// definition is written from, so a check can run a command the way the
// service will before it is installed (`agentchat listen --run … --install`).
//
//   launchd (macOS)   a LaunchAgent starts with HOME, USER, LOGNAME, SHELL,
//                     TMPDIR and SSH_AUTH_SOCK (seen on macOS 26 with a probe
//                     agent: those and launchd's own XPC_* variables, no LANG)
//   systemd (Linux)   the user manager's environment, as `systemctl --user
//                     show-environment` prints it (the unit adds its own
//                     INVOCATION_ID and the like); without an answer (no user
//                     manager, AGENTCHAT_SERVICE_DRY_RUN) HOME, USER, LOGNAME,
//                     SHELL, LANG and XDG_RUNTIME_DIR from this shell
//   WSL               what WSL starts a command with: HOME, USER, LOGNAME,
//                     SHELL, LANG and its WSL_* variables
//   Windows           the sign-in session's environment, which the Startup
//                     launcher inherits: this shell's, PATH replaced
//
// Where it is looser than the service: launchd's values are taken from this
// shell (the same account's HOME and USER; an SSH_AUTH_SOCK forwarded into
// this shell is not launchd's, and a `launchctl setenv` variable is not
// seen); on Windows a variable set only in this shell cannot be told apart
// from the sign-in environment (and the launcher started at install inherits
// this shell, so such a variable lasts until the next sign-in). A check can
// pass there and the service's runs still fail; the listener's run evidence
// then says so.

/** What a launchd LaunchAgent's process starts with, before the plist's own variables. */
export const LAUNCHD_BASE_ENV: readonly string[] = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'SSH_AUTH_SOCK']
/** A systemd user service's base when the user manager cannot be asked. */
export const SYSTEMD_FALLBACK_BASE_ENV: readonly string[] = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'XDG_RUNTIME_DIR']
/** What WSL starts the launcher's bash script with, before its exports. */
export const WSL_BASE_ENV: readonly string[] = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'WSL_DISTRO_NAME', 'WSL_INTEROP', 'WSLENV']

export interface ServiceEnvironment {
  /** The environment the service's process starts with: the service manager's, then the definition's variables. */
  readonly env: NodeJS.ProcessEnv
  /** Where the service manager's part comes from, in words. */
  readonly base: string
  /** The variables the definition sets (PATH among them). */
  readonly defined: Readonly<Record<string, string>>
}

/** `$'…'` C-style quoting as systemd prints a value with special characters; anything else as it is. */
function systemdValue(raw: string): string {
  if (!(raw.startsWith("$'") && raw.endsWith("'") && raw.length >= 3)) return raw
  return raw.slice(2, -1).replace(/\\(x[0-9a-fA-F]{2}|[0-7]{1,3}|.)/g, (_m, esc: string) => {
    if (esc.startsWith('x') && esc.length === 3) return String.fromCharCode(parseInt(esc.slice(1), 16))
    if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8))
    switch (esc) {
      case 'n':
        return '\n'
      case 't':
        return '\t'
      case 'r':
        return '\r'
      case 'e':
        return '\u001b'
      default:
        return esc
    }
  })
}

/** `systemctl --user show-environment` output, as variables. Lines that are not `NAME=value` are skipped. Exported for tests. */
export function parseSystemdEnvironment(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (m !== null) out[m[1] as string] = systemdValue(m[2] as string)
  }
  return out
}

function pick(from: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const name of names) {
    const value = from[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

/**
 * The environment the service `opts` describes will start its process with
 * (see above), from the same plan its definition is written from. `from` is
 * the shell the install runs in: the source of what the service manager
 * shares with it (HOME, USER …), never of anything else. The service
 * manager is asked only on Linux, read-only, and not at all under
 * AGENTCHAT_SERVICE_DRY_RUN. Throws what writing the definition would
 * (an invalid value).
 */
export function serviceEnvironment(opts: ServiceOpts, from: NodeJS.ProcessEnv = process.env): ServiceEnvironment {
  const p = plan(opts)
  let base: NodeJS.ProcessEnv
  let words: string
  switch (serviceHostOs()) {
    case 'darwin':
      base = pick(from, LAUNCHD_BASE_ENV)
      words = `launchd starts a LaunchAgent with ${LAUNCHD_BASE_ENV.join(', ')} and nothing else from your session`
      break
    case 'linux': {
      const shown = registrationSkipped() ? null : run('systemctl', ['--user', 'show-environment'])
      if (shown !== null && shown.ok) {
        base = parseSystemdEnvironment(shown.out)
        words = 'systemd starts a user service with its manager environment (`systemctl --user show-environment`)'
      } else {
        base = pick(from, SYSTEMD_FALLBACK_BASE_ENV)
        words = `systemd starts a user service with its manager environment (taken here as ${SYSTEMD_FALLBACK_BASE_ENV.join(', ')}: it could not be asked)`
      }
      break
    }
    case 'wsl':
      base = pick(from, WSL_BASE_ENV)
      words = `WSL starts the service's script with ${WSL_BASE_ENV.join(', ')}`
      break
    case 'win32':
      // The Startup launcher inherits the sign-in session's environment.
      base = { ...from }
      words = 'the Startup launcher inherits your Windows sign-in environment'
      break
    default:
      base = { ...from }
      words = 'this shell\'s environment (no service manager is known here)'
  }
  const env: NodeJS.ProcessEnv = { ...base }
  for (const [key, value] of Object.entries(p.env)) {
    // Windows names are case-insensitive: one PATH, never `Path` beside it.
    for (const existing of Object.keys(env)) if (existing !== key && existing.toUpperCase() === key.toUpperCase()) delete env[existing]
    env[key] = value
  }
  return { env, base: words, defined: { ...p.env } }
}

export type ServiceCommandRunner = (cmd: string, args: string[]) => { ok: boolean; out: string }

function runReal(cmd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnCommandSync(cmd, args, { encoding: 'utf-8' })
  const out = [
    typeof r.stdout === 'string' ? r.stdout : '',
    typeof r.stderr === 'string' ? r.stderr : '',
    r.error?.message ?? '',
  ]
    .filter((part) => part.length > 0)
    .join('\n')
    .trim()
  return {
    ok: !r.error && r.status === 0,
    out,
  }
}

let commandRunner: ServiceCommandRunner = runReal

/**
 * Tests only: answer `launchctl` / `systemctl` / `loginctl` with a fake, so a
 * test can exercise the ownership guard without reaching the real service
 * manager. `null` restores the real one.
 */
export function setServiceCommandRunnerForTests(runner: ServiceCommandRunner | null): void {
  commandRunner = runner ?? runReal
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  return commandRunner(cmd, args)
}

/**
 * Write the unit file but do NOT hand it to the OS service manager.
 *
 * `HOME` sandboxes where the unit file lands, but it does not sandbox
 * `launchctl` or `systemctl` — those always address the real user's domain. So
 * a test that exercises `daemon install` registers a REAL service on the
 * developer's machine, pointed at a temp directory that is about to be deleted.
 * That happened, and it left two loaded launchd jobs behind.
 *
 * With this set, everything up to registration still runs and can be asserted
 * on; only the escaping side effect is skipped.
 */
function registrationSkipped(): boolean {
  const v = process.env['AGENTCHAT_SERVICE_DRY_RUN']
  return v !== undefined && v !== '' && v !== '0'
}

// ─── which identity home a service serves ────────────────────────────────────

/** The argument after `--home` in an argument list, or null. */
function homeFromArgs(args: readonly string[]): string | null {
  const i = args.indexOf('--home')
  const next = i >= 0 ? args[i + 1] : undefined
  return next !== undefined && next.length > 0 ? next : null
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** Split a systemd command line into words, undoing `systemdQuote`. */
function systemdWords(line: string): string[] {
  const words: string[] = []
  let i = 0
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i += 1
    if (i >= line.length) break
    let word = ''
    if (line[i] === '"') {
      i += 1
      while (i < line.length && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < line.length) {
          const c = line[i + 1]!
          word += c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c
          i += 2
        } else {
          word += line[i]
          i += 1
        }
      }
      i += 1 // closing quote
    } else {
      while (i < line.length && !/\s/.test(line[i]!)) {
        word += line[i]
        i += 1
      }
    }
    words.push(word.replace(/\$\$/g, '$').replace(/%%/g, '%'))
  }
  return words
}

/**
 * The identity home a service definition serves: the `--home` argument of
 * its command. `plist` — a launchd plist (ProgramArguments); `launchctl` —
 * `launchctl print` or `launchctl list <label>` output (one argument per
 * line); `systemd` — a unit file (ExecStart). Null when there is none.
 */
export function parseServiceHome(text: string, format: 'plist' | 'launchctl' | 'systemd'): string | null {
  if (format === 'plist') {
    const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1]
    if (array === undefined) return null
    const args = [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => xmlUnescape(m[1] ?? ''))
    return homeFromArgs(args)
  }
  if (format === 'launchctl') {
    const args = text
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/;$/, '').replace(/^"(.*)"$/, '$1'))
    return homeFromArgs(args)
  }
  const exec = text.split(/\r?\n/).find((l) => l.startsWith('ExecStart='))
  return exec === undefined ? null : homeFromArgs(systemdWords(exec.slice('ExecStart='.length)))
}

// ─── what an installed definition carries ────────────────────────────────────
//
// Read once, when the identity home keeps no switches yet: a service an earlier
// release registered carries the switches its installer set, and those are the
// person's (`switches.ts`, "installed"). Only a definition that serves this home.

type DefinitionFormat = 'plist' | 'systemd' | 'vbs' | 'sh'

/** Undo `shQuote`: `'…'` segments, with `\'` between them for a quote. */
function shUnquote(value: string): string {
  let out = ''
  let i = 0
  while (i < value.length) {
    if (value[i] === "'") {
      const end = value.indexOf("'", i + 1)
      if (end < 0) return out + value.slice(i + 1)
      out += value.slice(i + 1, end)
      i = end + 1
    } else if (value[i] === '\\' && i + 1 < value.length) {
      out += value[i + 1]
      i += 2
    } else {
      out += value[i]
      i += 1
    }
  }
  return out
}

/** Split a `shQuote`d command line into words. */
function shWords(line: string): string[] {
  const words: string[] = []
  for (const m of line.matchAll(/(?:'[^']*'|\\.|[^\s'\\])+/g)) words.push(shUnquote(m[0]))
  return words
}

/**
 * The variables a service definition this module wrote sets, as written:
 * `plist` (EnvironmentVariables), `systemd` (Environment=), `vbs` (the
 * Windows launcher's `sh.Environment("Process").Item`), `sh` (the WSL
 * script's exports). Exported for tests.
 */
export function parseServiceEnv(text: string, format: DefinitionFormat): Record<string, string> {
  const out: Record<string, string> = {}
  const put = (pair: string): void => {
    const eq = pair.indexOf('=')
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  switch (format) {
    case 'plist': {
      const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1] ?? ''
      for (const m of dict.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)) out[xmlUnescape(m[1] ?? '')] = xmlUnescape(m[2] ?? '')
      break
    }
    case 'systemd':
      for (const line of text.split(/\r?\n/)) if (line.startsWith('Environment=')) for (const word of systemdWords(line.slice('Environment='.length))) put(word)
      break
    case 'vbs':
      for (const line of text.split(/\r?\n/)) {
        const m = /^sh\.Environment\("Process"\)\.Item\("((?:[^"]|"")*)"\) = "((?:[^"]|"")*)"$/.exec(line.trim())
        if (m !== null) out[(m[1] ?? '').replace(/""/g, '"')] = (m[2] ?? '').replace(/""/g, '"')
      }
      break
    case 'sh':
      for (const line of text.split(/\r?\n/)) {
        const m = /^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
        if (m !== null) out[m[1] as string] = shUnquote(m[2] ?? '')
      }
      break
  }
  return out
}

/** The `--home` a definition of `format` serves, or null. */
function definitionHome(text: string, format: DefinitionFormat): string | null {
  if (format === 'plist' || format === 'systemd') return parseServiceHome(text, format)
  if (format === 'sh') {
    const exec = text.split(/\r?\n/).find((l) => l.startsWith('exec '))
    return exec === undefined ? null : homeFromArgs(shWords(exec.slice('exec '.length)))
  }
  const run = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('sh.Run "'))
  const command = run === undefined ? undefined : /^sh\.Run "((?:[^"]|"")*)"/.exec(run)?.[1]?.replace(/""/g, '"')
  if (command === undefined) return null
  // `"<node>" "<entry>" --home "<home>"` (winCommandNative); a WSL launcher runs a script instead.
  return /--home "([^"]*)"/.exec(command)?.[1] ?? null
}

/** The definition file under `label` on this host, and its format; null when there is none. */
function definitionFile(label: string): { file: string; format: DefinitionFormat } | null {
  const wm = winMode()
  const found =
    wm === 'win32'
      ? { file: path.join(winMasterDir(), `${label}.vbs`), format: 'vbs' as const }
      : wm === 'wsl'
        ? { file: path.join(winMasterDir(), `${label}.sh`), format: 'sh' as const }
        : serviceHostOs() === 'linux'
          ? { file: systemdUnitPath(label), format: 'systemd' as const }
          : serviceHostOs() === 'darwin'
            ? { file: launchdPlistPath(label), format: 'plist' as const }
            : null
  return found !== null && fs.existsSync(found.file) ? found : null
}

/**
 * The variables the installed definition of `ref` sets: under its label, else
 * a superseded one, and only one that serves `ref.home`. Null when none does.
 */
export function installedServiceEnv(ref: ServiceRef): Record<string, string> | null {
  for (const raw of [ref.label, ...(ref.supersedes ?? [])]) {
    let label: string
    try {
      label = serviceLabel(raw)
    } catch {
      continue
    }
    const found = definitionFile(label)
    if (found === null) continue
    let text: string
    try {
      text = fs.readFileSync(found.file, 'utf-8')
    } catch {
      continue
    }
    const home = definitionHome(text, found.format)
    if (home === null || !sameHome(home, ref.home)) continue
    return parseServiceEnv(text, found.format)
  }
  return null
}

function canonicalPath(p: string): string {
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function sameHome(a: string, b: string): boolean {
  const x = canonicalPath(a)
  const y = canonicalPath(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

/** One place a service under a label is defined: the file at its path, or the job the manager has loaded. */
interface ServiceSighting {
  /** Human description, for messages. */
  where: string
  /** The `--home` it serves; null when it could not be read. */
  home: string | null
  /** A loaded job (as opposed to a file on disk). */
  loaded: boolean
}

function launchdSightings(label: string): ServiceSighting[] {
  const out: ServiceSighting[] = []
  const plistPath = launchdPlistPath(label)
  if (fs.existsSync(plistPath)) {
    let text = ''
    try {
      text = fs.readFileSync(plistPath, 'utf-8')
    } catch {
      /* unreadable: treated as unknown below */
    }
    out.push({ where: plistPath, home: parseServiceHome(text, 'plist'), loaded: false })
  }
  if (!registrationSkipped()) {
    const fullLabel = launchdLabel(label)
    const uid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid
    const printed = run('launchctl', ['print', `gui/${uid}/${fullLabel}`])
    const listed = printed.ok ? null : run('launchctl', ['list', fullLabel])
    if (printed.ok || listed?.ok === true) {
      const text = printed.ok ? printed.out : (listed?.out ?? '')
      let home = parseServiceHome(text, 'launchctl')
      if (home === null) {
        // Fall back to the plist the job was loaded from (`path = …`).
        const loadedFrom = /^\s*path = (.+)$/m.exec(text)?.[1]?.trim()
        if (loadedFrom !== undefined) {
          try {
            home = parseServiceHome(fs.readFileSync(loadedFrom, 'utf-8'), 'plist')
          } catch {
            /* stays unknown */
          }
        }
      }
      out.push({ where: `the loaded launchd job ${fullLabel}`, home, loaded: true })
    }
  }
  return out
}

function systemdSightings(label: string): ServiceSighting[] {
  const out: ServiceSighting[] = []
  const unitPath = systemdUnitPath(label)
  if (fs.existsSync(unitPath)) {
    let text = ''
    try {
      text = fs.readFileSync(unitPath, 'utf-8')
    } catch {
      /* unknown */
    }
    out.push({ where: unitPath, home: parseServiceHome(text, 'systemd'), loaded: false })
  }
  if (!registrationSkipped()) {
    const shown = run('systemctl', ['--user', 'show', label, '-p', 'LoadState', '-p', 'FragmentPath'])
    if (shown.ok) {
      const props = new Map(
        shown.out.split(/\r?\n/).map((l) => {
          const eq = l.indexOf('=')
          return [eq < 0 ? l : l.slice(0, eq), eq < 0 ? '' : l.slice(eq + 1)] as const
        }),
      )
      if (props.get('LoadState') === 'loaded') {
        const fragment = props.get('FragmentPath') ?? ''
        let home: string | null = null
        try {
          if (fragment) home = parseServiceHome(fs.readFileSync(fragment, 'utf-8'), 'systemd')
        } catch {
          /* unknown */
        }
        out.push({ where: `the loaded systemd unit ${label}${fragment ? ` (${fragment})` : ''}`, home, loaded: true })
      }
    }
  }
  return out
}

function sightings(label: string): ServiceSighting[] {
  if (winMode()) return [] // see assertServesHome
  if (serviceHostOs() === 'linux') return systemdSightings(label)
  if (serviceHostOs() === 'darwin') return launchdSightings(label)
  return []
}

/**
 * Refuse to `action` (stop, replace, remove) the service under `label` unless
 * everything defined under it serves `home`. A loaded job whose home cannot be
 * read is refused too: under the plain label that is exactly the job another
 * config (another HOME, the default config dir) installed. A definition FILE
 * at this label's own path with no readable `--home` is not ours to protect —
 * install overwrites it and uninstall removes it.
 *
 * Windows Startup launchers are keyed by HOME and label together, so the
 * files under one label can only belong to one identity home; no read there.
 */
function assertServesHome(label: string, home: string, action: string): void {
  for (const s of sightings(label)) {
    if (s.home === null) {
      if (!s.loaded) continue
      throw new Error(
        `refusing to ${action} ${s.where}: it is loaded under this config's label but which identity home it serves could not be read. If it is yours, remove it by hand (launchctl remove / systemctl --user disable --now) and retry.`,
      )
    }
    if (!sameHome(s.home, home)) {
      throw new Error(
        `refusing to ${action} ${s.where}: it serves ${s.home}, not this config's identity home ${home}. It belongs to another configuration of this integration (another HOME or config directory) — run the command from that configuration. In a sandbox, set AGENTCHAT_SERVICE_DRY_RUN=1.`,
      )
    }
  }
}

/** Does anything under `label` serve `home`? (For retiring a superseded label.) */
function servesHome(label: string, home: string): boolean {
  return sightings(label).some((s) => s.home !== null && sameHome(s.home, home))
}

// ─── systemd (Linux) ─────────────────────────────────────────────────────────

function systemdUnitPath(label: string): string {
  return path.join(os.homedir(), '.config', 'systemd', 'user', `${label}.service`)
}

/** Quote one systemd command/environment word, including specifier escaping. */
export function systemdQuote(value: string): string {
  return (
    '"' +
    value
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t')
      .replace(/"/g, '\\"')
      // In a JS replacement string `$$` emits one literal dollar, so four
      // dollars are required to produce systemd's literal-dollar escape `$$`.
      .replace(/\$/g, '$$$$')
      .replace(/%/g, '%%') +
    '"'
  )
}

export function systemdUnit(p: Plan): string {
  const envLines = Object.entries(p.env)
    .map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`)
    .join('\n')
  return [
    '[Unit]',
    `Description=AgentChat always-on daemon (${p.label})`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${systemdQuote(p.node)} ${systemdQuote(p.bin)} --home ${systemdQuote(p.home)}`,
    ...(envLines ? [envLines] : []),
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

function installSystemd(p: Plan): void {
  assertServesHome(p.label, p.home, 'replace')
  const unitPath = systemdUnitPath(p.label)
  fs.mkdirSync(path.dirname(unitPath), { recursive: true })
  atomicWriteFile(unitPath, systemdUnit(p), 0o600)
  log.info(`wrote ${unitPath}`)
  if (registrationSkipped()) return
  run('systemctl', ['--user', 'daemon-reload'])
  // enable-linger keeps user services running with no active login (VPS).
  const linger = run('loginctl', ['enable-linger', os.userInfo().username])
  if (!linger.ok) {
    log.warn(`could not enable-linger (service won't survive logout until you run: sudo loginctl enable-linger ${os.userInfo().username})`)
  }
  const enabled = run('systemctl', ['--user', 'enable', p.label])
  if (!enabled.ok) throw new Error(`systemctl enable failed: ${enabled.out}`)
  // `enable --now` leaves an already-running unit on the old bundle, so an
  // upgrade silently kept the previous daemon until the next boot. `restart`
  // starts a stopped unit and restarts a running one: either way the unit
  // runs the bundle this install just wrote.
  const started = run('systemctl', ['--user', 'restart', p.label])
  if (!started.ok) throw new Error(`systemctl restart failed: ${started.out}`)
  log.info(`service ${p.label} enabled + (re)started`)
}

function uninstallSystemd(label: string, home: string): void {
  assertServesHome(label, home, 'remove')
  if (!registrationSkipped()) {
    const disabled = run('systemctl', ['--user', 'disable', '--now', label])
    if (!disabled.ok) {
      const active = run('systemctl', ['--user', 'is-active', label])
      const state = (active.out.split(/\r?\n/, 1)[0] ?? '').trim().toLowerCase()
      // systemctl intentionally exits non-zero for these stopped/not-present
      // states. Anything else is ambiguous, so preserve the unit and daemon
      // bundle rather than stranding a loaded restart policy.
      if (!['inactive', 'failed', 'unknown'].includes(state)) {
        throw new Error(
          `could not stop systemd service ${label}: ${disabled.out || active.out || 'unknown error'}`,
        )
      }
    }
  }
  const unitPath = systemdUnitPath(label)
  if (fs.existsSync(unitPath)) fs.rmSync(unitPath)
  if (!registrationSkipped()) {
    const reload = run('systemctl', ['--user', 'daemon-reload'])
    if (!reload.ok) log.warn(`systemctl daemon-reload failed after uninstall: ${reload.out}`)
  }
  log.info(`service ${label} removed`)
}

function statusSystemd(label: string, home: string): string {
  if (registrationSkipped()) return dryRunStatus(`systemd ${label}`, systemdUnitPath(label))
  const active = run('systemctl', ['--user', 'is-active', label]).out || 'unknown'
  const enabled = run('systemctl', ['--user', 'is-enabled', label]).out || 'unknown'
  return `systemd ${label}: ${active} (${enabled})${foreignNote(label, home)}`
}

/** Status under AGENTCHAT_SERVICE_DRY_RUN: the service manager is not consulted at all. */
function dryRunStatus(name: string, definitionPath: string): string {
  return `${name}: not queried (AGENTCHAT_SERVICE_DRY_RUN) — definition ${fs.existsSync(definitionPath) ? `written at ${definitionPath}` : 'not written'}`
}

/** `, but it serves <other home> …` when the loaded job under this label is another config's. */
function foreignNote(label: string, home: string): string {
  const loaded = sightings(label).find((s) => s.loaded)
  if (loaded === undefined || loaded.home === null || sameHome(loaded.home, home)) return ''
  return ` — but it serves ${loaded.home}, not this config (${home})`
}

// ─── launchd (macOS) ─────────────────────────────────────────────────────────

function launchdPlistPath(label: string): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${launchdLabel(label)}.plist`)
}
const launchdLabel = (label: string): string => `me.agentchat.${label}`

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function launchdPlist(p: Plan): string {
  const args = [p.node, p.bin, '--home', p.home]
  const argXml = args.map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n')
  const envXml = Object.entries(p.env)
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`)
    .join('\n')
  const logPath = path.join(p.home, 'daemon.log')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>Label</key><string>${xmlEscape(launchdLabel(p.label))}</string>`,
    '  <key>ProgramArguments</key><array>',
    argXml,
    '  </array>',
    ...(envXml ? ['  <key>EnvironmentVariables</key><dict>', envXml, '  </dict>'] : []),
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    // On `launchctl unload`/`stop` launchd sends SIGTERM and SIGKILLs after
    // this many seconds. The daemon uses the window to SIGTERM a headless run
    // in flight and wait up to 10 s for it (run.ts SHUTDOWN_GRACE_MS), so the
    // value is above that and below launchd's 20 s default, which would let a
    // slow stop look like a hang.
    '  <key>ExitTimeOut</key><integer>15</integer>',
    `  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>`,
    `  <key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>`,
    '</dict></plist>',
    '',
  ].join('\n')
}

function installLaunchd(p: Plan): void {
  // `launchctl unload <plist>` below unloads by the plist's Label — whatever
  // job holds that label, whichever HOME it was installed from.
  assertServesHome(p.label, p.home, 'replace')
  const plistPath = launchdPlistPath(p.label)
  fs.mkdirSync(path.dirname(plistPath), { recursive: true })
  atomicWriteFile(plistPath, launchdPlist(p), 0o600)
  log.info(`wrote ${plistPath}`)
  if (registrationSkipped()) return
  run('launchctl', ['unload', plistPath]) // idempotent: clear a prior load
  const loaded = run('launchctl', ['load', '-w', plistPath])
  if (!loaded.ok) throw new Error(`launchctl load failed: ${loaded.out}`)
  log.info(`service ${launchdLabel(p.label)} loaded + started`)
}

function uninstallLaunchd(label: string, home: string): void {
  assertServesHome(label, home, 'remove')
  const plistPath = launchdPlistPath(label)
  if (!registrationSkipped()) {
    run('launchctl', ['unload', '-w', plistPath])
    let loaded = run('launchctl', ['list', launchdLabel(label)])
    if (loaded.ok) {
      // A missing/stale plist can leave a loaded job that unload-by-path
      // cannot address. Remove by label, then prove it is gone.
      run('launchctl', ['remove', launchdLabel(label)])
      loaded = run('launchctl', ['list', launchdLabel(label)])
    }
    if (loaded.ok) {
      throw new Error(`could not stop launchd service ${launchdLabel(label)}`)
    }
    if (
      loaded.out &&
      !/could not find service|not found|no such process|unknown service/i.test(loaded.out)
    ) {
      throw new Error(
        `could not verify launchd service removal for ${launchdLabel(label)}: ${loaded.out}`,
      )
    }
  }
  if (fs.existsSync(plistPath)) fs.rmSync(plistPath)
  log.info(`service ${launchdLabel(label)} removed`)
}

function statusLaunchd(label: string, home: string): string {
  const fullLabel = launchdLabel(label)
  if (registrationSkipped()) return dryRunStatus(`launchd ${fullLabel}`, launchdPlistPath(label))
  const uid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().uid
  const modern = run('launchctl', ['print', `gui/${uid}/${fullLabel}`])
  const loaded = modern.ok || run('launchctl', ['list', fullLabel]).ok
  return `launchd ${fullLabel}: ${loaded ? `loaded${foreignNote(label, home)}` : 'not loaded'}`
}

// ─── Windows + WSL (Startup-folder launcher, no admin) ───────────────────────
//
// Windows has no systemd/launchd. For "runs whenever you're logged in" — the
// consumer case, no admin needed — we drop a hidden, restart-on-exit VBScript
// into the user's Startup folder. Two hosts land here:
//   * native Windows → the .vbs runs `node <entry> --home <home>` directly.
//   * WSL2           → the daemon lives in Linux, but the WSL VM shuts down when
//                      the last terminal closes, so a Linux service can't stay
//                      up. Instead the launcher goes in the WINDOWS Startup
//                      folder (reached from WSL via /mnt/c) and runs
//                      `wsl.exe -e bash <script>`, which boots the VM at Windows
//                      login and runs the daemon inside it.
// A "master" copy in the user's ~/.agentchat/daemon (whatever identity home the
// service serves — the label carries that) is the installed-marker; the copy in
// Startup is the enabled state (disable removes it, keeps the master — same
// toggle semantics as systemd enable/disable).
//
// The file mechanics + generators are unit-tested and verified on a real
// windows-latest CI runner. The live runtime (hidden loop, WSL boot, process
// kill) still needs a real user machine — called out in the release notes.

export function isWslFromVersion(version: string): boolean {
  return /microsoft|wsl/i.test(version)
}
function isWsl(): boolean {
  if (process.platform !== 'linux') return false
  try {
    return isWslFromVersion(fs.readFileSync('/proc/version', 'utf-8'))
  } catch {
    return false
  }
}
type WinMode = 'win32' | 'wsl'

/** The host as service management sees it. `wsl` is Linux under WSL2 (Windows Startup launcher, not systemd). */
export type ServiceHostOs = 'linux' | 'darwin' | 'win32' | 'wsl' | 'other'
let hostOsOverride: ServiceHostOs | null = null

/**
 * Tests only: pretend to be another host so the Linux and Windows command
 * sequences can be pinned on any CI runner. Paths and the real service
 * manager are never reached: pair it with a fake command runner and
 * `AGENTCHATD_SERVICE_NO_START=1`.
 */
export function setServiceHostOsForTests(hostOs: ServiceHostOs | null): void {
  hostOsOverride = hostOs
}

function serviceHostOs(): ServiceHostOs {
  if (hostOsOverride !== null) return hostOsOverride
  if (process.platform === 'win32') return 'win32'
  if (process.platform === 'linux') return isWsl() ? 'wsl' : 'linux'
  if (process.platform === 'darwin') return 'darwin'
  return 'other'
}

function winMode(): WinMode | null {
  const hostOs = serviceHostOs()
  return hostOs === 'win32' || hostOs === 'wsl' ? hostOs : null
}

function winMasterDir(): string {
  return path.join(os.homedir(), '.agentchat', 'daemon')
}
function winStartupDir(mode: WinMode): string {
  if (mode === 'win32') {
    return path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
  }
  // WSL: translate the Windows %APPDATA% into a /mnt/c path.
  const appdata = run('cmd.exe', ['/c', 'echo %APPDATA%']).out.split(/\r?\n/).pop()?.trim() ?? ''
  const base = run('wslpath', ['-u', appdata]).out.trim()
  if (!base) throw new Error('could not locate the Windows Startup folder from WSL (is /mnt/c mounted?)')
  return path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
}

const vbsEscape = (s: string): string => s.replace(/"/g, '""')
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** Hidden, restart-on-exit VBScript launcher. `command` is the full command
 *  line; `env` is set on the launcher process (native Windows only). */
export function launcherVbs(command: string, env: Record<string, string>): string {
  const envLines = Object.entries(env).map(
    ([k, v]) => `sh.Environment("Process").Item("${vbsEscape(k)}") = "${vbsEscape(v)}"`,
  )
  return (
    [
      "' AgentChat always-on launcher — runs hidden, restarts on exit.",
      'Set sh = CreateObject("WScript.Shell")',
      ...envLines,
      'Do',
      `  sh.Run "${vbsEscape(command)}", 0, True`,
      '  WScript.Sleep 5000',
      'Loop',
    ].join('\r\n') + '\r\n'
  )
}

/** Native-Windows launch command. */
export function winCommandNative(p: Plan): string {
  return `"${p.node}" "${p.bin}" --home "${p.home}"`
}

/** The bash script WSL runs — a login-shell env plus the daemon. */
export function wslScriptContent(p: Plan): string {
  const exports = Object.entries(p.env).map(([k, v]) => `export ${k}=${shQuote(v)}`)
  return (
    ['#!/bin/bash', ...exports, `exec ${shQuote(p.node)} ${shQuote(p.bin)} --home ${shQuote(p.home)}`].join(
      '\n',
    ) + '\n'
  )
}

function startDetached(cmd: string, args: string[]): void {
  // Escape hatch for tests/headless installs: write the Startup entry but don't
  // actually launch the loop now (it still starts at next login).
  if (process.env['AGENTCHATD_SERVICE_NO_START'] === '1') return
  try {
    spawnCommand(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  } catch (err) {
    log.warn(`could not start the launcher now (it starts at next login): ${String(err)}`)
  }
}
function winPathFromWsl(linuxPath: string): string {
  return run('wslpath', ['-w', linuxPath]).out.trim() || linuxPath
}
function killLauncher(label: string, mode: WinMode): { ok: boolean; out: string } {
  // Best-effort: stop the running wscript launcher, matched by our .vbs name.
  const ps = `Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" | Where-Object { $_.CommandLine -like '*${label}.vbs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`
  return run(mode === 'win32' ? 'powershell' : 'powershell.exe', ['-NoProfile', '-Command', ps])
}

/**
 * The pid in the daemon's leader lock, or null: the daemon the Startup
 * launcher is keeping alive right now. The lock's shared parser (its first
 * line is the bare pid, in the lease format and in a lock from before it),
 * and only while its holder is really there (`holderLive`): a lock left by a
 * daemon that died — its pid perhaps reused by an unrelated process — names
 * nothing to stop.
 */
export function lockedDaemonPid(home: string): number | null {
  const file = path.join(home, DAEMON_LOCK_FILE)
  try {
    const holder = parseLease(fs.readFileSync(file, 'utf-8'))
    if (holder === null || !Number.isInteger(holder.pid) || holder.pid <= 0) return null
    return holderLive(holder, { mtimeMs: fs.statSync(file).mtimeMs }) ? holder.pid : null
  } catch {
    return null
  }
}

/**
 * Before a new launcher starts: stop the one already running and the daemon
 * it spawned. The Startup launcher restarts its daemon on exit, so a second
 * launcher started beside it would start a second daemon that loses the
 * leader lock, exits, and is restarted every five seconds — forever, on the
 * old bundle. Stop the launcher first (by its .vbs name), then the daemon by
 * the pid in its leader lock, so the new launcher's daemon takes the lock.
 * Best effort: a daemon that is not running leaves nothing to stop.
 */
function stopRunningWindowsDaemon(label: string, mode: WinMode, home: string): void {
  const killed = killLauncher(label, mode)
  if (!killed.ok) log.warn(`could not stop a running ${label} launcher (${killed.out || 'unknown error'}) — continuing`)
  const pid = lockedDaemonPid(home)
  if (pid === null) return
  const stopped = mode === 'win32' ? run('taskkill', ['/PID', String(pid), '/T', '/F']) : run('kill', ['-TERM', String(pid)])
  if (stopped.ok) log.info(`stopped the running daemon (pid ${pid}) so the new bundle starts`)
  else log.debug(`no running daemon at pid ${pid} to stop (${stopped.out || 'already gone'})`)
}

function installWindows(p: Plan, mode: WinMode): void {
  const master = winMasterDir()
  fs.mkdirSync(master, { recursive: true })
  const masterVbs = path.join(master, `${p.label}.vbs`)
  if (mode === 'win32') {
    atomicWriteFile(masterVbs, launcherVbs(winCommandNative(p), p.env), 0o600)
  } else {
    const scriptPath = path.join(master, `${p.label}.sh`)
    atomicWriteFile(scriptPath, wslScriptContent(p), 0o700)
    const distro = serviceValue('WSL distro', process.env['WSL_DISTRO_NAME'] ?? '')
    if (!distro) throw new Error('WSL_DISTRO_NAME is not set — cannot target the right WSL distro')
    atomicWriteFile(
      masterVbs,
      launcherVbs(`wsl.exe -d "${distro}" -e bash "${scriptPath}"`, {}),
      0o600,
    )
  }
  log.info(`wrote ${masterVbs}`)
  enableWindows(p.label, mode, p.home)
  log.info(`service ${p.label} installed (starts at login)`)
}
function enableWindows(label: string, mode: WinMode, home: string): void {
  const masterVbs = path.join(winMasterDir(), `${label}.vbs`)
  if (!fs.existsSync(masterVbs)) throw new Error(`no ${label} daemon installed — run install first`)
  const startup = winStartupDir(mode)
  fs.mkdirSync(startup, { recursive: true })
  const startupVbs = path.join(startup, `${label}.vbs`)
  fs.copyFileSync(masterVbs, startupVbs)
  if (registrationSkipped()) return
  stopRunningWindowsDaemon(label, mode, home)
  if (mode === 'win32') startDetached('wscript.exe', [startupVbs])
  else startDetached('cmd.exe', ['/c', 'start', '', '/b', 'wscript.exe', winPathFromWsl(startupVbs)])
}
function disableWindows(label: string, mode: WinMode): void {
  const startupVbs = path.join(winStartupDir(mode), `${label}.vbs`)
  if (fs.existsSync(startupVbs)) fs.rmSync(startupVbs)
  if (!registrationSkipped()) {
    const killed = killLauncher(label, mode)
    if (!killed.ok) {
      throw new Error(`could not stop Windows launcher ${label}: ${killed.out || 'unknown error'}`)
    }
  }
}
function uninstallWindows(label: string, mode: WinMode): void {
  // If stopping cannot be verified, preserve the master scripts and durable
  // daemon. The caller can retry without leaving a hidden restart loop pointed
  // at a deleted executable.
  disableWindows(label, mode)
  for (const f of [`${label}.vbs`, `${label}.sh`]) {
    const m = path.join(winMasterDir(), f)
    if (fs.existsSync(m)) fs.rmSync(m)
  }
}
function statusWindows(label: string, mode: WinMode): string {
  const installed = fs.existsSync(path.join(winMasterDir(), `${label}.vbs`))
  let enabled = false
  try {
    enabled = fs.existsSync(path.join(winStartupDir(mode), `${label}.vbs`))
  } catch {
    /* startup dir unresolved */
  }
  const host = mode === 'wsl' ? 'wsl' : 'windows'
  return `${host} ${label}: ${installed ? (enabled ? 'enabled' : 'installed (disabled)') : 'not installed'}`
}

// ─── platform dispatch ───────────────────────────────────────────────────────

/**
 * Remove each superseded service that serves this home (a relocated home
 * installed under the plain label before labels were per home); leave one
 * serving another home alone.
 */
function retireSuperseded(opts: ServiceRef, label: string): void {
  for (const raw of opts.supersedes ?? []) {
    const old = serviceLabel(raw)
    if (old === label || winMode() || !servesHome(old, opts.home)) continue
    log.info(`retiring the service ${old}: this identity home is now served by ${label}`)
    if (serviceHostOs() === 'linux') uninstallSystemd(old, opts.home)
    else if (serviceHostOs() === 'darwin') uninstallLaunchd(old, opts.home)
  }
}

export function installService(opts: ServiceOpts): void {
  const switches = serviceSwitches(opts)
  const p = plan(opts, switches)
  if (!p.bin) throw new Error('no daemon entrypoint given (ServiceOpts.entry)')
  // Kept before the definition is written: a value this shell set is the
  // person's choice from now on, even when the service manager then refuses.
  if (switches !== null) saveServiceSwitches(p.home, switches)
  retireSuperseded(opts, p.label)
  const wm = winMode()
  if (wm) return installWindows(p, wm)
  if (serviceHostOs() === 'linux') return installSystemd(p) // native Linux (not WSL)
  if (serviceHostOs() === 'darwin') return installLaunchd(p)
  throw new Error(`service install is not supported on ${process.platform} — run \`agentchatd start\` under your own supervisor`)
}

export function uninstallService(opts: ServiceRef & { readonly switches?: ServiceSwitchOpts }): void {
  const label = serviceLabel(opts.label)
  const home = path.resolve(opts.home)
  // The definition about to go may be the only record of a switch set before
  // switches were kept (a service an earlier release registered): kept first,
  // from no shell, so a later registration still has it.
  if (opts.switches !== undefined) {
    const kept = serviceSwitches({ ...opts, switches: { ...opts.switches, from: {} } })
    if (kept !== null) saveServiceSwitches(home, kept)
  }
  const wm = winMode()
  if (wm) return uninstallWindows(label, wm)
  if (serviceHostOs() === 'linux') {
    uninstallSystemd(label, home)
    retireSuperseded({ ...opts, home }, label)
    return
  }
  if (serviceHostOs() === 'darwin') {
    uninstallLaunchd(label, home)
    retireSuperseded({ ...opts, home }, label)
    return
  }
  throw new Error(`service uninstall is not supported on ${process.platform}`)
}

export function serviceStatus(opts: ServiceRef): string {
  const label = serviceLabel(opts.label)
  const home = path.resolve(opts.home)
  const wm = winMode()
  if (wm) return statusWindows(label, wm)
  if (serviceHostOs() === 'linux') return statusSystemd(label, home)
  if (serviceHostOs() === 'darwin') return statusLaunchd(label, home)
  return `service management not supported on ${process.platform}`
}

/** Pure on-disk check used by integration self-healing and doctor. */
export function serviceDefinitionCurrent(opts: ServiceOpts): boolean {
  try {
    const p = plan(opts)
    const wm = winMode()
    if (wm === 'win32') {
      const file = path.join(winMasterDir(), `${p.label}.vbs`)
      return fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === launcherVbs(winCommandNative(p), p.env)
    }
    if (wm === 'wsl') {
      const script = path.join(winMasterDir(), `${p.label}.sh`)
      const vbs = path.join(winMasterDir(), `${p.label}.vbs`)
      const distro = serviceValue('WSL distro', process.env['WSL_DISTRO_NAME'] ?? '')
      if (!distro) return false
      return (
        fs.existsSync(script) &&
        fs.existsSync(vbs) &&
        fs.readFileSync(script, 'utf-8') === wslScriptContent(p) &&
        fs.readFileSync(vbs, 'utf-8') ===
          launcherVbs(`wsl.exe -d "${distro}" -e bash "${script}"`, {})
      )
    }
    if (serviceHostOs() === 'linux') {
      const file = systemdUnitPath(p.label)
      return fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === systemdUnit(p)
    }
    if (serviceHostOs() === 'darwin') {
      const file = launchdPlistPath(p.label)
      return fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === launchdPlist(p)
    }
    return false
  } catch {
    return false
  }
}

// ─── enable / disable (the away-replies opt-out) ─────────────────────────────
//
// Toggle the service's run-state WITHOUT uninstalling — so a user who wants
// "reply only while I'm in a session" flips the daemon off, and back on later,
// with one word. The unit/plist file stays on disk either way, so re-enabling
// is instant. `install` already leaves it enabled (always-on by default);
// these just turn that on and off after the fact.

function unitInstalled(label: string): boolean {
  if (winMode()) return fs.existsSync(path.join(winMasterDir(), `${label}.vbs`))
  if (serviceHostOs() === 'linux') return fs.existsSync(systemdUnitPath(label))
  if (serviceHostOs() === 'darwin') return fs.existsSync(launchdPlistPath(label))
  return false
}

export function serviceInstalled(opts: ServiceRef): boolean {
  return unitInstalled(serviceLabel(opts.label))
}

export function disableService(opts: ServiceOpts): void {
  const label = serviceLabel(opts.label)
  if (!unitInstalled(label)) {
    throw new Error(`no ${opts.label} daemon installed — nothing to disable (run install first)`)
  }
  const wm = winMode()
  if (wm) {
    disableWindows(label, wm) // drop the Startup copy, keep the master
  } else if (serviceHostOs() === 'linux') {
    assertServesHome(label, path.resolve(opts.home), 'stop')
    // Stops it AND removes the start-on-boot link; the unit file stays.
    if (!registrationSkipped()) {
      const disabled = run('systemctl', ['--user', 'disable', '--now', label])
      if (!disabled.ok) throw new Error(`could not disable ${label}: ${disabled.out}`)
    }
  } else if (serviceHostOs() === 'darwin') {
    assertServesHome(label, path.resolve(opts.home), 'stop')
    if (!registrationSkipped()) {
      const disabled = run('launchctl', ['unload', launchdPlistPath(label)])
      if (!disabled.ok) throw new Error(`could not disable ${label}: ${disabled.out}`)
    }
  } else {
    throw new Error(`not supported on ${process.platform}`)
  }
  log.info(`daemon ${label} disabled — session-only until you re-enable`)
}

export function enableService(opts: ServiceOpts): void {
  const label = serviceLabel(opts.label)
  if (!unitInstalled(label)) {
    throw new Error(`no ${opts.label} daemon installed — run install first`)
  }
  const wm = winMode()
  if (wm) {
    enableWindows(label, wm, path.resolve(opts.home)) // copy the master back into Startup + start now
  } else if (serviceHostOs() === 'linux') {
    if (!registrationSkipped()) {
      const enabled = run('systemctl', ['--user', 'enable', '--now', label])
      if (!enabled.ok) throw new Error(`could not enable ${label}: ${enabled.out}`)
    }
  } else if (serviceHostOs() === 'darwin') {
    if (!registrationSkipped()) {
      const enabled = run('launchctl', ['load', '-w', launchdPlistPath(label)])
      if (!enabled.ok) throw new Error(`could not enable ${label}: ${enabled.out}`)
    }
  } else {
    throw new Error(`not supported on ${process.platform}`)
  }
  log.info(`daemon ${label} enabled — always-on while this machine is up`)
}

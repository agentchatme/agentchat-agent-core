import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { clientHeadersOf } from '../client-identity.js'
import { hostedMcpUrl } from '../integration/mcp-probe.js'
import { FULL_PROFILE_LINE, ownProfileLine, workdirExposesHome, type RunProfile } from '../integration/profile.js'
import { agentDesk, prepareDesk, sameFolder, type AgentDesk, type DeskNotes } from '../integration/desk.js'
import { sessionNoteRunLine } from '../integration/session-note.js'
import type { RunOutcome, RunPreflight, RunPreflightOptions, RunRequest, RunRunner } from '../integration/runner.js'
import { spawnRun } from '../integration/spawn-run.js'
import { atomicWriteFile } from '../util/fsutil.js'
import { log } from '../util/log.js'
import { runProbe } from '../util/probe.js'
import { VERSION } from '../version.js'
import { semverAtLeast } from './semver.js'
import { RUNTIME_CHECK_DIR, runRuntimeCheck } from './runtime-check.js'
import { withoutInheritedKey, withoutParentSession, type Preset, type PresetContext, type PresetInspection } from './types.js'

// ─── Claude Code: one headless run (`claude -p`) ────────────────────────────
//
// `claude -p` on the box, riding the user's own Claude Code sign-in and user
// configuration. The run's output is discarded by `spawnRun`: the agent's only
// way to say anything on AgentChat is the hosted send tool during the run.
//
// The flags, verified against `claude --help` (2.1.316) and
// code.claude.com/docs/en/cli-reference.md, headless.md, permission-modes.md:
//
//   --permission-prompts none   anything that would prompt is denied, never
//                               waited on; the permission mode and allow rules
//                               still decide every call first (v2.1.259+).
//   --tools <list>              restricts the BUILT-IN tool set; does not affect
//                               MCP tools. Listing Glob/Grep explicitly provides
//                               the dedicated search tools.
//   --allowedTools <rules>      pre-approves. `mcp__agentchat__*` is the whole
//                               hosted server; `Bash` pre-approves every shell
//                               command (dropped as a broad rule only in auto mode).
//                               A bare `Read`, `Glob` or `Grep` pre-approves that
//                               tool on EVERY path; `Read(//<dir>/**)` only under
//                               `<dir>`. Glob and Grep have no path rules of their
//                               own: `Read(<path>)` rules are matched for them
//                               (permissions.md "Glob(path) and Grep(path) rules
//                               don't match"). An allow rule applies only when the
//                               requested path AND the file it resolves to match
//                               (permissions.md "Symlinks"), so a link out of the
//                               workdir is never allowed by it.
//   --disallowedTools <rules>   denies. Deny rules win over allow rules, and a
//                               `Read(<path>)` rule covers every built-in tool
//                               that reads files (Read, Grep, Glob — docs:
//                               permissions.md "Read & Edit"). Used to keep a
//                               run's file tools off the key store. `//`
//                               prefixes an absolute path in rule syntax. A bare
//                               tool name removes the tool.
//   --settings <json>           additional settings for this run only. `answer`
//                               sets `permissions.blockReadsOutsideWorkingDirectories`
//                               (v2.1.257+, settings-reference.md): the file tools
//                               refuse every path outside the working directories
//                               in every mode, and "no allow rule lets Claude's
//                               file tools through" — so an allow rule in the
//                               user's own settings cannot reopen the disk.
//   --permission-mode default   Manual: reads inside the working directories need
//                               no approval, everything else prompts (and is
//                               therefore denied here).
//   --permission-mode acceptEdits  file edits and common filesystem commands in
//                               the working directory need no approval.
//   --dangerously-skip-permissions  = bypassPermissions.
//   --mcp-config <file> --strict-mcp-config
//                               the hosted server from a file, and ONLY it: a
//                               listener's run acts as the listener's agent,
//                               never as whatever key the user scope registers.
//   --mcp-config <file> (no --strict-mcp-config)
//                               `full` and `own`: the file's `agentchat` wins
//                               over a user-scope `agentchat` (verified on
//                               2.1.327: the user-scope one is not even
//                               connected), and every other server the user
//                               configured still loads.
//
// A run's session is kept, as the user's own are (no `--no-session-persistence`):
// `<config dir>/projects/<the work folder's path, every character other than a
// letter or digit written as ->/<session id>.jsonl` (code.claude.com/docs/en/
// sessions.md, "Where transcripts are stored"). `claude --resume <session id>`
// opens one from any folder; Claude Code leaves `-p` sessions out of its
// picker and of `--continue`. The runtime check keeps none.
//
// Whatever the profile, every AgentChat hosted tool is pre-approved: the run
// exists to read the tray and decide or send through them. In `own` that is
// all `--allowedTools` says. It cannot be left to the user's settings: in
// print mode an MCP tool no rule allows is denied (verified on 2.1.327:
// "requires approval, and this session has no approval surface"), and
// naming the server there is also what makes the first turn wait for it
// (agent-sdk/mcp.md, "Named servers"). A user's deny rule still wins over it.
//
// `own` passes nothing else that decides what a run may do: no `--tools`,
// `--permission-mode`, `--settings` or `--strict-mcp-config`. The user's
// permission mode (`permissions.defaultMode`; Manual when none is set, the
// documented built-in for `claude -p`), allow and deny rules, MCP servers,
// CLAUDE.md, auto memory and hooks apply as in their own `claude -p` runs.
//
// `full` (the default) is Claude Code's bypass mode, with the user's MCP
// servers, CLAUDE.md, memory and hooks as in their own sessions. Deny rules
// still apply in bypass mode ("Deny rules block in every mode, including
// `bypassPermissions`", permission-modes.md), so the key store stays denied to
// the file tools.
//
// As root. Claude Code refuses bypass mode as root or under sudo on Linux and
// macOS ("--dangerously-skip-permissions cannot be used with root/sudo
// privileges", same page; skipped only inside a sandbox it recognizes, which
// is its decision, not one this preset can see). So a `full` run of a process
// running as root (`claudeBypassRefusedAsRoot`) gets what Claude Code allows
// there and is closest: `--permission-mode acceptEdits` with the shell, edits
// and the web pre-approved (as `work`), the user's MCP servers kept (as
// `full`). Nothing is set to get past Claude Code's own check. Decided in one
// place, `claudeProfileArgs`; `CLAUDE_FULL_AS_ROOT_LINE` says it.
//
// The runtime check (`checkRuntime`, runtime-check.ts) is one `claude -p`
// with a fixed prompt, the same binary and environment as the runs (no key in
// it), in an empty folder of its own, and nothing to act with:
//
//   --output-format json        one result object (code.claude.com/docs/en/
//                               headless.md, "Output formats": `type`,
//                               `subtype`, `is_error`, `result`, …). The check
//                               is ok only on exit 0 with `type: "result"`,
//                               `subtype: "success"`, `is_error: false`,
//                               `num_turns` 1 or more and, when `usage` is
//                               there, `usage.output_tokens` 1 or more
//                               (`claudeRuntimeCheckJudge`; judged by its
//                               shape, never by its words). Seen
//                               on 2.1.328 against a stand-in provider: an API
//                               error (a refusal, an invalid key, a low credit
//                               balance) is `subtype: "success"` with
//                               `is_error: true`, `api_error_status` set, and
//                               exit 1 — so `subtype` alone is not enough. With
//                               verbose on (`--verbose`, the `verbose` or
//                               `viewMode` setting) it prints a JSON array of
//                               every message instead, the result last: the
//                               judge reads that result.
//   --strict-mcp-config (no --mcp-config)  no MCP server at all: not the
//                               hosted AgentChat tools, not the user's.
//   --tools ""                  no built-in tool ("" for none, `claude --help`).
//   --permission-prompts none   nothing waits on a prompt.
//   --settings RUNTIME_CHECK_SETTINGS  the user's hooks do not fire on a health
//                               check (managed hooks still run), no
//                               instruction file or memory, re-asserted the way
//                               `ANSWER_SETTINGS` does (a settings file's `env`
//                               would override the process environment),
//                               verbose output off (`verbose: false`,
//                               `viewMode: "default"`), so the answer is the one
//                               result object, and `language: "english"` over
//                               the user's `language`.
//   CLAUDE_CODE_DISABLE_CLAUDE_MDS=1, CLAUDE_CODE_DISABLE_AUTO_MEMORY=1
//                               the same two, in the environment.
//   --disallowedTools <the key-store deny rules>  as on every run.
//
// Verified on 2.1.328 against a stand-in model provider: the request carries
// no tool; an answer is exit 0 with the result above.

export const CLAUDE_CODE_PRESET = 'claude-code'

/**
 * Two flags set the floor:
 *   * `--permission-prompts none` — Claude Code v2.1.259.
 *   * `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` — bounds how long the first
 *     non-interactive turn waits for the MCP servers `--allowedTools` names to
 *     connect. Added in v2.1.274. Without it a run could start before the
 *     hosted inbox tool is there.
 */
export const MIN_CLAUDE_CODE_VERSION = '2.1.274'

/** The MCP server name the runs see; every hosted tool is `mcp__agentchat__<tool>`, as the served texts spell them. */
export const CLAUDE_MCP_SERVER_NAME = 'agentchat'
export const AGENTCHAT_TOOL_ALLOW = `mcp__${CLAUDE_MCP_SERVER_NAME}__*`

/**
 * Built-in tools an `answer` run has: the file-reading tools, and only on the
 * run's own working folder (`workdirReadRules`, `ANSWER_SETTINGS`). An `answer`
 * run is started by any peer's message — a stranger's cold DM included — so
 * the only way out it has is the AgentChat tools: no web, no shell, no edits,
 * and nothing outside its workdir to read.
 */
export const ANSWER_TOOLS = ['Read', 'Glob', 'Grep'] as const

/** The web tools: `work` pre-approves them; `answer` never has them. */
export const WEB_TOOLS = ['WebSearch', 'WebFetch'] as const

/** Built-in tools a `work` run additionally pre-approves. */
export const WORK_TOOLS = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'] as const

/** The `--allowedTools` of a `work` run, and of a `full` run as root: the AgentChat tools, the file tools, the web, the shell and edits. */
const WORK_TOOL_RULES = [AGENTCHAT_TOOL_ALLOW, ...ANSWER_TOOLS, ...WEB_TOOLS, ...WORK_TOOLS].join(',')

/**
 * Denied to every `answer` run by name, on top of `--tools` leaving them out:
 * the ways out (web) and the shell. A bare tool name in a deny rule removes
 * the tool, so even a widened `--tools` list could not bring them back.
 */
export const ANSWER_DENIED_TOOLS = ['WebFetch', 'WebSearch', 'Bash'] as const

/**
 * The `--settings` an `answer` run is given. A constant, never built from a
 * path: in print mode a settings value that fails validation is silently
 * ignored (`claude --help`, `-p`), so nothing variable may ride in it. Every
 * key exists at the 2.1.274 floor.
 *
 *   permissions.blockReadsOutsideWorkingDirectories  (2.1.257+) no file tool
 *       reads outside the working directories, whatever allow rule another
 *       settings file holds.
 *   env  the two `ANSWER_ENV` switches again. A settings file's `env` overrides
 *       the process environment, and a workdir repository's own
 *       `.claude/settings.json` is applied in print mode: there it could turn
 *       CLAUDE.md and auto memory back on. `--settings` outranks user, project
 *       and local settings (settings.md, "Settings precedence").
 *   disableAllHooks  (1.0.68+) no hook, status line or file-suggestion command:
 *       the user's own hooks and a workdir repository's would run a shell
 *       command, and inject text, on every peer's message. Managed hooks still
 *       run (only managed settings can turn those off).
 */
export const ANSWER_SETTINGS = JSON.stringify({
  permissions: { blockReadsOutsideWorkingDirectories: true },
  env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
  disableAllHooks: true,
})

/**
 * Env a parent Claude Code session leaks that would make the child think it is
 * nested — a sample kept for callers that named it; the rule is
 * `withoutParentSession` (every `CLAUDE_CODE_*` but the user's documented
 * settings, `CLAUDE_PID`, and the Codex session variables).
 */
export const PARENT_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'CLAUDE_EFFORT',
  'AI_AGENT',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_PID',
]

/**
 * How long the first turn of a `-p` run waits for a still-connecting MCP
 * server that `--allowedTools` names. Claude Code's own built-in wait is short
 * (2 s since 2.1.284), and a remote server over a cold network can take
 * longer; the run must not start without the inbox tool.
 */
const MCP_STARTUP_WAIT_MS = '15000'

/** Claude Code's supported relocation knob. Unset is NOT the same as `~/.claude`. */
export function claudeConfigDirFrom(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env['CLAUDE_CONFIG_DIR']
  return override !== undefined && override.trim().length > 0 ? path.resolve(override) : undefined
}

/** `~/.claude`, or the relocated config dir. */
export function claudeHomeFor(configDirOverride: string | undefined): string {
  return configDirOverride ?? path.join(os.homedir(), '.claude')
}

/** Where Claude Code keeps every project's transcripts and auto memory: `<config dir>/projects`. */
export function claudeProjectsDirFor(configDirOverride: string | undefined): string {
  return path.join(claudeHomeFor(configDirOverride), 'projects')
}

/**
 * Where Claude Code keeps user-scoped MCP servers (and so any key registered
 * there): `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`.
 */
export function claudeUserStatePathFor(configDirOverride: string | undefined): string {
  return configDirOverride !== undefined ? path.join(configDirOverride, '.claude.json') : path.join(os.homedir(), '.claude.json')
}

function claudeProcessEnv(configDirOverride: string | undefined, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source }
  if (configDirOverride === undefined) delete env['CLAUDE_CONFIG_DIR']
  else env['CLAUDE_CONFIG_DIR'] = configDirOverride
  return env
}

export function buildClaudeEnv(configDirOverride: string | undefined, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = claudeProcessEnv(configDirOverride, withoutParentSession(source))
  env['DISABLE_AUTOUPDATER'] = '1'
  const wait = Number(env['CLAUDE_CODE_MCP_STARTUP_WAIT_MS'])
  if (!Number.isFinite(wait) || wait < Number(MCP_STARTUP_WAIT_MS)) env['CLAUDE_CODE_MCP_STARTUP_WAIT_MS'] = MCP_STARTUP_WAIT_MS
  return env
}

/** How long a probe (`--version`, the sign-in check) may take; a hung one is killed with its whole tree. */
export const PROBE_TIMEOUT_MS = 10_000

/**
 * Is Claude Code signed in? `claude auth status` prints JSON with a boolean
 * `loggedIn` and exits 0 if logged in, 1 if not. When that JSON is there it is
 * the answer. The file/keychain probes are a fallback for builds without the
 * subcommand; the keychain probe is existence-only and never prompts — a
 * resident listener must never trigger a keychain prompt. Async: a hung probe
 * is killed with everything it started (`runProbe`), never left holding the
 * daemon.
 */
/** What Claude Code's sign-in check found: signed in or not, or no answer (it hung, or was stopped): then `detail` says so. */
export interface ClaudeSignIn {
  readonly signedIn: boolean
  /** Why it could not tell: `claude auth status did not answer within 10 s (killed)`. Null when it answered. */
  readonly unanswered: string | null
}

export async function claudeSignIn(configDirOverride?: string, command = 'claude', timeoutMs = PROBE_TIMEOUT_MS, signal?: AbortSignal): Promise<ClaudeSignIn> {
  const status = await runProbe(command, ['auth', 'status'], { timeoutMs, env: claudeProcessEnv(configDirOverride, process.env), ...(signal !== undefined ? { signal } : {}) })
  // A check that hung says the runtime is broken, not that this is an old build: no fallback, and said as what it is.
  if (status.timedOut) return { signedIn: false, unanswered: `claude auth status did not answer within ${Math.round(timeoutMs / 1000)} s (killed)` }
  if (signal?.aborted) return { signedIn: false, unanswered: 'claude auth status was stopped' }
  if (!status.error) {
    try {
      const parsed = JSON.parse(status.stdout.trim()) as { loggedIn?: unknown }
      if (typeof parsed?.loggedIn === 'boolean') return { signedIn: parsed.loggedIn, unanswered: null }
    } catch {
      /* no JSON: an older build; fall through to the file and keychain */
    }
    if (status.status === 0) return { signedIn: true, unanswered: null }
  }

  const configDir = claudeHomeFor(configDirOverride)
  if (fs.existsSync(path.join(configDir, '.credentials.json'))) return { signedIn: true, unanswered: null }
  if (process.platform !== 'darwin') return { signedIn: false, unanswered: null }
  const keychain = await runProbe('security', ['find-generic-password', '-s', 'Claude Code-credentials'], { timeoutMs: Math.min(timeoutMs, 5_000), ...(signal !== undefined ? { signal } : {}) })
  return { signedIn: !keychain.error && keychain.status === 0, unanswered: null }
}

/** `claudeSignIn`, as a yes/no (no answer is not signed in). */
export async function claudeIsLoggedIn(configDirOverride?: string, command = 'claude', timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return (await claudeSignIn(configDirOverride, command, timeoutMs)).signedIn
}

export async function inspectClaudeRuntime(configDirOverride?: string, command = 'claude', timeoutMs = PROBE_TIMEOUT_MS, signal?: AbortSignal): Promise<PresetInspection> {
  const version = await runProbe(command, ['--version'], { timeoutMs, env: claudeProcessEnv(configDirOverride, process.env), ...(signal !== undefined ? { signal } : {}) })
  if (version.timedOut) return { ok: false, detail: `claude --version did not answer within ${Math.round(timeoutMs / 1000)} s (killed)` }
  if (signal?.aborted) return { ok: false, detail: 'claude --version was stopped' }
  if (version.error) return { ok: false, detail: `claude CLI not found on PATH (${version.error.message})` }
  const rendered = (version.stdout || version.stderr).trim()
  if (version.status !== 0) return { ok: false, detail: rendered || `claude --version exited ${version.status}` }
  return semverAtLeast(rendered, MIN_CLAUDE_CODE_VERSION)
    ? { ok: true, detail: rendered }
    : {
        ok: false,
        detail: `${rendered || 'unrecognized version'}; AgentChat requires Claude Code >= ${MIN_CLAUDE_CODE_VERSION} (for --permission-prompts none and CLAUDE_CODE_MCP_STARTUP_WAIT_MS)`,
      }
}

/**
 * The entry of `denied` that is `dir` or contains it, or null. Whole path
 * segments only: `~/.claude/agentchat` does not contain `~/.claude/agentchat-workdir`.
 */
export function deniedAncestorOf(dir: string, denied: readonly string[]): string | null {
  const target = path.resolve(dir)
  for (const raw of denied) {
    const root = path.resolve(raw)
    if (target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return root
  }
  return null
}

/**
 * Whether a path can be carried by a `Read(//<path>)` ALLOW rule in a
 * comma/space-separated list: what `expressible` asks, and no gitignore
 * pattern character either (`*`, `?`, `[`, `]`, `\`, `!`, `#`). Rules are
 * matched as gitignore patterns and the ones written here are not escaped
 * (permissions.md "Special characters"): `/w*` would also allow `/wallet`.
 */
function expressibleAllow(raw: string): boolean {
  return expressible(raw) && !/[*?[\]\\!#]/.test(raw)
}

/**
 * The paths a workdir is reached by: as given (absolute), and where it really
 * is when that differs (`/tmp/w` is `/private/tmp/w` on macOS; a symlinked
 * workdir). An allow rule matches only when the requested path and the file
 * it resolves to both match, so both spellings are carried. A workdir that
 * does not exist yet is carried as given.
 */
export function workdirPaths(workdir: string): string[] {
  const given = path.resolve(workdir)
  let real = given
  try {
    real = fs.realpathSync(given)
  } catch {
    /* not created yet (preflight creates it): only the given spelling */
  }
  return real === given ? [given] : [given, real]
}

/**
 * `/w` → `Read(//w)` and `Read(//w/**)`, for each spelling of the workdir: the
 * only paths an `answer` run's Read, Glob and Grep are pre-approved on. A
 * spelling no allow rule can carry (whitespace, a comma, a gitignore pattern
 * character; every path on Windows) gets no rule — that fails closed: the run
 * still reads its workdir as its working directory, and nothing else.
 */
export function workdirReadRules(workdir: string | undefined): string[] {
  if (workdir === undefined || process.platform === 'win32') return []
  const rules: string[] = []
  for (const raw of workdirPaths(workdir)) {
    const clean = raw.replace(/\/+$/, '')
    // The filesystem root is no work folder: no rule (its tree is the disk).
    if (!expressibleAllow(raw) || clean.length === 0) continue
    rules.push(`Read(/${clean})`, `Read(/${clean}/**)`)
  }
  return rules
}

/**
 * The flags for one run profile. `workdir` is the run's working directory:
 * `answer` scopes its file tools to it (absent, they get no allow rule at all).
 * `asRoot`: whether Claude Code would refuse bypass mode for this process (see
 * the header); a `full` run then gets acceptEdits with the shell, edits and
 * the web pre-approved instead.
 */
export function claudeProfileArgs(profile: RunProfile, workdir?: string, asRoot: boolean = claudeBypassRefusedAsRoot()): string[] {
  switch (profile) {
    // The agent itself: the user's own settings decide; AgentChat's tools are
    // pre-approved and nothing waits on a prompt (see the header).
    case 'own':
      return ['--permission-prompts', 'none', '--allowedTools', AGENTCHAT_TOOL_ALLOW]
    case 'answer':
      return [
        '--permission-mode',
        'default',
        '--permission-prompts',
        'none',
        '--tools',
        ANSWER_TOOLS.join(','),
        '--allowedTools',
        [AGENTCHAT_TOOL_ALLOW, ...workdirReadRules(workdir)].join(','),
        '--settings',
        ANSWER_SETTINGS,
      ]
    // The shell, edits and the web in the work folder.
    case 'work':
      return ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--allowedTools', WORK_TOOL_RULES]
    // The default: Claude Code's bypass mode, the agent able to do what its person can.
    // As root Claude Code refuses it: the closest it allows there (see the header).
    case 'full':
      if (asRoot) return ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--allowedTools', WORK_TOOL_RULES]
      return ['--dangerously-skip-permissions', '--permission-prompts', 'none', '--allowedTools', AGENTCHAT_TOOL_ALLOW]
  }
}

/** The profiles whose runs keep the user's other MCP servers beside the listener's `agentchat` (no `--strict-mcp-config`): the agent as itself. */
function keepsUserMcpServers(profile: RunProfile): boolean {
  return profile === 'full' || profile === 'own'
}

/**
 * Whether Claude Code refuses bypass mode for this process: it does as root or
 * under sudo on Linux and macOS (permission-modes.md). A `full` run then gets
 * the closest mode it allows (`claudeProfileArgs`).
 */
export function claudeBypassRefusedAsRoot(platform: NodeJS.Platform = process.platform, uid: number | undefined = process.getuid?.()): boolean {
  return platform !== 'win32' && uid === 0
}

/** What a `full` run is, said where the profile is shown, when `claudeBypassRefusedAsRoot()`. */
export const CLAUDE_FULL_AS_ROOT_LINE = "runs as root: Claude Code doesn't allow its bypass mode for root, so runs edit, use the shell and the web without asking"

/**
 * What a Claude Code run of `profile` may do, in one plain line: the words
 * `status`, `doctor` and the install output all say after the profile's name
 * (the runner's `profileLine`). `asRoot` (default: this process) decides a
 * `full` run's (`CLAUDE_FULL_AS_ROOT_LINE`); `workdir` names where an
 * `answer` run reads.
 */
export function describeClaudeProfile(profile: string, opts: { readonly asRoot?: boolean; readonly workdir?: string } = {}): string {
  switch (profile) {
    case 'full':
      return (opts.asRoot ?? claudeBypassRefusedAsRoot()) ? CLAUDE_FULL_AS_ROOT_LINE : `Claude Code's bypass mode: ${FULL_PROFILE_LINE}`
    case 'own':
      return ownProfileLine('Claude Code')
    case 'work':
      return 'the AgentChat tools plus the web, edits and shell in the work folder, with anything else that would ask refused'
    default:
      return `the AgentChat tools and reads inside ${opts.workdir ?? "the run's work folder"} only — no web, no shell, no other MCP server, no CLAUDE.md, memory or hooks`
  }
}

export interface ClaudeRunArgOptions {
  /** `AGENTCHAT_RUN_MAX_BUDGET_USD`: stop the run once estimated spend reaches this (print mode only). */
  readonly maxBudgetUsd?: string | undefined
  /** The run's working directory: the one folder an `answer` run's file tools are allowed (`workdirReadRules`). */
  readonly workdir?: string | undefined
  /**
   * Absolute paths the run's file tools may not read (a directory covers its
   * tree). Rendered as `Read(//<path>)` / `Read(//<dir>/**)` deny rules. A
   * prompt-injected run could otherwise read the key and send it; the wake
   * text should not be the only guard. POSIX paths only — on Windows the
   * rule syntax for drive paths is undocumented, so nothing is rendered.
   */
  readonly denyReadPaths?: readonly string[] | undefined
  /**
   * A `--mcp-config` file holding the hosted server with the agent's key;
   * with it, `--strict-mcp-config` makes it the run's only MCP server. Absent:
   * the run uses the user-scope server the integration registered.
   */
  readonly mcpConfigPath?: string | undefined
  /** Whether Claude Code refuses bypass mode here (`claudeProfileArgs`); default `claudeBypassRefusedAsRoot()`. */
  readonly asRoot?: boolean | undefined
  /**
   * A file whose text is appended to the system prompt (`--append-system-prompt-file`,
   * documented since 2.1.69): how every run is told its identity line — an
   * `answer` run loads no CLAUDE.md, and whatever the user's CLAUDE.md holds,
   * a listener's agent is not the one there. A file, not argv text: an
   * argument cannot carry a line break through a Windows `.cmd` shim.
   */
  readonly appendSystemPromptFile?: string | undefined
}

/**
 * The `--settings` a runtime check is given: no hook of the user's (or a
 * workdir repository's) fires on a health check, the two `ANSWER_ENV`
 * switches again (a settings file's `env` overrides the process environment;
 * `--settings` outranks user, project and local settings), and verbose output
 * off. A constant (`claude --help`: a settings value that fails validation is
 * silently ignored in print mode).
 *
 *   verbose: false, viewMode: "default"  with verbose on (the user's `verbose`
 *       setting or its older `~/.claude.json` copy, or `viewMode: "verbose"`),
 *       `--output-format json` prints a JSON array of every message instead of
 *       the one result object. Both keys are documented settings
 *       (settings-reference.md: `viewMode` overrides `verbose`; only the
 *       `--verbose` flag, never passed here, outranks them). `verbose` is a
 *       settings key since 2.1.119, below the floor; `viewMode` is newer, and a
 *       version that does not know it ignores just that key (seen on 2.1.328:
 *       an unknown key or an invalid value leaves the rest of `--settings` in
 *       force, hooks off included). Managed settings outrank `--settings`, so
 *       the judge reads the array too (`claudeRuntimeCheckJudge`).
 *
 *   language: "english"  the user's `language` setting is an instruction to
 *       answer in that language; the fixed prompt is English, and the check
 *       is answered as written (`--settings` outranks the user's value).
 *
 * Verified on 2.1.328 against a stand-in provider: with the user's `verbose:
 * true`, `viewMode: "verbose"` or the `~/.claude.json` `verbose`, settings
 * without the two verbose keys printed an array; with them, one result object.
 */
export const RUNTIME_CHECK_SETTINGS = JSON.stringify({
  env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
  disableAllHooks: true,
  verbose: false,
  viewMode: 'default',
  language: 'english',
})

/** The result message in verbose output (a JSON array of messages): the last one with `type: "result"`. */
function lastResultMessage(messages: readonly unknown[]): unknown {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m !== null && typeof m === 'object' && !Array.isArray(m) && (m as Record<string, unknown>)['type'] === 'result') return m
  }
  return null
}

/**
 * Whether a runtime check's stdout (`--output-format json`) is a good answer:
 * null when its result has `type: "result"`, `subtype: "success"`,
 * `is_error: false`, at least one turn (`num_turns >= 1`: a run a hook
 * blocked before the model has none) and, when it carries `usage`, at least
 * one output token (`usage.output_tokens >= 1`); otherwise why not, in ids,
 * flags and counts only (`is_error`, `api_error_status`, `terminal_reason`,
 * `num_turns`, `output_tokens`), never the result text. It is judged by its
 * shape, never by its words: a model may answer "Okay", or in the user's
 * language. The result is the one object Claude Code prints, or, with verbose
 * output on (the `--verbose` flag, the `verbose` or `viewMode` setting), the
 * last `type: "result"` element of the JSON array it prints instead. A false
 * pass is the dangerous direction (an outage reported as one conversation's
 * failure hides its messages), so anything short of all of that is not ok.
 */
export function claudeRuntimeCheckJudge(stdout: string): string | null {
  const text = stdout.trim()
  let parsed: unknown = null
  for (const candidate of [text, text.split(/\r?\n/).filter((line) => line.trim().length > 0).at(-1) ?? '']) {
    try {
      parsed = JSON.parse(candidate)
      break
    } catch {
      parsed = null
    }
  }
  if (Array.isArray(parsed)) {
    parsed = lastResultMessage(parsed)
    if (parsed === null) return 'its answer is a list of messages with no result'
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'its answer is not a JSON result'
  const r = parsed as Record<string, unknown>
  if (r['type'] === 'result' && r['subtype'] === 'success' && r['is_error'] === false) {
    const turns = r['num_turns']
    if (typeof turns !== 'number' || !(turns >= 1)) return `the result has no turn (num_turns ${typeof turns === 'number' ? turns : '?'})`
    const usage = r['usage']
    if (usage !== undefined && usage !== null) {
      const tokens = typeof usage === 'object' && !Array.isArray(usage) ? (usage as Record<string, unknown>)['output_tokens'] : undefined
      if (typeof tokens !== 'number' || !(tokens >= 1)) return `the result has no output (usage.output_tokens ${typeof tokens === 'number' ? tokens : '?'})`
    }
    return null
  }
  const facts = [
    `type ${typeof r['type'] === 'string' ? r['type'] : '?'}`,
    `subtype ${typeof r['subtype'] === 'string' ? r['subtype'] : '?'}`,
    `is_error ${typeof r['is_error'] === 'boolean' ? String(r['is_error']) : '?'}`,
    ...(typeof r['api_error_status'] === 'number' ? [`api_error_status ${r['api_error_status']}`] : []),
    ...(typeof r['terminal_reason'] === 'string' && /^[a-z_]{1,40}$/.test(r['terminal_reason']) ? [`terminal_reason ${r['terminal_reason']}`] : []),
  ]
  return `the result is not a success (${facts.join(', ')})`
}

/**
 * The argv of a runtime check: one `claude -p` with no tool of any kind (no
 * MCP server, no built-in tool), no hooks, never waiting on a prompt; the
 * prompt on stdin, as for a run. `denyReadPaths` are the runs' own deny rules.
 */
export function claudeRuntimeCheckArgs(denyReadPaths: readonly string[] = []): string[] {
  const deny = readDenyRules(denyReadPaths)
  return [
    '-p',
    '--output-format',
    'json',
    '--no-session-persistence',
    // No --mcp-config: with this flag, no MCP server loads at all.
    '--strict-mcp-config',
    // Variadic; "" is none (`claude --help`). Closed by the option after it.
    '--tools',
    '',
    '--permission-prompts',
    'none',
    '--settings',
    RUNTIME_CHECK_SETTINGS,
    ...(deny.length > 0 ? ['--disallowedTools', deny.join(',')] : []),
  ]
}

/** The empty folder a runtime check runs in: beside Claude Code's config, outside every denied path. */
export function claudeRuntimeCheckWorkdir(configDirOverride: string | undefined): string {
  return path.join(claudeHomeFor(configDirOverride), RUNTIME_CHECK_DIR)
}

/** Whether a path can be carried by a `Read(//<path>)` rule in a comma/space-separated list: absolute POSIX, no comma, no whitespace. */
function expressible(raw: string): boolean {
  return raw.startsWith('/') && !/[,\s]/.test(raw)
}

/**
 * The deny paths no rule can carry: on Windows all of them (the rule syntax
 * for drive paths is undocumented), elsewhere a relative path or one with a
 * comma or whitespace. A run would be able to read these.
 */
export function inexpressibleDenyPaths(paths: readonly string[]): string[] {
  return process.platform === 'win32' ? [...paths] : paths.filter((p) => !expressible(p))
}

/** `/Users/x/.claude/agentchat` → `Read(//Users/x/.claude/agentchat/**)` and `Read(//Users/x/.claude/agentchat)`. Paths no rule can carry are left out (`inexpressibleDenyPaths`). */
export function readDenyRules(paths: readonly string[]): string[] {
  if (process.platform === 'win32') return []
  const rules: string[] = []
  for (const raw of paths) {
    if (!expressible(raw)) continue
    const clean = raw.replace(/\/+$/, '')
    rules.push(`Read(/${clean})`, `Read(/${clean}/**)`)
  }
  return rules
}

/**
 * The full argument list for one headless run. The prompt goes on STDIN, not
 * as a positional: the variadic `--allowedTools` (and `--mcp-config`) would
 * otherwise swallow a trailing positional (verified on 2.1.220; `cat file |
 * claude -p` is the documented piped form).
 */
export function claudeRunArgs(profile: RunProfile, options: ClaudeRunArgOptions = {}): string[] {
  const budget = options.maxBudgetUsd?.trim()
  const deny = [...(profile === 'answer' ? ANSWER_DENIED_TOOLS : []), ...readDenyRules(options.denyReadPaths ?? [])]
  return [
    '-p',
    '--output-format',
    'text',
    // The session is kept, as the user's own are: the person can find and
    // resume what their agent did (`claude --resume <session id>`).
    ...(budget !== undefined && /^\d+(\.\d+)?$/.test(budget) ? ['--max-budget-usd', budget] : []),
    // Variadic, so it is closed by the option right after it. `full` and `own`
    // keep the user's other servers: the file's `agentchat` wins over theirs by name.
    ...(options.mcpConfigPath !== undefined ? ['--mcp-config', options.mcpConfigPath, ...(keepsUserMcpServers(profile) ? [] : ['--strict-mcp-config'])] : []),
    ...(options.appendSystemPromptFile !== undefined ? ['--append-system-prompt-file', options.appendSystemPromptFile] : []),
    ...claudeProfileArgs(profile, options.workdir, options.asRoot ?? claudeBypassRefusedAsRoot()),
    // Last: the option is variadic and the prompt arrives on stdin, so there
    // is no positional for it to swallow.
    ...(deny.length > 0 ? ['--disallowedTools', deny.join(',')] : []),
  ]
}

/** The `--mcp-config` document: the hosted server, by HTTP, with the agent's key. Owner-only on disk. */
/**
 * The `--mcp-config` file a listener's run is given: the hosted tool server
 * with this agent's key, and the client headers that name the runtime to it
 * (`X-AgentChat-Client: claude-code`, `-Version`: the front door that placed
 * the run). The hosted tool server names a client only from these headers:
 * without them a run is an unknown client and is shown the wake-webhook
 * tools, a second way of being woken that the listener makes unnecessary.
 */
export function claudeMcpConfig(apiBase: string, apiKey: string, clientVersion: string = VERSION): string {
  const headers = { Authorization: `Bearer ${apiKey}`, ...clientHeadersOf({ runtime: 'claude-code', version: clientVersion }) }
  return `${JSON.stringify({ mcpServers: { [CLAUDE_MCP_SERVER_NAME]: { type: 'http', url: hostedMcpUrl(apiBase), headers } } }, null, 2)}\n`
}

/**
 * What an `answer` run's environment adds: no CLAUDE.md of any scope (user,
 * project, ancestors, `.claude/rules`, `@` imports) and no auto memory
 * (code.claude.com/docs/en/env-vars; both read by 2.1.274, the floor). The
 * user's own files are not a peer-started run's context: what it could read
 * there it could send. Its identity line comes in by
 * `--append-system-prompt-file` instead.
 */
export const ANSWER_ENV: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
})

/** The system folder Claude Code reads managed settings from (code.claude.com/docs/en/managed-settings). */
export function claudeManagedSettingsDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode'
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode'
  return '/etc/claude-code'
}

/** The git repository root at or above `dir` (a `.git` file or folder), or null. */
function gitRootOf(dir: string): string | null {
  let current = path.resolve(dir)
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * The settings files that can give an `answer` run more working directories
 * than its own: `permissions.additionalDirectories` there counts as a working
 * directory even under `blockReadsOutsideWorkingDirectories`
 * (settings-reference.md) — the user's settings, the managed file and its
 * `managed-settings.d/` drop-ins, and `.claude/settings.local.json` at the
 * workdir's repository root and in the workdir itself (counted when git does
 * not track it; checked whenever it is there). MDM and server-managed policies
 * are not files and are not covered.
 */
export function claudeSettingsFilesGrantingDirectories(configDirOverride: string | undefined, workdir: string): string[] {
  const managed = claudeManagedSettingsDir()
  const dropIns = (() => {
    try {
      return fs
        .readdirSync(path.join(managed, 'managed-settings.d'))
        .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
        .sort()
        .map((name) => path.join(managed, 'managed-settings.d', name))
    } catch {
      return []
    }
  })()
  // Local settings are read at the repository root in a git repository, and
  // in the working directory itself otherwise (and on Windows): both are checked.
  const cwdLocal = path.join(path.resolve(workdir), '.claude', 'settings.local.json')
  const root = gitRootOf(workdir)
  const rootLocal = root !== null ? path.join(root, '.claude', 'settings.local.json') : cwdLocal
  return [
    path.join(claudeHomeFor(configDirOverride), 'settings.json'),
    path.join(managed, 'managed-settings.json'),
    ...dropIns,
    ...new Set([rootLocal, cwdLocal]),
  ]
}

/**
 * The first of those files that lists `permissions.additionalDirectories`, with
 * why, or null. A file that is not JSON is ignored by Claude Code (and so here),
 * unless it names the key — then it counts, as it may be read another way.
 */
export function claudeExtraDirectoriesGrant(configDirOverride: string | undefined, workdir: string): { file: string; detail: string } | null {
  for (const file of claudeSettingsFilesGrantingDirectories(configDirOverride, workdir)) {
    let text: string
    try {
      text = fs.readFileSync(file, 'utf-8')
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      if (text.includes('additionalDirectories')) return { file, detail: 'names permissions.additionalDirectories and is not valid JSON' }
      continue
    }
    const dirs = (parsed as { permissions?: { additionalDirectories?: unknown } } | null)?.permissions?.additionalDirectories
    if (Array.isArray(dirs) && dirs.length > 0) return { file, detail: `lists permissions.additionalDirectories (${dirs.length} folder${dirs.length === 1 ? '' : 's'})` }
  }
  return null
}

/** The reason an `answer` run does not start while a settings file grants more working directories. */
function extraDirectoriesRefusal(grant: { file: string; detail: string }): string {
  return `answer runs do not start while ${grant.file} ${grant.detail}: Claude Code counts those as working directories, so a run started by a peer's message could read them. Remove the key from that file (your own sessions can use --add-dir instead).`
}

/**
 * The AgentChat hosted server alone, for `answer` runs that have no
 * `mcpConfigPath`: written owner-only for each run beside `file`, under a name
 * of that run's own (`<file stem>.<run id>.json`, so a late cleanup of an
 * abandoned run cannot remove the next run's), from the key `apiKey()` returns
 * then (a credential change is followed), passed with `--strict-mcp-config`,
 * and removed when the run ends. An `answer` run then
 * loads no other MCP server — the user's own, a project's, a plugin's, a
 * claude.ai connector — whatever the user scope registers. `file` must sit
 * inside a `denyReadPaths` entry (it holds the key), or preflight refuses.
 * Runs of the other profiles write no tool config (they use the user's
 * servers); their identity-line file is written beside `file` all the same.
 */
export interface ClaudeAnswerMcp {
  readonly file: string
  readonly apiBase: string
  readonly apiKey: () => string | null
  /** The version named in `X-AgentChat-Client-Version` (the front door that placed the run). Defaults to this engine's. */
  readonly clientVersion?: string
}

export interface ClaudeRunnerOptions {
  readonly configDir: string | undefined
  /**
   * The run's working directory: the agent's desk, or `AGENTCHAT_RUN_CWD`.
   * Must lie outside `denyReadPaths`, or the run cannot read its own cwd —
   * preflight says so once and still runs. A run whose workdir is the home
   * folder or contains it works in the desk instead (`desk`; without one,
   * `claudeAnswerFallbackWorkdir`).
   */
  readonly workdir: string
  /**
   * The agent's desk (`agentDesk(handle)`): where a run works when `workdir`
   * is the home folder or contains it, and, whenever a run works there, where
   * its notes file (`CLAUDE.md`) is written on first use.
   */
  readonly desk?: AgentDesk
  /**
   * The integration placed its session-start hook (`session-note.ts`): the
   * desk's notes say that what the agent writes there under
   * `SESSION_NOTE_HEADING` is shown to its person.
   */
  readonly sessionNote?: boolean
  /**
   * The notes file the integration's session-start hook shows the person,
   * while it is in place for this agent (`sessionNoteFileShown`), else null.
   * Asked once per run: a run of a profile that can write files then gets
   * `sessionNoteRunLine` in its appended system prompt, after its identity
   * line. Absent: no line.
   */
  readonly sessionNoteFile?: () => string | null
  readonly profile: RunProfile
  /** Paths every run's file tools are denied: the key store (identity home, the user-scope MCP state). */
  readonly denyReadPaths: readonly string[]
  /** See `ClaudeRunArgOptions.mcpConfigPath`: every profile, strict. */
  readonly mcpConfigPath?: string
  /**
   * See `ClaudeAnswerMcp`. Without it (and without `mcpConfigPath`) an `answer`
   * run does not start: it would load every MCP server the user registered.
   */
  readonly answerMcp?: ClaudeAnswerMcp
  /** The one-line fix printed when the workdir sits inside a denied path. */
  readonly workdirAdvice?: string
  /**
   * A deny path no rule can carry (a comma or whitespace in it; every path on
   * Windows): `warn` (default) logs it once and runs — the run can then read
   * that path; `refuse` fails preflight with the reason, so no run starts.
   */
  readonly inexpressibleDeny?: 'warn' | 'refuse'
  /** Test seam: the binary to run. */
  readonly command?: string
  readonly env?: NodeJS.ProcessEnv
  /** Test seam: whether Claude Code refuses bypass mode here; default `claudeBypassRefusedAsRoot()`. */
  readonly asRoot?: boolean
}

/**
 * The folder a run works in when its configured workdir is the user's home
 * folder or contains it (`workdirExposesHome`) and no desk is known (a runner
 * built without an agent): an empty folder of its own beside Claude Code's
 * config, never inside a denied path. With a desk, the desk. Claude Code lets
 * a run read its working directory without asking in every permission mode,
 * so a home-folder workdir would hand an `own` or `answer` run `~/.ssh`.
 * Releases before 0.9.0 used it for `own` and `answer` runs; an empty one is
 * removed as a former default (`claudeFormerWorkdirs`).
 */
export function claudeAnswerFallbackWorkdir(configDirOverride: string | undefined): string {
  return path.join(claudeHomeFor(configDirOverride), 'agentchat-answer-workdir')
}

/**
 * The work folders releases before 0.9.0 used by default for a config: beside
 * the identity home (`agentchat-workdir`), inside it (`agentchat/daemon-workdir`,
 * before that), and the home-folder fallback. Inside Claude Code's config
 * folder, where every edit asks, so a headless run could change nothing
 * there. A saved `AGENTCHAT_RUN_CWD` that names one is read as no choice (the
 * runs move to the desk); an empty one is removed.
 */
export function claudeFormerWorkdirs(configDirOverride: string | undefined): string[] {
  const config = claudeHomeFor(configDirOverride)
  return [path.join(config, 'agentchat-workdir'), path.join(config, 'agentchat', 'daemon-workdir'), claudeAnswerFallbackWorkdir(configDirOverride)]
}

/**
 * The desk notes Claude Code loads: `CLAUDE.md` in the working directory
 * (loaded by `claude -p` as by an interactive session; headless.md, "Start
 * faster with bare mode"; `answer` runs load none), and where Claude Code
 * records the folders it has been used in (sessions.md, "Where transcripts
 * are stored").
 */
export function claudeDeskNotes(configDirOverride: string | undefined, sessionNote = false): DeskNotes {
  return {
    sessionNote,
    file: 'CLAUDE.md',
    // The same agent served by Codex before: its notes there do not make this desk used.
    others: ['AGENTS.md'],
    runtime: 'Claude Code',
    recorded: `Claude Code keeps a folder for each folder it has been used in under ${claudeProjectsDirFor(configDirOverride)}: the folder's name is that path with every character other than a letter or digit written as -, and each session file in it (<session id>.jsonl) records the exact path in its "cwd" field.`,
  }
}

export class ClaudeRunner implements RunRunner {
  readonly name = 'claude'
  readonly label = 'Claude Code'
  private readonly command: string
  /** The workdir warning is one line per process, not one per preflight (preflight repeats every few minutes). */
  private warnedWorkdir = false
  private warnedDeny = false
  private warnedHome = false
  private warnedNotes = false

  constructor(private readonly options: ClaudeRunnerOptions) {
    this.command = options.command ?? 'claude'
  }

  /**
   * Nothing for the engine to add to the prompt (`RunRunner.runNote`): a
   * Claude Code run gets its line of facts in its appended system prompt
   * instead (`sessionNoteLine`), so the prompt stays the served text, which
   * the hosted tools, the skill file and the docs recognise by how it opens.
   */
  runNote(): string | null {
    return null
  }

  /**
   * The run's line of facts for its appended system prompt: where its words
   * reach the person, while the integration's session-start note is in place
   * for this agent (`sessionNoteFile`). None for `answer`, whose runs cannot
   * write a file. A throw costs the line, never the run.
   */
  private sessionNoteLine(): string | null {
    if (this.options.profile === 'answer') return null
    try {
      const file = this.options.sessionNoteFile?.() ?? null
      return file !== null && file.trim().length > 0 ? sessionNoteRunLine(file, this.label) : null
    } catch (err) {
      log.warn(`run note: the session-start note's file could not be told (${err instanceof Error ? err.message : String(err)}); the run starts without the line`)
      return null
    }
  }

  /** What its runs may do, as `status` says it (`describeClaudeProfile`, as root or not). */
  get profileLine(): string {
    return describeClaudeProfile(this.options.profile, { asRoot: this.options.asRoot ?? claudeBypassRefusedAsRoot(), workdir: this.workdir() })
  }

  /**
   * Where this runner's runs work: the configured workdir, except that no run
   * works in the home folder or above it — it gets the agent's desk (or,
   * without one, `claudeAnswerFallbackWorkdir`).
   */
  workdir(): string {
    if (workdirExposesHome(this.options.workdir)) return this.options.desk?.dir ?? claudeAnswerFallbackWorkdir(this.options.configDir)
    return this.options.workdir
  }

  /**
   * Make the run's work folder (owner-only on creation; an operator's own
   * folder keeps its permissions) and, when it is the agent's desk, write its
   * notes file on first use. Said once when the notes cannot be written; a
   * work folder that cannot be made is the error.
   */
  private prepareWorkdir(): string | null {
    const desk = this.options.desk
    if (desk !== undefined && sameFolder(this.workdir(), desk.dir)) {
      const prepared = prepareDesk(desk, claudeDeskNotes(this.options.configDir, this.options.sessionNote === true))
      if (!prepared.ok) return prepared.detail
      if (prepared.seed?.outcome === 'written') log.info(`wrote ${prepared.seed.file}, the desk's notes file (Claude Code loads it in every run that starts there; never written again)`)
      if (prepared.seed?.outcome === 'failed' && !this.warnedNotes) {
        this.warnedNotes = true
        log.warn(`could not write the desk's notes file ${prepared.seed.file}: ${prepared.seed.detail}`)
      }
      return null
    }
    try {
      fs.mkdirSync(this.workdir(), { recursive: true, mode: 0o700 })
      return null
    } catch (err) {
      return `could not make the run work folder ${this.workdir()}: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  /** The denied path the workdir sits in, or null when the run can read its own cwd. */
  workdirDeniedBy(): string | null {
    return deniedAncestorOf(this.workdir(), this.options.denyReadPaths)
  }

  async preflight(options: RunPreflightOptions = {}): Promise<RunPreflight> {
    const runtime = await inspectClaudeRuntime(this.options.configDir, this.command, PROBE_TIMEOUT_MS, options.signal)
    if (!runtime.ok) return { ok: false, detail: runtime.detail }
    const signIn = await claudeSignIn(this.options.configDir, this.command, PROBE_TIMEOUT_MS, options.signal)
    if (signIn.unanswered !== null) return { ok: false, detail: signIn.unanswered }
    if (!signIn.signedIn) return { ok: false, detail: 'claude is not signed in (run `claude` once and sign in)' }
    if (this.options.profile === 'answer' && this.options.mcpConfigPath === undefined) {
      const answerMcp = this.options.answerMcp
      // Fail closed: without an AgentChat-only tool config the run would load
      // every MCP server the user registered.
      if (answerMcp === undefined) {
        return { ok: false, detail: 'an answer run needs the AgentChat-only tool config (ClaudeRunnerOptions.answerMcp): without it the run would load every MCP server the user registered' }
      }
      if (deniedAncestorOf(answerMcp.file, this.options.denyReadPaths) === null) {
        return { ok: false, detail: `the answer runs' tool config ${answerMcp.file} holds the key and must sit inside a path the runs are denied (${this.options.denyReadPaths.join(', ')})` }
      }
    }
    if (this.options.profile === 'answer') {
      const grant = claudeExtraDirectoriesGrant(this.options.configDir, this.workdir())
      if (grant !== null) return { ok: false, detail: extraDirectoriesRefusal(grant) }
    }
    if (this.workdir() !== this.options.workdir && !this.warnedHome) {
      this.warnedHome = true
      log.warn(`the run workdir ${this.options.workdir} is your home folder or contains it: runs work in ${this.workdir()} instead. Point the workdir at a folder of its own to choose another.`)
    }
    // A cwd inside the key store is an operator choice the deny rules then
    // make unreadable to the run. Said once, with the fix; the run still
    // starts — the hosted tools do not need the cwd.
    const denied = this.workdirDeniedBy()
    if (denied !== null && !this.warnedWorkdir) {
      this.warnedWorkdir = true
      log.warn(
        `the run workdir ${this.workdir()} is inside ${denied}, which every run's file tools are denied: runs cannot read their own working directory.${this.options.workdirAdvice ? ` ${this.options.workdirAdvice}` : ''}`,
      )
    }
    const uncovered = inexpressibleDenyPaths(this.readDenyPaths())
    if (uncovered.length > 0) {
      const why =
        process.platform === 'win32'
          ? `Claude Code's rule syntax for Windows paths is undocumented, so no read-deny rule is given for ${uncovered.join(', ')}`
          : `no read-deny rule can carry ${uncovered.join(', ')} (a comma or whitespace in the path)`
      if (this.options.inexpressibleDeny === 'refuse') return { ok: false, detail: `${why}: a run could read the key there. Use an identity home whose path has no comma or whitespace (--home).` }
      if (!this.warnedDeny) {
        this.warnedDeny = true
        log.warn(`${why}: runs can read those paths.`)
      }
    }
    if (this.options.mcpConfigPath !== undefined && !fs.existsSync(this.options.mcpConfigPath)) {
      return { ok: false, detail: `the hosted tool config ${this.options.mcpConfigPath} is missing` }
    }
    // Owner-only on creation, as the identity home is. Creation only: an
    // operator's own workspace keeps its permissions.
    const unmade = this.prepareWorkdir()
    if (unmade !== null) return { ok: false, detail: unmade }
    return { ok: true }
  }

  /** `<dir>/<stem>.<run id><ext>`: a file of this run's own beside `file` (the run id reduced to letters, digits and `-`). */
  private static perRun(file: string, runId: string, ext: string): string {
    const stem = path.basename(file, path.extname(file))
    const id = runId.replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'run'
    return path.join(path.dirname(file), `${stem}.${id}${ext}`)
  }

  /**
   * A run's own files for `runId`: an answer run's AgentChat-only tool config
   * (integration path), and every run's identity-line file.
   */
  private runFiles(runId: string): { mcpConfigPath?: string; identityFile?: string } {
    const profile = this.options.profile
    const base = this.options.mcpConfigPath ?? this.options.answerMcp?.file
    return {
      ...(profile === 'answer' && this.options.mcpConfigPath === undefined && this.options.answerMcp !== undefined ? { mcpConfigPath: ClaudeRunner.perRun(this.options.answerMcp.file, runId, '.json') } : {}),
      ...(base !== undefined ? { identityFile: ClaudeRunner.perRun(base, runId, '.identity.md') } : {}),
    }
  }

  /**
   * What this runner's runs are denied reading: the key store, and for an
   * `answer` run also Claude Code's own record of every project
   * (`<config dir>/projects`: transcripts and auto memory). Claude Code lets a
   * run read its project's memory folder even with auto memory off and reads
   * blocked outside the working directories (seen on 2.1.322); a deny rule
   * wins over that.
   */
  readDenyPaths(): string[] {
    return this.options.profile === 'answer' ? [...this.options.denyReadPaths, claudeProjectsDirFor(this.options.configDir)] : [...this.options.denyReadPaths]
  }

  private argsFor(mcpConfigPath: string | undefined, appendSystemPromptFile: string | undefined): string[] {
    return claudeRunArgs(this.options.profile, {
      ...(this.options.asRoot !== undefined ? { asRoot: this.options.asRoot } : {}),
      maxBudgetUsd: (this.options.env ?? process.env)['AGENTCHAT_RUN_MAX_BUDGET_USD'],
      workdir: this.workdir(),
      denyReadPaths: this.readDenyPaths(),
      ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
      ...(appendSystemPromptFile !== undefined ? { appendSystemPromptFile } : {}),
    })
  }

  /**
   * The argv of a run — exported for tests to pin per profile. With a `runId`,
   * that run's own files (an answer run's tool config, the run's identity-line
   * file); without, the configured `answerMcp.file` stands in for an answer
   * run's tool config, and no identity file.
   */
  args(runId?: string, identityLine?: boolean): string[] {
    if (runId === undefined) {
      const mcpConfigPath = this.options.mcpConfigPath ?? (this.options.profile === 'answer' ? this.options.answerMcp?.file : undefined)
      return this.argsFor(mcpConfigPath, undefined)
    }
    const files = this.runFiles(runId)
    return this.argsFor(files.mcpConfigPath ?? this.options.mcpConfigPath, identityLine === true ? files.identityFile : undefined)
  }

  /**
   * The run's environment: no parent session; an answer run loads no CLAUDE.md
   * and no auto memory (`ANSWER_ENV`); no run carries an `AGENTCHAT_API_KEY`
   * the daemon inherited — a run with a shell would hand it to every command,
   * and every run reaches the hosted tools through its MCP entry, never
   * through that variable.
   */
  runEnv(): NodeJS.ProcessEnv {
    const source = this.options.env ?? process.env
    const env = buildClaudeEnv(this.options.configDir, withoutInheritedKey(source))
    return this.options.profile === 'answer' ? { ...env, ...ANSWER_ENV } : env
  }

  /**
   * Does the model answer right now, through this runner's binary, sign-in
   * and environment? One `claude -p` with a fixed prompt and no tool at all
   * (`claudeRuntimeCheckArgs`), in its own empty folder, with no key in its
   * environment and no instruction file or memory in its context; ok only
   * when its JSON result says success with no error (`claudeRuntimeCheckJudge`).
   * Its output is read for that alone and never logged. Never throws.
   */
  async checkRuntime(options: RunPreflightOptions = {}): Promise<RunPreflight> {
    return runRuntimeCheck({
      label: 'claude',
      command: this.command,
      args: claudeRuntimeCheckArgs(this.readDenyPaths()),
      cwd: claudeRuntimeCheckWorkdir(this.options.configDir),
      // No key (runRuntimeCheck takes every key variable out); no instruction file or memory.
      env: { ...this.runEnv(), ...ANSWER_ENV },
      // Exit 0 is not enough: the JSON result must say success with no error.
      judge: claudeRuntimeCheckJudge,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  }

  async start(request: RunRequest): Promise<RunOutcome> {
    const startedAt = Date.now()
    const notStarted = (detail: string): RunOutcome => ({ state: 'not_started', exitCode: null, durationMs: Date.now() - startedAt, detail })
    const answer = this.options.profile === 'answer'
    // An answer run's own AgentChat-only tool config: written for this run, removed after it.
    const answerMcp = answer && this.options.mcpConfigPath === undefined ? this.options.answerMcp : undefined
    if (answer && this.options.mcpConfigPath === undefined && answerMcp === undefined) {
      return notStarted('an answer run needs the AgentChat-only tool config (ClaudeRunnerOptions.answerMcp)')
    }
    // Settings can change while the daemon runs: checked before every answer run, not only at preflight.
    if (answer) {
      const grant = claudeExtraDirectoriesGrant(this.options.configDir, this.workdir())
      if (grant !== null) return notStarted(extraDirectoriesRefusal(grant))
    }
    // The work folder (the desk, with its notes on first use) is there before the run starts in it.
    const unmade = this.prepareWorkdir()
    if (unmade !== null) return notStarted(unmade)
    const files = this.runFiles(request.runId)
    // The run's appended system prompt, one file and one flag: its identity line (answer: it loads no
    // CLAUDE.md; every profile: whatever CLAUDE.md holds, the run is told who it is — a listener's agent
    // is not the one there), then, while the session-start note is in place, its line of facts.
    const systemText = [request.identityLine?.trim(), this.sessionNoteLine()].filter((part): part is string => part !== undefined && part !== null && part.length > 0).join('\n\n')
    const identityFile = systemText.length > 0 ? files.identityFile : undefined
    const written: string[] = []
    const cleanup = (): void => {
      for (const file of written) fs.rmSync(file, { force: true })
    }
    if (answerMcp !== undefined && files.mcpConfigPath !== undefined) {
      const key = answerMcp.apiKey()
      if (key === null) return notStarted('no AgentChat key for the answer run\'s tool config')
      try {
        atomicWriteFile(files.mcpConfigPath, claudeMcpConfig(answerMcp.apiBase, key, answerMcp.clientVersion ?? VERSION), 0o600)
        written.push(files.mcpConfigPath)
      } catch (err) {
        cleanup()
        return notStarted(`could not write the answer run's tool config ${files.mcpConfigPath}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (identityFile !== undefined) {
      try {
        atomicWriteFile(identityFile, `${systemText}\n`, 0o600)
        written.push(identityFile)
      } catch (err) {
        cleanup()
        return notStarted(`could not write the run's appended system prompt ${identityFile}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    try {
      const args = this.argsFor(files.mcpConfigPath ?? this.options.mcpConfigPath, identityFile)
      log.debug(`claude ${args.join(' ')} (prompt on stdin, ${request.kind} run ${request.runId}${request.conversationId !== undefined ? ` for ${request.conversationId}` : ''})`)
      return await spawnRun({
        command: this.command,
        args,
        cwd: this.workdir(),
        env: this.runEnv(),
        stdin: request.prompt,
        budgetMs: request.budgetMs,
        // Stopping SIGTERMs this run's process group instead of orphaning it.
        ...(request.signal ? { signal: request.signal } : {}),
        // The engine records a group invite as offered the moment the process
        // has spawned, so a run cut short still counts as the one offer.
        ...(request.onStarted ? { onStarted: request.onStarted } : {}),
      })
    } finally {
      // Only this run's own files: a late cleanup can never touch another run's.
      cleanup()
    }
  }
}

/** Where a listener keeps the `--mcp-config` file for this preset, inside its identity home. */
export function claudeMcpConfigPath(home: string): string {
  return path.join(home, 'presets', `${CLAUDE_CODE_PRESET}.mcp.json`)
}

export const claudeCodePreset: Preset = {
  name: CLAUDE_CODE_PRESET,
  describeProfile(profile) {
    return describeClaudeProfile(profile)
  },
  describeMcp({ home, apiBase, profile }) {
    return [
      `--mcp-config ${claudeMcpConfigPath(home)} (owner-only): ${CLAUDE_MCP_SERVER_NAME} → ${hostedMcpUrl(apiBase)}, Authorization: Bearer <this home's key>, X-AgentChat-Client: claude-code`,
      profile === undefined || keepsUserMcpServers(profile)
        ? `${profile ?? 'full'}: your other MCP servers load too (the file is not made the only one); this file's ${CLAUDE_MCP_SERVER_NAME} is used in place of a user-scope ${CLAUDE_MCP_SERVER_NAME} (verified); a project- or local-scope one is not covered`
        : '--strict-mcp-config: no other MCP server (user, project or plugin) is loaded in these runs',
    ]
  },
  label: 'Claude Code',
  runtime: 'claude-code',
  // Every run's file tools are denied the identity home.
  serviceEnv: ['CLAUDE_CONFIG_DIR'],
  readsIdentityHome: false,
  async inspect(env = process.env, command = 'claude') {
    const configDir = claudeConfigDirFrom(env)
    const runtime = await inspectClaudeRuntime(configDir, command)
    if (!runtime.ok) return runtime
    const signIn = await claudeSignIn(configDir, command)
    if (signIn.unanswered !== null) return { ok: false, detail: `${runtime.detail}, ${signIn.unanswered}` }
    return signIn.signedIn
      ? { ok: true, detail: `${runtime.detail}, signed in` }
      : { ok: false, detail: `${runtime.detail}, not signed in (run \`claude\` once and sign in)` }
  },
  runner(ctx: PresetContext): RunRunner {
    // A key in the listener's own environment is not handed to its runs.
    const env = withoutInheritedKey(ctx.env ?? process.env)
    const configDir = claudeConfigDirFrom(env)
    const mcpConfigPath = claudeMcpConfigPath(ctx.home)
    // Rewritten for every identity the listener serves: the runs act as THIS agent.
    atomicWriteFile(mcpConfigPath, claudeMcpConfig(ctx.apiBase, ctx.apiKey, ctx.clientVersion ?? VERSION), 0o600)
    return new ClaudeRunner({
      configDir,
      workdir: ctx.workdir,
      ...(ctx.handle !== undefined ? { desk: agentDesk(ctx.handle) } : {}),
      profile: ctx.profile,
      // The listener's home (its key and this file), the user-scope MCP state
      // and an integration's identity home beside it: no run reads a key.
      denyReadPaths: [ctx.home, claudeUserStatePathFor(configDir), path.join(claudeHomeFor(configDir), 'agentchat')],
      mcpConfigPath,
      workdirAdvice: 'Start the listener from a directory outside it, or pass --workdir.',
      // On POSIX a listener's run must not start with its key readable; on
      // Windows no rule exists at all (documented), so it warns.
      inexpressibleDeny: process.platform === 'win32' ? 'warn' : 'refuse',
      ...(ctx.command !== undefined ? { command: ctx.command } : {}),
      env,
    })
  },
}

import type { AnchorLoadNote, AnchorServedLine } from '../anchor/follow.js'
import type { IntegrationClient } from '../client-identity.js'
import type { ServedManual } from '../skill/served-manual.js'
import type { ResolvedIdentity } from './credentials.js'

export type Verdict = 'PASS' | 'WARN' | 'FAIL'

export interface DoctorCheck {
  name: string
  verdict: Verdict
  detail: string
}

/** What the shared `status` hands a host's extra lines: what it already fetched from the served texts (one fetch per command). */
export interface StatusContext {
  identityLine: string | null
  /**
   * The served `identity_line_template` from the same texts, or null when none
   * are in hand: what `readAnchorHandleAt` recognises an unmarked block by, in
   * whatever words the server serves today.
   */
  identityLineTemplate: string | null
  /** The manual the served texts announce (`texts.manual`), or null when none are in hand — what `checkManual` compares the skill file with. */
  manual: ServedManual | null
}

/** What the shared doctor hands a host's extra checks. */
export interface DoctorContext {
  fix?: boolean
  /** The served identity line for this agent, or null when the server could not be reached and nothing is cached. */
  identityLine: string | null
  /** The served `identity_line_template`, or null when none are in hand (see `StatusContext`). */
  identityLineTemplate: string | null
  /** The manual the served texts announce, or null when none are in hand (`--fix` syncs the skill file to it). */
  manual: ServedManual | null
}

/**
 * A placement problem that keeps the agent's runs from having the AgentChat
 * tools: the hosted tool server could not be registered, or a registration
 * this integration did not write stands in its place. The setup verdict says
 * it as `tools_missing`, in the host's words.
 */
export interface PlacementProblem {
  /** What is wrong and what to do, in plain words that name the exact command, or what to ask the person. */
  readonly text: string
  /** The command to run next; absent: `doctor --fix` (or none, when only the person can resolve it). */
  readonly command?: string
  /** Only the person can resolve it (their own registration stands in the way: ask before touching it). */
  readonly needsPerson?: boolean
  /** What to ask the person, when `needsPerson`. */
  readonly ask?: string
  /** The facts, as found. */
  readonly detail?: string
}

/** What `place` (and `extraStatus`) may return instead of bare lines: the lines, and the problem that blocks the tools, or null. */
export interface PlacementReport {
  readonly lines: string[]
  readonly problem: PlacementProblem | null
}

/** Lines, or lines with a placement problem: a host that returns bare lines reports no problem. */
export type PlacementOutput = string[] | PlacementReport

/** A host's lines and problem, whichever shape it returned. */
export function placementReportOf(output: PlacementOutput): PlacementReport {
  return Array.isArray(output) ? { lines: output, problem: null } : { lines: output.lines, problem: output.problem ?? null }
}

/**
 * What `ensureListener` did.
 *
 *   installed  registered now (it was missing, stale, or another release's);
 *   current    already registered and current: nothing was done;
 *   opted_out  the person switched it off (`daemon disable`, `uninstall`): nothing was done;
 *   failed     it could not be registered (`detail` says why).
 */
export interface ListenerEnsure {
  readonly outcome: 'installed' | 'current' | 'opted_out' | 'failed'
  /** The service's name for `installed` / `current` (e.g. `agentchatd-claude-code`); why, for `failed`; null otherwise. */
  readonly detail: string | null
  /**
   * What this registration changed that the person should hear once, one
   * plain line each (a default that moved; a kept switch dropped): printed
   * under the listener line, and in `doctor --fix`'s listener check.
   */
  readonly notes?: readonly string[]
}

/**
 * Everything the shared identity commands need to know about ONE coding agent.
 *
 * This is the seam. The register / login / recover / status / logout / doctor
 * flows are the same everywhere because they are a contract with the AgentChat
 * server; what differs per host is only what is described here. An integration
 * builds one of these and gets the commands back.
 *
 * Note what is NOT here: any way to name a *different* host. A profile
 * describes the caller and nothing else, so a command built from it cannot
 * reach another agent's files. That is the same property the per-repo split
 * gives, kept intact while the flow itself is shared once.
 *
 * The path-ish fields are functions, not strings: `CODEX_HOME` and friends are
 * read per call, and evaluating them at module load would freeze a value the
 * user can still change.
 */
export interface HostProfile {
  /** Human name for output, e.g. `Claude Code`. */
  label: string
  /** Stable machine identifier for `--json`, e.g. `claude-code`. */
  id: string
  /** How this integration names itself to the server: the texts runtime and its own version. */
  client: IntegrationClient
  /** THE identity home for this agent. */
  home(): string
  /**
   * This host's always-loaded instruction file. Absent for a front door whose
   * runtime has none it can place a line in (the `agentchat` listener runs an
   * owner's command): no identity line is placed, checked or removed.
   */
  anchorFile?(): string
  /**
   * For a runtime that reads another file in `anchorFile()`'s place when
   * that one exists: which file it loads now, and whether the identity line
   * it gets there is the served one (`served`, the texts in hand), or null
   * when it loads `anchorFile()`. `status` and `doctor` say it (never a PASS
   * when `ok` is false), and the daemon's follow of the identity line says
   * it too. Nothing writes into that other file: it is the user's.
   */
  anchorLoadNote?(handle: string, served: AnchorServedLine): AnchorLoadNote | null
  /** Exactly what a user types to reach this integration. */
  invocation(): string
  /**
   * The identity block this host places for `handle` from the served identity
   * line (normally `renderAnchorBlock`, the kit's shape with the handle line).
   * Throws when the line does not name the handle; nothing is written then.
   */
  renderAnchor(identityLine: string, handle: string): string
  /**
   * What to call the anchor in output. Defaults to the instruction file's own
   * basename (`CLAUDE.md`, `AGENTS.md`), which is what a user actually looks
   * for on disk.
   */
  anchorLabel?: string
  /**
   * Whether this host is wired up enough for an anchor to mean anything.
   * An integration uses this so it never writes an identity block announcing
   * a phone number before its own placement is actually in place.
   */
  isWired?(): boolean
  /**
   * Place the integration's texts for a freshly established identity: the
   * identity line, the manual, the hosted tool server with the key, and
   * whatever the key's home is on this runtime. Called after register, login
   * and recover (every time the key changes), and by `doctor --fix`.
   * `identityLine` is the served line for this agent (fetched just before,
   * or the cached one), or null when neither could be had — the host then
   * leaves the anchor for `doctor --fix` and says so. `manual` is what the
   * same texts announce (`syncManual` brings the skill file to it), or null.
   * Returns report lines, or the lines with the placement problem that keeps
   * runs from having the AgentChat tools (`PlacementReport`): with a problem,
   * the listener is not registered and the setup verdict is `tools_missing`.
   * When absent, only the anchor is written.
   */
  place?(handle: string, apiKey: string, identityLine: string | null, manual: ServedManual | null): PlacementOutput | Promise<PlacementOutput>
  /**
   * Have this host's listener service — the resident daemon that holds the
   * socket and starts a run when a peer writes — registered and current,
   * unless the person switched it off. Never throws. Called by the shared
   * flow after `place`: register and recover on their code leg, login, and
   * doctor --fix. A host that has it turns its listener on with
   * `<invocation> daemon install`; the shared commands then wait for the
   * listener to connect and say the setup verdict (`Setup: <state> — …`).
   * Absent (a front door with no service of its own to place, such as the
   * `agentchat` CLI): no listener is placed, waited for or judged.
   */
  ensureListener?(): ListenerEnsure | Promise<ListenerEnsure>
  /**
   * The runtime this integration runs inside and its version,
   * `<runtime>/<version>` (`hostIdentityOf(runtime, <its --version output>)`),
   * or null when it cannot be read. Asked once per command (bounded); it is
   * the `host` member of X-AgentChat-Platform and nothing else.
   */
  host?(): string | null | Promise<string | null>
  /**
   * Undo `place` for the identity being signed out: remove the key from the
   * tool server registration and anything else that would still authenticate
   * as the old identity. The anchor is removed by the shared flow. Returns
   * report lines.
   *
   * `identity` is the identity AS IT WAS BEFORE the credential was cleared
   * (its key and API base), or null when there was none: a host recognises
   * its own registration by that key and that server, and guessing either
   * after the fact left a non-default `api_base` entry classified as foreign
   * and the key still registered.
   */
  unplace?(identity: ResolvedIdentity | null): string[]
  /** Host-specific doctor checks, appended after the shared ones. */
  extraDoctorChecks?(context: DoctorContext): DoctorCheck[] | Promise<DoctorCheck[]>
  /**
   * Host-specific `status` lines (placement, probes), printed after the shared
   * ones in text mode. The served identity line and manual come along so the
   * host does not fetch `/v1/texts` a second time. May return the lines with
   * the placement problem its checks found (`PlacementReport`), which the
   * setup verdict says as `tools_missing`.
   */
  extraStatus?(context: StatusContext): PlacementOutput | Promise<PlacementOutput>
  /** Extra lines printed after a successful logout. */
  logoutHints?(): string[]
}

/** The label to use for this host's anchor in user-facing output. */
export function anchorLabelOf(profile: HostProfile): string {
  if (profile.anchorLabel !== undefined) return profile.anchorLabel
  if (profile.anchorFile === undefined) return 'identity line'
  const file = profile.anchorFile()
  const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
  return slash >= 0 ? file.slice(slash + 1) : file
}

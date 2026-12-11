import * as path from 'node:path'
import * as fs from 'node:fs'
import type { integration as kit } from 'agentchatme'
import { log } from '../util/log.js'
import { acquireLeaderLock } from '../daemon/leader-lock.js'
import { acquireAgentLock, agentLockPath, agentLockRefusal, clearStandby, markStandby, standbyWaiting } from '../daemon/agent-lock.js'
import type { Lease, LeaseOptions } from '../util/lease.js'
import type { DaemonConfig } from '../daemon/config.js'
import { resolveIdentity, credentialsPath, envKeyConflict } from '../identity/credentials.js'
import { resolveDaemonConfig } from '../daemon/config.js'
import { idle } from '../daemon/health.js'
import type { IntegrationClient } from '../client-identity.js'
import { Integration, PREFLIGHT_DEADLINE_MS, RUNTIME_RECHECK_MS, withDeadline } from './integration.js'
import { INTEGRATION_ENV, INTEGRATION_ENV_LEGACY, INTEGRATION_ENV_LEGACY_REMOVAL, integrationDisabledBy, resolveRunBudgetMs, resolveRunProfile, type RunProfile } from './profile.js'
import { isRunnerFactory, type RunRunner, type RunnerSource } from './runner.js'
import { runWorkdirFor, type RunWorkdir } from './desk.js'
import { writeIntegrationStatus, type IntegrationRunsFailing, type IntegrationStandby, type IntegrationStatus, type IntegrationUnservable } from './status.js'
import type { ManualPointer } from '../skill/manual.js'
import type { AnchorLoadNote, AnchorServedLine } from '../anchor/follow.js'
import { createListenerReporter, describeListenerStopped, ensureListenerInstanceId, listenerReportStatusOf, reportListenerStopped, type ListenerReportTiming } from './listener-report.js'
import type { RecheckTimers } from './failing-recheck.js'

// ─── The resident supervisor ────────────────────────────────────────────────
//
// This process is RESIDENT. It is registered as a service when the integration
// is installed, and from then on it simply exists — whether or not anyone has
// signed in. Installation and authentication are different lifecycles (the
// shape every comparable daemon uses: tailscaled runs before `tailscale up`,
// and logging out idles it rather than uninstalling it).
//
//   no credentials              → idle. No socket, no retries, no CPU. Just watch.
//   credentials                 → connect and wake.
//   credentials change          → follow them.
//   AGENTCHAT_INTEGRATION=off   → stay resident, hold nothing, wake nothing.
//
// A refused key is not this loop's case: the SDK's client stays up in
// `blocked` and tries a fresh hello every 10–15 minutes (`status` reads
// `socket blocked` meanwhile), so a rotated-back key or a reinstated account
// reconnects on its own, and a different key is simply a credential change.
//
// The only thing that removes this process is an explicit `daemon disable`.
//
// SIGTERM/SIGINT (launchd/systemd stop, Ctrl-C) interrupts a run in flight:
// the integration SIGTERMs the run's process group and this process waits up
// to SHUTDOWN_GRACE_MS for it before exiting. A daemon that exited at once
// left the detached run orphaned, and the restarted daemon's connect found
// the same tray and started a second run beside it.
//
// The listener report (contract v1 §3.13, `listener-report.ts`): one reporter
// per identity, made when this home takes the agent lock and kept across its
// start retries, so a runtime that keeps failing its preflight is one
// `not_ready` (re-sent every 30 minutes by the kit), not one per retry. (Each
// retry takes the agent lock and gives it back when the preflight fails, so
// that report goes out while this home waits with the lock free: it was
// decided while it held it, and nothing else holds it meanwhile, or the next
// retry finds that and drops the reporter.) It is stopped, with nothing sent,
// as soon as another listener serves the agent or this home lets it go: a
// standby, a give-up, a lost lock, a new identity, and a shutdown (at the
// signal, not when the loop next looks). The integration's re-check while
// runs fail goes with it: only the home that holds the agent re-checks.
// SIGTERM is a service stop or a reboot, never an uninstall: `stopped` is
// sent only by the commands that end the listener on purpose
// (`reportListenerStopped`), and by a daemon that starts switched off
// (`AGENTCHAT_INTEGRATION=off`): once per identity in this process, from
// when it finds one in its home (up to five attempts over about five
// minutes, for a network that is not up yet at boot, until AgentChat takes
// it), so the agent reads as switched off rather than as a computer that is
// off. It is skipped where it always is: no key the home holds, no listener
// id there (AgentChat never knew this listener), another live home holding
// the agent.

/** How often to re-read the identity. A `stat`; the watcher usually beats it. */
const POLL_MS = 5_000
/** How often the watcher flag is consulted while waiting out a poll. */
const TICK_MS = 250
/** Ceiling for retry backoff when the runtime simply is not usable yet. */
const MAX_BACKOFF_MS = 5 * 60_000
/** While another daemon serves this agent: how often to look whether it still does (and rewrite the status file, so it never reads as a daemon that is down). */
const STANDBY_POLL_MS = 30_000
/** After giving the agent up because this home could not serve it: when to check again (the runtime; then the lease). */
const UNSERVABLE_RECHECK_MS = 60_000
/** A home whose key the server refused tries again this much later (a new hello with the same key). */
const BLOCKED_RETRY_MS = 5 * 60_000
/**
 * While nothing is served (signed out, switched off, a start that keeps
 * failing under its backoff), the status file is still rewritten this often:
 * `status` and `doctor` take a file older than 3 minutes for a daemon that is
 * down, and a backoff runs to 5.
 */
const OFF_STATUS_REFRESH_MS = 30_000
/**
 * How long a shutdown waits for an interrupted run to end before the process
 * exits. The runner SIGTERMs the run's process group at once and SIGKILLs 5 s
 * later, so this is normally over in well under a second. Below launchd's
 * `ExitTimeOut` (15 s in the plist this package writes).
 */
const SHUTDOWN_GRACE_MS = 10_000
/**
 * A daemon switched off tells AgentChat so (`stopped`) in up to this many
 * attempts, at about these times after it finds the identity: a network
 * that is not up yet at boot gets five minutes. Each wait is measured from
 * the end of the attempt before, so a machine that slept through them tries
 * once, not all at once.
 */
export const SWITCHED_OFF_REPORT_AT_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 300_000]
const MAX_LOG_BYTES = 5 * 1024 * 1024
const KEEP_LOG_BYTES = 1024 * 1024

export interface RunIntegrationOpts {
  /** THE identity home for the agent this daemon serves. */
  home: string
  /** How to start one headless run: a runner, or a factory that builds one per identity (`RunnerFactory`). */
  runner: RunnerSource
  /** How this integration names itself to the server: the texts runtime and its own version. */
  client: IntegrationClient
  /**
   * The one pointer line a run prompt ends with: how THIS runtime reaches its
   * copy of the manual. A function of the manual's address
   * (`(url) => manualPointer(location, url)`) is called for each run with the
   * address the served texts announce, so the line follows them; a plain
   * string is used as it is.
   */
  manualPointer: ManualPointer
  /**
   * The skill file that follows the served manual (`<skills dir>/agentchat/SKILL.md`):
   * whenever the texts in hand announce a version the file does not carry, the
   * announced manual is downloaded, checked and written over it. Absent, the
   * daemon leaves the manual to the CLI's install and `doctor --fix`.
   */
  manualPath?: string
  /**
   * The host's always-loaded instruction file (the one install places the
   * identity line in): whenever the served texts change, this agent's own
   * identity block there is brought to the served line — never created where
   * there is none, never one that is another agent's, the setup offer, or
   * edited by hand (`followIdentityAnchor`). Absent, the block is left to the
   * CLI's install and `doctor --fix`.
   */
  anchorPath?: string
  /** Which file the runtime loads in `anchorPath`'s place, and whether its identity line is the served one, or null (see `IntegrationOptions.anchorLoadNote`). */
  anchorLoadNote?: (handle: string, served: AnchorServedLine) => AnchorLoadNote | null
  /**
   * Where runs work: a folder, or how to find one for the agent served
   * (`runWorkdirOf`: `AGENTCHAT_RUN_CWD`, else the agent's desk, named by its
   * handle). The integration decides; this package never derives one.
   */
  workdir: RunWorkdir
  /** Defaults to `AGENTCHAT_RUN_PROFILE` (`resolveRunProfile`: unset is `full`, a value that names no profile is `answer`). */
  profile?: RunProfile
  /** Defaults to `AGENTCHAT_RUN_BUDGET_MS`, then 50 minutes. */
  budgetMs?: number
  /** Ends the loop (tests). Production runs until SIGTERM/SIGINT. */
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  /** Test seam: what a signal-initiated shutdown calls last. Defaults to `process.exit`. */
  exit?: (code: number) => void
  /**
   * Serve only the agent the home's `credentials` hold, never one of
   * `AGENTCHAT_API_KEY` (default false: an exported key stands in for a home
   * that holds none; it never replaces a key the home holds). The `agentchat`
   * listener sets it.
   */
  credentialsFromHomeOnly?: boolean
  /** See `IntegrationOptions.dismissIgnoredInvites` (default true). */
  dismissIgnoredInvites?: boolean
  /** See `IntegrationOptions.conversationRuns` (default true: one run per conversation whenever the served texts allow it). */
  conversationRuns?: boolean
  /** Test seam: while serving, how often to look again (5 s; the backoff after failed starts grows from it). */
  pollMs?: number
  /** Test seam: the loop's own tick, how soon it notices a nudge (250 ms). */
  tickMs?: number
  /** Test seams: `IntegrationOptions.quietMs`, `maxMs` and `paceMs` (when a wake's run starts). */
  quietMs?: number
  maxMs?: number
  paceMs?: number
  /** Test seam: while another daemon serves this agent, how often to look again (30 s). */
  standbyPollMs?: number
  /** Test seam: `IntegrationOptions.runtimeRecheckMs`. */
  runtimeRecheckMs?: number
  /** Test seam: after giving the agent up, when to look again (60 s; 5 min after a refused key). */
  unservableRecheckMs?: number
  /** Test seam: the agent and home leases' timing (`LeaseOptions`). */
  lease?: LeaseOptions
  /** Test seam: how long a give-up recheck waits for the runtime's preflight (`PREFLIGHT_DEADLINE_MS`). */
  preflightDeadlineMs?: number
  /** Test seam: the listener reporter's timing (the kit's defaults otherwise: a second's coalescing, a minute between attempts). */
  listenerReportTiming?: ListenerReportTiming
  /** Test seam: while nothing is served, how often the status file is rewritten (30 s). */
  offStatusRefreshMs?: number
  /** Test seams: `IntegrationOptions.runsFailingRecheckMs` and `recheckTimers` (the re-check while runs fail). */
  runsFailingRecheckMs?: readonly number[]
  recheckTimers?: RecheckTimers
  /** Test seam: when a daemon switched off tries its `stopped` report (`SWITCHED_OFF_REPORT_AT_MS`). */
  switchedOffReportAtMs?: readonly number[]
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Sleep `ms`, or less if `signal` fires (a stop is never held for a tick). */
function sleepUnless(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * Identity fingerprint: changes when the user signs out, signs in, or swaps to
 * a different agent. Comparing it is how the supervisor notices without caring
 * why.
 */
function fingerprint(home: string, envKey: boolean): string | null {
  const id = resolveIdentity(home, { envKey })
  return id === null ? null : `${id.apiKey}:${id.handle ?? ''}`
}

/** Bound launchd's append-only file without losing the most recent diagnosis. */
function boundDaemonLog(home: string): void {
  const file = path.join(home, 'daemon.log')
  try {
    const size = fs.statSync(file).size
    if (size <= MAX_LOG_BYTES) return
    const fd = fs.openSync(file, 'r')
    try {
      const keep = Buffer.alloc(Math.min(KEEP_LOG_BYTES, size))
      fs.readSync(fd, keep, 0, keep.length, size - keep.length)
      fs.writeFileSync(
        file,
        `[agentchat:info] older daemon log output truncated at ${new Date().toISOString()}\n${keep.toString('utf-8')}`,
      )
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    /* absent/unreadable log is not a runtime failure */
  }
}

/** The agent is served by another daemon (or this home waits to serve again): not a failure, no backoff. */
class StandbyError extends Error {}

/** A home that gave its agent up because it could not serve it, and when it looks again. */
interface Unservable {
  readonly kind: IntegrationUnservable['reason']
  readonly detail: string
  readonly since: string
  readonly retryAt: number
  readonly runsFailing: IntegrationRunsFailing | null
}

/**
 * Run the integration daemon. Returns only on a condition that makes running
 * pointless — another daemon already holding this home's lock — or when
 * `signal` aborts (tests).
 */
export async function runIntegration(opts: RunIntegrationOpts): Promise<number> {
  const home = path.resolve(opts.home)
  const workdir = opts.workdir
  const env = opts.env ?? process.env
  const profile = opts.profile ?? resolveRunProfile(env)
  const budgetMs = opts.budgetMs ?? resolveRunBudgetMs(env)
  boundDaemonLog(home)

  // A resident service's output goes to a log file nobody sees until something
  // is wrong, and an empty log is useless for "is the integration working?".
  if (process.env['AGENTCHAT_LOG_LEVEL'] === undefined) process.env['AGENTCHAT_LOG_LEVEL'] = 'info'

  // Wakes the loop's wait early (a credential change, a lost lock).
  let nudged = false
  // Stops checks in flight (a give-up recheck's probes) when the daemon stops.
  const stopChecks = new AbortController()
  // A signal aborted already fires no event: stopped from the start.
  if (opts.signal?.aborted === true) stopChecks.abort()
  else opts.signal?.addEventListener('abort', () => stopChecks.abort(), { once: true })

  /** The listener report for the identity this home serves (its fingerprint), while this home holds the agent or retries its start. */
  let listener: { readonly fp: string; readonly reporter: kit.ListenerReporter } | null = null
  /** This home's listener id: made on the first report; null when the home cannot keep one (then nothing is reported). */
  let instanceId: string | null | undefined
  /** Stop reporting, sending nothing (a report under way is abandoned): this home does not hold the agent now. */
  const dropListener = (): void => {
    listener?.reporter.stop()
    listener = null
  }
  /** The reporter for this identity: the one kept across its start retries, or a new one. */
  const listenerFor = async (cfg: DaemonConfig, fp: string): Promise<kit.ListenerReporter | null> => {
    if (listener !== null && listener.fp === fp) return listener.reporter
    dropListener()
    if (instanceId === undefined) instanceId = await ensureListenerInstanceId(home)
    // A shutdown that came meanwhile reports nothing.
    if (instanceId === null || shuttingDown) return null
    const reporter = createListenerReporter({
      apiKey: cfg.apiKey,
      apiBase: cfg.apiBase,
      client: opts.client,
      instanceId,
      ...(opts.listenerReportTiming !== undefined ? { timing: opts.listenerReportTiming } : {}),
    })
    listener = { fp, reporter }
    return reporter
  }

  // Taken for the PROCESS, not for a connection: one resident daemon per
  // identity home, signed in or not. A lease: should another daemon ever take
  // it (this one stalled past the lease), this one stands down and exits now.
  // Taking it, a held lease is watched for the stale window plus a renewal
  // (`acquireLeaderLock`): a lease whose pid was reused is taken over here,
  // not refused into a service restart that would look at it afresh, for ever.
  const lock = await acquireLeaderLock(home, { ...(opts.lease ?? {}), signal: stopChecks.signal })
  if (lock === null) return 1
  let homeLost: string | null = null
  /** The integration being started, before it is `live`: a lost lock stops it too. */
  let starting: Integration | null = null
  lock.onLost((why) => {
    homeLost = why
    nudged = true
    // At once, not at the loop's next tick: no wake may start a run meanwhile, and nothing is reported.
    dropListener()
    starting?.stop()
    live?.stop()
    log.error(`lost this home's daemon lock (${why}) — another daemon serves ${home} now; this one exits`)
  })

  const envKey = opts.credentialsFromHomeOnly !== true
  const identityOf = () => resolveIdentity(home, { envKey })
  // Said once: the daemon serves the agent its home names, never the exported key's.
  const split = envKeyConflict(home, process.env)
  if (split !== null) log.warn(`${split}; this daemon serves the agent of ${credentialsPath(home)} — unset AGENTCHAT_API_KEY where it runs`)
  const disabledBy = integrationDisabledBy(env)
  const disabled = disabledBy !== null
  let live: Integration | null = null
  let liveFingerprint: string | null = null
  let observedFingerprint: string | null = null
  /** Consecutive start failures, for backoff. Reset on success or on a new credential. */
  let failures = 0
  let lastFailure: string | null = null
  let shuttingDown = false
  /** Switched off: the identities AgentChat is told so (`stopped`), once each in this process. */
  const toldSwitchedOff = new Set<string>()
  const identityKey = (identity: { readonly apiKey: string; readonly handle: string | null }): string => `${identity.apiKey}:${identity.handle ?? ''}`
  /**
   * Switched off with an identity in the home: AgentChat is told this
   * listener is off on purpose (`stopped`), once per identity in this
   * process, never again on a later poll. Up to
   * `SWITCHED_OFF_REPORT_AT_MS.length` bounded attempts (one at a time,
   * unref'd timers, never a throw, never waited on), ending at the first
   * that AgentChat takes or `reportListenerStopped` skips (no key the home
   * holds, no listener id there, another live home holding the agent), at a
   * stop or SIGTERM, or when the home names another identity (that one is
   * told on its own).
   */
  const tellSwitchedOff = (): void => {
    const identity = identityOf()
    if (identity === null) return
    const told = identityKey(identity)
    if (toldSwitchedOff.has(told)) return
    toldSwitchedOff.add(told)
    const at = opts.switchedOffReportAtMs ?? SWITCHED_OFF_REPORT_AT_MS
    let attempts = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const cancel = (): void => {
      if (timer !== null) clearTimeout(timer)
      timer = null
    }
    const done = (): void => {
      cancel()
      stopChecks.signal.removeEventListener('abort', cancel)
    }
    const armNext = (): void => {
      if (attempts >= at.length || stopChecks.signal.aborted) return done()
      const waitMs = Math.max(0, (at[attempts] ?? 0) - (at[attempts - 1] ?? 0))
      timer = setTimeout(attempt, waitMs)
      timer.unref?.()
    }
    const attempt = (): void => {
      timer = null
      const now = identityOf()
      if (shuttingDown || stopChecks.signal.aborted || now === null || identityKey(now) !== told) return done()
      attempts += 1
      void reportListenerStopped({ home, client: opts.client, identity: now }).then((result) => {
        if (shuttingDown || stopChecks.signal.aborted) return done()
        const line = describeListenerStopped(result)
        if (result.outcome === 'failed' && attempts < at.length) {
          const waitS = Math.round(((at[attempts] ?? 0) - (at[attempts - 1] ?? 0)) / 1000)
          log.info(`${line ?? 'listener: could not tell AgentChat it stopped'} — attempt ${attempts} of ${at.length}, trying again in ${waitS} s`)
          return armNext()
        }
        if (result.outcome === 'reported') log.info(`${line} (${disabledBy ?? INTEGRATION_ENV}=off)`)
        else if (line !== null) log.warn(`${line} — ${attempts} attempt(s), not tried again by this process`)
        done()
      })
    }
    stopChecks.signal.addEventListener('abort', cancel, { once: true })
    armNext()
  }
  /** The agent lock (one agent, one listener), held for as long as an integration is live. */
  let agentLock: Lease | null = null
  /** Set by the lease when a renewal finds it no longer this process's: stand down at once. */
  let agentLost: string | null = null
  /** Another daemon serves this agent: who, for status. */
  let standby: IntegrationStandby | null = null
  /** This home gave the agent up because it could not serve it; when to look again. */
  let unservable: Unservable | null = null
  /** The runner the last integration used: what checks the runtime while this home waits to serve again. */
  let lastRunner: RunRunner | null = null
  /** The resolved identity for the current credential: an env-key standby does not ask /v1/agents/me on every poll. */
  let cachedCfg: { fp: string; cfg: DaemonConfig } | null = null
  /** The agent lock's file (for the standby marker beside it), once the identity is known. */
  let agentLockFile: string | null = null
  /** The runner for the current identity, built once: what a standby checks, and what serves when it takes over. */
  let prepared: { fp: string; runner: RunRunner } | null = null
  /** A standby's last check of its own runtime (it offers to take over failing runs only while that passes). */
  let standbyCheck: { fp: string; ok: boolean; detail: string | null; at: number } | null = null
  const runnerFor = (cfg: DaemonConfig, fp: string): RunRunner => {
    if (prepared === null || prepared.fp !== fp) prepared = { fp, runner: isRunnerFactory(opts.runner) ? opts.runner.create(cfg) : opts.runner }
    return prepared.runner
  }
  /** The runtime's own preflight: bounded, and stopped with the daemon. */
  const preflightOf = async (runner: RunRunner): Promise<{ ok: boolean; detail?: string }> => {
    const deadlineMs = opts.preflightDeadlineMs ?? PREFLIGHT_DEADLINE_MS
    return withDeadline(runner.preflight({ signal: stopChecks.signal }), deadlineMs, () => ({ ok: false, detail: `preflight did not answer within ${Math.round(deadlineMs / 1000)} s` })).catch(
      (err: unknown) => ({ ok: false, detail: `preflight threw: ${err instanceof Error ? err.message : String(err)}` }),
    )
  }
  const releaseAgent = (): void => {
    agentLock?.release()
    agentLock = null
    agentLost = null
  }
  const stopWaiting = (): void => {
    if (agentLockFile !== null) clearStandby(agentLockFile, home)
  }
  /** Lock renewals that failed, for status: the home lock's and the agent lock's. */
  const leaseErrors = (): NonNullable<IntegrationStatus['lease_errors']> | null => {
    const count = lock.renewErrors + (agentLock?.renewErrors ?? 0)
    return count === 0 ? null : { count, last: agentLock?.lastRenewError ?? lock.lastRenewError }
  }

  /** The status file's `workdir` while nothing is served: the folder, or the agent's desk once its handle is known (none for a handle that names no folder). */
  const workdirField = (handle: string | null): { workdir?: string } => {
    if (typeof workdir === 'string') return { workdir: path.resolve(workdir) }
    if (handle === null) return {}
    try {
      return { workdir: runWorkdirFor(workdir, handle) }
    } catch {
      return {}
    }
  }
  /** When the status file was last written while nothing is served (the refresh while waiting writes it again). */
  let offStatusAt = 0
  const offStatus = (handle: string | null): void => {
    offStatusAt = Date.now()
    writeIntegrationStatus(home, {
      version: 2,
      updated_at: new Date().toISOString(),
      pid: process.pid,
      runtime: opts.runner.name,
      runtime_label: opts.runner.label ?? null,
      handle,
      profile,
      profile_line: prepared?.runner.profileLine ?? opts.runner.profileLine ?? null,
      // The agent's work folder once it is known (its desk is named by its handle).
      ...workdirField(handle),
      socket: disabled ? 'off' : 'idle',
      wakes: 0,
      wakes_absorbed: 0,
      invites: 0,
      runs_started: 0,
      runs_ok: 0,
      runs_failed: 0,
      runs_timed_out: 0,
      runs_not_started: 0,
      runs_skipped_empty: 0,
      last_run: null,
      retry_rung: 0,
      retry_due_at: null,
      last_error: lastFailure,
      texts: null,
      standby,
      runs_failing: unservable?.runsFailing ?? null,
      unservable: unservable === null ? null : { reason: unservable.kind, detail: unservable.detail, since: unservable.since, retry_at: new Date(unservable.retryAt).toISOString() },
      lease_errors: leaseErrors(),
      listener_report: listenerReportStatusOf(listener?.reporter),
    })
  }

  const disconnect = (why: string): void => {
    // This home stops serving the identity: nothing more is reported for it.
    dropListener()
    if (live === null) return
    log.info(`${why} — disconnecting (a run in flight is interrupted), staying resident`)
    live.stop()
    live = null
    liveFingerprint = null
    releaseAgent()
    idle(home)
  }

  // The loop notices `shuttingDown` within a tick and takes the one exit path
  // below: stop the integration, give an interrupted run its grace, release, exit.
  const shutdown = (sig: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    stopChecks.abort()
    // Nothing more is reported from here, a report under way included (and no re-check while runs fail starts).
    dropListener()
    log.info(`${sig} — shutting down`)
  }
  const onSigint = (): void => shutdown('SIGINT')
  const onSigterm = (): void => shutdown('SIGTERM')
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)

  // Best-effort accelerator so signing in connects in about a second instead of
  // waiting out a poll. fs.watch is unreliable on some filesystems, so the poll
  // below is the real guarantee and this is pure upside.
  try {
    fs.mkdirSync(home, { recursive: true })
    const watcher = fs.watch(home, (_event, filename) => {
      if (filename === null || String(filename).startsWith('credentials')) nudged = true
    })
    watcher.on('error', (err) => {
      log.warn(`credential watcher unavailable; polling instead: ${String(err)}`)
      try {
        watcher.close()
      } catch {
        /* already closed */
      }
    })
    watcher.unref()
  } catch {
    /* polling covers it */
  }

  log.info(`integration resident for ${home} (${credentialsPath(home)}) — ${opts.client.runtime} ${opts.client.version}`)
  if (disabled) {
    log.info(`${disabledBy}=off — holding no socket and starting no run; the hosted tools and the manual still work in every session`)
    if (disabledBy === INTEGRATION_ENV_LEGACY) {
      log.warn(`${INTEGRATION_ENV_LEGACY} is the old name of ${INTEGRATION_ENV} (agent contract v1 schedules its removal for ${INTEGRATION_ENV_LEGACY_REMOVAL}); set ${INTEGRATION_ENV}=off instead`)
    }
  }
  idle(home)
  offStatus(null)

  for (;;) {
    if (shuttingDown || opts.signal?.aborted) break
    const fp = fingerprint(home, envKey)
    const identityChanged = fp !== observedFingerprint
    if (homeLost !== null) break
    if (identityChanged) {
      disconnect(fp === null ? 'signed out' : 'identity changed')
      observedFingerprint = fp
      failures = 0
      lastFailure = null
      stopWaiting()
      standby = null
      unservable = null
      cachedCfg = null
      agentLockFile = null
      if (fp === null || disabled) offStatus(fp === null ? null : identityOf()?.handle ?? null)
    }

    if (fp === null) {
      // Signed out, or never signed in. Idle.
    } else if (disabled) {
      // Signed in, switched off. Resident, holding nothing; AgentChat is told once.
      tellSwitchedOff()
    } else if (live !== null && fp === liveFingerprint) {
      // Serving. Stand down at once if the agent lock is no longer ours, and
      // give the agent up while this home cannot serve it — so a healthy
      // listener for the same agent (a standby) can take over.
      const health = live.health()
      if (agentLost !== null) {
        const why = agentLost
        disconnect(`the agent lock is no longer this home's (${why})`)
        lastFailure = `@${cachedCfg?.cfg.handle ?? '?'}: ${why}; another listener serves this agent now`
      } else if (!health.ok) {
        const handle = cachedCfg?.cfg.handle ?? '?'
        const kind: Unservable['kind'] = health.runsFailing === null ? 'key_refused' : 'runs_failing'
        // A refused key cannot serve at all: given up whatever waits. Failing
        // runs are given up only to a healthy listener that is actually
        // waiting; a lone install keeps its socket — wakes keep arriving, are
        // counted and start runs (each the quickest way back).
        if (kind === 'key_refused' || (agentLockFile !== null && standbyWaiting(agentLockFile, home))) {
          const retryMs = opts.unservableRecheckMs ?? (kind === 'key_refused' ? BLOCKED_RETRY_MS : UNSERVABLE_RECHECK_MS)
          unservable = { kind, detail: health.reason, since: new Date().toISOString(), retryAt: Date.now() + retryMs, runsFailing: health.runsFailing }
          disconnect(`this home cannot serve @${handle} (${health.reason}): giving it up to ${kind === 'key_refused' ? 'any healthy listener' : 'the healthy listener waiting for it'}`)
          lastFailure = `this home cannot serve @${handle}: ${health.reason}. It holds no socket and starts no run while another listener can serve @${handle}; it looks again every ${Math.round(retryMs / 1000)} s${kind === 'runs_failing' ? ' (the runtime checked first: a check that passes clears this)' : ' (signing in again here clears this at once)'}, and takes @${handle} back whenever no other listener holds it.`
          log.warn(lastFailure)
          offStatus(handle)
        }
      }
    } else if (live === null) {
      try {
        // Not before its time: a home that gave the agent up retries on its own clock.
        if (unservable !== null && Date.now() < unservable.retryAt) throw new StandbyError(unservable.detail)
        const waiting: Unservable | null = unservable
        if (waiting !== null && waiting.kind === 'runs_failing' && lastRunner !== null) {
          // Runs were failing: the runtime is checked first (bounded, stopped with the daemon).
          const before: Unservable = waiting
          const checker = lastRunner
          const pre = await preflightOf(checker)
          standbyCheck = { fp, ok: pre.ok, detail: pre.ok ? null : `${checker.name}: ${pre.detail ?? 'its check failed'}`, at: Date.now() }
          if (shuttingDown || opts.signal?.aborted) throw new StandbyError('stopping')
          if (pre.ok) unservable = null
          else unservable = { ...before, detail: `runs failing: ${checker.name}: ${pre.detail ?? 'its check failed'}`, retryAt: Date.now() + (opts.unservableRecheckMs ?? UNSERVABLE_RECHECK_MS) }
        }
        if (cachedCfg === null || cachedCfg.fp !== fp) cachedCfg = { fp, cfg: await resolveDaemonConfig({ home, workdir, client: opts.client, envKey }) }
        const cfg = cachedCfg.cfg
        agentLockFile = agentLockPath({ apiBase: cfg.apiBase, handle: cfg.handle })
        // One agent, one listener: a daemon in another home that already
        // serves this agent keeps it; this one stands by (no socket, no run)
        // and takes over when that one stops or gives it up. The lock folder
        // comes from the process environment only: a service and a shell for
        // the same user agree on it, whatever switches `env` carries.
        const attempt = await acquireAgentLock({ apiBase: cfg.apiBase, handle: cfg.handle, home }, process.env, { ...(opts.lease ?? {}), signal: stopChecks.signal })
        if (shuttingDown || opts.signal?.aborted) {
          if (attempt.ok) attempt.lease.release()
          throw new StandbyError('stopping')
        }
        if (!attempt.ok) {
          const current: Unservable | null = unservable
          if (current !== null) {
            // Still unable to serve, and another listener holds the agent: wait, without saying it is healthy.
            unservable = { ...current, retryAt: Date.now() + (opts.unservableRecheckMs ?? (current.kind === 'key_refused' ? BLOCKED_RETRY_MS : UNSERVABLE_RECHECK_MS)) }
            throw new StandbyError(current.detail)
          }
          standby = { home: attempt.holder?.home ?? null, pid: attempt.holder?.pid ?? null, since: attempt.holder?.acquired_at ?? null }
          // A standby says it is waiting — so a holder whose runs fail hands the
          // agent over — only while its own runtime checks out: one that could
          // not serve either must not leave the agent with no socket at all.
          const recheckMs = opts.runtimeRecheckMs ?? RUNTIME_RECHECK_MS
          if (standbyCheck === null || standbyCheck.fp !== fp || Date.now() - standbyCheck.at >= recheckMs) {
            const runner = runnerFor(cfg, fp)
            const pre = await preflightOf(runner)
            if (shuttingDown || opts.signal?.aborted) throw new StandbyError('stopping')
            standbyCheck = { fp, ok: pre.ok, detail: pre.ok ? null : `${runner.name}: ${pre.detail ?? 'its check failed'}`, at: Date.now() }
          }
          if (standbyCheck.ok) markStandby(attempt.path, home)
          else clearStandby(attempt.path, home)
          const refusal = agentLockRefusal({ handle: cfg.handle, home }, attempt.holder, attempt.path)
          const msg = standbyCheck.ok
            ? refusal
            : `${refusal} Its own runtime does not check out (${standbyCheck.detail ?? 'its check failed'}), so it does not offer to take over from a holder whose runs fail.`
          if (msg !== lastFailure) log.warn(msg)
          lastFailure = msg
          throw new StandbyError(msg)
        }
        stopWaiting()
        if (standby !== null) log.info(`@${cfg.handle}: the other listener stopped; this one serves the agent now`)
        if (unservable !== null) log.info(`@${cfg.handle}: no other listener holds the agent; this home serves it again (${unservable.detail})`)
        standby = null
        unservable = null
        const lease = attempt.lease
        agentLock = lease
        lease.onLost((why) => {
          if (agentLock !== lease) return
          agentLost = why
          nudged = true
          // At once, not at the loop's next tick: no wake may start a run meanwhile, and the listener that holds the agent now is the one that reports.
          dropListener()
          starting?.stop()
          live?.stop()
        })
        // This home holds the agent: it reports (the reporter kept across start retries for this identity).
        const listenerReport = await listenerFor(cfg, fp)
        const runner = runnerFor(cfg, fp)
        lastRunner = runner
        const candidate = new Integration({
          cfg,
          runner,
          client: opts.client,
          manualPointer: opts.manualPointer,
          ...(opts.manualPath !== undefined ? { manualPath: opts.manualPath } : {}),
          ...(opts.anchorPath !== undefined ? { anchorPath: opts.anchorPath } : {}),
          ...(opts.anchorLoadNote !== undefined ? { anchorLoadNote: opts.anchorLoadNote } : {}),
          profile,
          budgetMs,
          ...(opts.dismissIgnoredInvites !== undefined ? { dismissIgnoredInvites: opts.dismissIgnoredInvites } : {}),
          ...(opts.conversationRuns !== undefined ? { conversationRuns: opts.conversationRuns } : {}),
          ...(opts.runtimeRecheckMs !== undefined ? { runtimeRecheckMs: opts.runtimeRecheckMs } : {}),
          ...(opts.quietMs !== undefined ? { quietMs: opts.quietMs } : {}),
          ...(opts.maxMs !== undefined ? { maxMs: opts.maxMs } : {}),
          ...(opts.paceMs !== undefined ? { paceMs: opts.paceMs } : {}),
          ...(opts.runsFailingRecheckMs !== undefined ? { runsFailingRecheckMs: opts.runsFailingRecheckMs } : {}),
          ...(opts.recheckTimers !== undefined ? { recheckTimers: opts.recheckTimers } : {}),
          ...(listenerReport !== null ? { listenerReport } : {}),
          statusExtra: () => ({ lease_errors: leaseErrors() }),
        })
        starting = candidate
        try {
          await candidate.start()
        } finally {
          starting = null
        }
        // The lock lost while it started: it was stopped; never serve on a lock that is not ours.
        if (agentLost !== null || homeLost !== null) {
          candidate.stop()
          throw new StandbyError(`the agent lock is no longer this home's (${agentLost ?? homeLost})`)
        }
        live = candidate
        liveFingerprint = fp
        failures = 0
        lastFailure = null
      } catch (err) {
        releaseAgent()
        live = null
        liveFingerprint = null
        if (err instanceof StandbyError) {
          // Another listener holds the agent, this home waits to serve again,
          // or it is stopping: it reports nothing.
          dropListener()
          // Standing by, or waiting to serve again: the status file is rewritten
          // every poll, so `status` never reads it as a daemon that is down.
          offStatus(cachedCfg?.cfg.handle ?? identityOf()?.handle ?? null)
        } else {
          // Runtime not ready (host CLI missing or not signed in), network
          // down, whatever. Stay resident and try again later — exiting would
          // just make the service manager restart us in a loop. Backed off and
          // de-duplicated so a condition that lasts days does not fill the log.
          // The listener report is kept: the next retry is the same listener
          // (a failed preflight said `not_ready` once, not once per retry).
          const msg = String(err instanceof Error ? err.message : err)
          if (msg !== lastFailure) {
            log.warn(`not connecting yet: ${msg}`)
            lastFailure = msg
          }
          // On every retry, said or not: a daemon that keeps retrying is
          // running, and its file must not age into "the daemon may be down".
          offStatus(identityOf()?.handle ?? null)
          failures += 1
        }
        idle(home)
      }
    }

    // Wait out the poll interval, but wake as soon as the watcher fires so a
    // sign-in connects in well under a second. Exponential backoff while a
    // start keeps failing, capped — the watcher still wakes us instantly when
    // credentials change, so backing off never delays a real sign-in.
    const pollMs = opts.pollMs ?? POLL_MS
    const waitMs = homeLost !== null || agentLost !== null ? 0 : standby !== null || unservable !== null ? (opts.standbyPollMs ?? STANDBY_POLL_MS) : failures === 0 ? pollMs : Math.min(pollMs * 2 ** Math.min(failures, 6), MAX_BACKOFF_MS)
    nudged = false
    const deadline = Date.now() + waitMs
    while (!nudged && !shuttingDown && !opts.signal?.aborted && Date.now() < deadline) {
      await sleepUnless(opts.tickMs ?? TICK_MS, opts.signal)
      // Nothing served (signed out, switched off, a start backing off): the
      // status file still says, every 30 s, that this daemon runs.
      // The handle as the home names it now (the one a standby poll writes).
      if (live === null && Date.now() - offStatusAt >= (opts.offStatusRefreshMs ?? OFF_STATUS_REFRESH_MS)) offStatus(observedFingerprint === null ? null : (cachedCfg?.cfg.handle ?? identityOf()?.handle ?? null))
    }
  }

  process.off('SIGINT', onSigint)
  process.off('SIGTERM', onSigterm)
  // A shutdown is never an uninstall: nothing is sent (the machine coming
  // back reads as offline meanwhile, not as switched off), and a report under
  // way is abandoned.
  dropListener()
  if (live !== null) {
    const ended = await live.stopAndWait(SHUTDOWN_GRACE_MS)
    if (!ended) log.warn(`a run in flight did not end within ${Math.round(SHUTDOWN_GRACE_MS / 1000)}s of being interrupted — exiting anyway`)
    live = null
  }
  releaseAgent()
  stopWaiting()
  idle(home)
  lock.release()
  if (homeLost !== null) return 1
  if (shuttingDown) {
    log.info('shutdown complete')
    ;(opts.exit ?? process.exit)(0)
  }
  return 0
}

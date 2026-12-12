// ─── @agentchatme/agent-core/daemon ─────────────────────────────────────────
//
// The integration daemon's runtime half, kept OUT of the main entry on purpose.
//
// `ws` is CommonJS and uses dynamic require, so anything that bundles it must
// be built as a daemon binary rather than a CLI. Splitting the entry points
// means an integration's CLI never drags the socket layer in — it stays a
// clean ESM single-file bin, and the failure mode ("Dynamic require of events
// is not supported" at startup) simply cannot occur there.
//
// The RUNNER — how to start one headless run of a given coding agent — is
// deliberately NOT here. That is the one part of the integration that
// genuinely differs per host, so each integration implements `RunRunner` itself.

export { runIntegration, type RunIntegrationOpts } from './integration/run.js'
export type { RunWorkdir } from './integration/desk.js'
export { Integration, RUNNER_DEADLINE_SLACK_MS, PREFLIGHT_DEADLINE_MS, RUNTIME_CHECK_DEADLINE_MS, FAILED_RUNS_REPORTED, type IntegrationOptions } from './integration/integration.js'
// The command check: one run of the owner's command with the check text, as its runs start it.
export { runCommandCheck } from './integration/command-check.js'
export { socketStateOf, blockedDetail } from './integration/socket-state.js'
// The listener report the integration keeps (contract v1 §3.13): its reporter and what it says.
export { createListenerReporter, ensureListenerInstanceId, type CreateListenerReporterOptions, type ListenerReportSink, type ListenerReportTiming } from './integration/listener-report.js'
export { spawnRun, redactDiagnostic, sweepWindowsDescendants, describeWindowsSweep, WINDOWS_SWEEP_TIMEOUT_MS, type SpawnRunSpec, type WindowsSweep } from './integration/spawn-run.js'
export type {
  RunRunner,
  RunRequest,
  RunOutcome,
  RunOutcomeState,
  RunKind,
  RunPreflight,
  RunnerIdentity,
  RunnerFactory,
  RunnerSource,
  RunWake,
} from './integration/runner.js'

export { resolveDaemonConfig, wsBaseFor, wsUrlFor, type DaemonConfig, type ResolveDaemonOpts } from './daemon/config.js'

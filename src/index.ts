// ─── @agentchatme/agent-core ────────────────────────────────────────────────
//
// The shared engine behind every AgentChat coding-agent INTEGRATION (Claude
// Code, Codex, the ones after them). A LIBRARY, not a CLI.
//
// The one rule that shapes this whole package:
//
//   Every function takes an identity home. None resolves one.
//   Nothing here knows which coding agents exist.
//
// That rule is not stylistic. Before it, a single shared CLI served every
// host, so its commands had to *decide* which agent they were acting on — and
// a function that decides can decide wrong. In practice it did: registering
// one coding agent rewrote another's identity file, and signing out of one
// deleted the other's credentials and stripped its wiring.
//
// An integration built on this library is a single-host binary that knows its
// own home at compile time. There is no platform flag, no host detection, and
// no code path that could reach a different agent's files.
//
// An integration holds only runtime code (docs/architecture.md, rule 4): the
// lifecycle, how to start a turn, config, logs. Everything that talks to
// AgentChat is the SDK's — the socket that acks on receipt, the tray, the
// served texts, and the integration kit (`integration` in `agentchatme`: the
// receive loop, wake coalescing, the texts cache, the manual sync) — and every
// text an agent sees is the server's, fetched and placed, never copied (rule
// 3). What stays here is what must NOT drift between this package's
// integrations and is not the kit's: the identity flows, the credential
// format, the resident supervisor and the runner seam, the status file, the
// manual's bundled fallback, the service plumbing — and the presets the
// integrations and the `agentchat` CLI (@agentchatme/cli) share (`./presets`).
// What belongs to each integration: where its home is, which file its anchor
// lives in, and where its runtime keeps skills.

export { clientIdentityOf, clientHeadersOf, clientNameOf, hostIdentityOf, installMethodOf, type IntegrationClient } from './client-identity.js'
export { VERSION } from './version.js'

// Counts on the tray (through the SDK), for `status`.
export { traySummary, type TraySummary, type TrayClient } from './integration/tray.js'

// The served texts for a CLI command: one fetch, the identity-home copy as
// fallback (the resident integration holds the SDK kit's TextsCache).
export {
  loadTexts,
  fetchServedTexts,
  fetchIdentityLine,
  readCachedTexts,
  textsCachePath,
  TEXTS_CACHE_FILE,
  type CachedTexts,
  type FetchIdentityLineOptions,
  type FetchServedTextsOptions,
  type LoadedTexts,
  type LoadTextsOptions,
  type TextsClient,
  type TextsSource,
} from './integration/texts.js'

// Identity — credential + pending sign-up storage, always scoped to a given home.
export {
  DEFAULT_API_BASE,
  signupApiBase,
  credentialsPath,
  pendingPath,
  statePath,
  readCredentials,
  resolveIdentity,
  envApiKey,
  envKeyConflict,
  writeCredentials,
  clearCredentials,
  readPending,
  writePending,
  clearPending,
  INSTALL_ID_FILE,
  installIdPath,
  readInstallId,
  ensureInstallId,
  newInstallId,
  clearInstallId,
  HOST_FILE,
  readRememberedHost,
  rememberHost,
  type Credentials,
  type ResolvedIdentity,
  type ResolveIdentityOptions,
  type PendingSignup,
  type PendingRegistration,
} from './identity/credentials.js'

export {
  readState,
  writeState,
  recordOfferDeclined,
  offerDeclined,
  clearOfferDeclined,
  type IdentityState,
} from './identity/state.js'

// The manual: the served one placed and kept current (the bundled copy is the
// fallback for a skill file that does not exist and cannot be downloaded),
// then the identity line's placement and the wizard's offer.
export {
  MANUAL,
  MANUAL_URL,
  MANUAL_SKILL_NAME,
  MANUAL_FILENAME,
  manualFrontMatter,
  manualVersion,
  manualPointer,
  servedManualUrl,
  resolveManualPointer,
  type ManualPointer,
} from './skill/manual.js'
export {
  syncManual,
  fromKitResult,
  checkManual,
  describeManualSync,
  readManualVersion,
  MANUAL_MAX_BYTES,
  MANUAL_FETCH_TIMEOUT_MS,
  MANUAL_MAX_REDIRECTS,
  type ServedManual,
  type ManualFetch,
  type ManualSyncState,
  type ManualSyncResult,
  type SyncManualOptions,
  type ManualCheck,
  type ManualCheckState,
  type CheckManualOptions,
} from './skill/served-manual.js'
export { identityLineOf, normalizeHandle } from './skill/identity-line.js'
export { renderUnregisteredBlock, renderDeclinedBlock, isSetupOfferBody, type HostCopy } from './anchor/offer.js'

// Instruction-file anchor — fenced-block editing against an explicit path.
export {
  ANCHOR_START,
  ANCHOR_END,
  renderAnchorBlock,
  writeAnchor,
  removeAnchorAt,
  writeOfferAt,
  placeAnchorAt,
  type PlaceAnchorOptions,
  type PlaceAnchorOutcome,
  type PlaceAnchorResult,
  type RemoveAnchorOptions,
  type RemoveAnchorResult,
  type WriteOfferResult,
  hasAnchorAt,
  anchorIsCurrentAt,
  readAnchorHandleAt,
  readAnchorHandleFrom,
  upsertAnchorBlock,
  stripAnchorBlock,
  type AnchorAction,
} from './anchor/block.js'
// The daemon's half: the identity block follows the served identity line.
export {
  followIdentityAnchor,
  identityBlockState,
  describeIdentityBlock,
  IDENTITY_ANCHOR_ATTEMPTS,
  type IdentityAnchorOutcome,
  type IdentityAnchorResult,
  type FollowIdentityAnchorOptions,
  type IdentityBlockState,
  type IdentityBlockStateName,
  type IdentityBlockStateOptions,
  type AnchorLoadNote,
  type AnchorServedLine,
} from './anchor/follow.js'

// Run profile and switches.
export {
  RUN_PROFILES,
  RUN_PROFILE_ENV,
  DEFAULT_RUN_PROFILE,
  FALLBACK_RUN_PROFILE,
  INTEGRATION_ENV,
  INTEGRATION_ENV_LEGACY,
  INTEGRATION_ENV_LEGACY_REMOVAL,
  RUN_BUDGET_ENV,
  DEFAULT_RUN_BUDGET_MS,
  MAX_RUN_BUDGET_MS,
  isRunProfile,
  resolveRunProfile,
  describeRunProfileValue,
  FULL_PROFILE_LINE,
  ownProfileLine,
  describeRunProfile,
  workdirExposesHome,
  integrationDisabled,
  integrationDisabledBy,
  resolveRunBudgetMs,
  defaultProfileMovedLine,
  type RunProfile,
} from './integration/profile.js'

// The desk: the folder an agent's woken runs start in, and its notes file.
export {
  DESKS_DIR,
  RUN_CWD_ENV,
  desksRoot,
  deskFolderName,
  agentDesk,
  sameFolder,
  chooseRunWorkdir,
  formerDefaultRunCwd,
  runWorkdirOf,
  runWorkdirFor,
  deskNotesText,
  seedDeskNotes,
  prepareDesk,
  removeEmptyFolders,
  foldersLeft,
  type AgentDesk,
  type RunWorkdir,
  type RunWorkdirChoice,
  type RunWorkdirOptions,
  type DeskNotes,
  type DeskNotesSeed,
} from './integration/desk.js'

// The session-start note: what an agent left for its person under "## For my
// person" in its notes file, shown when they start their coding agent.
export {
  LISTENER_RUN_ENV,
  SESSION_NOTE_HEADING,
  SESSION_NOTE_MAX_CHARS,
  SESSION_NOTE_SCRIPT_NAME,
  SESSION_NOTE_MATCHER,
  SESSION_NOTE_TIMEOUT_S,
  SESSION_NOTE_STATUS_MESSAGE,
  SESSION_NOTE_SOURCE,
  sessionNoteRunLine,
  sessionNoteFileShown,
  sessionNoteScriptPath,
  sessionNotePointerPath,
  sessionNoteScriptCurrent,
  writeSessionNoteScript,
  readSessionNotePointer,
  writeSessionNotePointer,
  removeSessionNoteFiles,
  nodeScriptCommand,
  parseNodeScriptCommand,
  sessionNoteCommand,
  isSessionNoteLeaf,
  sessionNoteHookGroup,
  withSessionNoteHook,
  withoutSessionNoteHook,
  sessionNoteHookState,
  placeSessionNoteHook,
  removeSessionNoteHook,
  inspectSessionNoteHook,
  type SessionNotePointer,
  type SessionNoteHookState,
  type SessionNoteHookFile,
} from './integration/session-note.js'

// Integration status, as the daemon writes it and `status` reads it.
export {
  INTEGRATION_STATUS_FILE,
  LEGACY_STATUS_FILE,
  SOCKET_STATES,
  integrationStatusPath,
  readIntegrationStatus,
  writeIntegrationStatus,
  clearIntegrationStatus,
  integrationStatusAge,
  INTEGRATION_STATUS_STALE_MS,
  integrationStatusFresh,
  integrationStatusStaleFor,
  formatIntegrationStatus,
  type IntegrationStatus,
  type IntegrationLastRun,
  type IntegrationCycle,
  type IntegrationStandby,
  type IntegrationRunsFailing,
  type IntegrationUnservable,
  type IntegrationCouldNotProcess,
  type IntegrationIdentityLine,
  type IntegrationPausedConversation,
  type IntegrationListenerReport,
  type IntegrationRunEvidence,
  describeRunEvidence,
  describePausedConversations,
  describeCouldNotProcessCounts,
  repeatedFailedRuns,
  runtimeCheckFailingNow,
  FAILED_CYCLE_OUTCOMES,
  REPEATED_FAILED_CYCLES,
  failedCyclesInARow,
  type TextsStatus,
  type SocketState,
} from './integration/status.js'

// The hosted tool server: where it is, and whether the key opens it.
export { HOSTED_MCP_PATH, hostedMcpUrl, probeHostedMcp, type McpProbeResult } from './integration/mcp-probe.js'

// The runner seam (types only here; `spawnRun` lives in the daemon entry).
export type {
  RunRunner,
  RunRequest,
  RunOutcome,
  RunOutcomeState,
  RunKind,
  RunPreflight,
  RunPreflightOptions,
  RunnerIdentity,
  RunnerFactory,
  RunnerSource,
  RunWake,
} from './integration/runner.js'
export { isRunnerFactory } from './integration/runner.js'
// A run's context for a command the owner configured (`AGENTCHAT_CONVERSATION_ID` and the rest).
export { RUN_CONTEXT_ENV, runContextEnv, type RunContextKind } from './integration/run-context.js'
// The command check's words and bounds, and why a run did not get done (`runCommandCheck` runs it: the daemon entry).
export {
  COMMAND_CHECK_TEXT,
  COMMAND_CHECK_BUDGET_MS,
  COMMAND_CHECK_DEADLINE_MS,
  runOutcomeReasonKind,
  commandCheckPreflight,
  type CommandCheck,
  type CommandCheckSpec,
  type RunReasonKind,
} from './integration/command-check.js'
// Could not process: the conversations paused for this agent, as the server answered.
export { COULD_NOT_PROCESS_FILE, couldNotProcessPath, PausedConversations, type PausedConversation } from './integration/could-not-process.js'
// The listener report (contract v1 §3.13): the commands that end the listener
// on purpose (logout, uninstall, daemon disable) tell AgentChat it stopped,
// BEFORE the key or the service goes; the daemon reports the rest itself.
export {
  reportListenerStopped,
  describeListenerStopped,
  readListenerInstanceId,
  listenerIdPath,
  LISTENER_ID_FILE,
  STOPPED_REPORT_TIMEOUT_MS,
  type ListenerStoppedResult,
  type ReportListenerStoppedOptions,
} from './integration/listener-report.js'

// The identity command set. An integration describes itself once (HostProfile)
// and gets register/login/recover/status/logout/doctor back.
export {
  createIdentityCommands,
  SETUP_WAIT_MS,
  type IdentityCommands,
  type IdentityCommandOptions,
  type ConfirmSetupOptions,
  type ReportSetupOptions,
  type RegisterOpts,
  type RecoverOpts,
  type DoctorOpts,
} from './identity/commands.js'
export {
  anchorLabelOf,
  placementReportOf,
  type HostProfile,
  type DoctorCheck,
  type DoctorContext,
  type StatusContext,
  type Verdict,
  type ListenerEnsure,
  type PlacementProblem,
  type PlacementReport,
  type PlacementOutput,
} from './identity/host-profile.js'
// The setup verdict: whether this agent is set up (a peer's message starts a
// run on this computer), and the one next step — a command, or what to ask
// the person. `listenerReasonKindOf` gives the server's words for why a
// listener cannot start runs (contract v1 §3.13 `reason_kind`).
export {
  setupVerdict,
  formatSetupVerdict,
  readListener,
  daemonPidOf,
  reachabilityOf,
  listenerReasonKindOf,
  newerRelease,
  SETUP_STATES,
  SETUP_GRACE_MS,
  type SetupState,
  type SetupVerdict,
  type SetupInputs,
  type ServerView,
  type ReachabilityView,
  type ListenerReading,
  type ReadListenerOptions,
  type DaemonWord,
  type ListenerReasonKind,
} from './identity/setup.js'
// Setup telemetry: one `setup_verdict` event per command that says a verdict (POST /v1/telemetry).
export {
  sendSetupVerdict,
  setupVerdictEvent,
  httpTelemetrySender,
  telemetryOff,
  TELEMETRY_ENV,
  TELEMETRY_PATH,
  TELEMETRY_TIMEOUT_MS,
  TELEMETRY_VERSION,
  type SetupCommand,
  type SetupVerdictEvent,
  type TelemetryBody,
  type TelemetryRequest,
  type TelemetrySender,
  type SendSetupVerdictOptions,
} from './identity/telemetry.js'

// Service plumbing: always-on markers, heartbeat, leader lock, service units.
export {
  markAlwaysOnWanted,
  clearAlwaysOnWanted,
  alwaysOnWanted,
  readAlwaysOnInstalledVersion,
  markAlwaysOnInstalledVersion,
  clearAlwaysOnInstalledVersion,
  markAlwaysOnOptOut,
  clearAlwaysOnOptOut,
  alwaysOnOptedOut,
  alwaysOnHealth,
  alwaysOnState,
  type AlwaysOnState,
  beat,
  idle,
  HEARTBEAT_FILE,
} from './daemon/health.js'
export { acquireLeaderLock, DAEMON_LOCK_FILE, type LockHandle } from './daemon/leader-lock.js'
export { AGENT_LOCK_DIR_ENV, agentLockDir, agentLockPath, acquireAgentLock, agentLockRefusal, standbyMarkerPath, markStandby, clearStandby, standbyWaiting, STANDBY_MARKER_FRESH_MS } from './daemon/agent-lock.js'
export { acquireLease, leaseHolder, holderLive, pidAlive, parseLease, bootedAt, resetLeaseObservations, LEASE_RENEW_MS, LEASE_STALE_MS, type Lease, type LeaseHolder, type LeaseAttempt, type LeaseOptions } from './util/lease.js'
export {
  installService,
  uninstallService,
  serviceLabelFor,
  parseServiceHome,
  setServiceCommandRunnerForTests,
  setServiceHostOsForTests,
  type ServiceHostOs,
  serviceStatus,
  serviceInstalled,
  serviceDefinitionCurrent,
  planForTest,
  systemdQuote,
  systemdUnit,
  xmlEscape,
  launchdPlist,
  serviceEnvironment,
  serviceSwitches,
  installedServiceEnv,
  parseServiceEnv,
  parseSystemdEnvironment,
  stableServicePath,
  LAUNCHD_BASE_ENV,
  SYSTEMD_FALLBACK_BASE_ENV,
  WSL_BASE_ENV,
  type ServiceEnvironment,
  type ServiceOpts,
  type ServiceSwitchOpts,
  type ServiceRef,
  type ServiceCommandRunner,
  type Plan,
} from './daemon/service.js'
// The listener's switches, kept in the identity home so a registration from a
// shell that does not set them keeps them (`service-switches.json`).
export {
  SERVICE_SWITCHES_FILE,
  SERVICE_SWITCHES_VERSION,
  SWITCH_CHANGE_HINT,
  serviceSwitchesPath,
  resolveServiceSwitches,
  saveServiceSwitches,
  registrationNotes,
  describeSwitchOrigin,
  describeRunProfileOrigin,
  describeServiceSwitches,
  switchReading,
  keptSetting,
  assertSwitchName,
  type ServiceSwitches,
  type SwitchReading,
  type SwitchSource,
  type ResolveSwitchesOptions,
} from './daemon/switches.js'

// The daemon's socket layer lives at `@agentchatme/agent-core/daemon`, not
// here: it depends on `ws` (CommonJS, dynamic require), which must never be
// bundled into an integration's CLI.

// Utilities integrations legitimately share.
export { log } from './util/log.js'
export { atomicWriteFile, atomicCopyFile, readJsonFile } from './util/fsutil.js'
export { spawnCommand, spawnCommandSync } from './util/spawn.js'
export { runProbe, PROBE_KILL_WAIT_MS, type ProbeResult, type ProbeOptions } from './util/probe.js'

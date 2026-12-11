import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  installService,
  installedServiceEnv,
  uninstallService,
  launchdPlist,
  launcherVbs,
  parseServiceEnv,
  planForTest,
  serviceDefinitionCurrent,
  serviceSwitches,
  setServiceHostOsForTests,
  systemdUnit,
  winCommandNative,
  wslScriptContent,
  type ServiceOpts,
} from '../src/daemon/service.js'
import {
  assertSwitchName,
  describeRunProfileOrigin,
  describeServiceSwitches,
  keptSetting,
  resolveServiceSwitches,
  saveServiceSwitches,
  registrationNotes,
  SERVICE_SWITCHES_FILE,
  serviceSwitchesPath,
  switchReading,
} from '../src/daemon/switches.js'
import { FALLBACK_RUN_PROFILE, resolveRunProfile } from '../src/integration/profile.js'

// ─── A switch set once survives every registration ──────────────────────────
//
// 0.8.3 and before wrote the listener's switches into the service from the
// shell of whichever command registered it: install, login, register,
// recover, `daemon install`, `doctor --fix`. A profile set once (`answer`)
// went back to `own` the first time one of them ran from a shell without the
// variable. Now each switch is kept in the identity home and the definition is
// written from there: only a shell that sets one changes it.
//
// Every test runs with a temp HOME and AGENTCHAT_SERVICE_DRY_RUN=1: definition
// files are written, the service manager is never reached.

const LABEL = 'agentchatd-switchkit'
const NAMES = ['AGENTCHAT_RUN_PROFILE', 'AGENTCHAT_INTEGRATION', 'AGENTCHAT_RUN_BUDGET_MS'] as const
const posixServiceOs = process.platform === 'darwin' || process.platform === 'linux'

let tmp: string
let home: string
let saved: { HOME?: string; USERPROFILE?: string; DRY?: string }

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-switches-'))
  saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'], DRY: process.env['AGENTCHAT_SERVICE_DRY_RUN'] }
  process.env['HOME'] = path.join(tmp, 'home')
  process.env['USERPROFILE'] = path.join(tmp, 'home')
  process.env['AGENTCHAT_SERVICE_DRY_RUN'] = '1'
  fs.mkdirSync(path.join(tmp, 'home'), { recursive: true })
  home = path.join(tmp, 'home', '.agent', 'agentchat')
})

afterEach(() => {
  setServiceHostOsForTests(null)
  delete process.env['AGENTCHATD_SERVICE_NO_START']
  delete process.env['WSL_DISTRO_NAME']
  for (const [k, v] of [['HOME', saved.HOME], ['USERPROFILE', saved.USERPROFILE], ['AGENTCHAT_SERVICE_DRY_RUN', saved.DRY]] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

function opts(from: NodeJS.ProcessEnv, extra: Partial<ServiceOpts> = {}): ServiceOpts {
  return { label: LABEL, home, entry: path.join(home, 'bin', 'daemon.mjs'), env: { AGENT_HOME_DIR: path.dirname(home) }, switches: { names: NAMES, from }, ...extra }
}

function definitionPath(label: string = LABEL): string {
  return process.platform === 'darwin'
    ? path.join(tmp, 'home', 'Library', 'LaunchAgents', `me.agentchat.${label}.plist`)
    : path.join(tmp, 'home', '.config', 'systemd', 'user', `${label}.service`)
}

/** What the definition on disk sets, read back by the same parser adoption uses. */
function definitionEnv(label: string = LABEL): Record<string, string> {
  return parseServiceEnv(fs.readFileSync(definitionPath(label), 'utf-8'), process.platform === 'darwin' ? 'plist' : 'systemd')
}

function savedFile(): { version: number; switches: Record<string, { value: string; set_at: string }> } {
  return JSON.parse(fs.readFileSync(serviceSwitchesPath(home), 'utf-8')) as never
}

describe('the rule: set here, else saved, else what the installed service carried, else the default', () => {
  it('a value the shell sets is set here; nothing set and nothing saved is the default', () => {
    const s = resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'answer' } })
    expect(s.env).toEqual({ AGENTCHAT_RUN_PROFILE: 'answer' })
    expect(switchReading(s, 'AGENTCHAT_RUN_PROFILE')).toMatchObject({ value: 'answer', source: 'set_here' })
    expect(switchReading(s, 'AGENTCHAT_INTEGRATION')).toMatchObject({ value: null, source: 'default' })
  })

  it('once saved, a shell that does not set it (unset or blank) keeps it; a shell that sets another value changes it', () => {
    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'answer' } }), new Date('2026-12-02T10:00:00Z'))
    for (const from of [{}, { AGENTCHAT_RUN_PROFILE: '' }, { AGENTCHAT_RUN_PROFILE: '   ' }]) {
      const kept = resolveServiceSwitches({ home, names: NAMES, from })
      expect(switchReading(kept, 'AGENTCHAT_RUN_PROFILE')).toEqual({ name: 'AGENTCHAT_RUN_PROFILE', value: 'answer', source: 'saved', setAt: '2026-12-02T10:00:00.000Z' })
    }
    // The same value again changes nothing: still saved, with its date.
    expect(switchReading(resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'answer' } }), 'AGENTCHAT_RUN_PROFILE').source).toBe('saved')
    // Back to the default is an explicit act: the default's own value.
    const back = resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'own' } })
    expect(switchReading(back, 'AGENTCHAT_RUN_PROFILE')).toMatchObject({ value: 'own', source: 'set_here' })
  })

  it('with no file yet, the installed definition’s value is adopted; once there is a file, the definition is not asked', () => {
    const fromUnit = resolveServiceSwitches({ home, names: NAMES, from: {}, installed: () => ({ AGENTCHAT_RUN_PROFILE: 'answer', PATH: '/usr/bin' }) })
    expect(fromUnit.env).toEqual({ AGENTCHAT_RUN_PROFILE: 'answer' })
    expect(switchReading(fromUnit, 'AGENTCHAT_RUN_PROFILE').source).toBe('installed')

    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: {} }))
    let asked = false
    const withFile = resolveServiceSwitches({
      home,
      names: NAMES,
      from: {},
      installed: () => {
        asked = true
        return { AGENTCHAT_RUN_PROFILE: 'work' }
      },
    })
    expect(asked).toBe(false)
    expect(withFile.env).toEqual({})
  })
})

describe('keptSetting: the one rule, for any store', () => {
  it('the shell’s value (not blank) changes it; otherwise the kept one; otherwise none', () => {
    expect(keptSetting('answer', null)).toEqual({ value: 'answer', source: 'set_here' })
    expect(keptSetting(' work ', 'answer')).toEqual({ value: 'work', source: 'set_here' })
    expect(keptSetting('answer', 'answer')).toEqual({ value: 'answer', source: 'saved' })
    for (const shell of [undefined, '', '  ']) {
      expect(keptSetting(shell, 'answer')).toEqual({ value: 'answer', source: 'saved' })
      expect(keptSetting(shell, null)).toEqual({ value: null, source: 'default' })
    }
  })
})

describe('the saved file', () => {
  it('is owner-only, holds switch values and their dates, and nothing else', () => {
    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_API_KEY: 'ac_live_' + 'x'.repeat(40), PATH: '/bin' } }))
    const file = serviceSwitchesPath(home)
    expect(path.basename(file)).toBe(SERVICE_SWITCHES_FILE)
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    const body = savedFile()
    expect(body.version).toBe(1)
    expect(Object.keys(body.switches)).toEqual(['AGENTCHAT_RUN_PROFILE'])
    expect(fs.readFileSync(file, 'utf-8')).not.toContain('ac_live_')
  })

  it('a value that means nothing any more (a former default work folder) is read as unset, said in `dropped`, and taken out of the file once', () => {
    const names = [...NAMES, 'AGENTCHAT_RUN_CWD']
    const former = (name: string, value: string): boolean => name === 'AGENTCHAT_RUN_CWD' && value === '/old/default'
    saveServiceSwitches(home, resolveServiceSwitches({ home, names, from: { AGENTCHAT_RUN_CWD: '/old/default', AGENTCHAT_RUN_PROFILE: 'work' } }))
    expect(savedFile().switches['AGENTCHAT_RUN_CWD']).toMatchObject({ value: '/old/default' })
    const kept = resolveServiceSwitches({ home, names, from: {}, dropped: former })
    expect(kept.env).toEqual({ AGENTCHAT_RUN_PROFILE: 'work' })
    expect(kept.dropped).toEqual([{ name: 'AGENTCHAT_RUN_CWD', value: '/old/default', source: 'saved' }])
    expect(switchReading(kept, 'AGENTCHAT_RUN_CWD')).toMatchObject({ value: null, source: 'default' })
    saveServiceSwitches(home, kept)
    expect(Object.keys(savedFile().switches)).toEqual(['AGENTCHAT_RUN_PROFILE'])
    // Once: nothing left to drop.
    expect(resolveServiceSwitches({ home, names, from: {}, dropped: former }).dropped).toEqual([])
    // A folder of the person's own choosing is kept as it is.
    saveServiceSwitches(home, resolveServiceSwitches({ home, names, from: { AGENTCHAT_RUN_CWD: '/my/folder' }, dropped: former }))
    expect(resolveServiceSwitches({ home, names, from: {}, dropped: former }).env['AGENTCHAT_RUN_CWD']).toBe('/my/folder')
  })

  it('registrationNotes: a default that moved is said only for an install that never chose; a dropped value is said with where it came from', () => {
    const names = [...NAMES, 'AGENTCHAT_RUN_CWD']
    const formerDefault = (before: string): string | null => (before.startsWith('0.8') ? 'own' : before.startsWith('0.5') ? 'answer' : null)
    const keep = (was: string): string => `AGENTCHAT_RUN_PROFILE=${was} x daemon install`
    const none = resolveServiceSwitches({ home, names, from: {} })
    expect(registrationNotes({ before: '0.8.4', switches: none, formerDefault, keep })).toEqual(['reply runs: was own (the previous default), now full. To keep own: AGENTCHAT_RUN_PROFILE=own x daemon install'])
    expect(registrationNotes({ before: '0.5.3', switches: none, formerDefault, keep })[0]).toContain('was answer (the previous default), now full')
    expect(registrationNotes({ before: '0.9.0', switches: none, formerDefault, keep })).toEqual([])
    expect(registrationNotes({ before: null, switches: none, formerDefault, keep })).toEqual([])
    // A profile chosen (here, in this shell) is never announced as moved.
    expect(registrationNotes({ before: '0.8.4', switches: resolveServiceSwitches({ home, names, from: { AGENTCHAT_RUN_PROFILE: 'own' } }), formerDefault, keep })).toEqual([])
    const dropped = resolveServiceSwitches({ home, names, from: { AGENTCHAT_RUN_CWD: '/old', AGENTCHAT_RUN_PROFILE: 'work' }, dropped: (n, v) => n === 'AGENTCHAT_RUN_CWD' && v === '/old' })
    expect(registrationNotes({ before: '0.9.0', switches: dropped, formerDefault, keep })).toEqual([
      "AGENTCHAT_RUN_CWD=/old not kept: it names a work folder earlier releases used by default, so runs start in each agent's own folder (~/agentchat-agents/<handle>)",
    ])
  })

  it('a key or secret is never a switch: asking to keep one throws', () => {
    for (const name of ['AGENTCHAT_API_KEY', 'AGENTCHAT_LISTENER_API_KEY', 'AGENTCHAT_WAKE_SECRET', 'AGENTCHAT_TOKEN', 'PATH', 'agentchat_run_profile']) {
      expect(() => assertSwitchName(name), name).toThrow()
      expect(() => resolveServiceSwitches({ home, names: [name], from: {} }), name).toThrow()
    }
  })

  it('a switch this release does not know (a newer release saved it) stays as it was', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(serviceSwitchesPath(home), JSON.stringify({ version: 1, switches: { AGENTCHAT_FUTURE_SWITCH: { value: 'x', set_at: '2026-12-01T00:00:00Z' } } }))
    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'work' } }))
    expect(Object.keys(savedFile().switches).sort()).toEqual(['AGENTCHAT_FUTURE_SWITCH', 'AGENTCHAT_RUN_PROFILE'])
  })

  it('is not rewritten when nothing changes', () => {
    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'answer' } }))
    const before = fs.readFileSync(serviceSwitchesPath(home), 'utf-8')
    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: {} }), new Date('2030-01-01T00:00:00Z'))
    expect(fs.readFileSync(serviceSwitchesPath(home), 'utf-8')).toBe(before)
  })

  it('a saved value that names no profile is kept as written and read as answer, as the variable is', () => {
    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'anwser' } }))
    const s = resolveServiceSwitches({ home, names: NAMES, from: {} })
    expect(s.env['AGENTCHAT_RUN_PROFILE']).toBe('anwser')
    expect(resolveRunProfile(s.env)).toBe(FALLBACK_RUN_PROFILE)
    expect(describeRunProfileOrigin(s)).toContain('AGENTCHAT_RUN_PROFILE=anwser names no profile: read as answer')
  })

  it.each([
    ['not JSON', '{ nope', true],
    ['a newer version', JSON.stringify({ version: 2, switches: {} }), false],
    ['no switches', JSON.stringify({ version: 1 }), true],
  ])('a file that cannot be read (%s): the run profile is answer, every other switch keeps what the installed definition carries (an off stays off)', (_what, text, rewritten) => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(serviceSwitchesPath(home), text)
    const installed = () => ({ AGENTCHAT_RUN_PROFILE: 'work', AGENTCHAT_INTEGRATION: 'off' })
    const s = resolveServiceSwitches({ home, names: NAMES, from: {}, installed })
    expect(s.unreadable).not.toBeNull()
    expect(s.env).toEqual({ AGENTCHAT_RUN_PROFILE: FALLBACK_RUN_PROFILE, AGENTCHAT_INTEGRATION: 'off' })
    expect(switchReading(s, 'AGENTCHAT_RUN_PROFILE').source).toBe('unreadable')
    expect(switchReading(s, 'AGENTCHAT_INTEGRATION').source).toBe('installed')
    expect(describeServiceSwitches(s)[0]).toContain('could not be read')
    // A shell that sets one still wins.
    expect(resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'own' }, installed }).env).toEqual({ AGENTCHAT_RUN_PROFILE: 'own', AGENTCHAT_INTEGRATION: 'off' })
    saveServiceSwitches(home, s)
    if (rewritten) {
      expect(Object.fromEntries(Object.entries(savedFile().switches).map(([k, v]) => [k, v.value]))).toEqual({ AGENTCHAT_RUN_PROFILE: FALLBACK_RUN_PROFILE, AGENTCHAT_INTEGRATION: 'off' })
    } else {
      // A newer release's file is never written over: it is read the same way until that release writes it.
      expect(fs.readFileSync(serviceSwitchesPath(home), 'utf-8')).toBe(text)
    }
  })

  it('an entry that is not a value is an invalid saved value: the run profile is answer, another switch keeps what the installed definition carries; status can tell', () => {
    fs.mkdirSync(home, { recursive: true })
    // A natural hand edit: a bare value where an entry belongs.
    fs.writeFileSync(serviceSwitchesPath(home), JSON.stringify({ version: 1, switches: { AGENTCHAT_RUN_PROFILE: { value: 5 }, AGENTCHAT_INTEGRATION: 'off' } }))
    const s = resolveServiceSwitches({ home, names: NAMES, from: {}, installed: () => ({ AGENTCHAT_INTEGRATION: 'off' }) })
    expect(s.env).toEqual({ AGENTCHAT_RUN_PROFILE: FALLBACK_RUN_PROFILE, AGENTCHAT_INTEGRATION: 'off' })
    expect(switchReading(s, 'AGENTCHAT_RUN_PROFILE').source).toBe('unreadable')
    expect(s.unreadable).toBe('not a value: AGENTCHAT_INTEGRATION, AGENTCHAT_RUN_PROFILE')
    saveServiceSwitches(home, s)
    expect(Object.fromEntries(Object.entries(savedFile().switches).map(([k, v]) => [k, v.value]))).toEqual({ AGENTCHAT_RUN_PROFILE: FALLBACK_RUN_PROFILE, AGENTCHAT_INTEGRATION: 'off' })
    // With nothing installed either, an invalid entry other than the profile takes the default and goes from the file.
    fs.writeFileSync(serviceSwitchesPath(home), JSON.stringify({ version: 1, switches: { AGENTCHAT_RUN_BUDGET_MS: 7 } }))
    const t = resolveServiceSwitches({ home, names: NAMES, from: {} })
    expect(t.env).toEqual({})
    saveServiceSwitches(home, t)
    expect(savedFile().switches).toEqual({})
  })

  it('a save writes only what this command decided: a value another command saved meanwhile is not written back over', () => {
    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'answer' } }))
    // A bare command resolves (answer, saved)…
    const bare = resolveServiceSwitches({ home, names: NAMES, from: {} })
    // …while an explicit one saves work…
    saveServiceSwitches(home, resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'work' } }))
    // …and the bare command's save keeps work.
    saveServiceSwitches(home, bare)
    expect(savedFile().switches['AGENTCHAT_RUN_PROFILE']?.value).toBe('work')
  })

  it('a key written into the file by hand is neither read nor written back', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(serviceSwitchesPath(home), JSON.stringify({ version: 1, switches: { AGENTCHAT_API_KEY: { value: 'ac_live_' + 'k'.repeat(40), set_at: 'x' } } }))
    const s = resolveServiceSwitches({ home, names: NAMES, from: { AGENTCHAT_RUN_PROFILE: 'answer' } })
    saveServiceSwitches(home, s)
    expect(fs.readFileSync(serviceSwitchesPath(home), 'utf-8')).not.toContain('ac_live_')
  })
})

describe.skipIf(!posixServiceOs)('every registration writes the definition from the kept switches', () => {
  it('a profile set once stays in the definition through registrations from shells without it', () => {
    installService(opts({ AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_INTEGRATION: 'off' }))
    expect(definitionEnv()).toMatchObject({ AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_INTEGRATION: 'off', AGENT_HOME_DIR: path.dirname(home) })
    expect(savedFile().switches['AGENTCHAT_RUN_PROFILE']?.value).toBe('answer')

    // A bare shell: what doctor and the self-healing ask first is "is it current?" — it is, nothing to rewrite.
    expect(serviceDefinitionCurrent(opts({}))).toBe(true)
    // And a registration that rewrites it anyway keeps both.
    installService(opts({}))
    expect(definitionEnv()).toMatchObject({ AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_INTEGRATION: 'off' })
    installService(opts({ AGENTCHAT_RUN_PROFILE: '' }))
    expect(definitionEnv()['AGENTCHAT_RUN_PROFILE']).toBe('answer')
  })

  it('an explicit change takes effect and is kept from then on; back to the default is explicit too', () => {
    installService(opts({ AGENTCHAT_RUN_PROFILE: 'answer' }))
    expect(serviceDefinitionCurrent(opts({ AGENTCHAT_RUN_PROFILE: 'work' }))).toBe(false)
    installService(opts({ AGENTCHAT_RUN_PROFILE: 'work' }))
    expect(definitionEnv()['AGENTCHAT_RUN_PROFILE']).toBe('work')
    installService(opts({}))
    expect(definitionEnv()['AGENTCHAT_RUN_PROFILE']).toBe('work')
    installService(opts({ AGENTCHAT_RUN_PROFILE: 'own' }))
    expect(definitionEnv()['AGENTCHAT_RUN_PROFILE']).toBe('own')
    installService(opts({}))
    expect(definitionEnv()['AGENTCHAT_RUN_PROFILE']).toBe('own')
  })

  it('a service an earlier release registered keeps the switches its installer set: adopted on the first registration, then saved', () => {
    // 0.8.3 and before: the switches went into the definition straight from the shell, and no file was kept.
    installService({ label: LABEL, home, entry: path.join(home, 'bin', 'daemon.mjs'), env: { AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_RUN_BUDGET_MS: '120000' } })
    expect(fs.existsSync(serviceSwitchesPath(home))).toBe(false)
    expect(installedServiceEnv({ label: LABEL, home })).toMatchObject({ AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_RUN_BUDGET_MS: '120000' })

    const before = serviceSwitches(opts({}))
    expect(switchReading(before!, 'AGENTCHAT_RUN_PROFILE').source).toBe('installed')
    installService(opts({}))
    expect(definitionEnv()).toMatchObject({ AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_RUN_BUDGET_MS: '120000' })
    expect(Object.fromEntries(Object.entries(savedFile().switches).map(([k, v]) => [k, v.value]))).toEqual({ AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_RUN_BUDGET_MS: '120000' })
    expect(switchReading(serviceSwitches(opts({}))!, 'AGENTCHAT_RUN_PROFILE').source).toBe('saved')
  })

  it('a definition that serves another identity home is never adopted', () => {
    const other = path.join(tmp, 'home', '.other', 'agentchat')
    const file = definitionPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const p = planForTest({ label: LABEL, home: other, entry: path.join(other, 'bin', 'daemon.mjs'), env: { AGENTCHAT_RUN_PROFILE: 'full' } })
    fs.writeFileSync(file, process.platform === 'darwin' ? launchdPlist(p) : systemdUnit(p))
    expect(installedServiceEnv({ label: LABEL, home })).toBeNull()
    expect(serviceSwitches(opts({}))!.env).toEqual({})
  })

  it('a superseded label that serves this home is adopted from when its own label has none', () => {
    const old = 'agentchatd-switchkit-old'
    installService({ label: old, home, entry: path.join(home, 'bin', 'daemon.mjs'), env: { AGENTCHAT_RUN_PROFILE: 'answer' } })
    expect(installedServiceEnv({ label: LABEL, home, supersedes: [old] })).toMatchObject({ AGENTCHAT_RUN_PROFILE: 'answer' })
  })

  it('removing a service an earlier release registered keeps its switches first, so a later registration from a bare shell still has them', () => {
    installService({ label: LABEL, home, entry: path.join(home, 'bin', 'daemon.mjs'), env: { AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_INTEGRATION: 'off' } })
    uninstallService({ label: LABEL, home, switches: { names: NAMES } })
    expect(fs.existsSync(definitionPath())).toBe(false)
    expect(Object.fromEntries(Object.entries(savedFile().switches).map(([k, v]) => [k, v.value]))).toEqual({ AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_INTEGRATION: 'off' })
    installService(opts({}))
    expect(definitionEnv()).toMatchObject({ AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_INTEGRATION: 'off' })
  })

  it('the definition is written from the kept switches even when the shell exports a location the integration passes', () => {
    installService(opts({ AGENTCHAT_RUN_PROFILE: 'answer' }, { env: { AGENT_HOME_DIR: '/elsewhere' } }))
    expect(definitionEnv()).toMatchObject({ AGENT_HOME_DIR: '/elsewhere', AGENTCHAT_RUN_PROFILE: 'answer' })
  })
})

describe('parseServiceEnv reads back every definition format this module writes', () => {
  const tricky = { AGENTCHAT_RUN_PROFILE: 'answer', AGENTCHAT_RUN_CWD_X: `/a b/it's "quoted" $HOME 100% <x>&y` }
  const p = planForTest({ label: LABEL, home: '/h/agentchat', entry: '/h/agentchat/bin/daemon.mjs', env: tricky })

  it('systemd, launchd, the Windows launcher and the WSL script', () => {
    expect(parseServiceEnv(systemdUnit(p), 'systemd')).toMatchObject(tricky)
    expect(parseServiceEnv(launchdPlist(p), 'plist')).toMatchObject(tricky)
    expect(parseServiceEnv(launcherVbs(winCommandNative(p), p.env), 'vbs')).toMatchObject(tricky)
    expect(parseServiceEnv(wslScriptContent(p), 'sh')).toMatchObject(tricky)
  })

  it('a definition with no variables has none', () => {
    const bare = planForTest({ label: LABEL, home: '/h', entry: '/h/bin/d.mjs' })
    const { PATH: _path, ...rest } = parseServiceEnv(systemdUnit(bare), 'systemd')
    expect(rest).toEqual({})
  })
})

describe('Windows and WSL: adopted from the launcher this module wrote, for this home only', () => {
  it('native Windows (.vbs)', () => {
    setServiceHostOsForTests('win32')
    process.env['AGENTCHATD_SERVICE_NO_START'] = '1'
    installService({ label: LABEL, home, entry: path.join(home, 'bin', 'daemon.mjs'), env: { AGENTCHAT_RUN_PROFILE: 'answer' } })
    expect(installedServiceEnv({ label: LABEL, home })).toMatchObject({ AGENTCHAT_RUN_PROFILE: 'answer' })
    expect(installedServiceEnv({ label: LABEL, home: path.join(tmp, 'elsewhere') })).toBeNull()
    installService(opts({}))
    expect(savedFile().switches['AGENTCHAT_RUN_PROFILE']?.value).toBe('answer')
  })

  it('WSL (.sh)', () => {
    setServiceHostOsForTests('wsl')
    process.env['AGENTCHATD_SERVICE_NO_START'] = '1'
    process.env['WSL_DISTRO_NAME'] = 'Ubuntu'
    const master = path.join(tmp, 'home', '.agentchat', 'daemon')
    fs.mkdirSync(master, { recursive: true })
    const p = planForTest({ label: LABEL, home, entry: path.join(home, 'bin', 'daemon.mjs'), env: { AGENTCHAT_RUN_PROFILE: 'answer' } })
    fs.writeFileSync(path.join(master, `${LABEL}.sh`), wslScriptContent(p))
    expect(installedServiceEnv({ label: LABEL, home })).toMatchObject({ AGENTCHAT_RUN_PROFILE: 'answer' })
    expect(installedServiceEnv({ label: LABEL, home: path.join(tmp, 'elsewhere') })).toBeNull()
  })
})

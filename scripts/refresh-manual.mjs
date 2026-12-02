#!/usr/bin/env node
// Brings the bundled manual to the one the server serves, or checks that it is.
//
//   node scripts/refresh-manual.mjs           (pnpm refresh-manual) refresh it
//   node scripts/refresh-manual.mjs --check   exit 1 unless it is the served one
//
// The bundled copy (src/skill/agentchat.skill.md, embedded as
// src/skill/manual-text.ts) is what an install writes only when it cannot
// download the served manual (offline). It is refreshed at every release, so
// that floor is the manual of the day the release was cut; the publish
// workflow runs --check at tag time and refuses a release whose copy is not
// the served one.
//
// Which manual is current is the server's announcement, asked with no key
// (GET /v1/texts/manual → {url, version, sha256}). The download and its checks
// are the SDK kit's own (integration.fetchServedManual, integration.syncManual:
// HTTPS, the host pin, every redirect hop checked, the size cap, the announced
// version and sha256 of the exact bytes), so this script carries no copy of
// them. A refresh then regenerates the embedded module (scripts/embed-manual.mjs)
// and moves the version tests/manual.test.ts pins. AGENTCHAT_API_BASE asks
// another server.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { integration } from 'agentchatme'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = join(root, 'src', 'skill', 'agentchat.skill.md')
const PIN_TEST = join(root, 'tests', 'manual.test.ts')
const PIN = /(expect\(manualVersion\(\)\)\.toBe\(')([^']+)('\))/
const apiBase = process.env.AGENTCHAT_API_BASE?.trim() || 'https://api.agentchat.me'
const check = process.argv.includes('--check')

function fail(message) {
  console.error(`refresh-manual: ${message}`)
  process.exit(1)
}

let served
try {
  served = await integration.fetchServedManual({ apiBase, timeoutMs: 15_000 })
} catch (err) {
  fail(`${apiBase}${integration.SERVED_MANUAL_PATH} did not say which manual is current: ${err instanceof Error ? err.message : String(err)}`)
}

const bundled = readFileSync(SOURCE)
const have = integration.manualVersion(bundled.toString('utf-8')) ?? '(none)'
const hash = createHash('sha256').update(bundled).digest('hex')
const isServed = have === served.version && (served.sha256 === undefined || hash === served.sha256.toLowerCase())

if (check) {
  if (isServed) {
    console.log(`refresh-manual: the bundled manual is the served one (${have}, sha256 ${hash.slice(0, 12)}…)`)
    process.exit(0)
  }
  fail(
    have === served.version
      ? `the bundled manual is ${have} but not the served bytes (sha256 ${hash}, served ${served.sha256}): run \`pnpm refresh-manual\`, commit, and tag again`
      : `the bundled manual is ${have}, the served one is ${served.version}: run \`pnpm refresh-manual\`, commit, and tag again`,
  )
}

const result = await integration.syncManual({ path: SOURCE, served, apiBase })
if (result.upToDate !== true) fail(`the served manual ${served.version} could not be placed: ${result.error}`)
execFileSync(process.execPath, [join(root, 'scripts', 'embed-manual.mjs')], { stdio: 'inherit' })
const test = readFileSync(PIN_TEST, 'utf-8')
if (!PIN.test(test)) fail(`${PIN_TEST} no longer pins the version as expect(manualVersion()).toBe('…'): update this script`)
writeFileSync(PIN_TEST, test.replace(PIN, `$1${served.version}$3`))
console.log(
  result.state === 'current'
    ? `refresh-manual: already the served manual (${served.version})`
    : `refresh-manual: ${have} → ${served.version} (sha256 ${served.sha256 ?? 'not announced'}); commit src/skill/agentchat.skill.md, src/skill/manual-text.ts and tests/manual.test.ts`,
)

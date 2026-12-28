/**
 * A stopgap, to be removed: the plan quota of Google's Antigravity CLI (`agy`), read from the text
 * `agy -p /usage` prints, because its ACP server (1.6.2) does not answer `quota/status`.
 *
 * It is asked only for a runner that does not advertise ACP quota, so it falls silent by itself
 * once agy reports its quota over ACP. Then delete this file, its test and its call in `quota.ts`.
 */
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { QuotaMeter, QuotaPool } from '../lib/quota-types'
import type { StoredAcpRunner } from './runners'

const execFileAsync = promisify(execFile)
const USAGE_TIMEOUT_MS = 60_000
/** Two `agy -p /usage` at once sometimes print nothing: one more try tells that from no quota. */
const ATTEMPTS = 2

const WINDOWS: Record<string, Pick<QuotaMeter, 'meterId' | 'window'>> = {
  'Five Hour': { meterId: 'five_hour', window: 'PT5H' },
  Weekly: { meterId: 'seven_day', window: 'P7D' },
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

/** The Antigravity CLI as a local ACP runner: `agy acp` or `antigravity acp`. */
export function isAgyRunner(runner: Pick<StoredAcpRunner, 'transport' | 'command' | 'args'>): boolean {
  if (runner.transport !== 'stdio' || !runner.command) return false
  const name = path.basename(runner.command).replace(/\.exe$/i, '')
  return (name === 'agy' || name === 'antigravity') && (runner.args ?? []).includes('acp')
}

/**
 * Lines of `group <tab> window "Limit Remaining" <tab> percent <tab> reset time`, e.g.
 * `Gemini Models\tWeekly Limit Remaining\t27%\t2027-01-02T21:51:54Z`. A pool per group, a meter
 * per window; what is left becomes what is used.
 */
export function parseAgyUsage(text: string): QuotaPool[] {
  const pools = new Map<string, QuotaPool>()
  for (const line of text.split('\n')) {
    const [group, kind, percent, reset] = line.split('\t').map((part) => part.trim())
    const left = /^(\d+(?:\.\d+)?)%$/.exec(percent ?? '')
    if (!group || !kind || !left) continue
    const window = kind.replace(/ Limit Remaining$/, '')
    const known = WINDOWS[window] ?? { meterId: slug(window), window: null }
    const pool = pools.get(group) ?? { poolId: slug(group), label: group, meters: [] }
    pools.set(group, pool)
    pool.meters.push({
      ...known,
      label: `${window} limit`,
      usedPercent: Math.round((100 - Number(left[1])) * 10) / 10,
      resetsAt: reset && !Number.isNaN(Date.parse(reset)) ? reset : null,
    })
  }
  return [...pools.values()]
}

function environment(runner: Pick<StoredAcpRunner, 'env' | 'unsetEnv'>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...runner.env }
  for (const name of runner.unsetEnv ?? []) delete env[name]
  return env
}

/** The pools `<runner's command> -p /usage` prints; none when it fails or prints nothing. */
export async function readAgyUsage(
  runner: Pick<StoredAcpRunner, 'command' | 'env' | 'unsetEnv'>,
  cwd: string,
): Promise<QuotaPool[]> {
  if (!runner.command) return []
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      const { stdout } = await execFileAsync(runner.command, ['-p', '/usage', '--print-timeout', '50s'], {
        cwd,
        env: environment(runner),
        timeout: USAGE_TIMEOUT_MS,
      })
      const pools = parseAgyUsage(stdout)
      if (pools.length > 0) return pools
    } catch {
      return []
    }
  }
  return []
}

import { describe, expect, test } from 'bun:test'
import { extractPrimaryWindows } from '../src/lib/quota-policy'
import { isAgyRunner, parseAgyUsage } from '../src/server/agy-usage'

const PRINTED = [
  'Gemini Models\tWeekly Limit Remaining\t27%\t2027-01-02T21:51:54Z',
  'Gemini Models\tFive Hour Limit Remaining\t88%\t2026-12-28T21:53:21Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
  '',
].join('\n')

describe('agy usage (a stopgap until agy reports quota over ACP)', () => {
  test('a pool per group, a meter per window, what is left becomes what is used', () => {
    const pools = parseAgyUsage(PRINTED)
    expect(pools.map((pool) => [pool.poolId, pool.label])).toEqual([
      ['gemini-models', 'Gemini Models'],
      ['claude-and-gpt-models', 'Claude and GPT models'],
    ])
    expect(pools[0]!.meters).toEqual([
      { meterId: 'seven_day', window: 'P7D', label: 'Weekly limit', usedPercent: 73, resetsAt: '2027-01-02T21:51:54Z' },
      {
        meterId: 'five_hour',
        window: 'PT5H',
        label: 'Five Hour limit',
        usedPercent: 12,
        resetsAt: '2026-12-28T21:53:21Z',
      },
    ])
    expect(pools[1]!.meters.map((meter) => [meter.usedPercent, meter.resetsAt])).toEqual([
      [0, null],
      [0, null],
    ])
  })

  test('the pacing takes Gemini with its short and its long window', () => {
    const { primaryPool, shortWindow, longWindow } = extractPrimaryWindows(
      parseAgyUsage(PRINTED),
      Date.parse('2026-12-28T19:00:00Z'),
    )
    expect(primaryPool?.poolId).toBe('gemini-models')
    expect([shortWindow?.meterId, shortWindow?.usedPercent]).toEqual(['five_hour', 12])
    expect([longWindow?.meterId, longWindow?.usedPercent]).toEqual(['seven_day', 73])
  })

  test('other text gives no pools', () => {
    expect(parseAgyUsage('')).toEqual([])
    expect(parseAgyUsage('Not logged in.\nRun agy login\n')).toEqual([])
    expect(parseAgyUsage('Gemini Models\tWeekly Limit Remaining\tsoon\t')).toEqual([])
  })

  test('only the Antigravity CLI as a local ACP runner is asked', () => {
    const agy = { transport: 'stdio' as const, command: '/home/me/.local/bin/agy', args: ['acp'] }
    expect(isAgyRunner(agy)).toBe(true)
    expect(isAgyRunner({ ...agy, command: '/cache/antigravity-acp/1.6.2/antigravity', args: ['acp', '--x'] })).toBe(
      true,
    )
    expect(isAgyRunner({ ...agy, command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'] })).toBe(false)
    expect(isAgyRunner({ ...agy, args: ['-p', 'hello'] })).toBe(false)
    expect(isAgyRunner({ transport: 'http-sse' as const, command: undefined, args: undefined })).toBe(false)
  })
})

import { describe, expect, test } from 'bun:test'
import { type EvalRunMetrics, runMetrics } from '../src/lib/eval-metrics'
import {
  cellVerdict,
  countVerdicts,
  describeDecision,
  explainVerdict,
  formatVerdict,
  metricVerdict,
  passRateVerdict,
  repeatDecisions,
  taskVerdicts,
  type VerdictRun,
} from '../src/lib/eval-stats'

function metrics(toolCalls: number): EvalRunMetrics {
  return runMetrics({
    tool_calls: Array.from({ length: toolCalls }, () => ({ name: 'mcp__s__build', status: 'completed', output: 'x' })),
    usage: { input_tokens: 1000, output_tokens: 100, cached_read_tokens: 0, cached_write_tokens: 0 },
    duration_ms: 1000,
    cost_usd: 0.01,
  })
}

function run(serverId: string, repeat: number, state: string, toolCalls: number, taskId = 't'): VerdictRun {
  return { taskId, serverId, variantId: 'a', repeat, state, metrics: metrics(toolCalls) }
}

describe('pass rate', () => {
  test('equal rates: unclear, either way as likely', () => {
    const v = passRateVerdict({ passed: 4, graded: 5 }, { passed: 4, graded: 5 })
    expect(v.kind).toBe('unclear')
    expect(v.pBetter!).toBeCloseTo(0.5, 1)
  })

  test('a big gap is better or worse', () => {
    expect(passRateVerdict({ passed: 0, graded: 10 }, { passed: 10, graded: 10 }).kind).toBe('better')
    expect(passRateVerdict({ passed: 10, graded: 10 }, { passed: 1, graded: 10 }).kind).toBe('worse')
  })

  test('31/35 against 26/35 is no proven regression (Fisher p = 0.22)', () => {
    const v = passRateVerdict({ passed: 31, graded: 35 }, { passed: 26, graded: 35 })
    expect(v.kind).toBe('unclear')
    expect(v.lean).toBe('worse')
    expect(v.p!).toBeGreaterThan(0.9)
    expect(v.p!).toBeLessThan(0.95)
  })

  test('many runs with the same rate: same', () => {
    const v = passRateVerdict({ passed: 20, graded: 20 }, { passed: 20, graded: 20 })
    expect(v.kind).toBe('same')
  })

  test('fewer than two graded runs on a side: too few', () => {
    const v = passRateVerdict({ passed: 1, graded: 1 }, { passed: 5, graded: 5 })
    expect(v).toMatchObject({ kind: 'unclear', p: null })
    expect(formatVerdict(v)).toBe('unclear (too few runs)')
  })
})

describe('a metric (lower is better)', () => {
  test('clearly fewer calls: better; clearly more: worse', () => {
    const v = metricVerdict([20, 22, 19, 21, 20], [10, 11, 9, 10, 12], 'toolCalls')
    expect(v.kind).toBe('better')
    expect(v.p!).toBeGreaterThan(0.99)
    expect(v.interval![1]).toBeLessThan(0)
    expect(metricVerdict([10, 11, 9, 10, 12], [20, 22, 19, 21, 20], 'toolCalls').kind).toBe('worse')
  })

  test('the same behaviour: same', () => {
    expect(metricVerdict([5, 5, 5, 5, 5], [5, 5, 5, 5, 5], 'toolCalls').kind).toBe('same')
    expect(metricVerdict([100, 102, 98, 101, 99, 100], [101, 99, 100, 102, 98, 100], 'contextTokens').kind).toBe('same')
  })

  test('ties in few runs are no proof: the rounding of a unit keeps them uncertain', () => {
    for (const [base, mine, key] of [
      [[4, 4], [5, 5], 'toolCalls'],
      [[0, 0], [1, 1], 'failedCalls'],
      [[9, 9], [10, 10], 'toolCalls'],
      [[0, 0], [0, 0], 'failedCalls'],
    ] as const) {
      const v = metricVerdict(base, mine, key)
      expect(v.kind).toBe('unclear')
      expect(v.interval![1] - v.interval![0]).toBeGreaterThan(0.05)
    }
    // [4, 4] against [5, 6] and [5, 5] read alike
    expect(metricVerdict([4, 4], [5, 6], 'toolCalls').kind).toBe('unclear')
  })

  test('scattered runs (formcad gearbox, 4 passed each side): leaning better, not proven', () => {
    const v = metricVerdict([22, 29, 9, 13], [16, 8, 11, 13], 'toolCalls')
    expect(v.kind).toBe('unclear')
    expect(v.lean).toBe('better')
    expect(v.p!).toBeGreaterThan(0.7)
    expect(v.p!).toBeLessThan(0.95)
  })

  test('two runs a side are few: complete separation is not yet proof', () => {
    // A rank test can't go below p = 1/6 here; the posterior stays wide too
    expect(metricVerdict([10, 12], [9, 11], 'toolCalls').kind).toBe('unclear')
    expect(metricVerdict([10], [5, 5, 5], 'toolCalls').p).toBeNull()
  })

  test('deterministic: the same runs give the same numbers', () => {
    const a = metricVerdict([22, 29, 9, 13], [16, 8, 11, 13], 'toolCalls')
    const b = metricVerdict([22, 29, 9, 13], [16, 8, 11, 13], 'toolCalls')
    expect(a).toEqual(b)
  })

  test('the cost works in dollars, zero included', () => {
    expect(metricVerdict([0.2, 0.25, 0.22], [0.1, 0.11, 0.09], 'costUsd').kind).toBe('better')
    expect(metricVerdict([0, 0, 0, 0, 0], [0, 0, 0, 0, 0], 'costUsd').kind).toBe('unclear')
  })

  test('the explanation names probabilities, interval and runs', () => {
    const text = explainVerdict(metricVerdict([22, 29, 9, 13], [16, 8, 11, 13], 'toolCalls'), 'toolCalls')
    expect(text).toContain('tool calls')
    expect(text).toContain('90 % interval')
    expect(text).toContain('Passed runs: 4 baseline, 4 this server')
  })
})

describe('cells and tasks', () => {
  test('a metric reads only passed runs', () => {
    const base = [
      run('b', 1, 'passed', 20),
      run('b', 2, 'passed', 21),
      run('b', 3, 'failed', 2),
      run('b', 4, 'passed', 19),
    ]
    const mine = [
      run('s', 1, 'passed', 10),
      run('s', 2, 'passed', 11),
      run('s', 3, 'passed', 10),
      run('s', 4, 'error', 1),
    ]
    const v = cellVerdict(mine, base, 'toolCalls')
    expect(v.runs).toEqual([3, 3])
    expect(v.kind).toBe('better')
    expect(cellVerdict(mine, base, 'passes').runs).toEqual([4, 3])
  })

  test('verdicts per task, counted', () => {
    const base = [1, 2, 3].flatMap((i) => [
      run('b', i, 'passed', 20, 'x'),
      run('b', i, 'passed', 50, 'y'),
      run('b', i, 'failed', 5, 'z'),
    ])
    const mine = [1, 2, 3].flatMap((i) => [
      run('s', i, 'passed', 10 + (i % 2), 'x'),
      run('s', i, 'passed', 50, 'y'),
      run('s', i, 'failed', 5, 'z'),
    ])
    const verdicts = taskVerdicts(mine, base, 'toolCalls')
    expect(verdicts.get('x')!.kind).toBe('better')
    expect(verdicts.get('y')!.kind).toBe('same')
    expect(verdicts.get('z')!.p).toBeNull()
    expect(countVerdicts(verdicts.values())).toEqual({ better: 1, worse: 0, same: 1, unclear: 1 })
  })
})

describe('adaptive repeats', () => {
  const config = { servers: ['b', 's'], watch: ['toolCalls'] as const, maxRepeats: 5 }
  const cell = (repeats: number, open = 0) => [{ taskId: 't', variantId: 'a', repeats, open }]
  const scattered = [
    run('b', 1, 'passed', 9),
    run('b', 2, 'passed', 20),
    run('s', 1, 'passed', 8),
    run('s', 2, 'passed', 15),
  ]

  test('a cell gets another repeat while a watched verdict is unclear', () => {
    const [d] = repeatDecisions(scattered, cell(2), config)
    expect(d).toMatchObject({ unclear: true, add: true, repeats: 2 })
    expect(describeDecision(d!, config)).toMatch(
      /^t\/a: toolCalls unclear \(P 0\.\d\d (better|worse)\), \+1 repeat \(#3\)$/,
    )
  })

  test('judged on all its runs, also those beyond the minimum', () => {
    const same = [1, 2, 3, 4].flatMap((i) => [run('b', i, 'passed', 50 + (i % 2)), run('s', i, 'passed', 50 + (i % 2))])
    const [d] = repeatDecisions(same, cell(4), config)
    expect(d).toMatchObject({ unclear: false, add: false })
    expect(describeDecision(d!, config)).toEndWith('settled')
  })

  test('no new round while runs are open, none beyond max_repeats', () => {
    expect(repeatDecisions(scattered, cell(2, 1), config)[0]).toMatchObject({ unclear: true, add: false })
    expect(describeDecision(repeatDecisions(scattered, cell(2, 1), config)[0]!, config)).toEndWith(
      'waits for 1 open runs',
    )
    expect(repeatDecisions(scattered, cell(5), config)[0]).toMatchObject({ unclear: true, add: false })
    expect(describeDecision(repeatDecisions(scattered, cell(5), config)[0]!, config)).toEndWith('at max_repeats (5)')
  })
})

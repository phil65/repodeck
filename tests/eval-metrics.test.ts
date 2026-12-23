import { describe, expect, test } from 'bun:test'
import {
  formatChange,
  formatMetric,
  median,
  medianToolMix,
  type MetricsSource,
  metricCell,
  runMetrics,
  toolName,
} from '../src/lib/eval-metrics'

function source(calls: [string, string, number][], usage = true): MetricsSource {
  return {
    tool_calls: calls.map(([name, status, size]) => ({ name, status, output: 'x'.repeat(size) })),
    usage: usage ? { input_tokens: 10, output_tokens: 500, cached_read_tokens: 1000, cached_write_tokens: 90 } : null,
    duration_ms: 12_000,
    cost_usd: 0.05,
  }
}

function run(taskId: string, state: string, toolCalls: number) {
  const calls: [string, string, number][] = Array.from({ length: toolCalls }, () => ['mcp__s__build', 'completed', 10])
  return { taskId, state, metrics: runMetrics(source(calls)) }
}

describe('eval metrics', () => {
  test('tool names without the server prefix', () => {
    expect(toolName('mcp__formcad__build_recipe')).toBe('build_recipe')
    expect(toolName('formcad/build_recipe')).toBe('build_recipe')
    expect(toolName('build_recipe')).toBe('build_recipe')
  })

  test('a run: calls, failures, tokens and answer size by tool', () => {
    const m = runMetrics(
      source([
        ['mcp__f__read_manual', 'failed', 100],
        ['mcp__f__read_manual', 'completed', 2000],
        ['mcp__f__build_recipe', 'completed', 300],
      ]),
    )
    expect(m.values).toEqual({
      toolCalls: 3,
      failedCalls: 1,
      outputTokens: 500,
      contextTokens: 1100,
      toolOutputChars: 2400,
      durationMs: 12_000,
      costUsd: 0.05,
    })
    expect(m.tools[0]).toEqual({ tool: 'read_manual', calls: 2, failed: 1, outputChars: 2100 })
  })

  test('no usage reported: token metrics are unknown, not zero', () => {
    const m = runMetrics(source([], false))
    expect(m.values.outputTokens).toBeNull()
    expect(m.values.contextTokens).toBeNull()
  })

  test('median', () => {
    expect(median([])).toBeNull()
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 2, 3])).toBe(2.5)
  })

  test('a cell: median of passed runs only', () => {
    const cell = metricCell([run('a', 'passed', 4), run('a', 'passed', 6), run('a', 'failed', 1)], null, 'toolCalls')
    expect(cell.value).toBe(5)
    expect(cell.change).toBeNull()
  })

  test('against a baseline: only tasks passed on both sides count', () => {
    const mine = [run('a', 'passed', 8), run('b', 'passed', 2)]
    const base = [run('a', 'passed', 10), run('b', 'failed', 1)]
    const cell = metricCell(mine, base, 'toolCalls')
    expect(cell).toMatchObject({ value: 8, baseline: 10, tasks: 1 })
    expect(cell.change).toBeCloseTo(-0.2)
  })

  test('no common passed task: no change', () => {
    const cell = metricCell([run('a', 'passed', 3)], [run('a', 'failed', 1)], 'toolCalls')
    expect(cell.value).toBe(3)
    expect(cell.change).toBeNull()
  })

  test('median tool mix', () => {
    const a = {
      taskId: 't',
      state: 'passed',
      metrics: runMetrics(
        source([
          ['mcp__s__x', 'completed', 1],
          ['mcp__s__y', 'completed', 1],
        ]),
      ),
    }
    const b = {
      taskId: 't',
      state: 'passed',
      metrics: runMetrics(
        source([
          ['mcp__s__x', 'completed', 1],
          ['mcp__s__x', 'completed', 1],
          ['mcp__s__x', 'completed', 1],
        ]),
      ),
    }
    expect(medianToolMix([a, b])).toEqual([
      { tool: 'x', calls: 2 },
      { tool: 'y', calls: 0.5 },
    ])
  })

  test('formatting', () => {
    expect(formatMetric('contextTokens', 1_234_567)).toBe('1.2M tok')
    expect(formatMetric('durationMs', 80_000)).toBe('80 s')
    expect(formatMetric('costUsd', 0.0123)).toBe('$0.012')
    expect(formatMetric('toolCalls', null)).toBe('–')
    expect(formatChange(-0.224)).toBe('−22 %')
    expect(formatChange(0.1)).toBe('+10 %')
    expect(formatChange(null)).toBe('')
  })
})

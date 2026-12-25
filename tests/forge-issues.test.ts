import { expect, test } from 'bun:test'
import { withAllIssues } from '../src/server/forges'
import type { NormalizedForgeRepo } from '../src/server/forges'
import type { JsIssue } from 'githarbor-rs'

const listed = (number: number) => ({ number, title: `#${number}`, updatedAt: '2026-01-01T00:00:00Z' })
const repo = (openIssueCount: number, numbers: number[]) =>
  ({
    fullName: 'acme/app',
    url: 'https://example.test/acme/app',
    openIssueCount,
    openIssues: numbers.map(listed),
  }) as NormalizedForgeRepo
const issue = (number: number, updatedAt: string, username?: string) =>
  ({
    number,
    title: `#${number}`,
    updatedAt,
    author: username ? { username } : undefined,
    labels: [],
  }) as unknown as JsIssue

test('a repo with more open issues than the summary had gets all of them, last updated first', async () => {
  const full = await withAllIssues(repo(3, [3, 2]), async () => [
    issue(3, '2026-01-02T00:00:00Z', 'me'),
    issue(2, '2026-01-01T00:00:00Z'),
    issue(1, '2026-01-03T00:00:00Z', 'guest'),
  ])
  expect(full.openIssues.map((i) => [i.number, i.author])).toEqual([
    [1, 'guest'],
    [3, 'me'],
    [2, 'ghost'],
  ])
})

test('a complete list is not read again, and a failed read keeps the short one', async () => {
  const complete = repo(2, [2, 1])
  expect(await withAllIssues(complete, () => Promise.reject(new Error('not needed')))).toBe(complete)
  const short = repo(3, [3, 2])
  expect(await withAllIssues(short, () => Promise.reject(new Error('rate limit')))).toBe(short)
  const throws = () => {
    throw new Error('unknown forge')
  }
  expect(await withAllIssues(short, throws)).toBe(short)
})

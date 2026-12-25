import { describe, expect, test } from 'bun:test'
import { joinCommandLine, splitCommandLine } from '../src/lib/command-line'

describe('#52: shell-like command-line splitting and quoting', () => {
  test('supports quotes inside an argument', () => {
    expect(splitCommandLine('node srv.js --title="a b"')).toEqual(['node', 'srv.js', '--title=a b'])
    expect(splitCommandLine("cmd --flag='hello world'")).toEqual(['cmd', '--flag=hello world'])
    expect(splitCommandLine('pre"mid space"post')).toEqual(['premid spacepost'])
  })

  test('round-trips arguments with both single and double quotes, backslashes, spaces, and empty strings', () => {
    const cases: string[][] = [
      ['bash', '-c', `echo "it's ready"`],
      ['bash', '-c', `echo "a'b" && echo 'c\\d'`],
      ['cmd', '', '--arg', 'value with spaces', `both ' and " and \\`],
      ['node', 'script.js', '--env=$HOME', '--ticks=`id`', 'line1\nline2'],
      ['agent', '--path', 'C:\\Program Files\\My Agent\\bin.exe'],
    ]
    for (const parts of cases) {
      const joined = joinCommandLine(parts)
      expect(splitCommandLine(joined)).toEqual(parts)
    }
  })

  test('refuses unclosed quotes and trailing backslash', () => {
    expect(() => splitCommandLine('node "unclosed')).toThrow(/unclosed double quote/i)
    expect(() => splitCommandLine("node 'unclosed")).toThrow(/unclosed single quote/i)
    expect(() => splitCommandLine('node trailing\\')).toThrow(/trailing backslash/i)
  })
})

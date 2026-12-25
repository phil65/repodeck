/**
 * Shell-like command-line splitting and quoting for server/agent commands in eval forms.
 * Supports quotes inside an argument (`--title="a b"`), backslash escapes, and empty
 * quoted arguments, and refuses unclosed quotes or trailing escapes.
 */
export function splitCommandLine(line: string): string[] {
  const args: string[] = []
  let current = ''
  let inToken = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\') {
        if (i + 1 >= line.length) {
          throw new Error('Unclosed double quote in command line')
        }
        const next = line[i + 1]!
        if (next === '"' || next === '\\') {
          current += next
          i++
        } else {
          current += ch
        }
      } else {
        current += ch
      }
      continue
    }

    // Outside quotes
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current)
        current = ''
        inToken = false
      }
      continue
    }

    inToken = true
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '\\') {
      if (i + 1 >= line.length) {
        throw new Error('Trailing backslash in command line')
      }
      current += line[++i]!
    } else {
      current += ch
    }
  }

  if (quote === "'") {
    throw new Error('Unclosed single quote in command line')
  }
  if (quote === '"') {
    throw new Error('Unclosed double quote in command line')
  }

  if (inToken) {
    args.push(current)
  }

  return args
}

/**
 * Quotes command-line arguments so `splitCommandLine(joinCommandLine(parts))`
 * always returns the exact same arguments.
 */
export function joinCommandLine(parts: readonly string[]): string {
  return parts
    .map((p) => {
      if (p === '') return "''"
      if (!/[\s"'\\]/.test(p)) return p
      if (!p.includes("'")) return `'${p}'`
      return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    })
    .join(' ')
}

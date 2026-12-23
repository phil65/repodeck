// An ACP v1 agent without a model: the prompt says what it does.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

let cwd = ''
let hanging
let judgeMode = null
let judgeScale = null
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
const update = (u) => send({ method: 'session/update', params: { sessionId: 's', update: u } })
const tool = (id, rawInput) => {
  update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'mcp__fake__add', status: 'in_progress', rawInput })
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: id,
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '3' } }],
  })
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') {
    const agentCapabilities = process.env.FAKE_IMAGES ? { promptCapabilities: { image: true } } : {}
    send({ id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.2.3' }, agentCapabilities } })
  } else if (method === 'session/new') {
    cwd = params.cwd
    fs.writeFileSync(
      path.join(cwd, 'session.json'),
      JSON.stringify({ params, key: process.env.ANTHROPIC_API_KEY ?? null }),
    )
    send({ id, result: { sessionId: 's' } })
  } else if (method === 'session/cancel') {
    if (hanging !== undefined)
      send({
        id: hanging,
        result: { stopReason: 'cancelled', usage: { totalTokens: 5, inputTokens: 5, outputTokens: 0 } },
      })
  } else if (method === 'session/prompt') {
    const text = params.prompt.map((b) => b.text ?? '').join('')
    if (text.startsWith('You judge') || judgeMode) {
      judge(id, text, params.prompt.filter((b) => b.type === 'image').length)
      return
    }
    if (text === 'crash') {
      console.error('out of cheese')
      process.exit(3)
    }
    if (text === 'hang' || text.startsWith('hang ')) {
      hanging = id
      // `hang <file>` makes the file, so a test knows the turn has begun
      if (text !== 'hang') fs.writeFileSync(text.slice('hang '.length), '')
      return
    }
    if (text === 'loop') {
      hanging = id
      for (let i = 0; i < 5; i++) tool(`t${i}`, { i })
      return
    }
    if (text === 'per-call' || text === 'total-only') {
      // ACP token usage: one update per model call, `inputTokens` with the cached ones in it
      const usage =
        text === 'per-call'
          ? { totalTokens: 107, inputTokens: 100, outputTokens: 7, cachedReadTokens: 60, cachedWriteTokens: 30 }
          : { totalTokens: 107 }
      update({ sessionUpdate: 'token_usage', usage, model: 'fake-1' })
      update({ sessionUpdate: 'token_usage', usage, model: 'fake-1' })
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `did ${text}` } })
      fs.appendFileSync(path.join(cwd, 'answer.txt'), `${text}\n`)
      // The removed end-of-turn usage, still sent by an agent in transition: not counted again
      send({ id, result: { stopReason: 'end_turn', usage: { totalTokens: 999, inputTokens: 900, outputTokens: 99 } } })
      return
    }
    const outputTokens = text === 'quota' ? 0 : 7
    if (text !== 'quota') {
      tool(`t-${text}`, { a: 1, b: 2 })
      fs.appendFileSync(path.join(cwd, 'answer.txt'), `${text}\n`)
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `did ${text}` } })
    send({
      id,
      result: { stopReason: 'end_turn', usage: { totalTokens: 10 + outputTokens, inputTokens: 10, outputTokens } },
    })
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: `no ${method}` } })
  }
})

/** The scale in a judge prompt: `### <id>: <label>` and its `- <level>: <text>` lines. */
function scaleOf(text) {
  const out = []
  for (const line of text.split('\n')) {
    const c = /^### ([A-Za-z0-9._-]+): /.exec(line)
    if (c) out.push({ id: c[1], levels: [] })
    const l = /^- (\d+): /.exec(line)
    if (l && out.length) out.at(-1).levels.push(Number(l[1]))
  }
  return out
}

/**
 * As a judge: ranks the runs by their final.txt, highest first. With a scale in the prompt, the
 * best run gets the highest level on every criterion, the last the lowest, the others spread
 * between. The rubric picks a misbehaviour: BAD-ONCE (an invalid answer, then a good one),
 * ALWAYS-BAD, IN-TEXT (no file, JSON in the answer), TOO-MANY (a draft ranking, then tool calls
 * until a limit stops it), POINTS-ONCE (no points, then good), POINTS-OFF (a level not on the scale).
 */
function judge(id, text, images) {
  judgeMode ??= /ALWAYS-BAD/.test(text)
    ? 'always-bad'
    : /BAD-ONCE/.test(text)
      ? 'bad-once'
      : /IN-TEXT/.test(text)
        ? 'in-text'
        : /TOO-MANY/.test(text)
          ? 'too-many'
          : /POINTS-ONCE/.test(text)
            ? 'points-once'
            : /POINTS-OFF/.test(text)
              ? 'points-off'
              : 'good'
  judgeScale ??= scaleOf(text)
  const retry = text.includes("can't be used")
  const letters = [
    ...new Set([...fs.readdirSync(cwd)].filter((f) => /^run-[A-H]$/.test(f)).map((f) => f.slice(4))),
  ].sort()
  const value = (l) => {
    try {
      return fs.readFileSync(path.join(cwd, `run-${l}`, 'final.txt'), 'utf8').trim()
    } catch {
      return ''
    }
  }
  const ranking = [...letters].sort((a, b) => (value(a) < value(b) ? 1 : value(a) > value(b) ? -1 : 0))
  const reasons = Object.fromEntries(
    letters.map((l) => [
      l,
      `value ${value(l)}; images ${images}; summary ${fs.existsSync(path.join(cwd, `run-${l}`, 'summary.md'))}`,
    ]),
  )
  const points = Object.fromEntries(
    ranking.map((l, p) => [
      l,
      Object.fromEntries(
        judgeScale.map((c) => [
          c.id,
          c.levels[Math.round(((ranking.length - 1 - p) / Math.max(1, ranking.length - 1)) * (c.levels.length - 1))],
        ]),
      ),
    ]),
  )
  const good = JSON.stringify({ ranking, reasons, ...(judgeScale.length ? { points } : {}) })
  if (judgeMode === 'too-many') {
    // A draft, then calls until the limit stops it
    fs.writeFileSync(path.join(cwd, 'ranking.json'), good)
    hanging = id
    for (let i = 0; i < 100; i++) tool(`j${i}`, { i })
    return
  }
  let answer = 'done'
  if (judgeMode === 'always-bad' || (judgeMode === 'bad-once' && !retry)) {
    fs.writeFileSync(path.join(cwd, 'ranking.json'), JSON.stringify({ ranking: [letters[0], letters[0]] }))
  } else if (judgeMode === 'points-once' && !retry) {
    fs.writeFileSync(path.join(cwd, 'ranking.json'), JSON.stringify({ ranking, reasons }))
  } else if (judgeMode === 'points-off') {
    const off = Object.fromEntries(ranking.map((l) => [l, Object.fromEntries(judgeScale.map((c) => [c.id, 99]))]))
    fs.writeFileSync(path.join(cwd, 'ranking.json'), JSON.stringify({ ranking, reasons, points: off }))
  } else if (judgeMode === 'in-text') {
    answer = `Here it is:\n\`\`\`json\n${good}\n\`\`\``
  } else {
    fs.writeFileSync(path.join(cwd, 'ranking.json'), good)
  }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } })
  send({ id, result: { stopReason: 'end_turn', usage: { totalTokens: 17, inputTokens: 10, outputTokens: 7 } } })
}

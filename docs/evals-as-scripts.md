# Evals as scripts (design)

Status 2027-01-02: agreed in talks with the owner, nothing of it is built in RepoDeck. What exists today is in
[evals.md](evals.md).

## Why

The owner doesn't use the Evals tab: it isn't fun. One task is spread over `task.yaml`, `check.ts`, an experiment and render
scripts, and each new wish became another field (`turns`, `post_run`, `max_repeats`, `judge`). An eval should be one script, with
inputs, that a person and an agent change together in a chat (acp-web). The fun has to come from fast reruns and pictures. A script
editor inside today's table of results would stay as unused.

This settles "canvas or script" in contexter's planning note "Evals as files" (2026-12-30): script. That note has the owner's
first ideas, moments such as the first shot, and kinds of judges; they still hold.

## The shape

```ts
// twins.eval.ts, a sketch
export const options = {
  agent: { type: 'string', enum: ['haiku', 'sonnet', 'astra'], default: 'haiku' },
  look: { type: 'boolean', default: true },
} as const

export default async function twins(input, dice, set) {
  const checks = await mcp('checks')
  let it = await ask({ agent: set.agent, prompt: 'Furnish a bedroom for twins …' })
  show(await checks.picture({ folder: it.folder }))
  if (set.look) it = await ask({ agent: set.agent, session: it.session, prompt: 'Look again, improve it.' })
  return { beds: await checks.count({ folder: it.folder, kind: 'bed' }) }
}
```

- **Options are the variables.** Ticking several values of one gives the comparison.
- **Layers are scripts.** A judge over many runs is a script that calls this one with `run(name)`.
- **Judges:** code first, then a decision model for what is clearly broken, a frontier model to rank. Decision models were no better than
  chance as judges of quality in two trials of formhouse (agentpool-rs#81).

## Who does what

| | |
| --- | --- |
| agentpool-rs | runs scripts and agents, records the trace, keeps folders and stored results. It doesn't know the word "eval" |
| repodeck | the page, the chat, results, the statistics of today (`src/lib/eval-stats.ts`) |
| contexter and the libraries | checks and pictures, as a named MCP server |

So evals run on the Rust engine. madmanscript stays the engine inside the TypeScript libraries; both share the file convention
(agentpool-rs#88, item 7). RepoDeck talks to the server by ACP and a few extension methods, until then by the MCP tools `run_script` and
`script_trace`.

**State in agentpool-rs** ([#96](https://github.com/phil65/agentpool-rs/issues/96)):

- Trace and `show()`: on main (#97), not released (the running 0.14.0 doesn't have it).
- Visits, rounds, branches: PR #98, open. Found in its probes at `ec91df7`: in `agents.map((agent) => build(agent))` every visit below the
  callback is lost, which is how parallel agents are mostly written. Fix proposed: an inline function falls back to the visit that created
  it. Also wanted: an entry that says which call started a visit, with its function and arguments (the label of a lane).
- Run folder and stored results: designed there. The owner agreed on 2027-01-02, and to a default `meta` in an agent's profile, so that a clean
  Claude needs no block in every `ask`.

**Reruns:** change a check and only checks run again; reword a follow-up and only that is asked again, on a fork of the session before it, with the
folder as it was then. All agents of the owner support forks (their word; a fork after a restart of the agent is still to be tested). A fork copies
the conversation with its absolute paths, so the folder is restored at the same path and branches run one after the other.

## The page: code and boxes

A trial page, built by Codex and not in this repo, plays four runs with invented times and real pictures, in two views over the same trace. **The owner wants both.**

- **Code**: the source, with lanes, a strip of rounds, states, times and small pictures between its lines. Meant as the main view.
- **Boxes**: functions, loops, parallel work, conditions and calls as nested boxes. Meant as the folded overview, for unfamiliar or long programs.
- Shared: selection, a panel with the details of a step, a player with a slider through time, comparing two runs.

Decided for it:

- Nested boxes are plain HTML and CSS. No graph library, no free wiring.
- On the page one changes inputs, options, and single values such as a prompt or a threshold. Control flow is for the code and the chat.
- Folded by default; what runs or has failed opens by itself, unless the person has scrolled or opened something. Errors stay visible through folds.
- Up to four parallel calls stand side by side, more become a table. Loops show one round and a strip of all, also for 200.
- An event belongs to a visit (this call of this function, this round), never only to a line. Steps are matched by source and position, as
  the step IDs of the trace hold for the same source only.
- Which branch ran is recorded, never guessed.

Codex and Gemini were asked for an approach of their own before, without seeing ours: both came to nested boxes in plain HTML, value edits only, and
named annotated code as the strongest rival.

The trial's programs are short and tidy, which favours code a little. Real scripts have long prompts in the middle.

## Next

1. `piece-stove` of contexter's evals as a real script, with its checks and pictures as an MCP server, on a separate build of agentpool-rs main; the
   owner's running server stays as it is. It gives a program with long prompts to load into the page. Codex and Gemini as agents.
2. One review of the trace format by a vendor that didn't write it, before much depends on it.
3. The real page here: both views, then the chat, then "rerun from here".
4. If it is fun: the YAML, its editors and the old tab go; the statistics stay.

Later: going step by step (calls held until a yes), several variants from one point. Programs as cells of a notebook wait for psychoscript's Rust crate.

# Evals for MCP servers

Do agents get along with an MCP server, and did a new version help? An eval gives real agents a task
with only that server, checks the result with a script and compares versions, agents and models.

```bash
bun run eval run <experiment.yaml> --dry-run   # what would run
bun run eval run <experiment.yaml>             # does what is missing
bun run eval report <experiment.yaml>          # passed runs per agent and server version
```

Runs use real models on your logins and cost quota. They go one at a time. There is no UI yet.

## Files

Tasks live in the repo of the server, for example `evals/sliding-lid/`. An experiment is a YAML file
next to them. Results go to `results/<experiment_id>/` beside the experiment (git-ignore it).

**Task** (`task.yaml`, [schema](../schema/eval-task.schema.json)):

```yaml
task_id: sliding-lid
description: Pencil box with a sliding lid
initial_prompt: |
  Model a pencil box with a sliding lid ...
turns: []                 # follow-up requests in the same conversation
start: start              # optional folder whose contents each run starts with
run_limits: { turn_timeout: 900, max_tool_calls: 40 }   # per request
success_criteria:
  - { type: run_command, command: bun check.ts, json: true, description: geometry }
```

- The prompt says what a user wants and never names a tool: finding it is part of the task.
- Checks look at the result, not at the order of tool calls.

**Check**: a command, run in the task folder. `EVAL_RUN` is the path of the run file, `EVAL_WORKDIR`
the folder the agent worked in. With `json: true` its last line is
`{"checks": [{"name": "...", "pass": true, "detail": "..."}]}`. Without it, exit code 0 passes and 1
fails. Anything else is an error of the check. When a server keeps its result to itself, a check can
repeat the recorded tool calls (formcad's `evals/replay.ts`). Try a check on a right and a wrong
solution before paying for runs.

**Experiment** ([schema](../schema/eval-experiment.schema.json)):

```yaml
experiment_id: versions
server_name: formcad      # as the agent sees it
tasks: [sliding-lid]
repeats: 2
servers:
  - { id: "0.33.0", command: npx, args: [-y, formcad@0.33.0, mcp] }
  - { id: "0.34.0", command: npx, args: [-y, formcad@0.34.0, mcp] }
variants:
  - { variant_id: haiku, agent: { type: claude-code, model: haiku } }
  - { variant_id: designer, agent: { type: acp, command: agentpool, args: [serve-acp, ./agents.yaml, --agent, designer] } }
```

`claude-code` needs `claude-agent-acp` on the `PATH` and uses the Claude login (never
`ANTHROPIC_API_KEY`). It runs without your settings, skills, hooks, memory and other MCP servers, and
without its built-in tools unless `tools` lists some. Claude Code still tells the model the account's
name and e-mail. `acp` is any other ACP agent: describe it in detail in its own configuration, and
keep your personal settings out of it there (agentpool's Claude agents: `setting_sources: []`).

In the command and arguments of servers and agents, `./` and `../` are relative to the experiment, so
`{ id: local, command: bun, args: [../dist/cli.js, mcp] }` tests a local build. Give every build its
own `id`.

**Run** (`run.json`, [schema](../schema/eval-run.schema.json)): versions, answers, tool calls, tokens,
cost and checks. Beside it are `log.jsonl` with every update and `work/`, the agent's folder.

## How runs count

- `passed` / `failed`: the verdict of the checks, also when the agent hit a limit (`stopped`).
- `error`: the server didn't start, the agent or its login broke, or the check crashed. It says nothing
  about the server and stays out of the score. The next `run` does it again.
- A cost of `null` is unknown, not free. With a subscription it is the agent's estimate.
- Changed check files: the next `run` grades again without the agent. For code outside the task folder
  use `--regrade`.
- Changed prompts, limits, servers or agents (also a manifest among an agent's arguments) are another
  experiment: `run` refuses to mix them.

A few runs show a tool agents can't use, not a difference of some percent. Read the logs.
A run's folder is not a sandbox: an agent with a shell can read the rest of the disk.

The names follow UiPath's [coder_eval](https://github.com/UiPath/coder_eval) where it has the same
thing; the files are not interchangeable.

# Evals for MCP servers

> What comes next, evals as scripts: [evals-as-scripts.md](evals-as-scripts.md).

Do agents get along with an MCP server, and did a new version help? An eval gives real agents a task
with only that server, checks the result with a script and compares versions, agents and models.

```bash
bun run eval run <experiment.yaml> --dry-run   # what would run
bun run eval run <experiment.yaml>             # does what is missing
bun run eval run <experiment.yaml> --agent haiku,codex --task sliding-lid   # only these (ids, with commas)
bun run eval report <experiment.yaml>          # passed runs, medians and verdicts per agent and server
bun run eval artifacts <experiment.yaml>       # post_run for finished runs without artifacts (no model runs)
bun run eval judge <experiment.yaml> --dry-run # what the judge would compare (see Judge)
bun run eval sync [experiment.yaml...]         # results to the server's read-only Evals tab (see Remote)
```

Runs use real models on your logins and cost quota. They go one at a time.

### Efficiency

Once agents pass a task, what it costs them tells versions apart. Every run file has what it
takes (`src/lib/eval-metrics.ts` computes it, also for runs recorded earlier): tool calls, failed
calls (the server answered with an error), output tokens, context read (input tokens over all model
calls, cached ones included), the size of the tool answers, time and cost. The Evals tab's **Show**
switch puts one of them in the matrix: the median of the passed runs (a quick failure must not
look cheap), its change against a baseline server, and over all tasks the sum of the task medians,
counting only tasks with a passed run on both sides. The run panel lists the calls by tool with
their answer size. `bun run eval report` prints the medians per cell. These numbers scatter: give
such an experiment `repeats: 5` and a cheap model, or adaptive repeats (below).

### Verdicts

Is a server better than the baseline (the first server, or the one picked under "compared with"),
or is the difference noise? Next to each change the Evals tab says **better**, **worse**, **same**
or **unclear**, with the probability behind it (hover for the details: the probabilities of each
direction, the 90 % interval of the change, the runs counted). `eval report` prints one line per
comparison, e.g. `calls  17.5 -> 12  unclear (P 0.82 better)`. The code is plain and
deterministic (`src/lib/eval-stats.ts`, a seeded random generator: the same runs give the same
verdict).

- **Pass rate**: each side's rate is uncertain; with `k` of `n` runs passed, a Beta(1 + k, 1 + n − k)
  distribution says how likely each rate is (a flat start, then the runs). 10 000 draws from both
  sides give the probability that the server's rate is higher, and how far apart they are.
- **A metric** (tool calls, tokens, time, cost; lower is better), passed runs only: these numbers
  are skewed (most runs near a typical value, some far above), so they are compared on a log scale,
  where they are roughly bell-shaped. On it the typical value of a side is uncertain by a Student-t
  distribution that is wide for few runs and narrows as runs come in (the usual Bayesian result for
  a mean with unknown spread). Its draws give the change of the typical value (the geometric mean,
  which for such data is close to the median the cell shows). Logs are taken of the value plus one
  unit (plus $0.0001 for the cost), so zero failed calls work. Identical runs (5 and 5 calls) don't
  make the typical value exact: the spread of a side is at least the rounding error of one unit,
  so ties in few runs stay unclear, and small counts need more runs to be called the same than
  large ones (always zero failed calls stays unclear: zero in eight runs can't rule out a tenth of
  a failed call per run).
- **better / worse**: the probability of that direction is at least 0.95. With less, chance could
  have made the difference: with five runs a side, a 20 % gap in tool calls is often noise.
- **same**: the change lies within a tolerance with probability at least 0.9: ±10 % for a metric,
  ±15 percentage points for a pass rate. Same wins over better and worse: a proven change of 5 % is
  "the same" for these purposes. Pass rates need many runs to be called the same (about 12 a side
  that all pass), metrics with little scatter only a few.
- **unclear**: neither; it names the more likely direction and its probability. Fewer than 2 runs
  on a side (graded for the pass rate, passed for a metric) is "unclear (too few runs)".

The thresholds are named constants in `eval-stats.ts`. Why this method and not a bootstrap of the
medians: with 2 to 4 runs a side the bootstrap is overconfident (in a simulation with no real
difference it called a quarter of all 2-against-2 comparisons better or worse), the t posterior on
logs stays wide for few runs and called 1 to 7 % at every size from 2 to 8 runs.

Over all tasks a metric shows the sum of the task medians as before and how many tasks are better,
worse, the same or unclear; the pass rate is pooled over the tasks (all runs together) and counted
per task as well. Many comparisons at once still find a "better" by chance now and then: one
verdict among twenty is no finding, the same verdict across tasks or after more runs is.

### Adaptive repeats

Instead of a fixed number of repeats, an experiment can run more only where the verdicts are still
unclear:

```yaml
repeats: 3                                   # every task, agent and server gets 3 runs
max_repeats: 8                               # then up to 8, where needed
watch: [passes, toolCalls, contextTokens]    # the default: what has to be decided
```

After the first `repeats`, `run` goes in rounds: a task and agent whose watched verdicts (each
server against the first one, over all its finished runs) are not all better, worse or same gets
one more repeat, on all its servers, so the runs stay paired by repeat. Each task and agent goes
on its own; a round waits until its runs are done (a broken one is done again, a run to grade is
graded), and it stops when settled or at `max_repeats`. The runner prints why it adds runs
(`gearbox/haiku: toolCalls unclear (P 0.71 better), +1 repeat (#4)`). `--dry-run` and
`eval report` show where each task and agent stands and what comes next; the Evals tab shows it
under the header (hover for the lines), and its run button starts the next round once no run is
missing or waiting to be graded. `watch` takes `passes` and the metric names (`toolCalls`, `failedCalls`, `outputTokens`,
`contextTokens`, `toolOutputChars`, `durationMs`, `costUsd`). A pass rate is rarely "same" before
`max_repeats` (see above): leave `passes` out to stop on the metrics alone. One server alone has
nothing to compare and gets `repeats`. A repeat beyond `repeats` is part of the experiment once one
of its runs exists, on all servers of its task and agent; changing `repeats`, `max_repeats` or
`watch` keeps all runs.


### Judge

Checks in code say whether a run did what was asked. For open tasks (invent a machine) they can't
say which result is better. An LLM judge can, if it compares: "which of these is better" is far
more reliable than "give this a score from 1 to 10". So the judge ranks runs of the same task
against each other, and the rankings become a score per run. Hard checks stay code; the judge only
ranks quality.

A task says what makes a run better (`task.yaml`; not part of the run or check hash):

```yaml
judge:
  rubric: |
    A better run is a gearbox an engineer would rather build: clean involute teeth, the stages
    meshing, nothing overlapping, a compact layout.
  inputs: [final.png, construction.webp]   # artifacts of each run (post_run makes them)
  optional_inputs: [inside.png]            # given when a run has them (a run without one is still judged)
  include_summary: true                    # default: the run's tool calls and checks, from its digest
  scale:                                   # optional: points on a fixed scale besides the ranking
    - id: mechanism
      label: Mechanism
      levels:
        1: nothing moves
        3: it moves, but the parts aren't plausibly connected
        5: a convincing drive chain with bearings
    - id: teeth
      label: Gear teeth
      levels: { 1: no teeth or overlapping ones, 2: teeth but not meshing, 3: clean meshing involute teeth }
```

The experiment names the judge, an ACP agent like a variant's:

```yaml
judge:
  agent: { type: claude-code, model: sonnet }   # Claude Code always gets Read and Write for it
  batch_size: 3                                 # runs per judge call: 2 compares pairs (default)
  rounds: 2                                     # batches each run is in (default 2)
```

```bash
bun run eval judge <experiment.yaml> [--task <id>] [--batch N] [--rounds N] [--force] [--dry-run]
```

- **What is judged**: per task its graded runs (passed and failed) of all servers and agents of
  the experiment, as they are now. A run without one of the inputs is left out (`--dry-run` names
  it). Tasks without `judge:` are not judged.
- **Blind batches**: every judge call gets a fresh folder with the runs as `run-A/`, `run-B/`, ...
  (the inputs and a `summary.md`: checks passed of total, the failed ones, the tool calls with
  their one-line summaries), and a prompt with what the agents were asked (all requests), the
  rubric and the answer format. No server, agent, model, version or run id. Which run gets which
  letter is shuffled (seeded by the task id: the same runs give the same batches).
- **Batches**: each run is in `rounds` batches of `batch_size`, with other companions each time,
  and batches prefer runs from not yet linked groups, so the rankings connect all runs (a new run
  is compared with judged ones, not only with other new ones).
  Positions are spread so a run is not always `A`. With 10 runs, size 2 and 2 rounds that is 10
  calls; size 3, 2 rounds: 7. Size 2 is pairwise; larger batches need fewer calls and give more
  comparisons per call, but a judge that reads many images at once gets less careful.
- **Answer**: the judge writes `ranking.json`: `{"ranking": ["B", "A", ...], "reasons": {"A":
  "...", ...}}`, best first (JSON in its text answer counts too). Every letter must be there once;
  otherwise it is asked once more in the same conversation, then the batch is recorded as failed
  and counts for nothing (the next `judge` tries again); so does a judge stopped by a limit (a
  draft ranking it wrote doesn't count) and a batch whose input files are gone. Images (png, jpg,
  gif) are also attached to the prompt when the agent advertises image prompts, up to 15 MB per
  prompt; other inputs (an animated webp) and the rest it opens itself. An input can't be named
  `summary.md` while `include_summary` is on.
- **Scores**: the rankings are fitted with a Plackett-Luce model (for pairs that is Bradley-Terry):
  each run gets a strength such that the chance it ranks first among some runs is its share of
  their strengths. A ranking of m runs counts as m - 1 choices (the best of all, the best of the
  rest, ...). Every run also gets one win and one loss against a virtual typical run, a weak prior
  that keeps a run that always won finite and runs that never met comparable. The fit
  (`src/lib/eval-judge.ts`) is plain code and deterministic. The Evals tab and `report` show
  `100 / (1 + e^-s)` of a run's centred log-strength `s`: how often it would beat a typical run
  of its task (50: typical), plus its rank and wins (runs ranked below it, of the runs it was
  ranked with). A cell shows the mean of its runs. Scores only compare runs of one task, judged
  under the same rubric and judge.
- **Points** (with `scale`): the ranking says which run is better, not how good they are; a score
  of 70 in one experiment and 70 in another mean nothing alike. For that the judge also gives each
  run points on a fixed scale. LLM judges asked for "a score from 1 to 10" give everything 6 to 8,
  so the scale is per criterion with a description per level (behaviourally anchored): the judge
  picks the level whose description fits, one of the levels listed (whole numbers, at least 2 per
  criterion; gaps like 1, 3, 5 are fine, but then 2 and 4 can't be given). The prompt shows the
  scale and says it is absolute: compare each run with the descriptions, not with the others of
  its batch. `ranking.json` gets `"points": {"A": {"mechanism": 3, "teeth": 2}, ...}`: every run,
  every criterion, a listed level, or the answer is not valid (asked once more, then the batch
  fails, as with a bad ranking). Per run the judgments file has, over its current batches, the
  mean level per criterion and how many batches gave it (`n`), and a total: the mean over the
  criteria of `(mean - lowest level) / (highest - lowest) * 100`, so 0 to 100, read next to the
  score. Unlike the score the points compare across experiments, as long as the scale is the same.
- **Stored**: `results/<experiment>/judgments/<task>.json` ([schema](../schema/eval-judgments.schema.json)):
  every batch (letters and runs, ranking, reasons, points, the judge's name, version and model, the
  hash of the rubric, time, tokens and cost) and the fitted scores with the points per run. It needs only digests and `artifacts/`,
  so compaction doesn't touch it. A file that can't be read or parsed stops `judge` with an error
  and stays as it is (its batches cost quota): fix it or move it away. A task named `judgments`
  can't be judged (its results folder is that folder).
- **Later**: new runs get their `rounds` batches with already judged ones; nothing else is judged
  again. A changed rubric, inputs, `optional_inputs`, `include_summary` or `scale`, another judge agent, or a run done again
  make the batches with it stale: kept, not counted, and judged anew. `--force` judges all runs
  again (the old batches are kept, marked superseded). `--batch` and `--rounds` override the
  experiment for one call.
- **Cost**: one conversation per batch, on your model quota like runs. Haiku judging 10 formcad
  gearbox runs in 7 batches of 3 took 94 s and $0.03 by Claude Code's estimate. The judge reads
  the summary too: it tends to rank runs with fewer failed calls higher when the pictures look the
  same; say in the rubric if that should not count.
- A judge is a model with its own tastes: read its reasons (run panel) before trusting a score,
  and give it a rubric that names what to look at.

### Judge: planned

Decided or proposed by the owner (2026-12-15), not built yet:

- **Reference images, set by the owner.** An overall scale of 1 to 10 anchored by references at
  fixed points (e.g. 1, 3, 5, 7, 9) per task. The references are built on purpose, not taken from
  eval runs (so they don't move with the models), and the owner sets their numbers. They live with
  the task (formcad: `evals/references/<task>/`, see formcad `docs/plans/eval-references.md`),
  rendered by the same `post_run` as the runs, so the judge sees the same kind of pictures. Every
  judge call shows them with their numbers as calibration examples (not judged themselves); the
  judge places each run on that scale; the ranking stays the fine comparison within a batch. The
  text `scale` becomes optional short labels next to the references.
- **References as anchors in the fit.** One reference placed blind into each batch, its score
  fixed in the fit: scores on one scale across experiments, and an alarm when the judge ranks a
  known 3 above a known 9.
- **Measuring the judge (meta-evaluation).** Pairwise owner ratings in the Evals tab ("left or
  right", a few seconds each; 20 to 30 give an agreement rate per judge, rubric or model);
  self-consistency (the same runs in two rounds, ranked alike?) and position bias (does run-A win
  more than chance?), both from the saved judgments without new calls. Library picks (Slopables
  `featured`, `rating`) are labels too.
- **What the judge sees.** A run's pictures can hide its best part (formcad's Opus Geneva drive
  between two full plates looks like a box). Being built in formcad: `inside.png` with the housing drawn
  half-transparent (`opacity` render parameter). Possible next: the recipe or its outline as a
  judge input (3 to 8k tokens per run), weighed separately from the picture.
- **The judge takes its own pictures.** The judge is an ACP agent already: give it a read-only MCP
  of the server under test on each run's final model (formcad: `render_preview_png` with views,
  sections, `opacity`; inspect) to look where it wants. Costs: a longer session per batch, and
  every run of a batch must get the same views to stay comparable.

### Planned beyond the judge

Owner's direction (2026-12-15), not built yet:

- **Task templates for many scenarios.** Long term the runner should be generic enough to test all
  of contexter's file-edit scenarios: a task template with a `matrix:` of scenarios (instead of a
  generator per repo like formcad's `evals/gen-tasks.ts`), each with its own starting workspace
  (`start` folder, which tasks support already), and checks over the digest's file operations
  (which files were read and changed, in which order).
- **Agents steering RepoDeck.** Docs as markdown served as MCP resources (with the same text as help
  in the UI: how verdicts, compaction and the judge work), and eval tools in RepoDeck's MCP server
  (list experiments, start a run or a judge, read results), so an agent can run evals itself.
- **Decision models** (OpenRouter's Decisions API; Jev costs $0.042 per million input tokens):
  tried on 59 failed tool calls ($0.0025, 2 s, sensible labels). Possible uses: a cheap soft judge
  or pre-filter for open tasks, and labelling failed calls in digests. Not as a replacement for
  the judge on pictures.

## In RepoDeck

The **Evals** tab lists the experiments of all local repos, from their `evals/*.yaml` (a server
shows what was synced to it, read-only: see Remote):

- **Overview** (the tab's first page): per experiment its tasks, per task and agent the passed runs
  of the graded ones on each server (its version beside the id), the judge's mean score (`j`, 50 a
  typical run of the task) and points (`p`), the cost of the graded runs and when the last run
  started; in the experiment's header the totals (and, on a server, when it was synced). Hover a
  cell for broken and open runs. A click on the experiment opens it.
- **Results**: per task a table of agents (rows) and servers (columns): passed runs of the graded
  ones, a dot per repeat (green passed, red failed, yellow broken, blue to grade again, grey of an
  older definition, empty not run), cost and time. A column header says when a server's tools differ
  from the column before. A dot opens the run: failed checks first, the artifacts, then each request
  with every tool call (input and output) and the answer.
- **Edit / New experiment**: a form for the experiment file. Servers come from the repo's
  `server.json` (`npx` / `uvx` with a version) or a local build; agents are Claude Code with a model,
  an agentpool agent (manifest and name), a RepoDeck ACP runner (saved with its command and
  arguments, not its environment) or any ACP command. Each agent can load its live ACP models and
  config options (`session/options` when supported, else `session/new` + `session/close`) to pick a
  model and extra `config_options` (such as `thought_level` or `reasoning_effort`). It writes
  `evals/<id>.yaml`, comments in it are lost.
- **Run N missing** does what `bun run eval run` does, after asking; **Stop** is Ctrl-C (the run in
  progress counts as broken and is done again). The runner's output is under "log".
- **Judge** (when the experiment has a judge) does what `bun run eval judge` does, after asking
  with the number of judge calls. A cell shows the mean judge score of its runs (and their mean
  points total, `pts`, with a scale), a dot's tooltip its score, rank and points, and the run panel
  its points per criterion (the level texts as tooltip) and each batch the run was in: its place,
  the other runs (click to open them), its points there and the judge's reason. `eval report` and
  `eval judge` print the points per criterion and the total next to the score. The form edits the judge: its agent like a
  variant's, batch size and rounds.
- **+ texts** in the form adds a column with the same server whose tool texts you change; its
  "texts" button on the results page starts the server, shows its instructions, tool and parameter
  descriptions and saves what you change to the column's overrides file (see Overrides).

### Remote

Runs happen on a laptop (its logins, its quota); the RepoDeck on the server (`REPODECK_MIRROR=1`,
phil65.cloud) shows their results read-only. Results are git-ignored, so its mirror of the repos
never has them: they are sent.

```bash
bun run eval sync --dry-run                  # what would go, per experiment (files, bytes, deleted)
bun run eval sync                            # every experiment of the workspace
bun run eval sync evals/suite.yaml           # only these (the others on the server stay)
bun run eval sync --digests-only             # without run files: no tool inputs and outputs
bun run eval run evals/suite.yaml --sync     # after the run (also `judge --sync`)
```

- **Transport: rsync over SSH** into `/opt/repodeck/eval-sync/` on the server, which compose mounts
  read-only at `/data/evals` (`REPODECK_EVALS_DIR`). It uses the SSH access deploys already need:
  no upload endpoint, no token, nothing on the server can write results. Target:
  `REPODECK_EVAL_SYNC_TARGET` (default `phil65-cloud:/opt/repodeck/eval-sync`) or `--to
  <host:path>`: `[user@]host:/path` or an absolute local folder, nothing else (no rsync daemon, no
  option-like host). SSH runs in batch mode (a missing key fails, it never asks); paths go to the
  remote side unsplit (`-s`). One sync at a time (a lock file beside the staging copy). `REPODECK_EVAL_SYNC=1` makes every `run` and `judge` sync afterwards, also the ones the
  local Evals tab starts; a failed sync fails the command, the results stay.
- **What goes**, per experiment, to `<repo>/<file>/`: `snapshot.json` (the results as the local
  RepoDeck computes them: cells, verdict inputs, adaptive and judge state, the prompts, each run's
  judgments) and per run `runs/<task>/<server>/<variant>/<repeat>/` with `digest.json`, `run.json`
  (without `work_dir`; compacted runs have none) and the `artifacts/` its digest lists. Not sent:
  `log.jsonl`, `work/`, task folders and check scripts, experiment and overrides files, judge batch
  folders, environments, `results/_archive` or anything else not in the experiment now, and no
  command lines: agents and the judge go by type and model (`Claude Code · haiku`, `agentpool ·
  sonnet`), a recorded judge by the name and version it reported, an overrides file by its name.
  Everything written is scrubbed: the home folder becomes `~`, and obvious secret shapes are masked
  (`API_KEY=...`, `--token=...`, `Bearer ...`, `user:pass@` in URLs). That is a safety net, not a
  filter: a run file keeps the tool calls' inputs and outputs as the agent saw them (the server is
  the owner's, tailnet-only); `--digests-only` leaves run files out.
- **Why a snapshot** and not the experiment files: the run hash covers files the server doesn't have
  (local builds and manifests among the arguments, every file of a task folder), so computing the
  states there would call every run outdated. The server shows what the laptop showed at the sync.
- **Incremental**: a local staging copy (`<REPODECK_CACHE_DIR>/eval-sync/`) is rewritten only where
  something changed, and rsync sends only files whose content changed (a second sync sends the
  snapshots). `--delete` keeps the server equal to the staging copy, inside the experiments sent. A
  sync of all experiments also removes an experiment whose file is gone from its repo; one that
  can't be read now (a YAML error) or whose repo isn't found keeps what was sent, and a sync of all
  that finds no experiment at all (a wrong `REPODECK_ROOT`) stops before sending anything.
  formcad's five experiments: 425 files, 19 MB at first.
- **The server's tab**: the overview, results tables, dots, verdicts, run panels with artifacts and
  judge scores, "synced 2h ago" per experiment. No New, Edit, Run, Judge or texts buttons, no server
  starts (the server functions behind them refuse in mirror mode). Experiments, runs and artifacts
  are found by scanning the synced folder and named by repo, file, run key and a name the digest
  lists, never by a path from the browser. A snapshot of another shape (an older RepoDeck on the
  laptop) is left out; the others show.

**Step 2 (planned, not built):** start runs from the server. It sends a job to a registered runner
that has the logins: the laptop (when it's online), or a runner on phil65.cloud limited to one job
at a time (the box has 4 cores and also runs CI runners and docler). The runner syncs back when done.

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
- `delegation` (optional) lets the agent hand subtasks to subagents: see Delegation.

**Check**: a command, run in the task folder. `EVAL_RUN` is the path of the run file, `EVAL_WORKDIR`
the folder the agent worked in. With `json: true` its last line is
`{"checks": [{"name": "...", "pass": true, "detail": "..."}]}`. Without it, exit code 0 passes and 1
fails. Anything else is an error of the check. When a server keeps its result to itself, a check can
repeat the recorded tool calls (formcad's `evals/replay.ts`). Try a check on a right and a wrong
solution before paying for runs.

**Artifacts** (`post_run`): a task can make pictures of a run, kept for good: an image of the
result, an animation of how it was built, a video. After a run is graded, each `post_run` command
runs in the task folder with `EVAL_RUN` and `EVAL_WORKDIR` as for checks, and `EVAL_ARTIFACTS`, the
run's `artifacts/` folder (made before), where it writes its files:

```yaml
post_run:
  - { command: bun ../render.ts, description: construction, timeout: 300 }   # timeout: seconds, 300 by default
```

```ts
// evals/render.ts: replays the recorded calls and renders them
const run = JSON.parse(await Bun.file(process.env.EVAL_RUN!).text())
await Bun.write(`${process.env.EVAL_ARTIFACTS}/construction.webp`, await renderSteps(run.tool_calls))
```

- It never changes the run's status or checks. An exit code other than 0 or a timeout keeps what
  the command wrote so far and records the error in the digest (`artifacts_error`); the next
  commands still run.
- It runs after every new run, and after grading again only when the run has no artifacts yet.
  `bun run eval artifacts <experiment.yaml> [--task <id>] [--force] [--dry-run]` makes them for
  runs recorded earlier, without the agent: graded runs that still have their run file and no
  artifacts (`--force`: all of them again). Compacted runs are skipped (no run file).
- `post_run` is not part of the check or run hash: changing it marks no run changed. Files in the
  task folder are (a check could read them), so keep a hook's script outside it (`../render.ts`)
  if changing it shouldn't grade runs again.
- The runner prints each artifact's size and warns over 2 MB for one run (nothing is refused).
- The digest lists them (`artifacts: [{name, bytes, type}]`), and compaction keeps `artifacts/`,
  so the run panel shows them for good: images (`png`, `jpg`, `gif`, `webp`, also animated, `svg`)
  and videos (`webm`, `mp4`) above the exploration view, anything else as a download. Only plain
  files directly in `artifacts/` count (no folders, no links, no names starting with a dot).
- RepoDeck serves an artifact (`/api/eval-artifact`) by the run's key and a name its digest lists,
  never by a path from the browser; the content type comes from the extension.

**Experiment** ([schema](../schema/eval-experiment.schema.json)):

```yaml
experiment_id: versions
server_name: formcad      # as the agent sees it
tasks: [sliding-lid]
repeats: 2                # max_repeats and watch: see Adaptive repeats
servers:
  - { id: "0.33.0", command: npx, args: [-y, formcad@0.33.0, mcp] }
  - { id: "0.34.0", command: npx, args: [-y, formcad@0.34.0, mcp] }
variants:
  - { variant_id: haiku, agent: { type: claude-code, model: haiku } }
  - { variant_id: designer, agent: { type: acp, command: agentpool, args: [serve-acp, ./agentpool.yaml, --agent, designer] } }
```

Experiments that share their agents name them instead: `agents.yaml` in the same folder
([schema](../schema/eval-agents.schema.json)) describes each once, and `variants: [haiku, designer]`
takes them from there (described ones may stand beside names). Without `variants` an experiment has
all of `agents.yaml`, so a new model is one line there, and `run --agent <id>` tries it alone. Runs
are filed by the id and know the agent's settings, so moving an agent into the file keeps its runs.

```yaml
agents:
  haiku: { type: claude-code, model: haiku }
  designer: { type: acp, command: agentpool, args: [serve-acp, ./agentpool.yaml, --agent, designer] }
```

`claude-code` needs `claude-agent-acp` on the `PATH` and uses the Claude login (never
`ANTHROPIC_API_KEY`). It runs without your settings, skills, hooks, memory and other MCP servers, and
without its built-in tools unless `tools` lists some. Claude Code still tells the model the account's
name and e-mail. `acp` is any other ACP agent: describe it in detail in its own configuration, and
keep your personal settings out of it there (agentpool's Claude agents: `setting_sources: []`). Any
agent may also pass `config_options` (keyed by ACP `configId` or `category`, e.g.
`{ thought_level: "xhigh" }` or `{ reasoning_effort: "high" }`), applied after `model`. An `acp`
agent's `session_meta` is sent as the `_meta` of `session/new`, for extensions an agent reads only
there. Antigravity (`agy acp` 1.6) loads a client's MCP tools lazily: the model reads their schemas
from files with its own file tool before it calls them through `call_mcp_tool`.
`session_meta: { antigravity: { eagerMcpServers: [<server_name>] } }` puts the server's tools in
its prompt instead, as other agents get them (`mcp_<server>_<tool>` in the run file); a task
with delegation adds its `delegation` server there by itself. Its own
tools still need its configuration: a custom agent with `tools: []` and `inheritMcp: true`
(`agy acp --agent <name>`) has none besides `list_resources`, `read_resource` and `manage_task`.

In the command and arguments of servers and agents, `./` and `../` are relative to the experiment, so
`{ id: local, command: bun, args: [../dist/cli.js, mcp] }` tests a local build. Give every build its
own `id`.

**Overrides** ([schema](../schema/eval-overrides.schema.json)): would other tool texts help? A server
entry with `overrides: <file>` (relative to the experiment) gives the agent the same server with
changed texts, without a new build:

```yaml
servers:
  - { id: "0.34.0", command: npx, args: [-y, formcad@0.34.0, mcp] }
  - { id: "0.34.0-texts", command: npx, args: [-y, formcad@0.34.0, mcp], overrides: ./texts.yaml }
```

```yaml
# texts.yaml, every field optional
instructions: "..."          # replaces the server's instructions (initialize)
tools:
  build_recipe:
    description: "..."       # replaces the tool's description
    params:                  # replace descriptions of top-level inputSchema properties
      recipe: "..."
```

The agent starts `scripts/mcp-overrides.ts <file> -- <command> <args>`, a proxy that passes every
message through and changes only the answers to `initialize` and `tools/list`. A tool or parameter
the server doesn't have is an error that names it: the server check reports the server as broken
before any model runs. It changes only these texts: not what a tool returns (a manual a tool hands
out stays the server's), not nested parameters, not names, schemas or behaviour. Changed texts are
another experiment (`run` refuses to mix them); a new comment in the file is not. Try a file by hand
with `bun scripts/mcp-overrides.ts texts.yaml -- <command> <args>` as the MCP server of any client.

### Delegation

Can an agent split a large job (a whole project: docs, brand, drawings, slides) into subtasks
and hand them on with purpose? The harnesses' own subagents differ by vendor (Claude Code's Task
tool, Codex's own, none for Antigravity over ACP, which runs without built-in tools on purpose), so
comparing them would compare harnesses. RepoDeck gives every agent the same delegation instead:

```yaml
# task.yaml
delegation: true                         # max 6, concurrency 3
delegation: { max: 4, concurrency: 2 }   # or own limits
```

- **What the agent sees**: a second MCP server, `delegation`, next to the one under test, with two
  tools. `delegate({ brief, label? })` starts a subagent and returns its id (`d1`, `d2`, ...) at
  once. `wait_delegates({ ids?, timeout_s? })` blocks until those subagents (default: all whose
  result it hasn't had) are done, at most 25 s (harness tool-call timeouts are short, Codex's about
  60 s, and an agent that finishes a tool call before it honours a cancelled turn must be done
  within the 30 s the runner gives it), and returns each finished one's final message, its status,
  calls and time, and which are still working: it calls again to keep waiting. A result counts as
  given once the answer was sent; a wait the client cancels (`notifications/cancelled`) or whose
  connection closes gives nothing, and its results come with the next wait. A label is cut to one
  line of 80 characters. Over `max` a `delegate` is refused; past
  `concurrency` it is queued and starts when one is done. The tool descriptions say the rest: the
  same model, tools and folder, a subagent sees only the brief, its final message is its result.
  The prompt says nothing about delegation: whether and how to use it is part of the task.
- **A subagent** is a sub-session of the run's agent as the variant describes it (Claude Code with
  its model and tools, or the ACP command with its environment, model, `config_options`,
  `system_prompt` and `session_meta`), with the task's server (its own process, in the same
  folder: a server that keeps its state on disk shows it the same files) and the brief as its only
  prompt, under the task's `run_limits`. It gets no delegation (depth 1). Subagents still working
  when the run ends (done, a limit, an error) are stopped: their turn is cancelled as a limit does,
  so their usage is kept, then the folder is copied and graded. One that never got its prompt cost
  nothing. A subagent that finished on its own while being stopped keeps its status. Ctrl-C
  stops them at once, and no queued one starts after it. Parallel subagents write the same folder; keeping out of each other's way is the
  agent's job.
- **How**: the runner serves the tools itself, in its process, on a Unix socket in a private temp
  folder (`src/server/evals/delegation.ts`); the agent starts `scripts/eval-delegate-relay.ts
  <socket>` as a stdio MCP server, which only relays. So the run owns its subagents (Ctrl-C stops
  them too) and records them without another process.
- **Recorded**: `run.json` gets `delegates`: per subagent its id, label, brief, the request it was
  asked in, when it was queued, started and ended, status (`done`, `stopped` at a limit, `error`,
  `cancelled` when the run ended first), its final text, tool calls, usage and cost. The run's
  `usage` and `cost_usd` include them (unknown when any part is), so cost and token metrics compare
  fairly with agents that do everything themselves; `tool_calls` holds the agent's own calls.
  Each subagent's log is `delegates/<id>.jsonl` beside `log.jsonl` (compaction deletes both).
- **Digest**: the subagents' calls are among the steps, marked `delegate: "d1"` (so `toolCalls`,
  failed calls and files touched count them), and `delegation` has the metrics: how many, at most
  how many at once, the briefs' length, the subagents' time together, and per subagent its brief
  and final text (cut to 4000 characters each), status, calls and cost. The run panel shows them
  under "Subagents".
- **Judge**: with `include_summary` a run's `summary.md` lists its own calls and then each subagent:
  status, calls, the brief and its final message. The prompt tells the judge so, and the rubric can
  ask whether delegation was used with purpose (clear, self-contained briefs, parallel where it
  helps, results used).
- **Hashes**: `delegation` is part of the run hash only when on, so tasks without it keep their
  runs; turning it on (or changing the limits) makes another experiment.
- **Antigravity**: `agy acp` loads only the servers in `session_meta.antigravity.eagerMcpServers`
  eagerly. When the experiment lists some, the runner adds `delegation` to the list for the run's
  agent, so its tools come the same way as the server's; subagents get the experiment's list as it
  is. Without a list both stay lazy.
- **Cost**: with a subscription the subagents' cost is the agent's estimate too. A smoke test
  (Claude Code haiku delegating one `add` call to one subagent) took 4 s and $0.002 in all.

**Run** (`run.json`, [schema](../schema/eval-run.schema.json)): versions, answers, tool calls, tokens,
cost and checks. Beside it are `log.jsonl` with every update, `work/`, the agent's folder,
`digest.json` (below) and `artifacts/` (made by `post_run`).

## Digests and compaction

Most of a run is noise once it is graded. What later comparisons need is small: who ran what, the
verdict, tokens, cost and time, and the flow of tool calls. `digest.json`
([schema](../schema/eval-digest.schema.json)) keeps that, about 2 KB a run:

- the run's identity and hashes (so "done", "to grade" and "changed" still work), status, usage,
  cost, time, the server's version and tool names;
- the checks: passed of total, and the first 20 failed ones with a short detail;
- per tool call: the tool, ok or failed (with the error's first line and code, `[VALIDATION_ERROR]`),
  the size of its answer, a one-line summary and the files it touched (`read`, `search`, `list`,
  `edit`, `write`, `delete`), relative to the run's folder. Files come from Claude Code's file tools
  (Read, Edit, Write, Grep, Glob, ...), from the `locations` an ACP agent sends, and from shell
  commands as [shlens](https://github.com/phil65/shlens) reads them (`rg -l x src | xargs sed -i
  ...` searches and edits `src`).

The runner writes it with the run file. Runs recorded before get one when first read. The results
table, the metrics, the verdicts and `eval report` read only digests.

**Compaction** deletes `run.json`, `log.jsonl`, `delegates/` and `work/` and keeps `digest.json` (anything else
in the folder stays, `artifacts/` too). `report`, and `run` once it is done (after any grading, `--regrade`
included), compact runs started more than 14 days ago (`REPODECK_EVAL_KEEP_DAYS`, `0`: never);
`bun run eval compact <experiment.yaml>` compacts every such run now (`--older-than <days>`,
`--dry-run` lists them and the space freed). Only settled runs go: passed or failed, of the
experiment as it is now, not waiting to be graded again after a changed check. Broken runs, runs of
an older prompt, server or agent, and runs no longer in the experiment are left alone. A compacted
run counts as before, but it can't be graded again: `--regrade` skips it, and after a changed check
it keeps its old verdict. Its run panel shows the flow of calls without inputs and outputs, marked
"compacted".

**Exploration**: the run panel shows the files a run touched as a tree, with a play button and a
step scrubber. The current step's files light up (read blue, search and list grey, edit orange,
write green, delete red); the bar beside a file counts its touches so far. Below the tool chips:
files touched, files read before the first change, re-reads, and failed shell commands. It works
from the digest, so it stays after compaction; a run that only used the MCP server has one line.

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

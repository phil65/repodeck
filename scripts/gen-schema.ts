import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  evalAgentsFileSchema,
  evalDigestSchema,
  evalExperimentSchema,
  evalOverridesSchema,
  evalRunSchema,
  evalTaskSchema,
  judgmentsSchema,
} from '../src/lib/eval-schema'
import { repodeckManifestSchema } from '../src/lib/manifest-schema'

const SCHEMAS = [
  {
    file: 'repodeck.schema.json',
    title: 'RepoDeck Manifest (.repodeck.toml)',
    description:
      'Formal manifest for declaring upstream spec/dependency watchers and recurring maintenance tasks in a repository.',
    schema: repodeckManifestSchema,
    io: 'input',
  },
  {
    file: 'eval-task.schema.json',
    title: 'MCP server eval: task (task.yaml)',
    description: 'What an agent is asked to do with an MCP server, and how the result is checked.',
    schema: evalTaskSchema,
    io: 'input',
  },
  {
    file: 'eval-experiment.schema.json',
    title: 'MCP server eval: experiment',
    description: 'Which server versions and agents do which tasks, and how often.',
    schema: evalExperimentSchema,
    io: 'input',
  },
  {
    file: 'eval-agents.schema.json',
    title: 'MCP server eval: agents (agents.yaml)',
    description: 'Agents that the experiments in the same folder share, by id.',
    schema: evalAgentsFileSchema,
    io: 'input',
  },
  {
    file: 'eval-overrides.schema.json',
    title: 'MCP server eval: overrides',
    description: 'Texts of an MCP server that an eval replaces: its instructions, tool and parameter descriptions.',
    schema: evalOverridesSchema,
    io: 'input',
  },
  {
    file: 'eval-run.schema.json',
    title: 'MCP server eval: run (run.json)',
    description: 'What happened in one run.',
    schema: evalRunSchema,
    io: 'output',
  },
  {
    file: 'eval-digest.schema.json',
    title: 'MCP server eval: run digest (digest.json)',
    description: 'What stays of a run long term: verdict, cost and the flow of tool calls with the files they touched.',
    schema: evalDigestSchema,
    io: 'output',
  },
  {
    file: 'eval-judgments.schema.json',
    title: 'MCP server eval: judgments of a task (judgments/<task>.json)',
    description:
      "The LLM judge's batches of one task (runs under letters, ranking, reasons) and the scores fitted from them.",
    schema: judgmentsSchema,
    io: 'output',
  },
] as const

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.resolve(scriptDir, '..', 'schema')
await fs.mkdir(outDir, { recursive: true })
for (const { file, title, description, schema, io } of SCHEMAS) {
  const enriched = {
    $id: `https://raw.githubusercontent.com/phil65/repodeck/main/schema/${file}`,
    title,
    description,
    ...z.toJSONSchema(schema, { target: 'draft-2020-12', io }),
  }
  const outFile = path.join(outDir, file)
  await fs.writeFile(outFile, `${JSON.stringify(enriched, null, 2)}\n`, 'utf8')
  console.log(`Wrote ${outFile}`)
}

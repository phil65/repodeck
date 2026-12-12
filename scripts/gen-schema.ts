import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { repodeckManifestSchema } from '../src/lib/manifest-schema'

const jsonSchema = z.toJSONSchema(repodeckManifestSchema, {
  target: 'draft-2020-12',
})

const enriched = {
  $id: 'https://raw.githubusercontent.com/phil65/repodeck/main/schema/repodeck.schema.json',
  title: 'RepoDeck Manifest (.repodeck.toml)',
  description:
    'Formal manifest for declaring upstream spec/dependency watchers and recurring maintenance tasks in a repository.',
  ...jsonSchema,
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.resolve(scriptDir, '..', 'schema')
await fs.mkdir(outDir, { recursive: true })
const outFile = path.join(outDir, 'repodeck.schema.json')
await fs.writeFile(outFile, `${JSON.stringify(enriched, null, 2)}\n`, 'utf8')
console.log(`Wrote ${outFile}`)

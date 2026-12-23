import { type EvalOverrides, evalOverridesSchema } from '../../lib/eval-schema'
import { readYaml } from './plan'

export function loadOverrides(file: string): Promise<EvalOverrides> {
  // A file with only comments (every text back to the server's) is no overrides
  return readYaml(file, evalOverridesSchema, {})
}

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The `initialize` result with the overridden instructions. */
export function overrideInitialize(result: Json, overrides: EvalOverrides): Json {
  return overrides.instructions === undefined ? result : { ...result, instructions: overrides.instructions }
}

/**
 * One page of `tools/list` with the overridden descriptions. Throws for a parameter the tool lacks;
 * a missing tool shows only after the last page (`missingTools`).
 */
export function overrideTools(tools: unknown[], overrides: EvalOverrides): unknown[] {
  return tools.map((tool) => {
    if (!isObject(tool) || typeof tool.name !== 'string') return tool
    const override = Object.hasOwn(overrides.tools, tool.name) ? overrides.tools[tool.name] : undefined
    if (!override) return tool
    const changed: Json = { ...tool }
    if (override.description !== undefined) changed.description = override.description
    const params = Object.entries(override.params)
    if (params.length > 0) {
      const schema = isObject(tool.inputSchema) ? tool.inputSchema : {}
      const properties = isObject(schema.properties) ? schema.properties : {}
      const unknown = params
        .map(([name]) => name)
        .filter((name) => !Object.hasOwn(properties, name) || !isObject(properties[name]))
      if (unknown.length > 0) {
        const has = Object.keys(properties)
        throw new Error(
          `tool "${tool.name}" has no parameter ${unknown.map((n) => `"${n}"`).join(', ')}${has.length ? ` (it has: ${has.join(', ')})` : ''}`,
        )
      }
      changed.inputSchema = {
        ...schema,
        properties: {
          ...properties,
          ...Object.fromEntries(
            params.map(([name, description]) => [name, { ...(properties[name] as Json), description }]),
          ),
        },
      }
    }
    return changed
  })
}

/** Overridden tools the server doesn't have, given all names of a complete `tools/list`. */
export function missingTools(overrides: EvalOverrides, names: ReadonlySet<string>): string[] {
  return Object.keys(overrides.tools).filter((name) => !names.has(name))
}

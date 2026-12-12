/**
 * The JSON Schema subset a skill tool may declare. The same schema goes to the
 * provider and validates arguments here, so the catalog rejects any keyword this
 * file does not enforce. Strings and arrays must declare an upper bound.
 */

export type ArgumentSchema = Record<string, unknown>

const COMMON = new Set(["type", "description"])
const KEYWORDS: Record<string, Set<string>> = {
  object: new Set(["properties", "required", "additionalProperties"]),
  string: new Set(["minLength", "maxLength", "enum"]),
  integer: new Set(["minimum", "maximum", "enum"]),
  number: new Set(["minimum", "maximum"]),
  boolean: new Set(),
  array: new Set(["items", "minItems", "maxItems"]),
}
const MAX_DEPTH = 4

/** Returns a reason the schema is unsupported, or null when it is usable. */
export function schemaProblem(
  schema: unknown,
  path = "parameters"
): string | null {
  return check(schema, path, 0, true)
}

/** Like `schemaProblem`, but any supported type may sit at the root. */
export function valueSchemaProblem(
  schema: unknown,
  path = "schema"
): string | null {
  return check(schema, path, 0)
}

function check(
  schema: unknown,
  path: string,
  depth: number,
  root = false
): string | null {
  if (!isRecord(schema)) return `${path} must be an object`
  if (depth > MAX_DEPTH) return `${path} nests too deeply`
  const type = schema.type
  if (typeof type !== "string" || !Object.hasOwn(KEYWORDS, type))
    return `${path}.type must be one of ${Object.keys(KEYWORDS).join(", ")}`
  if (root && type !== "object") return `${path} must describe an object`
  for (const key of Object.keys(schema)) {
    if (!COMMON.has(key) && !KEYWORDS[type].has(key))
      return `${path}.${key} is not supported for ${type}`
  }
  if (
    schema.description !== undefined &&
    typeof schema.description !== "string"
  )
    return `${path}.description must be a string`

  switch (type) {
    case "object": {
      const { properties = {}, required = [] } = schema
      if (!isRecord(properties)) return `${path}.properties must be an object`
      // An omitted value would tell the provider extra keys are fine while validation rejects them.
      if (schema.additionalProperties !== false)
        return `${path}.additionalProperties must be false`
      if (
        !Array.isArray(required) ||
        required.some(
          (name) => typeof name !== "string" || !Object.hasOwn(properties, name)
        )
      )
        return `${path}.required must name declared properties`
      for (const [name, child] of Object.entries(properties)) {
        const problem = check(child, `${path}.properties.${name}`, depth + 1)
        if (problem) return problem
      }
      return null
    }
    case "string":
      if (schema.enum !== undefined) {
        if (schema.minLength !== undefined || schema.maxLength !== undefined)
          return `${path} cannot combine enum with length limits`
        return Array.isArray(schema.enum) &&
          schema.enum.length > 0 &&
          schema.enum.every((v) => typeof v === "string")
          ? null
          : `${path}.enum must list strings`
      }
      return bound(schema, path, "minLength", "maxLength")
    case "integer":
    case "number":
      if (
        schema.enum !== undefined &&
        (!Array.isArray(schema.enum) || !schema.enum.every(Number.isInteger))
      )
        return `${path}.enum must list integers`
      for (const key of ["minimum", "maximum"])
        if (schema[key] !== undefined && typeof schema[key] !== "number")
          return `${path}.${key} must be a number`
      return null
    case "array":
      return (
        bound(schema, path, "minItems", "maxItems") ??
        check(schema.items, `${path}.items`, depth + 1)
      )
    default:
      return null
  }
}

function bound(
  schema: Record<string, unknown>,
  path: string,
  min: string,
  max: string
) {
  if (!Number.isInteger(schema[max]) || (schema[max] as number) < 0)
    return `${path}.${max} is required`
  if (schema[min] !== undefined && !Number.isInteger(schema[min]))
    return `${path}.${min} must be an integer`
  return null
}

/** Returns the first argument problem, or null. Assumes `schemaProblem` accepted the schema. */
export function argumentProblem(
  schema: ArgumentSchema,
  value: unknown,
  path = "arguments"
): string | null {
  switch (schema.type) {
    case "object": {
      if (!isRecord(value)) return `${path} must be an object`
      const { properties = {}, required = [] } = schema as {
        properties?: Record<string, ArgumentSchema>
        required?: string[]
      }
      for (const name of required)
        if (!Object.hasOwn(value, name) || value[name] === undefined)
          return `${path}.${name} is required`
      for (const [name, item] of Object.entries(value)) {
        if (!Object.hasOwn(properties, name))
          return `${path}.${name} is not a known argument`
        const problem = argumentProblem(
          properties[name],
          item,
          `${path}.${name}`
        )
        if (problem) return problem
      }
      return null
    }
    case "string": {
      if (typeof value !== "string") return `${path} must be a string`
      if (Array.isArray(schema.enum))
        return schema.enum.includes(value)
          ? null
          : `${path} must be one of ${schema.enum.join(", ")}`
      // JSON Schema counts code points, not UTF-16 units.
      const length = [...value].length
      if (length > (schema.maxLength as number))
        return `${path} is longer than ${schema.maxLength} characters`
      if (typeof schema.minLength === "number" && length < schema.minLength)
        return `${path} is shorter than ${schema.minLength} characters`
      return null
    }
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value))
        return `${path} must be a number`
      if (schema.type === "integer" && !Number.isInteger(value))
        return `${path} must be an integer`
      if (Array.isArray(schema.enum) && !schema.enum.includes(value))
        return `${path} must be one of ${schema.enum.join(", ")}`
      if (typeof schema.minimum === "number" && value < schema.minimum)
        return `${path} must be at least ${schema.minimum}`
      if (typeof schema.maximum === "number" && value > schema.maximum)
        return `${path} must be at most ${schema.maximum}`
      return null
    }
    case "boolean":
      return typeof value === "boolean" ? null : `${path} must be a boolean`
    case "array": {
      if (!Array.isArray(value)) return `${path} must be an array`
      if (value.length > (schema.maxItems as number))
        return `${path} has more than ${schema.maxItems} items`
      if (typeof schema.minItems === "number" && value.length < schema.minItems)
        return `${path} has fewer than ${schema.minItems} items`
      for (let index = 0; index < value.length; index++) {
        const problem = argumentProblem(
          schema.items as ArgumentSchema,
          value[index],
          `${path}[${index}]`
        )
        if (problem) return problem
      }
      return null
    }
    default:
      return `${path} has an unsupported schema`
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

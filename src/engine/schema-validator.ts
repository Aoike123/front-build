import { isDeepStrictEqual } from 'node:util';

export interface JsonSchema {
  [annotation: string]: unknown;
  $ref?: string;
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  items?: JsonSchema;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function pointer(ref: string, root: JsonSchema): JsonSchema {
  if (!ref.startsWith('#/')) throw new Error('Unsupported $ref: ' + ref);
  let target: unknown = root;
  for (const token of decodeURIComponent(ref.slice(2)).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if ((!object(target) && !Array.isArray(target)) || !Object.hasOwn(target, key))
      throw new Error('Unknown $ref: ' + ref);
    target = (target as Record<string, unknown>)[key];
  }
  if (!object(target)) throw new Error('Expected schema at ' + ref);
  return target;
}
function matches(value: unknown, type: string): boolean {
  switch (type) {
    case 'array':
      return Array.isArray(value);
    case 'object':
      return object(value);
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return Number.isFinite(value);
    case 'null':
      return value === null;
    case 'string':
    case 'boolean':
      return typeof value === type;
    default:
      throw new Error('Unknown schema type: ' + type);
  }
}

export function validateSchema(
  value: unknown,
  schema: JsonSchema,
  location = '$',
  root = schema,
  refs = new Set<string>(),
): void {
  if (schema.$ref !== undefined) {
    if (refs.has(schema.$ref)) throw new Error('Circular $ref: ' + schema.$ref);
    validateSchema(value, pointer(schema.$ref, root), location, root, new Set(refs).add(schema.$ref));
  }
  const types = schema.type;
  if (types && !(Array.isArray(types) ? types : [types]).some((t) => matches(value, t))) {
    throw new Error(location + ' expected ' + types);
  }
  if (
    (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(schema.const, value)) ||
    (schema.enum && !schema.enum.some((v) => isDeepStrictEqual(v, value)))
  ) {
    throw new Error('Invalid value at ' + location);
  }
  if (
    typeof value === 'number' &&
    (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))
  ) {
    throw new Error('Out of range at ' + location);
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0)) throw new Error('Missing items at ' + location);
    if (schema.items)
      value.forEach((item, i) => validateSchema(item, schema.items!, location + '[' + i + ']', root));
  }
  if (object(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) throw new Error(location + ' missing ' + key);
    }
    for (const [key, item] of Object.entries(value)) {
      const sub =
        schema.properties && Object.hasOwn(schema.properties, key)
          ? schema.properties[key]
          : schema.additionalProperties;
      if (sub === false) throw new Error('Unexpected field ' + location + '.' + key);
      if (object(sub)) validateSchema(item, sub, location + '.' + key, root);
    }
  }
}

export function inlineSchema(node: JsonSchema, root?: JsonSchema, seen?: Set<string>): JsonSchema;
export function inlineSchema(node: unknown[], root: JsonSchema, seen?: Set<string>): unknown[];
export function inlineSchema(node: unknown, root: JsonSchema, seen?: Set<string>): unknown;
export function inlineSchema(
  node: unknown,
  root: JsonSchema = node as JsonSchema,
  seen = new Set<string>(),
): unknown {
  if (Array.isArray(node)) return node.map((value) => inlineSchema(value, root, seen));
  if (!object(node)) return node;
  return expandSchema(node, root, seen);
}

function expandSchema(node: JsonSchema, root: JsonSchema, seen: Set<string>): JsonSchema {
  const { $ref, definitions, $defs, ...result } = node;
  if (result.properties)
    result.properties = Object.fromEntries(
      Object.entries(result.properties).map(([key, sub]) => [key, inlineSchema(sub, root, seen)]),
    );
  if (result.items) result.items = inlineSchema(result.items, root, seen);
  if (object(result.additionalProperties))
    result.additionalProperties = inlineSchema(result.additionalProperties, root, seen);
  // Containers such as the bundled "panels" map may also contain schemas.
  for (const [key, sub] of Object.entries(result)) {
    if (['properties', 'items', 'additionalProperties', 'const', 'enum', 'default', 'examples'].includes(key))
      continue;
    if (object(sub)) result[key] = inlineSchema(sub, root, seen);
    else if (Array.isArray(sub)) result[key] = sub.map((v) => (object(v) ? inlineSchema(v, root, seen) : v));
  }
  if ($ref === undefined) return result;
  if (seen.has($ref)) throw new Error('Circular $ref: ' + $ref);
  return { ...inlineSchema(pointer($ref, root), root, new Set(seen).add($ref)), ...result };
}

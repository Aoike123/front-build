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
  maxItems?: number;
  minProperties?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const keywords = new Set([
  '$schema', '$ref', '$defs', 'definitions', 'title', 'description', 'default', 'examples',
  'type', 'enum', 'const', 'minimum', 'maximum', 'minItems', 'maxItems', 'items',
  'minLength', 'maxLength', 'pattern', 'minProperties', 'properties', 'required',
  'additionalProperties', 'anyOf',
]);
function checkSchema(schema: JsonSchema, book = false) {
  for (const [key, sub] of Object.entries(schema)) {
    if (!keywords.has(key) && !(book && key === 'panels')) throw new Error('Unknown schema keyword: ' + key);
    if (['properties', '$defs', 'definitions', 'panels'].includes(key) && object(sub))
      Object.values(sub).forEach((child) => checkSchema(child as JsonSchema));
    if ((key === 'items' || key === 'additionalProperties') && object(sub)) checkSchema(sub);
    if (key === 'anyOf' && Array.isArray(sub)) sub.forEach((child) => checkSchema(child));
    if (key === 'pattern') new RegExp(String(sub), 'u');
  }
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
  checkSchema(root, Object.hasOwn(root, 'definitions') && Object.hasOwn(root, 'panels'));
  if (schema !== root) checkSchema(schema);
  validateValue(value, schema, location, root, refs);
}

function validateValue(value: unknown, schema: JsonSchema, location: string, root: JsonSchema, refs = new Set<string>()): void {
  if (schema.$ref !== undefined) {
    if (refs.has(schema.$ref)) throw new Error('Circular $ref: ' + schema.$ref);
    validateValue(value, pointer(schema.$ref, root), location, root, new Set(refs).add(schema.$ref));
  }
  if (schema.anyOf && !schema.anyOf.some((sub) => {
    try { validateValue(value, sub, location, root, refs); return true; }
    catch { return false; }
  })) throw new Error('No matching anyOf schema at ' + location);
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
  if (typeof value === 'string') {
    const length = [...value].length;
    if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity))
      throw new Error('Invalid string length at ' + location);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value))
      throw new Error('Pattern mismatch at ' + location);
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0)) throw new Error('Missing items at ' + location);
    if (value.length > (schema.maxItems ?? Infinity)) throw new Error('Too many items at ' + location);
    if (schema.items)
      value.forEach((item, i) => validateValue(item, schema.items!, location + '[' + i + ']', root));
  }
  if (object(value)) {
    if (Object.keys(value).length < (schema.minProperties ?? 0))
      throw new Error('Too few properties at ' + location);
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) throw new Error(location + ' missing ' + key);
    }
    for (const [key, item] of Object.entries(value)) {
      const sub =
        schema.properties && Object.hasOwn(schema.properties, key)
          ? schema.properties[key]
          : schema.additionalProperties;
      if (sub === false) throw new Error('Unexpected field ' + location + '.' + key);
      if (object(sub)) validateValue(item, sub, location + '.' + key, root);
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
  if (object(root)) checkSchema(root, Object.hasOwn(root, 'definitions') && Object.hasOwn(root, 'panels'));
  if (Array.isArray(node)) return node.map((value) => inlineSchema(value, root, seen));
  if (!object(node)) return node;
  if (node !== root) checkSchema(node);
  return expandSchema(node, root, seen);
}

function expandSchema(node: JsonSchema, root: JsonSchema, seen: Set<string>): JsonSchema {
  const { $ref, definitions, $defs, ...result } = node;
  if (result.properties)
    result.properties = Object.fromEntries(
      Object.entries(result.properties).map(([key, sub]) => [key, expandSchema(sub, root, seen)]),
    );
  if (result.items) result.items = expandSchema(result.items, root, seen);
  if (object(result.additionalProperties))
    result.additionalProperties = expandSchema(result.additionalProperties, root, seen);
  if (result.anyOf) result.anyOf = result.anyOf.map((sub) => expandSchema(sub, root, seen));
  if (object(result.panels))
    result.panels = Object.fromEntries(Object.entries(result.panels).map(([k, v]) => [k, expandSchema(v as JsonSchema, root, seen)]));
  if ($ref === undefined) return result;
  if (seen.has($ref)) throw new Error('Circular $ref: ' + $ref);
  return { ...expandSchema(pointer($ref, root), root, new Set(seen).add($ref)), ...result };
}

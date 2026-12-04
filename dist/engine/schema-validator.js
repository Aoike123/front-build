import { isDeepStrictEqual } from 'node:util';
function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function pointer(ref, root) {
    if (!ref.startsWith('#/'))
        throw new Error('Unsupported $ref: ' + ref);
    let target = root;
    for (const token of decodeURIComponent(ref.slice(2)).split('/')) {
        const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
        if ((!object(target) && !Array.isArray(target)) || !Object.hasOwn(target, key))
            throw new Error('Unknown $ref: ' + ref);
        target = target[key];
    }
    if (!object(target))
        throw new Error('Expected schema at ' + ref);
    return target;
}
function matches(value, type) {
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
export function validateSchema(value, schema, location = '$', root = schema, refs = new Set()) {
    if (schema.$ref !== undefined) {
        if (refs.has(schema.$ref))
            throw new Error('Circular $ref: ' + schema.$ref);
        validateSchema(value, pointer(schema.$ref, root), location, root, new Set(refs).add(schema.$ref));
    }
    const types = schema.type;
    if (types && !(Array.isArray(types) ? types : [types]).some((t) => matches(value, t))) {
        throw new Error(location + ' expected ' + types);
    }
    if ((Object.hasOwn(schema, 'const') && !isDeepStrictEqual(schema.const, value)) ||
        (schema.enum && !schema.enum.some((v) => isDeepStrictEqual(v, value)))) {
        throw new Error('Invalid value at ' + location);
    }
    if (typeof value === 'number' &&
        (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) {
        throw new Error('Out of range at ' + location);
    }
    if (Array.isArray(value)) {
        if (value.length < (schema.minItems ?? 0))
            throw new Error('Missing items at ' + location);
        if (schema.items)
            value.forEach((item, i) => validateSchema(item, schema.items, location + '[' + i + ']', root));
    }
    if (object(value)) {
        for (const key of schema.required ?? []) {
            if (!Object.hasOwn(value, key))
                throw new Error(location + ' missing ' + key);
        }
        for (const [key, item] of Object.entries(value)) {
            const sub = schema.properties && Object.hasOwn(schema.properties, key)
                ? schema.properties[key]
                : schema.additionalProperties;
            if (sub === false)
                throw new Error('Unexpected field ' + location + '.' + key);
            if (object(sub))
                validateSchema(item, sub, location + '.' + key, root);
        }
    }
}
export function inlineSchema(node, root = node, seen = new Set()) {
    if (Array.isArray(node))
        return node.map((value) => inlineSchema(value, root, seen));
    if (!object(node))
        return node;
    return expandSchema(node, root, seen);
}
function expandSchema(node, root, seen) {
    const { $ref, definitions, $defs, ...result } = node;
    if (result.properties)
        result.properties = Object.fromEntries(Object.entries(result.properties).map(([key, sub]) => [key, inlineSchema(sub, root, seen)]));
    if (result.items)
        result.items = inlineSchema(result.items, root, seen);
    if (object(result.additionalProperties))
        result.additionalProperties = inlineSchema(result.additionalProperties, root, seen);
    // Containers such as the bundled "panels" map may also contain schemas.
    for (const [key, sub] of Object.entries(result)) {
        if (['properties', 'items', 'additionalProperties', 'const', 'enum', 'default', 'examples'].includes(key))
            continue;
        if (object(sub))
            result[key] = inlineSchema(sub, root, seen);
        else if (Array.isArray(sub))
            result[key] = sub.map((v) => (object(v) ? inlineSchema(v, root, seen) : v));
    }
    if ($ref === undefined)
        return result;
    if (seen.has($ref))
        throw new Error('Circular $ref: ' + $ref);
    return { ...inlineSchema(pointer($ref, root), root, new Set(seen).add($ref)), ...result };
}

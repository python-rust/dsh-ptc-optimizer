/**
 * Read-only argument diagnosis for tool calls.
 *
 * Arguments are never rewritten or executed here. When the host's complete
 * schema validator is available (or injected by a caller), a lossless shadow
 * candidate is offered only when the original arguments fail validation, the
 * only changes are canonical integer or boolean conversions of top-level
 * scalar fields, and the candidate passes the complete validator. Without such
 * a validator, only top-level provable issues are reported: a non-object root,
 * missing required fields, undeclared fields under additionalProperties: false,
 * and direct scalar type conflicts. Schemas outside a simple object-rooted
 * keyword subset are left to the host validator instead of being guessed at.
 *
 * Messages report field names and expected types only, never supplied values,
 * and are bounded in length. Validators only ever receive a bounded,
 * descriptor-read data tree (schema annotations may carry optional undefined
 * members); accessors are never invoked and cycles or over-limit graphs stay
 * on the suggestion-only path.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';

const HOST_TOOLS_PACKAGE = '@deepseek-ai/dsh-tools';

const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const EXPECTED_LABEL = Object.freeze({
  object: 'an object',
  array: 'an array',
  string: 'a string',
  number: 'a number',
  integer: 'an integer',
  boolean: 'a boolean',
  null: 'null',
});

/** Canonical JSON integer text only: no padding, leading zeros, plus sign, or fraction. */
const INTEGER_TEXT = /^-?(?:0|[1-9][0-9]*)$/;

const ROOT_OBJECT_MESSAGE = 'arguments must be an object; suggestion only, arguments were not changed';
// Length bounds are Unicode code points; truncation never splits surrogate pairs.
const MAX_MESSAGE_LENGTH = 240;
const MAX_FIELD_LENGTH = 48;
const MAX_ISSUES_PER_KIND = 4;
const MAX_KEYS = 64;
const MAX_JSON_NODES = 8192;
const MAX_JSON_DEPTH = 64;

// Local fallback inference is limited to this simple object-rooted subset.
// Any other keyword is left to the host validator instead of being guessed at.
const ROOT_KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'title', 'description', 'default', 'examples']);
const FIELD_KEYWORDS = new Set(['type', 'enum', 'const', 'properties', 'required', 'additionalProperties', 'items', 'title', 'description', 'default', 'examples']);

/**
 * Trusted absolute host anchors, in priority order. The plugin's working
 * directory and its own node_modules are never searched.
 * @returns {string[]} package.json paths used as resolution anchors.
 */
function hostAnchorFiles() {
  const anchors = [];
  const installDir = process.env.DSH_INSTALL_DIR;
  // Typically <...>/node_modules/@deepseek-ai/dsh, as exported to plugins.
  if (typeof installDir === 'string' && installDir.trim() !== '' && isAbsolute(installDir)) {
    anchors.push(join(installDir, 'package.json'));
  }
  // Desktop layout: <Resources>/app.asar/dsh/node_modules/@deepseek-ai/dsh.
  const resourcesPath = process.resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath !== '' && isAbsolute(resourcesPath)) {
    anchors.push(join(resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
  }
  return anchors;
}

/**
 * Load the host schema helpers synchronously. require(esm) is supported by the
 * target host Node; any failure degrades to the suggestion-only path.
 * @returns {{ assertSupportedJsonSchema: Function, validateJsonSchemaValue: Function } | undefined}
 */
function loadHostValidators() {
  for (const anchor of hostAnchorFiles()) {
    try {
      if (!existsSync(anchor)) continue;
      const loaded = createRequire(anchor)(HOST_TOOLS_PACKAGE);
      const assertSupportedJsonSchema = loaded?.assertSupportedJsonSchema;
      const validateJsonSchemaValue = loaded?.validateJsonSchemaValue;
      if (typeof assertSupportedJsonSchema === 'function' && typeof validateJsonSchemaValue === 'function') {
        return { assertSupportedJsonSchema, validateJsonSchemaValue };
      }
      return undefined;
    } catch {
      // Missing or unloadable host package; try the next trusted anchor.
    }
  }
  return undefined;
}

const hostValidators = loadHostValidators();

/**
 * The host's complete validator pair, or undefined when unavailable. The
 * wrapper asserts schema support before validating; failures propagate to
 * diagnoseArguments, which catches them and never claims a candidate.
 * @type {((schema: unknown, value: unknown, path?: string) => string[]) | undefined}
 */
export const hostValidator = hostValidators === undefined
  ? undefined
  : function hostValidate(schema, value, path) {
    hostValidators.assertSupportedJsonSchema(schema);
    return hostValidators.validateJsonSchemaValue(schema, value, path);
  };

/**
 * Read the host-owned definition's schema. Tool definitions may expose
 * parameters through a lazy getter (the DSH PTC registry does), so reading this
 * property is expected; accessors inside the returned schema and in caller
 * arguments are never invoked.
 * @param {unknown} definition - a registered tool definition.
 */
function schemaOf(definition) {
  let parameters;
  try {
    parameters = definition?.parameters;
  } catch {
    // A broken definition accessor is not diagnosed.
    return undefined;
  }
  return isRecord(parameters) ? parameters : undefined;
}

/** @param {unknown} value */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read one own enumerable data property without invoking accessors.
 * @param {unknown} record
 * @param {string} key
 * @returns {{ value: unknown } | undefined}
 */
function ownData(record, key) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) return undefined;
    return { value: descriptor.value };
  } catch {
    return undefined;
  }
}

/**
 * Presence for required checks. An accessor is treated as present because
 * proving it missing would require invoking it.
 * @param {unknown} record
 * @param {string} key
 */
function hasValue(record, key) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return false;
    if ('value' in descriptor) return descriptor.value !== undefined;
    return true;
  } catch {
    return true;
  }
}

/**
 * Whether every own key is an allowed enumerable string data keyword.
 * @param {unknown} record
 * @param {Set<string>} allowed
 */
function hasOnlyKeywords(record, allowed) {
  try {
    const keys = Reflect.ownKeys(record);
    if (keys.length > MAX_KEYS) return false;
    for (const key of keys) {
      if (typeof key !== 'string' || !allowed.has(key)) return false;
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** @param {unknown} schema */
function isSimpleObjectRoot(schema) {
  if (!hasOnlyKeywords(schema, ROOT_KEYWORDS)) return false;
  const type = ownData(schema, 'type');
  if (type === undefined || type.value !== 'object') return false;
  const properties = ownData(schema, 'properties');
  if (properties !== undefined && !isRecord(properties.value)) return false;
  const required = ownData(schema, 'required');
  if (required !== undefined && (!Array.isArray(required.value) || required.value.some(name => typeof name !== 'string'))) return false;
  const additional = ownData(schema, 'additionalProperties');
  if (additional !== undefined && typeof additional.value !== 'boolean') return false;
  return true;
}

/**
 * First own enumerable string keys of an object, bounded.
 * @param {unknown} record
 * @param {number} limit
 * @returns {string[] | undefined}
 */
function firstEnumerableKeys(record, limit) {
  const keys = [];
  try {
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      keys.push(key);
      if (keys.length >= limit) break;
    }
  } catch {
    return undefined;
  }
  return keys;
}

/** @param {unknown} value */
function isJsonNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0);
}

/**
 * Whether a value is a bounded, accessor-free JSON data tree. Every property is
 * read through its descriptor, so getters are never invoked. Schema annotations
 * may be optional undefined; other non-JSON values, custom prototypes, cycles,
 * and over-limit graphs are rejected before any validator can walk them.
 * @param {unknown} value
 * @param {boolean} [allowUndefined] - accept optional undefined schema members.
 */
function isBoundedJsonData(value, allowUndefined = false) {
  const ancestors = new WeakSet();
  let nodes = 0;

  const visit = (current, depth) => {
    nodes += 1;
    if (nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return false;
    if (current === undefined) return allowUndefined;
    if (current === null) return true;
    const type = typeof current;
    if (type === 'string' || type === 'boolean') return true;
    if (type === 'number') return isJsonNumber(current);
    if (type !== 'object') return false;
    if (ancestors.has(current)) return false;
    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        if (Object.getPrototypeOf(current) !== Array.prototype) return false;
        const length = Object.getOwnPropertyDescriptor(current, 'length');
        if (length === undefined || !('value' in length)
          || !Number.isSafeInteger(length.value) || length.value < 0
          || length.value > MAX_JSON_NODES - nodes) return false;
        const keys = Reflect.ownKeys(current);
        let seen = 0;
        for (const key of keys) {
          if (key === 'length') continue;
          if (typeof key !== 'string') return false;
          const index = Number(key);
          if (!Number.isSafeInteger(index) || index < 0 || index >= length.value
            || String(index) !== key) return false;
          const descriptor = Object.getOwnPropertyDescriptor(current, key);
          if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) return false;
          seen += 1;
          if (!visit(descriptor.value, depth + 1)) return false;
        }
        return seen === length.value;
      }
      const prototype = Object.getPrototypeOf(current);
      if (prototype !== null && prototype !== Object.prototype) return false;
      const keys = Reflect.ownKeys(current);
      if (keys.length > MAX_JSON_NODES - nodes) return false;
      for (const key of keys) {
        if (typeof key !== 'string') return false;
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) return false;
        if (!visit(descriptor.value, depth + 1)) return false;
      }
      return true;
    } catch {
      return false;
    } finally {
      ancestors.delete(current);
    }
  };

  return visit(value, 0);
}

/**
 * Direct type test for top-level fallback suggestions. Object checks stay
 * permissive because only the complete validator can decide exotic shapes.
 * @param {string} type
 * @param {unknown} value
 */
function matchesType(type, value) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    case 'array': return Array.isArray(value);
    case 'object': return isRecord(value);
    case 'number': return isJsonNumber(value);
    case 'integer': return isJsonNumber(value) && Number.isInteger(value);
    default: return true;
  }
}

/**
 * Canonical, lossless conversion for a scalar mismatch.
 * @param {string} type - the schema type.
 * @param {unknown} value - the supplied value.
 * @returns {{ value: number | boolean } | undefined}
 */
function conversionFor(type, value) {
  if (typeof value !== 'string') return undefined;
  if (type === 'integer' || type === 'number') {
    if (!INTEGER_TEXT.test(value)) return undefined;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || Object.is(number, -0) || String(number) !== value) return undefined;
    return { value: number };
  }
  if (type === 'boolean') {
    if (value === 'true') return { value: true };
    if (value === 'false') return { value: false };
  }
  return undefined;
}

/**
 * Inspect only top-level fields of an object-rooted schema. Nested values and
 * oneOf members are left alone; they are not needed to prove a candidate.
 */
function inspectTopLevel(schema, args) {
  const state = { missing: [], unknown: [], type: [], conversions: [] };
  const propertiesData = ownData(schema, 'properties');
  let properties = {};
  if (propertiesData !== undefined) {
    if (!isRecord(propertiesData.value)) return state;
    properties = propertiesData.value;
  }

  const requiredData = ownData(schema, 'required');
  if (requiredData !== undefined && Array.isArray(requiredData.value)) {
    const checked = new Set();
    for (const name of requiredData.value) {
      if (typeof name !== 'string' || checked.has(name)) continue;
      checked.add(name);
      if (checked.size > MAX_KEYS || state.missing.length >= MAX_ISSUES_PER_KIND) break;
      let declared = false;
      try {
        declared = Object.hasOwn(properties, name);
      } catch {
        declared = false;
      }
      // A required name absent from properties is outside the supported schema
      // shape, so no missing-field guess is made for it.
      if (declared && !hasValue(args, name)) state.missing.push(name);
    }
  }

  const additional = ownData(schema, 'additionalProperties');
  const closed = additional !== undefined && additional.value === false;
  const keys = firstEnumerableKeys(args, MAX_KEYS);
  if (keys === undefined) return state;
  for (const key of keys) {
    let declared = false;
    try {
      declared = Object.hasOwn(properties, key);
    } catch {
      declared = true;
    }
    if (!declared) {
      if (closed && state.unknown.length < MAX_ISSUES_PER_KIND) state.unknown.push(key);
      continue;
    }
    const argument = ownData(args, key);
    if (argument === undefined || argument.value === undefined) continue;
    const property = ownData(properties, key);
    if (property === undefined || !isRecord(property.value)) continue;
    if (!hasOnlyKeywords(property.value, FIELD_KEYWORDS)) continue;
    const typeData = ownData(property.value, 'type');
    const type = typeData === undefined ? undefined : typeData.value;
    if (typeof type !== 'string' || !SCHEMA_TYPES.has(type)) continue;
    if (matchesType(type, argument.value)) continue;
    if (state.type.length < MAX_ISSUES_PER_KIND) state.type.push({ key, expected: type });
    const conversion = conversionFor(type, argument.value);
    if (conversion !== undefined) state.conversions.push({ key, expected: type, value: conversion.value });
  }
  return state;
}

/**
 * Run a synchronous validator and normalize its result. The validator is never
 * called unless both schema and value are bounded, accessor-free JSON data.
 * Any guard failure, throw, or non-array result counts as unavailable, not as
 * "no violations".
 * @returns {unknown[] | undefined}
 */
function runValidator(validate, schema, value) {
  if (!isBoundedJsonData(schema, true) || !isBoundedJsonData(value)) return undefined;
  let violations;
  try {
    violations = validate(schema, value, '');
  } catch {
    return undefined;
  }
  return Array.isArray(violations) ? violations : undefined;
}

/**
 * Shallow copies are only built when every own key is an enumerable string
 * data property, so no field can disappear from a candidate.
 * @param {unknown} value
 */
function isCloneableRecord(value) {
  if (!isRecord(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return false;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** @param {unknown} args @param {Array<{ key: string, value: number | boolean }>} conversions */
function buildCandidate(args, conversions) {
  if (!isCloneableRecord(args)) return undefined;
  const next = { ...args };
  for (const conversion of conversions) {
    try {
      // defineProperty keeps an own "__proto__" key a data property.
      Object.defineProperty(next, conversion.key, {
        value: conversion.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } catch {
      return undefined;
    }
  }
  return next;
}

function truncate(text, max) {
  if (max <= 0) return '';
  const chars = [];
  for (const char of text) {
    chars.push(char);
    if (chars.length > max) {
      chars.length = max - 1;
      chars.push('…');
      break;
    }
  }
  return chars.join('');
}

function formatName(name) {
  return truncate(String(name).replace(/[\u0000-\u001f\u007f`]/g, '?'), MAX_FIELD_LENGTH);
}

function codePointLength(text) {
  let count = 0;
  for (const _char of text) count += 1;
  return count;
}

function candidateMessage(conversions) {
  const shown = conversions.slice(0, 4).map(conversion =>
    '`' + formatName(conversion.key) + '` to ' + EXPECTED_LABEL[conversion.expected]);
  let list = shown.join(', ');
  if (conversions.length > shown.length) list += ', and ' + (conversions.length - shown.length) + ' more';
  return truncate('shadow candidate (validated, not executed): convert ' + list, MAX_MESSAGE_LENGTH);
}

function suggestedMessage(state) {
  const clauses = [];
  for (const name of state.missing) clauses.push('missing required field `' + formatName(name) + '`');
  for (const name of state.unknown) clauses.push('undeclared field `' + formatName(name) + '` is not allowed');
  for (const issue of state.type) clauses.push('field `' + formatName(issue.key) + '` expects ' + EXPECTED_LABEL[issue.expected]);
  if (clauses.length === 0) return undefined;
  const suffix = '; suggestion only, arguments were not changed';
  const budget = MAX_MESSAGE_LENGTH - suffix.length;
  let body = '';
  for (const clause of clauses) {
    const next = body === '' ? clause : body + '; ' + clause;
    if (codePointLength(next) > budget) {
      if (body === '') body = truncate(clause, budget);
      break;
    }
    body = next;
  }
  return body + suffix;
}

/**
 * Diagnose one call's arguments without modifying or executing anything.
 * @param {unknown} definition - the registered tool definition, when available.
 * @param {unknown} args - the original arguments supplied by the call.
 * @param {(schema: unknown, value: unknown, path?: string) => string[]} [validate] -
 *   synchronous DSH validateJsonSchemaValue; defaults to hostValidator when loaded.
 * @returns {{ category: 'arguments', action: 'candidate' | 'suggested', message: string } | undefined}
 */
export function diagnoseArguments(definition, args, validate) {
  const schema = schemaOf(definition);
  // Guard the schema even without a validator: simple-root inspection reads
  // arrays and property maps and must not execute an accessor either.
  if (schema === undefined || !isBoundedJsonData(schema, true) || !isSimpleObjectRoot(schema)) return undefined;

  const validator = typeof validate === 'function'
    ? validate
    : validate === undefined && typeof hostValidator === 'function'
      ? hostValidator
      : undefined;

  let originalInvalid = false;
  if (validator !== undefined) {
    const violations = runValidator(validator, schema, args);
    if (violations !== undefined) {
      if (violations.length === 0) return undefined;
      originalInvalid = true;
    }
  }

  if (!isRecord(args)) {
    return { category: 'arguments', action: 'suggested', message: ROOT_OBJECT_MESSAGE };
  }

  const state = inspectTopLevel(schema, args);
  if (originalInvalid && state.conversions.length > 0) {
    const candidate = buildCandidate(args, state.conversions);
    if (candidate !== undefined) {
      const violations = runValidator(validator, schema, candidate);
      if (violations !== undefined && violations.length === 0) {
        return { category: 'arguments', action: 'candidate', message: candidateMessage(state.conversions) };
      }
    }
  }

  const message = suggestedMessage(state);
  return message === undefined ? undefined : { category: 'arguments', action: 'suggested', message };
}

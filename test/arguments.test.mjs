import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { describe, it } from 'node:test';

/** Temporarily remove both trusted host anchors and return the restorer. */
function isolateHostAnchors() {
  const savedInstallDir = process.env.DSH_INSTALL_DIR;
  const savedResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  delete process.env.DSH_INSTALL_DIR;
  if (savedResources !== undefined) {
    if (savedResources.configurable) {
      Object.defineProperty(process, 'resourcesPath', { ...savedResources, value: undefined });
    } else if (savedResources.writable) {
      process.resourcesPath = undefined;
    } else {
      throw new Error('cannot isolate process.resourcesPath for no-host tests');
    }
  }
  return () => {
    if (savedInstallDir === undefined) delete process.env.DSH_INSTALL_DIR;
    else process.env.DSH_INSTALL_DIR = savedInstallDir;
    if (savedResources === undefined) return;
    if (savedResources.configurable) Object.defineProperty(process, 'resourcesPath', savedResources);
    else if (savedResources.writable) process.resourcesPath = savedResources.value;
  };
}

// Deleting DSH_INSTALL_DIR alone leaves Electron's process.resourcesPath host
// anchor in place. Isolate both for this import, then restore them in finally.
const restoreHostAnchors = isolateHostAnchors();
let argumentsModule;
try {
  argumentsModule = await import('../lib/arguments.js');
} finally {
  restoreHostAnchors();
}
const { diagnoseArguments, hostValidator } = argumentsModule;
const argumentsUrl = new URL('../lib/arguments.js', import.meta.url).href;

// Deterministic stand-ins for the host's complete validator: each spy decides
// validity for the inputs of one test without reimplementing JSON Schema.
function spyFor(predicate) {
  return (schema, value) => (predicate(value) ? [] : ['invalid']);
}

const readArgsAreValid = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) &&
  typeof value.file_path === 'string' &&
  (value.offset === undefined || (typeof value.offset === 'number' && Number.isInteger(value.offset))) &&
  (value.recursive === undefined || typeof value.recursive === 'boolean') &&
  Object.keys(value).every(key => key === 'file_path' || key === 'offset' || key === 'recursive');

const validateRead = spyFor(readArgsAreValid);
const alwaysInvalid = () => ['invalid'];

const READ_SCHEMA = {
  type: 'object',
  properties: {
    file_path: { type: 'string' },
    offset: { type: 'integer' },
    recursive: { type: 'boolean' },
  },
  required: ['file_path'],
  additionalProperties: false,
};
const READ_DEFINITION = { name: 'read', parameters: READ_SCHEMA };

function writeFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function runModuleScript(script, env, cwd) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env,
    cwd,
  });
}

// Child-process counterpart of isolateHostAnchors(). It must run before the
// module import so neither Electron's resourcesPath nor an inherited install
// directory can become the host anchor.
const NO_HOST_ANCHOR_PRELUDE = [
  "delete process.env.DSH_INSTALL_DIR;",
  '{',
  "  const descriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');",
  '  if (descriptor !== undefined) {',
  "    if (descriptor.configurable) Object.defineProperty(process, 'resourcesPath', { ...descriptor, value: undefined });",
  '    else if (descriptor.writable) process.resourcesPath = undefined;',
  "    else throw new Error('cannot isolate process.resourcesPath');",
  '  }',
  '}',
].join('\n');

function noHostScript(lines) {
  return [NO_HOST_ANCHOR_PRELUDE, ...lines].join('\n');
}

// Point the Desktop anchor at a fixture before dynamic import. DSH_INSTALL_DIR
// is removed so this exclusively exercises the resourcesPath branch.
function desktopScript(resourcesPath, lines) {
  return [
    "delete process.env.DSH_INSTALL_DIR;",
    "if (Object.getOwnPropertyDescriptor(process, 'resourcesPath')?.writable) {",
    '  process.resourcesPath = ' + JSON.stringify(resourcesPath) + ';',
    '} else {',
    "  Object.defineProperty(process, 'resourcesPath', { value: " + JSON.stringify(resourcesPath) + ", configurable: true, enumerable: true, writable: true });",
    '}',
    ...lines,
  ].join('\n');
}

const HOST_FIXTURE_SOURCE = [
  'globalThis.__hostToolsLoads = (globalThis.__hostToolsLoads ?? 0) + 1;',
  'export function assertSupportedJsonSchema(schema) {',
  '  globalThis.__hostAssertCalls = (globalThis.__hostAssertCalls ?? 0) + 1;',
  "  if (globalThis.__hostAssertMustThrow === true || (schema && schema.unsupported === true)) throw new Error('unsupported schema');",
  '}',
  'export function validateJsonSchemaValue(schema, value, path = "value") {',
  '  const violations = [];',
  '  const check = (node, current) => {',
  "    if (node.type === 'integer') {",
  "      if (!(typeof current === 'number' && Number.isInteger(current))) violations.push('integer expected');",
  "    } else if (node.type === 'boolean') {",
  "      if (typeof current !== 'boolean') violations.push('boolean expected');",
  "    } else if (node.type === 'object') {",
  "      if (typeof current !== 'object' || current === null || Array.isArray(current)) {",
  "        violations.push('object expected');",
  '        return;',
  '      }',
  '      for (const key of node.required ?? []) {',
  "        if (!Object.hasOwn(current, key) || current[key] === undefined) violations.push('missing ' + key);",
  '      }',
  '      for (const [key, child] of Object.entries(node.properties ?? {})) {',
  '        if (Object.hasOwn(current, key) && current[key] !== undefined) check(child, current[key]);',
  '      }',
  '      if (node.additionalProperties === false) {',
  '        for (const key of Object.keys(current)) {',
  "          if (!Object.hasOwn(node.properties ?? {}, key)) violations.push('undeclared ' + key);",
  '        }',
  '      }',
  '    }',
  '  };',
  '  check(schema, value);',
  '  return violations;',
  '}',
].join('\n');

describe('fallback diagnosis without a complete validator', () => {
  it('exposes no host validator without a trusted host anchor', () => {
    assert.equal(hostValidator, undefined);
  });

  it('removes legacy repair and learning exports', () => {
    for (const name of ['repairArguments', 'propertySpecs', 'deriveRequiredDescription', 'learnBound']) {
      assert.equal(Object.hasOwn(argumentsModule, name), false, name);
    }
  });

  it('can be loaded synchronously through require(esm)', () => {
    const restore = isolateHostAnchors();
    try {
      const loaded = createRequire(import.meta.url)('../lib/arguments.js');
      assert.equal(typeof loaded.diagnoseArguments, 'function');
      assert.equal(loaded.hostValidator, undefined);
    } finally {
      restore();
    }
  });

  it('suggests provable issues and never claims a candidate', () => {
    const result = diagnoseArguments(READ_DEFINITION, { offset: '7', extra: 'SECRET_VALUE' });
    assert.equal(result?.category, 'arguments');
    assert.equal(result?.action, 'suggested');
    assert.ok(result.message.includes('missing required field'));
    assert.ok(result.message.includes('file_path'));
    assert.ok(result.message.includes('undeclared field'));
    assert.ok(result.message.includes('extra'));
    assert.ok(result.message.includes('offset'));
    assert.ok(result.message.includes('an integer'));
    assert.ok(result.message.includes('suggestion only'));
    assert.equal(result.message.includes('SECRET_VALUE'), false);
    assert.equal(result.message.includes('7'), false);
  });

  it('reports a non-object root instead of mapping positional arguments', () => {
    for (const input of [null, undefined, ['a.ts'], '{"file_path":"a.ts"}', 7, true]) {
      const result = diagnoseArguments(READ_DEFINITION, input);
      assert.equal(result?.action, 'suggested');
      assert.ok(result.message.includes('arguments must be an object'));
    }
    assert.equal(diagnoseArguments(READ_DEFINITION, { file_path: 'a.ts' }), undefined);
  });

  it('does not infer aliases or missing command descriptions', () => {
    const contentSchema = {
      type: 'object',
      properties: { content: { type: 'string' } },
      required: ['content'],
      additionalProperties: false,
    };
    const alias = diagnoseArguments({ name: 'memory_write', parameters: contentSchema }, { text: 'the fact' });
    assert.equal(alias?.action, 'suggested');
    assert.ok(alias.message.includes('content'));
    assert.ok(alias.message.includes('text'));
    assert.equal(alias.message.includes('the fact'), false);

    const bashSchema = {
      type: 'object',
      properties: { command: { type: 'string' }, description: { type: 'string' } },
      required: ['command', 'description'],
      additionalProperties: false,
    };
    const bash = diagnoseArguments({ name: 'bash', parameters: bashSchema }, { command: 'ls' });
    assert.equal(bash?.action, 'suggested');
    assert.ok(bash.message.includes('description'));
    assert.equal(bash.message.includes('Run'), false);
  });

  it('ignores oneOf unions and never guesses', () => {
    const nullable = {
      type: 'object',
      properties: { value: { oneOf: [{ type: 'integer' }, { type: 'null' }] } },
      required: ['value'],
      additionalProperties: false,
    };
    assert.equal(diagnoseArguments({ parameters: nullable }, { value: null }), undefined);
    assert.equal(diagnoseArguments({ parameters: nullable }, { value: '7' }), undefined);
    const validateNullable = spyFor(value => value.value === null);
    assert.equal(diagnoseArguments({ parameters: nullable }, { value: null }, validateNullable), undefined);
    assert.equal(diagnoseArguments({ parameters: nullable }, { value: '7' }, validateNullable), undefined);

    const union = { type: 'object', properties: { value: { oneOf: [{ type: 'integer' }, { type: 'string' }] } } };
    assert.equal(diagnoseArguments({ parameters: union }, { value: '7' }), undefined);
  });

  it('keeps optional properties optional and direct null schemas valid', () => {
    const optional = {
      type: 'object',
      properties: { file_path: { type: 'string' }, offset: { type: 'integer' } },
      required: ['file_path'],
    };
    assert.equal(diagnoseArguments({ parameters: optional }, { file_path: 'a' }), undefined);
    assert.equal(diagnoseArguments({ parameters: optional }, { file_path: 'a', offset: 2 }), undefined);

    const nullSchema = {
      type: 'object',
      properties: { nothing: { type: 'null' } },
      required: ['nothing'],
    };
    assert.equal(diagnoseArguments({ parameters: nullSchema }, { nothing: null }), undefined);
    const wrong = diagnoseArguments({ parameters: nullSchema }, { nothing: 'x' });
    assert.equal(wrong?.action, 'suggested');
    assert.ok(wrong.message.includes('expects null'));
  });

  it('does not drop or ignore an optional property supplied as null', () => {
    const result = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: null });
    assert.equal(result?.action, 'suggested');
    assert.ok(result.message.includes('offset'));
    assert.ok(result.message.includes('an integer'));
  });

  it('reports unknown keys only under additionalProperties: false', () => {
    const open = { type: 'object', properties: { a: { type: 'integer' } } };
    assert.equal(diagnoseArguments({ parameters: open }, { a: 1, extra: 'value' }), undefined);

    const closed = { type: 'object', properties: { a: { type: 'integer' } }, additionalProperties: false };
    const result = diagnoseArguments({ parameters: closed }, { a: 1, extra: 'value' });
    assert.equal(result?.action, 'suggested');
    assert.ok(result.message.includes('extra'));
    assert.equal(result.message.includes('value'), false);
  });

  it('returns undefined when no usable schema is exposed', () => {
    let calls = 0;
    const validate = () => {
      calls += 1;
      return [];
    };
    const throwing = {};
    Object.defineProperty(throwing, 'parameters', {
      get() {
        throw new Error('broken definition');
      },
    });
    for (const definition of [undefined, null, {}, { parameters: null }, { parameters: 'nope' }, { parameters: [] }, throwing]) {
      assert.equal(diagnoseArguments(definition, { a: 1 }, validate), undefined);
    }
    assert.equal(calls, 0);
  });

  it('does not invoke argument accessors while diagnosing', () => {
    let reads = 0;
    const args = {};
    Object.defineProperty(args, 'offset', {
      enumerable: true,
      get() {
        reads += 1;
        return '7';
      },
    });
    const result = diagnoseArguments(READ_DEFINITION, args);
    assert.equal(reads, 0);
    assert.equal(result?.action, 'suggested');
    assert.ok(result.message.includes('file_path'));
    assert.equal(result.message.includes('offset'), false);
  });

  it('does not report a patternProperties match as an undeclared field', () => {
    const schema = {
      type: 'object',
      properties: { fixed: { type: 'integer' } },
      patternProperties: { '^x[0-9]+$': { type: 'integer' } },
      additionalProperties: false,
    };
    assert.equal(diagnoseArguments({ parameters: schema }, { fixed: 1, x1: 2 }), undefined);
    assert.equal(diagnoseArguments({ parameters: schema }, { fixed: 'bad', x1: 2 }), undefined);
  });

  it('conservatively ignores schemas outside the simple keyword subset', () => {
    const extra = {
      $ref: '#/x',
      $defs: {},
      definitions: {},
      anyOf: [{}],
      allOf: [{}],
      oneOf: [{}],
      nullable: true,
      patternProperties: {},
      propertyNames: {},
      not: {},
      if: {},
      'x-custom': true,
    };
    for (const [keyword, value] of Object.entries(extra)) {
      const root = {
        type: 'object',
        properties: { n: { type: 'integer' } },
        required: ['n'],
        additionalProperties: false,
        [keyword]: value,
      };
      assert.equal(diagnoseArguments({ parameters: root }, { n: '7', extra: 1 }), undefined, 'root ' + keyword);
      const field = {
        type: 'object',
        properties: { n: { type: 'integer', [keyword]: value } },
        required: ['n'],
        additionalProperties: false,
      };
      assert.equal(diagnoseArguments({ parameters: field }, { n: null }), undefined, 'field ' + keyword);
    }
    const additionalSchema = {
      type: 'object',
      properties: { n: { type: 'integer' } },
      required: ['n'],
      additionalProperties: { type: 'string' },
    };
    assert.equal(diagnoseArguments({ parameters: additionalSchema }, { n: '7', extra: 'x' }), undefined);
  });
});

describe('lossless shadow candidates with a complete validator', () => {
  it('offers a candidate for canonical integer and boolean text', () => {
    const args = { file_path: 'a', offset: '7', recursive: 'false' };
    const before = JSON.stringify(args);
    const result = diagnoseArguments(READ_DEFINITION, args, validateRead);
    assert.equal(result?.category, 'arguments');
    assert.equal(result?.action, 'candidate');
    assert.ok(result.message.includes('validated, not executed'));
    assert.ok(result.message.includes('offset'));
    assert.ok(result.message.includes('an integer'));
    assert.ok(result.message.includes('recursive'));
    assert.ok(result.message.includes('a boolean'));
    assert.equal(result.message.includes('7'), false);
    assert.equal(result.message.includes('false'), false);
    assert.equal(JSON.stringify(args), before);
  });

  it('validates both the original arguments and the shadow candidate', () => {
    const seen = [];
    const validate = (schema, value, path) => {
      seen.push({ value, path });
      return validateRead(schema, value, path);
    };
    const result = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '7' }, validate);
    assert.equal(result?.action, 'candidate');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].path, '');
    assert.equal(seen[0].value.offset, '7');
    assert.equal(seen[1].path, '');
    assert.equal(seen[1].value.offset, 7);
  });

  it('returns undefined when the original arguments already validate', () => {
    let calls = 0;
    const validate = (schema, value, path) => {
      calls += 1;
      return validateRead(schema, value, path);
    };
    assert.equal(diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: 7 }, validate), undefined);
    assert.equal(calls, 1);
  });

  it('rejects non-canonical integer text', () => {
    for (const value of ['9007199254740993', '07', '+7', ' 7', '7 ', '7.0', '1e3', '-0', '0x10']) {
      const result = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: value }, validateRead);
      assert.equal(result?.action, 'suggested', value);
      assert.ok(result.message.includes('offset'), value);
      assert.equal(result.message.includes(value), false, value);
    }
  });

  it('rejects non-canonical boolean text', () => {
    for (const value of ['TRUE', 'False', '1', ' true', 'true ', 'yes']) {
      const result = diagnoseArguments(READ_DEFINITION, { file_path: 'a', recursive: value }, validateRead);
      assert.equal(result?.action, 'suggested', value);
      assert.ok(result.message.includes('recursive'), value);
      assert.equal(result.message.includes(value), false, value);
    }
  });

  it('accepts the safe-integer boundary and rejects overflow', () => {
    const ok = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '9007199254740991' }, validateRead);
    assert.equal(ok?.action, 'candidate');
    const tooBig = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '9007199254740992' }, validateRead);
    assert.equal(tooBig?.action, 'suggested');
    assert.equal(tooBig.message.includes('9007199254740992'), false);
  });

  it('offers canonical integer text for a number schema as well', () => {
    const schema = { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] };
    const validateAmount = spyFor(value => typeof value.amount === 'number');
    const result = diagnoseArguments({ parameters: schema }, { amount: '12' }, validateAmount);
    assert.equal(result?.action, 'candidate');
    assert.ok(result.message.includes('amount'));
    assert.ok(result.message.includes('a number'));
  });

  it('leaves nested schema failures to the host validator', () => {
    const schema = {
      type: 'object',
      properties: {
        options: {
          type: 'object',
          properties: { limit: { type: 'integer' } },
          required: ['limit'],
          additionalProperties: false,
        },
        flags: { type: 'array', items: { type: 'boolean' } },
      },
    };
    const args = Object.freeze({
      options: Object.freeze({ limit: '5' }),
      flags: Object.freeze(['true', 'false']),
    });
    const result = diagnoseArguments({ parameters: schema }, args, alwaysInvalid);
    // Nested conversions are intentionally not offered; the host validator
    // still decides validity and the original arguments stay untouched.
    assert.equal(result, undefined);
    assert.deepEqual(args, { options: { limit: '5' }, flags: ['true', 'false'] });
  });

  it('does not offer a candidate when any error remains', () => {
    const partial = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '7', recursive: 'yes' }, validateRead);
    assert.equal(partial?.action, 'suggested');
    assert.ok(partial.message.includes('recursive'));

    const unknown = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '7', extra: 1 }, validateRead);
    assert.equal(unknown?.action, 'suggested');
    assert.ok(unknown.message.includes('extra'));

    const enumSchema = { type: 'object', properties: { n: { type: 'integer', enum: [2] } }, required: ['n'] };
    const validateEnum = spyFor(value => value.n === 2);
    const enumResult = diagnoseArguments({ parameters: enumSchema }, { n: '1' }, validateEnum);
    assert.equal(enumResult?.action, 'suggested');
    assert.ok(enumResult.message.includes('n'));
  });

  it('refuses candidate containers that would drop hidden data', () => {
    const hiddenArgs = { file_path: 'a', offset: '7' };
    Object.defineProperty(hiddenArgs, 'hidden', { value: 'hidden-secret', enumerable: false });
    const hidden = diagnoseArguments(READ_DEFINITION, hiddenArgs, validateRead);
    assert.equal(hidden?.action, 'suggested');
    assert.equal(hidden.message.includes('hidden-secret'), false);

    const symbolArgs = { file_path: 'a', offset: '7', [Symbol('hidden')]: 'symbol-secret' };
    const symbol = diagnoseArguments(READ_DEFINITION, symbolArgs, validateRead);
    assert.equal(symbol?.action, 'suggested');
    assert.equal(symbol.message.includes('symbol-secret'), false);

    const proto = { file_path: 'inherited' };
    const inherited = Object.assign(Object.create(proto), { file_path: 'a', offset: '7' });
    const custom = diagnoseArguments(READ_DEFINITION, inherited, validateRead);
    assert.equal(custom?.action, 'suggested');
  });

  it('never mutates or executes the call while offering a candidate', () => {
    let executed = 0;
    const definition = {
      name: 'read',
      parameters: READ_SCHEMA,
      execute() {
        executed += 1;
      },
    };
    const args = Object.freeze({ file_path: 'a', offset: '7' });
    const result = diagnoseArguments(definition, args, validateRead);
    assert.equal(result?.action, 'candidate');
    assert.equal(executed, 0);
    assert.deepEqual(args, { file_path: 'a', offset: '7' });
  });

  it('offers candidates beside valid oneOf fields without guessing at them', () => {
    const schema = {
      type: 'object',
      properties: {
        n: { type: 'integer' },
        pick: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
      required: ['n', 'pick'],
      additionalProperties: false,
    };
    const validatePick = spyFor(value => value.n === 7 && value.pick === null);
    const result = diagnoseArguments({ parameters: schema }, { n: '7', pick: null }, validatePick);
    assert.equal(result?.action, 'candidate');
    assert.ok(result.message.includes('n'));
    assert.equal(result.message.includes('pick'), false);

    const invalidPick = diagnoseArguments({ parameters: schema }, { n: 7, pick: 5 }, validatePick);
    assert.equal(invalidPick, undefined);
  });
});

describe('read-only validation boundary', () => {
  it('does not invoke a validator for a direct argument accessor', () => {
    let reads = 0;
    let calls = 0;
    const args = {};
    Object.defineProperty(args, 'offset', {
      enumerable: true,
      get() {
        reads += 1;
        return '7';
      },
    });
    const validate = (schema, value) => {
      calls += 1;
      return validateRead(value);
    };
    const result = diagnoseArguments(READ_DEFINITION, args, validate);
    assert.equal(reads, 0);
    assert.equal(calls, 0);
    assert.equal(result?.action, 'suggested');
    assert.ok(result.message.includes('file_path'));
    assert.equal(result.message.includes('offset'), false);
  });

  it('does not invoke a validator for nested object and array accessors', () => {
    let reads = 0;
    let calls = 0;
    const nested = {};
    Object.defineProperty(nested, 'limit', {
      enumerable: true,
      get() {
        reads += 1;
        return '7';
      },
    });
    const item = {};
    Object.defineProperty(item, 'flag', {
      enumerable: true,
      get() {
        reads += 1;
        return true;
      },
    });
    const args = { file_path: 'a', offset: '7', options: nested, items: [item] };
    const schema = {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        offset: { type: 'integer' },
        options: { type: 'object', properties: { limit: { type: 'integer' } } },
        items: { type: 'array', items: { type: 'object', properties: { flag: { type: 'boolean' } } } },
      },
      required: ['file_path'],
      additionalProperties: false,
    };
    const validate = (received, value) => {
      calls += 1;
      void value.options?.limit;
      for (const entry of value.items ?? []) void entry?.flag;
      return ['invalid'];
    };
    const result = diagnoseArguments({ name: 'probe', parameters: schema }, args, validate);
    assert.equal(reads, 0);
    assert.equal(calls, 0);
    assert.equal(result?.action, 'suggested');
    assert.ok(result.message.includes('offset'));
  });

  it('does not invoke schema accessors before validation', () => {
    let reads = 0;
    let calls = 0;
    const validate = (receivedSchema) => {
      calls += 1;
      if (receivedSchema.properties?.offset) void receivedSchema.properties.offset.type;
      return ['invalid'];
    };

    const properties = {};
    Object.defineProperty(properties, 'offset', {
      enumerable: true,
      get() {
        reads += 1;
        return { type: 'integer' };
      },
    });
    const mapped = { type: 'object', properties };
    assert.equal(diagnoseArguments({ parameters: mapped }, { offset: '7' }, validate), undefined);

    const required = [];
    Object.defineProperty(required, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return 'file_path';
      },
    });
    const arrayGetter = { type: 'object', properties: { file_path: { type: 'string' } }, required };
    assert.equal(diagnoseArguments({ parameters: arrayGetter }, { file_path: 'a' }, validate), undefined);

    assert.equal(reads, 0);
    assert.equal(calls, 0);
  });

  it('degrades on cyclic or oversized arguments and schemas without validation', () => {
    let calls = 0;
    const validate = () => {
      calls += 1;
      return ['invalid'];
    };

    const cyclicArgs = { file_path: 'a', offset: '7' };
    cyclicArgs.self = cyclicArgs;
    const argsResult = diagnoseArguments(READ_DEFINITION, cyclicArgs, validate);
    assert.equal(argsResult?.action, 'suggested');

    const cyclicSchema = { type: 'object', properties: {} };
    cyclicSchema.properties.self = cyclicSchema;
    assert.equal(diagnoseArguments({ parameters: cyclicSchema }, { file_path: 'a' }, validate), undefined);

    const largeArgs = { file_path: 'a', offset: '7', blob: new Array(20000).fill(0) };
    const largeArgsResult = diagnoseArguments(READ_DEFINITION, largeArgs, validate);
    assert.equal(largeArgsResult?.action, 'suggested');

    const deepArgs = {};
    let cursor = deepArgs;
    for (let index = 0; index < 100; index += 1) {
      cursor.next = {};
      cursor = cursor.next;
    }
    assert.equal(diagnoseArguments({ parameters: { type: 'object' } }, { deep: deepArgs }, validate), undefined);

    const largeSchema = { type: 'object', examples: new Array(20000).fill(0) };
    assert.equal(diagnoseArguments({ parameters: largeSchema }, { any: 1 }, validate), undefined);

    assert.equal(calls, 0);
  });

  it('still sends healthy nested JSON data through original and candidate validation', () => {
    let calls = 0;
    const offsets = [];
    const schema = {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        offset: { type: 'integer' },
        meta: {
          type: 'object',
          properties: { tags: { type: 'array', items: { type: 'string' } } },
          additionalProperties: false,
        },
      },
      required: ['file_path'],
      additionalProperties: true,
    };
    const args = Object.freeze({
      file_path: 'a',
      offset: '7',
      meta: Object.freeze({ tags: Object.freeze(['x', 'y']) }),
    });
    const validate = (received, value) => {
      calls += 1;
      offsets.push(value.offset);
      return typeof value.offset === 'number' ? [] : ['invalid'];
    };
    const result = diagnoseArguments({ name: 'probe', parameters: schema }, args, validate);
    assert.equal(result?.action, 'candidate');
    assert.equal(calls, 2);
    assert.deepEqual(offsets, ['7', 7]);
    assert.deepEqual(args.meta.tags, ['x', 'y']);
  });

  it('reads the host-owned parameters getter and still validates its schema data', () => {
    let definitionReads = 0;
    const schema = {
      type: 'object',
      properties: { limit: { type: 'integer' } },
      required: ['limit'],
      additionalProperties: false,
    };
    // DSH's run_code definition exposes parameters through a lazy getter. That
    // host-owned metadata read is required; accessors inside the returned
    // schema and caller arguments remain forbidden.
    const definition = {
      name: 'probe',
      get parameters() {
        definitionReads += 1;
        return schema;
      },
    };
    const validate = (received, value) => (typeof value.limit === 'number' ? [] : ['invalid']);
    const result = diagnoseArguments(definition, { limit: '5' }, validate);
    assert.equal(definitionReads, 1);
    assert.equal(result?.action, 'candidate');
  });

  it('accepts optional undefined and null-prototype schema members when validating', () => {
    let calls = 0;
    const properties = Object.create(null);
    properties.limit = { type: 'integer', description: undefined };
    const schema = Object.create(null);
    schema.type = 'object';
    schema.properties = properties;
    schema.required = ['limit'];
    schema.additionalProperties = false;
    const validate = (received, value) => {
      calls += 1;
      return typeof value.limit === 'number' ? [] : ['invalid'];
    };
    const result = diagnoseArguments({ name: 'probe', parameters: schema }, { limit: '5' }, validate);
    assert.equal(result?.action, 'candidate');
    assert.equal(calls, 2);
  });
});

describe('validator failures and message bounds', () => {
  it('falls back to provable suggestions when the validator throws', () => {
    let calls = 0;
    const validate = () => {
      calls += 1;
      throw new Error('validator exploded');
    };
    const result = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '7' }, validate);
    assert.equal(result?.action, 'suggested');
    assert.ok(result.message.includes('offset'));
    assert.equal(calls, 1);
  });

  it('does not treat a promise or non-array result as validation', () => {
    for (const validate of [async () => [], () => undefined, () => ({ length: 0 })]) {
      const result = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '7' }, validate);
      assert.equal(result?.action, 'suggested');
      assert.ok(result.message.includes('offset'));
    }
  });

  it('does not claim a candidate when validating the candidate throws', () => {
    let calls = 0;
    const validate = () => {
      calls += 1;
      if (calls === 1) return ['original is invalid'];
      throw new Error('candidate exploded');
    };
    const result = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '7' }, validate);
    assert.equal(result?.action, 'suggested');
    assert.ok(result.message.includes('offset'));
    assert.equal(calls, 2);
  });

  it('respects a complete validator that declares the original valid', () => {
    assert.equal(diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: '7' }, () => []), undefined);
  });

  it('keeps messages bounded and free of supplied values', () => {
    const secret = 'SUPPLIED_SECRET_VALUE_42';
    const secretResult = diagnoseArguments(READ_DEFINITION, { file_path: 'a', offset: secret }, validateRead);
    assert.equal(secretResult?.action, 'suggested');
    assert.equal(secretResult.message.includes(secret), false);

    const candidate = diagnoseArguments(READ_DEFINITION, { file_path: secret, offset: '7' }, validateRead);
    assert.equal(candidate?.action, 'candidate');
    assert.equal(candidate.message.includes(secret), false);

    const longName = 'field_' + 'x'.repeat(400);
    const longSchema = {
      type: 'object',
      properties: { [longName]: { type: 'integer' } },
      required: [longName],
      additionalProperties: false,
    };
    const longResult = diagnoseArguments({ parameters: longSchema }, { [longName]: 'not-canonical' }, alwaysInvalid);
    assert.equal(longResult?.action, 'suggested');
    assert.ok(longResult.message.length <= 240);
    assert.equal(longResult.message.includes('x'.repeat(100)), false);

    const properties = {};
    const required = [];
    for (let index = 0; index < 12; index += 1) {
      properties['field_' + index] = { type: 'string' };
      required.push('field_' + index);
    }
    const missing = diagnoseArguments({ parameters: { type: 'object', properties, required } }, {});
    assert.equal(missing?.action, 'suggested');
    assert.ok(missing.message.length <= 240);

    const intProperties = {};
    const manyArgs = {};
    for (let index = 0; index < 12; index += 1) {
      intProperties['n' + index] = { type: 'integer' };
      manyArgs['n' + index] = String(index + 1);
    }
    const validateNumbers = spyFor(value => Object.values(value).every(entry => typeof entry === 'number'));
    const many = diagnoseArguments({ parameters: { type: 'object', properties: intProperties } }, manyArgs, validateNumbers);
    assert.equal(many?.action, 'candidate');
    assert.ok(many.message.length <= 240);
    assert.ok(many.message.includes('more'));
  });

  it('truncates field names and messages by Unicode code points', () => {
    const astral = String.fromCodePoint(0x1f600);
    const longName = astral.repeat(60);
    const fieldSchema = { type: 'object', properties: { [longName]: { type: 'integer' } } };
    const fieldResult = diagnoseArguments({ parameters: fieldSchema }, { [longName]: 'x' }, alwaysInvalid);
    assert.equal(fieldResult?.action, 'suggested');
    assert.equal(fieldResult.message.isWellFormed(), true);
    assert.ok([...fieldResult.message].length <= 240);
    assert.ok(fieldResult.message.includes('`' + astral.repeat(47) + '…`'));
    assert.equal(fieldResult.message.includes(longName), false);

    const properties = {};
    const args = {};
    for (let index = 0; index < 5; index += 1) {
      const name = astral.repeat(60) + index;
      properties[name] = { type: 'integer' };
      args[name] = String(index + 1);
    }
    const validateNumbers = spyFor(value => Object.values(value).every(entry => typeof entry === 'number'));
    const candidate = diagnoseArguments({ parameters: { type: 'object', properties } }, args, validateNumbers);
    assert.equal(candidate?.action, 'candidate');
    assert.equal(candidate.message.isWellFormed(), true);
    assert.ok([...candidate.message].length <= 240);
    assert.ok(candidate.message.includes('…'));
  });

  it('sanitizes unusual field names in messages', () => {
    const weirdName = 'bad' + String.fromCharCode(96) + 'name' + String.fromCharCode(10);
    const schema = { type: 'object', properties: { [weirdName]: { type: 'integer' } } };
    const result = diagnoseArguments({ parameters: schema }, { [weirdName]: 'x' }, alwaysInvalid);
    assert.equal(result?.action, 'suggested');
    assert.equal(result.message.includes(String.fromCharCode(10)), false);
    assert.equal(result.message.includes('bad' + String.fromCharCode(96) + 'name'), false);
  });
});

describe('optional host validator loading', () => {
  it('loads the host validator once from DSH_INSTALL_DIR and uses assert plus validate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptc-args-host-'));
    try {
      const scope = join(dir, 'node_modules', '@deepseek-ai');
      writeFile(join(scope, 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
      writeFile(
        join(scope, 'dsh-tools', 'package.json'),
        JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', exports: { '.': { default: './index.js' } } }),
      );
      writeFile(join(scope, 'dsh-tools', 'index.js'), HOST_FIXTURE_SOURCE);
      const script = [
        "const mod = await import(" + JSON.stringify(argumentsUrl) + ");",
        "const schema = { type: 'object', properties: { limit: { type: 'integer' } }, required: ['limit'], additionalProperties: false };",
        "const definition = { name: 'probe', parameters: schema };",
        "const good = mod.diagnoseArguments(definition, { limit: '5' });",
        "const again = mod.diagnoseArguments(definition, { limit: '6' });",
        "const overflow = mod.diagnoseArguments(definition, { limit: '9007199254740993' });",
        "const unsupported = mod.diagnoseArguments({ name: 'bad', parameters: { type: 'object', unsupported: true, properties: { n: { type: 'integer' } } } }, { n: '5' });",
        'let direct = -1;',
        "try { direct = mod.hostValidator(schema, { limit: '5' }, '').length; } catch { direct = -2; }",
        'globalThis.__hostAssertMustThrow = true;',
        "const assertFallback = mod.diagnoseArguments(definition, { limit: '5' });",
        'globalThis.__hostAssertMustThrow = false;',
        'process.stdout.write(JSON.stringify({',
        "  hostValidator: typeof mod.hostValidator,",
        '  direct,',
        '  goodAction: good && good.action,',
        '  goodMessage: good && good.message,',
        '  againAction: again && again.action,',
        '  overflowAction: overflow && overflow.action,',
        '  unsupportedAction: unsupported && unsupported.action,',
        '  assertFallbackAction: assertFallback && assertFallback.action,',
        '  loads: globalThis.__hostToolsLoads,',
        '  asserts: globalThis.__hostAssertCalls,',
        '}));',
      ].join('\n');
      const child = runModuleScript(script, { ...process.env, DSH_INSTALL_DIR: join(scope, 'dsh') });
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.hostValidator, 'function');
      assert.equal(result.direct, 1);
      assert.equal(result.goodAction, 'candidate');
      assert.ok(result.goodMessage.includes('limit'));
      assert.equal(result.againAction, 'candidate');
      assert.equal(result.overflowAction, 'suggested');
      assert.equal(result.unsupportedAction, undefined);
      assert.equal(result.assertFallbackAction, 'suggested');
      assert.equal(result.loads, 1);
      assert.ok(result.asserts >= 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads through a Desktop resourcesPath anchor when DSH_INSTALL_DIR is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptc-args-desktop-'));
    try {
      const resources = join(dir, 'Resources');
      const scope = join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai');
      writeFile(join(scope, 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
      writeFile(
        join(scope, 'dsh-tools', 'package.json'),
        JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', exports: { '.': { default: './index.js' } } }),
      );
      writeFile(join(scope, 'dsh-tools', 'index.js'), HOST_FIXTURE_SOURCE);
      const script = desktopScript(resources, [
        "const mod = await import(" + JSON.stringify(argumentsUrl) + ");",
        "const schema = { type: 'object', properties: { limit: { type: 'integer' } }, required: ['limit'], additionalProperties: false };",
        "const result = mod.diagnoseArguments({ name: 'probe', parameters: schema }, { limit: '5' });",
        "process.stdout.write(JSON.stringify({ hostValidator: typeof mod.hostValidator, action: result && result.action, loads: globalThis.__hostToolsLoads }));",
      ]);
      const child = runModuleScript(script, { ...process.env });
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.hostValidator, 'function');
      assert.equal(result.action, 'candidate');
      assert.equal(result.loads, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the actual Desktop anchor when this Node exposes one', () => {
    const resourcesPath = process.resourcesPath;
    const expectedAnchor = typeof resourcesPath === 'string' && resourcesPath !== '' && isAbsolute(resourcesPath)
      ? join(resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
      : undefined;
    const hasDesktopHost = expectedAnchor !== undefined && existsSync(expectedAnchor);
    if (process.versions.electron !== undefined) {
      assert.equal(hasDesktopHost, true, 'Electron test runtime must expose the installed Desktop anchor');
    }
    const env = { ...process.env };
    delete env.DSH_INSTALL_DIR;
    const script = [
      "delete process.env.DSH_INSTALL_DIR;",
      "const mod = await import(" + JSON.stringify(argumentsUrl) + ");",
      "const schema = { type: 'object', properties: { limit: { type: 'integer' }, flag: { type: 'boolean' } }, required: ['limit', 'flag'], additionalProperties: false };",
      "const good = mod.diagnoseArguments({ name: 'probe', parameters: schema }, { limit: '5', flag: false });",
      'let reads = 0;',
      'const args = {};',
      "Object.defineProperty(args, 'flag', { enumerable: true, get() { reads += 1; return 'false'; } });",
      "Object.assign(args, { limit: '5' });",
      "const guarded = mod.diagnoseArguments({ name: 'probe', parameters: schema }, args);",
      "process.stdout.write(JSON.stringify({ hostValidator: typeof mod.hostValidator, goodAction: good && good.action, guardedAction: guarded && guarded.action, reads }));",
    ].join('\n');
    const child = runModuleScript(script, env);
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.hostValidator, hasDesktopHost ? 'function' : 'undefined');
    assert.equal(result.goodAction, hasDesktopHost ? 'candidate' : 'suggested');
    assert.equal(result.guardedAction, 'suggested');
    assert.equal(result.reads, 0);
  });

  it('degrades when a trusted anchor points at a missing package', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptc-args-missing-'));
    try {
      const env = { ...process.env };
      delete env.DSH_INSTALL_DIR;
      const script = noHostScript([
        "const mod = await import(" + JSON.stringify(argumentsUrl) + ");",
        "const schema = { type: 'object', properties: { limit: { type: 'integer' } } };",
        "const result = mod.diagnoseArguments({ name: 'probe', parameters: schema }, { limit: '5' });",
        "process.stdout.write(JSON.stringify({ hostValidator: typeof mod.hostValidator, action: result && result.action }));",
      ]);
      const child = runModuleScript(script, env, dir);
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.hostValidator, 'undefined');
      assert.equal(result.action, 'suggested');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not guess dependencies from the working directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptc-args-decoy-'));
    try {
      const scope = join(dir, 'node_modules', '@deepseek-ai');
      writeFile(
        join(scope, 'dsh-tools', 'package.json'),
        JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', exports: { '.': { default: './index.js' } } }),
      );
      writeFile(join(scope, 'dsh-tools', 'index.js'), HOST_FIXTURE_SOURCE);
      const env = { ...process.env };
      delete env.DSH_INSTALL_DIR;
      const script = noHostScript([
        "const mod = await import(" + JSON.stringify(argumentsUrl) + ");",
        "const schema = { type: 'object', properties: { limit: { type: 'integer' } } };",
        "const result = mod.diagnoseArguments({ name: 'probe', parameters: schema }, { limit: '5' });",
        "process.stdout.write(JSON.stringify({ hostValidator: typeof mod.hostValidator, action: result && result.action }));",
      ]);
      const child = runModuleScript(script, env, dir);
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.hostValidator, 'undefined');
      assert.equal(result.action, 'suggested');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats a host package without both helpers as unavailable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptc-args-invalid-'));
    try {
      const scope = join(dir, 'node_modules', '@deepseek-ai');
      writeFile(join(scope, 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
      writeFile(
        join(scope, 'dsh-tools', 'package.json'),
        JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', exports: { '.': { default: './index.js' } } }),
      );
      writeFile(join(scope, 'dsh-tools', 'index.js'), 'export const onlySomeOtherExport = true;');
      const script = [
        "const mod = await import(" + JSON.stringify(argumentsUrl) + ");",
        "const schema = { type: 'object', properties: { limit: { type: 'integer' } } };",
        "const result = mod.diagnoseArguments({ name: 'probe', parameters: schema }, { limit: '5' });",
        "process.stdout.write(JSON.stringify({ hostValidator: typeof mod.hostValidator, action: result && result.action }));",
      ].join('\n');
      const child = runModuleScript(script, { ...process.env, DSH_INSTALL_DIR: join(scope, 'dsh') });
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.hostValidator, 'undefined');
      assert.equal(result.action, 'suggested');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

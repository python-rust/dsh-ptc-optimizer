import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deriveRequiredDescription, learnBound, propertySpecs, repairArguments } from '../lib/arguments.js';

const DEFINITION = {
  name: 'read',
  parameters: {
    type: 'object',
    properties: {
      file_path: { type: 'string', required: true },
      offset: { type: 'number' },
      limit: { type: 'integer' },
      recursive: { type: 'boolean' },
    },
  },
};

describe('propertySpecs', () => {
  it('keeps declaration order and reads declared bounds', () => {
    const specs = propertySpecs({ parameters: { type: 'object', properties: { a: { type: 'number', minimum: 1, maximum: 9 } } } });
    assert.deepEqual(specs, [{ name: 'a', type: 'number', required: false, minimum: 1, maximum: 9 }]);
  });

  it('returns nothing for a definition without properties', () => {
    assert.deepEqual(propertySpecs(undefined), []);
    assert.deepEqual(propertySpecs({ parameters: { type: 'object' } }), []);
  });
});

describe('repairArguments positional order', () => {
  const bashLike = {
    name: 'bash',
    parameters: {
      type: 'object',
      required: ['description', 'command'],
      properties: {
        description: { type: 'string' },
        command: { type: 'string' },
      },
    },
  };

  it('refuses an order it cannot recover when two properties are required', () => {
    // `bash("ls -la", "list files")` would otherwise run the shell command "list files".
    assert.equal(repairArguments(bashLike, ['ls -la', 'list files']), undefined);
    assert.equal(repairArguments(bashLike, ['ls -la']), undefined);
  });

  it('still maps one unambiguous required property', () => {
    const readLike = {
      name: 'read',
      parameters: {
        type: 'object',
        required: ['file_path'],
        properties: { file_path: { type: 'string' }, offset: { type: 'number' } },
      },
    };
    assert.deepEqual(repairArguments(readLike, ['/tmp/a.ts']).arguments, { file_path: '/tmp/a.ts' });
  });
});

describe('repairArguments', () => {
  it('leaves a matching call untouched', () => {
    assert.equal(repairArguments(DEFINITION, { file_path: 'a', offset: 2 }), undefined);
  });

  it('maps positional values onto the declared properties in order', () => {
    assert.deepEqual(repairArguments(DEFINITION, ['a.ts', 5])?.arguments, { file_path: 'a.ts', offset: 5 });
  });

  it('sends an empty object when the call supplied nothing', () => {
    assert.deepEqual(repairArguments(DEFINITION, null)?.arguments, {});
    assert.deepEqual(repairArguments(DEFINITION, undefined)?.arguments, {});
  });

  it('coerces a numeric string and a boolean string', () => {
    assert.deepEqual(repairArguments(DEFINITION, { file_path: 'a', offset: '7', recursive: 'true' })?.arguments,
      { file_path: 'a', offset: 7, recursive: true });
  });

  it('clamps to a bound the schema declares', () => {
    const bounded = { parameters: { type: 'object', properties: { n: { type: 'number', minimum: 1, maximum: 100 } } } };
    assert.deepEqual(repairArguments(bounded, { n: 5000 })?.arguments, { n: 100 });
    assert.deepEqual(repairArguments(bounded, { n: 0 })?.arguments, { n: 1 });
  });

  it('applies a bound the tool named earlier', () => {
    assert.deepEqual(repairArguments(DEFINITION, { file_path: 'a', limit: 100000 }, () => 2000)?.arguments,
      { file_path: 'a', limit: 2000 });
  });

  it('reports what it changed', () => {
    const repaired = repairArguments(DEFINITION, { file_path: 'a', offset: '7' });
    assert.match(repaired.notes.join(' '), /offset was the wrong type and is now 7/);
  });
});

describe('repairArguments field aliases', () => {
  const memoryWrite = {
    name: 'mcp__memory__memory_write_team',
    parameters: {
      type: 'object',
      required: ['project', 'content'],
      properties: {
        project: { type: 'array', items: { type: 'string' } },
        content: { type: 'string' },
      },
    },
  };

  it('moves text onto a required string content field', () => {
    const repaired = repairArguments(memoryWrite, { project: ['general'], text: 'the fact' });
    assert.deepEqual(repaired.arguments, { project: ['general'], content: 'the fact' });
    assert.match(repaired.notes.join(' '), /`text` is not a declared field; its value was supplied as `content`/);
  });

  it('never replaces an existing content field', () => {
    assert.equal(repairArguments(memoryWrite, { project: ['general'], content: 'keep', text: 'other' }), undefined);
  });

  it('leaves a schema that declares text itself alone', () => {
    const both = { parameters: { type: 'object', required: ['content'], properties: { text: { type: 'string' }, content: { type: 'string' } } } };
    assert.equal(repairArguments(both, { text: 'value' }), undefined);
  });

  it('does not invent an optional content field', () => {
    const optional = { parameters: { type: 'object', properties: { content: { type: 'string' } } } };
    assert.equal(repairArguments(optional, { text: 'value' }), undefined);
  });
});

describe('learnBound', () => {
  it('reads the bound out of the rejection text', () => {
    assert.deepEqual(learnBound('invalid arguments: limit must be less than or equal to 2000'), { field: 'limit', maximum: 2000 });
    assert.deepEqual(learnBound('depth must be at most 4'), { field: 'depth', maximum: 4 });
    assert.deepEqual(learnBound('invalid arguments: offset must be a non-negative integer and limit must be an integer from 1 to 100'), { field: 'limit', maximum: 100 });
  });

  it('ignores a message without a bound', () => {
    assert.equal(learnBound('invalid arguments: missing required property file_path'), undefined);
  });
});
describe('repairArguments with null fields', () => {
  it('drops a null optional property', () => {
    const repaired = repairArguments(DEFINITION, { file_path: 'a', offset: null });
    assert.deepEqual(repaired.arguments, { file_path: 'a' });
    assert.match(repaired.notes.join(' '), /offset was null and is optional/);
  });

  it('keeps a null required property, which the tool must reject', () => {
    assert.equal(repairArguments(DEFINITION, { file_path: null }), undefined);
  });
  it('reads required from the object-level array, the way the schema enforces it', () => {
    const definition = {
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' }, description: { type: 'string' } },
        required: ['command', 'description'],
      },
    };
    assert.deepEqual(propertySpecs(definition).map(spec => [spec.name, spec.required]),
      [['command', true], ['description', true]]);
    assert.equal(deriveRequiredDescription('bash', definition, { command: 'git status --short' }), 'Run `git status --short`');
    // A required property is never dropped, so a null there is left for the tool to report.
    assert.equal(repairArguments(definition, { command: 'pwd', description: null }), undefined);
  });
});
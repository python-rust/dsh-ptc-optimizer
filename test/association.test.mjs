import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAssociation } from '../lib/association.js';

const HEAD = 'code run failed (exception): ToolCallError: ';
const STACK = '\n    at ToolCallError ([worker]:1:1)\n    at async read ([worker]:2:2)';
const RUN_INFO = { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' };
const EXTRA_TAIL = '\nCaptured output:\nnoise from the program\nFile sandbox: workspace-write.\nOutput was truncated.';

function token() { return Symbol('dsh.tool.execution'); }
function freshSignal() { return new AbortController().signal; }
function abortedSignal() { const controller = new AbortController(); controller.abort('cancelled'); return controller.signal; }

function makeRoot(overrides = {}) {
  return {
    name: 'run_code',
    arguments: { code: 'await tools.read({ file_path: "x.txt" })' },
    callId: 'root-1',
    rootCallId: 'root-1',
    signal: freshSignal(),
    token: token(),
    ...overrides,
  };
}

function makeChild(parentToken, overrides = {}) {
  return {
    name: 'read',
    arguments: { file_path: 'x.txt' },
    callId: 'root-1:ptc:1',
    rootCallId: 'root-1',
    parent: { token: parentToken, host: undefined },
    signal: freshSignal(),
    token: token(),
    ...overrides,
  };
}

function childFailure(message, options = {}) {
  const result = {
    isError: true,
    content: options.content ?? [{ type: 'text', text: 'Error: ' + message }],
    error: { message },
  };
  if (options.info !== undefined) result.error.info = options.info;
  if (options.meta !== undefined) result.meta = options.meta;
  if (options.additionalContexts !== undefined) result.additionalContexts = options.additionalContexts;
  return result;
}

function rootFailureMessage(message, options = {}) {
  const result = {
    isError: options.isError ?? true,
    content: options.content ?? [{ type: 'text', text: 'Error: ' + message }],
    error: { message },
  };
  if (Object.hasOwn(options, 'info')) {
    if (options.info !== null && options.info !== undefined) result.error.info = options.info;
  } else {
    result.error.info = { ...RUN_INFO };
  }
  return result;
}

function rootFor(payload, options = {}) {
  const tail = Object.hasOwn(options, 'tail') ? options.tail : STACK;
  return rootFailureMessage(HEAD + payload + tail, options);
}

function successResult() {
  return { isError: false, content: [{ type: 'text', text: 'ok' }] };
}

function cloneResult(result) { return structuredClone(result); }

function seed(association, root, message, options = {}) {
  const child = Object.hasOwn(options, 'child') ? options.child : makeChild(root.token);
  const observed = Object.hasOwn(options, 'observed') ? options.observed : childFailure(message, options.result ?? {});
  const decision = Object.hasOwn(options, 'decision') ? options.decision : { kind: 'accept' };
  association.observe(child, observed, decision);
  if (options.settle !== false) {
    const base = cloneResult(observed);
    const final = Object.hasOwn(options, 'final')
      ? (typeof options.final === 'function' ? options.final(base) : options.final)
      : base;
    association.settle(child, final);
  }
  return { child, observed };
}

function deepFreezePlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return value;
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && descriptor.get === undefined) deepFreezePlain(value[key]);
  }
  return Object.freeze(value);
}

function execSnapshot(exec) {
  return JSON.stringify({
    name: exec.name, arguments: exec.arguments, callId: exec.callId, rootCallId: exec.rootCallId,
    parent: exec.parent, token: String(exec.token),
  });
}

describe('uncaught ToolCallError attribution', () => {
  it('returns the observed child failure once its final tools/result agrees', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token);
    const observed = childFailure('file not found', { info: { name: 'ReadError', code: 'ENOENT' } });
    association.observe(child, observed, { kind: 'accept' });
    association.settle(child, cloneResult(observed));
    const rootResult = rootFor('file not found');
    const hit = association.take(root, rootResult);
    assert.notEqual(hit, undefined);
    assert.deepEqual(Object.keys(hit).sort(), ['exec', 'result']);
    assert.equal(hit.exec, child);
    assert.equal(hit.result, observed);
    assert.equal(association.take(root, rootResult), undefined, 'take consumes the root');
    association.clear();
  });

  it('accepts an exact header without stack or a captured-output tail', () => {
    const association = createAssociation();
    const root = makeRoot();
    const seeded = seed(association, root, 'boom');
    const hit = association.take(root, rootFor('boom', { tail: '' }));
    assert.equal(hit.exec, seeded.child);
  });

  it('accepts host stack, captured output, sandbox and truncation tails', () => {
    const association = createAssociation();
    const root = makeRoot();
    const seeded = seed(association, root, 'boom');
    const hit = association.take(root, rootFor('boom', { tail: STACK + EXTRA_TAIL }));
    assert.equal(hit.result, seeded.observed);
  });

  it('matches a multi-line message at the exact newline boundary', () => {
    const association = createAssociation();
    const root = makeRoot();
    const seeded = seed(association, root, 'two\nlines');
    const hit = association.take(root, rootFor('two\nlines'));
    assert.equal(hit.exec, seeded.child);
  });

  it('matches a message ending in a newline when the worker stack follows', () => {
    const association = createAssociation();
    const root = makeRoot();
    const seeded = seed(association, root, 'boom\n');
    // V8 emits an extra newline before the frame lines when the message ends with one.
    const hit = association.take(root, rootFor('boom\n', { tail: STACK }));
    assert.equal(hit.exec, seeded.child);
    assert.equal(hit.result, seeded.observed);
  });

  it('rejects a payload that is only a prefix of the direct ToolCallError message', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom');
    assert.equal(association.take(root, rootFor('boomerang')), undefined);
  });

  it('does not attribute a child failure mentioned only in logs or another exception', () => {
    const messages = [
      'code run failed (exception): TypeError: outer failed' + STACK + '\nCaptured output:\n' + HEAD + 'child exploded',
      HEAD + 'different failure' + STACK + '\nCaptured output:\n' + HEAD + 'child exploded',
    ];
    for (const rootMessage of messages) {
      const association = createAssociation();
      const root = makeRoot();
      seed(association, root, 'child exploded');
      assert.equal(association.take(root, rootFailureMessage(rootMessage)), undefined, rootMessage.slice(0, 40));
    }
  });

  it('returns the one uniquely matching failure when other children failed differently', () => {
    const association = createAssociation();
    const root = makeRoot();
    const first = seed(association, root, 'first failed');
    const second = seed(association, root, 'second failed');
    const hit = association.take(root, rootFor('second failed'));
    assert.equal(hit.exec, second.child);
    assert.equal(hit.result, second.observed);
    assert.notEqual(first.child, hit.exec);
  });

  it('matches regardless of tool names because tokens carry the evidence', () => {
    const association = createAssociation();
    const root = makeRoot({ name: 'custom_entry' });
    const child = makeChild(root.token, { name: 'bash' });
    const seeded = seed(association, root, 'boom', { child });
    const hit = association.take(root, rootFor('boom'));
    assert.equal(hit.exec, seeded.child);
  });

  it('returns undefined for a root with no observed child failures', () => {
    const association = createAssociation();
    const root = makeRoot();
    assert.equal(association.take(root, rootFor('boom')), undefined);
  });
});

describe('settlement and final result checks', () => {
  it('does not confirm without a matching tools/result settle', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom', { settle: false });
    assert.equal(association.take(root, rootFor('boom')), undefined);
  });

  it('rejects a final tools/result that changes the message, identity, content or outcome', () => {
    const mutations = [
      ['message', (final) => { final.error.message = 'other'; }],
      ['identity', (final) => { final.error.info = { name: 'Other', code: 'OTHER' }; }],
      ['removed identity', (final) => { delete final.error.info; }],
      ['content', (final) => { final.content[0].text = 'Error: redacted'; }],
      ['success', (final) => { final.isError = false; }],
      ['extra block', (final) => { final.content.push({ type: 'text', text: 'later output' }); }],
    ];
    for (const [label, mutate] of mutations) {
      const association = createAssociation();
      const root = makeRoot();
      seed(association, root, 'boom', {
        result: { info: { name: 'ReadError', code: 'ENOENT' } },
        final: mutate,
      });
      assert.equal(association.take(root, rootFor('boom')), undefined, label);
    }
  });

  it('does not retroactively confirm a settle that arrived before observe', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token);
    const observed = childFailure('boom');
    association.settle(child, cloneResult(observed));
    association.observe(child, observed, { kind: 'accept' });
    assert.equal(association.take(root, rootFor('boom')), undefined);
  });

  it('suppresses a second settle for one execution', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token);
    const observed = childFailure('boom');
    association.observe(child, observed, { kind: 'accept' });
    association.settle(child, cloneResult(observed));
    association.settle(child, cloneResult(observed));
    assert.equal(association.take(root, rootFor('boom')), undefined);
  });

  it('allows additional host contexts and metadata without changing the evidence', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token);
    const context = { role: 'user', content: 'kept context' };
    const observed = childFailure('boom', { additionalContexts: [context], meta: { preview: 'm' } });
    const decision = { kind: 'accept', additionalContexts: [context] };
    association.observe(child, observed, decision);
    const final = cloneResult(observed);
    final.additionalContexts = [context, { role: 'user', content: 'more' }];
    association.settle(child, final);
    const hit = association.take(root, rootFor('boom'));
    assert.equal(hit.result, observed);
    assert.deepEqual(hit.result.meta, { preview: 'm' });
  });

  it('allows host-appended text blocks after the native Error block', () => {
    const association = createAssociation();
    const root = makeRoot();
    const content = [{ type: 'text', text: 'Error: boom' }, { type: 'text', text: 'rendered output' }];
    const seeded = seed(association, root, 'boom', { result: { content } });
    const hit = association.take(root, rootFor('boom'));
    assert.equal(hit.exec, seeded.child);
    assert.equal(hit.result, seeded.observed);
  });

  it('accepts a child failure without structured error identity', () => {
    const association = createAssociation();
    const root = makeRoot();
    const seeded = seed(association, root, 'boom');
    const hit = association.take(root, rootFor('boom'));
    assert.equal(hit.result, seeded.observed);
  });
});

describe('suppressed child evidence', () => {
  it('rejects child failures whose visible content is not the native Error envelope', () => {
    const badResults = [
      ['empty content', () => childFailure('boom', { content: [] })],
      ['redacted content', () => childFailure('boom', { content: [{ type: 'text', text: 'Error: redacted' }] })],
      ['non-text block', () => childFailure('boom', { content: [{ type: 'text', text: 'Error: boom' }, { type: 'image', attachmentId: 'a' }] })],
      ['extra prefix', () => childFailure('boom', { content: [{ type: 'text', text: 'Prefix Error: boom' }] })],
      ['missing content', () => ({ isError: true, error: { message: 'boom' } })],
      ['huge extra block', () => childFailure('boom', { content: [
        { type: 'text', text: 'Error: boom' },
        { type: 'text', text: 'y'.repeat(33 * 1024) },
      ] })],
      ['too many blocks', () => childFailure('boom', { content: Array.from({ length: 33 }, (_, index) => ({
        type: 'text', text: index === 0 ? 'Error: boom' : 'line ' + index,
      })) })],
    ];
    for (const [label, makeObserved] of badResults) {
      const association = createAssociation();
      const root = makeRoot();
      const child = makeChild(root.token);
      const observed = makeObserved();
      association.observe(child, observed, { kind: 'accept' });
      association.settle(child, cloneResult(observed));
      assert.equal(association.take(root, rootFor('boom')), undefined, label);
    }
  });

  it('rejects malformed child error identity', () => {
    const associations = [
      childFailure('boom', { info: { name: 7, code: 'BAD' } }),
      childFailure('boom', { info: 'not-an-object' }),
      childFailure('boom', { info: { name: 'OnlyName' } }),
    ];
    for (const observed of associations) {
      const association = createAssociation();
      const root = makeRoot();
      const child = makeChild(root.token);
      association.observe(child, observed, { kind: 'accept' });
      association.settle(child, cloneResult(observed));
      assert.equal(association.take(root, rootFor('boom')), undefined);
    }
  });

  it('suppresses a downstream block, content replacement, value replacement or malformed decision', () => {
    const decisions = [
      ['block', { kind: 'block', feedback: [{ type: 'text', text: 'corrective feedback' }] }],
      ['block with identical text', { kind: 'block', feedback: [{ type: 'text', text: 'Error: boom' }] }],
      ['content replacement', { kind: 'accept', content: [{ type: 'text', text: 'redacted' }] }],
      ['identical content replacement', { kind: 'accept', content: [{ type: 'text', text: 'Error: boom' }] }],
      ['value replacement', { kind: 'accept', value: 'fixed' }],
      ['own value even undefined', { kind: 'accept', value: undefined }],
      ['own content even undefined', { kind: 'accept', content: undefined }],
      ['missing decision', undefined],
      ['unknown kind', { kind: 'other' }],
      ['non-array contexts', { kind: 'accept', additionalContexts: 'context' }],
      ['null decision', null],
    ];
    for (const [label, decision] of decisions) {
      const association = createAssociation();
      const root = makeRoot();
      const child = makeChild(root.token);
      const observed = childFailure('boom');
      association.observe(child, observed, decision);
      association.settle(child, cloneResult(observed));
      assert.equal(association.take(root, rootFor('boom')), undefined, label);
      assert.equal(association.take(root, rootFor('boom')), undefined, label + ' consumed');
    }
  });

  it('does not let an ineligible duplicate failure restore ambiguity', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'same failure');
    const second = makeChild(root.token);
    const observed = childFailure('same failure');
    association.observe(second, observed, { kind: 'block', feedback: [{ type: 'text', text: 'no' }] });
    association.settle(second, cloneResult(observed));
    assert.equal(association.take(root, rootFor('same failure')), undefined);
  });

  it('suppresses duplicate identical failures', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'same failure');
    seed(association, root, 'same failure');
    assert.equal(association.take(root, rootFor('same failure')), undefined);
  });

  it('suppresses overlapping header prefix matches', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'alpha');
    seed(association, root, 'alpha\n    at fake stack');
    assert.equal(association.take(root, rootFor('alpha\n    at fake stack', { tail: '' })), undefined);
  });

  it('suppresses a repeated observation of the same execution', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token);
    const observed = childFailure('boom');
    association.observe(child, observed, { kind: 'accept' });
    association.observe(child, observed, { kind: 'accept' });
    association.settle(child, cloneResult(observed));
    assert.equal(association.take(root, rootFor('boom')), undefined);
  });

  it('suppresses child and root cancellation signals', () => {
    const cases = [
      ['child signal aborted', { childSignal: abortedSignal() }],
      ['child identity ABORTED', { info: { name: 'AbortError', code: 'ABORTED' } }],
      ['child identity ABORTED_BEFORE_DISPATCH', { info: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' } }],
    ];
    for (const [label, options] of cases) {
      const association = createAssociation();
      const root = makeRoot();
      const child = makeChild(root.token, options.childSignal === undefined ? {} : { signal: options.childSignal });
      const observed = childFailure('boom', options.info === undefined ? {} : { info: options.info });
      association.observe(child, observed, { kind: 'accept' });
      association.settle(child, cloneResult(observed));
      assert.equal(association.take(root, rootFor('boom')), undefined, label);
    }
    const association = createAssociation();
    const root = makeRoot({ signal: abortedSignal() });
    seed(association, root, 'boom');
    assert.equal(association.take(root, rootFor('boom')), undefined, 'root signal aborted');
    const root2 = makeRoot();
    seed(association, root2, 'boom');
    const abortedRootFailure = rootFailureMessage('tool call aborted: boom', {
      info: { name: 'AbortError', code: 'ABORTED' },
      content: [{ type: 'text', text: 'Error: tool call aborted: boom' }],
    });
    assert.equal(association.take(root2, abortedRootFailure), undefined, 'root abort failure');
  });

  it('rejects roots that are not CODE_RUN_FAILED or lack the direct ToolCallError header', () => {
    const cases = [
      ['missing info', rootFailureMessage(HEAD + 'boom' + STACK, { info: null })],
      ['other code', rootFailureMessage(HEAD + 'boom' + STACK, { info: { name: 'CodeRunFailedError', code: 'CODE_RESET_FAILED' } })],
      ['other error name only', rootFailureMessage(HEAD + 'boom' + STACK, { info: { name: 'OtherError' } })],
      ['timeout kind', rootFailureMessage('code run failed (timeout): ToolCallError: boom' + STACK)],
      ['leading whitespace', rootFailureMessage(' ' + HEAD + 'boom' + STACK)],
      ['ordinary exception', rootFailureMessage('code run failed (exception): TypeError: boom' + STACK)],
      ['missing message', { isError: true, content: [], error: { info: RUN_INFO } }],
      ['non-string message', { isError: true, content: [], error: { message: 7, info: RUN_INFO } }],
    ];
    for (const [label, rootResult] of cases) {
      const association = createAssociation();
      const root = makeRoot();
      seed(association, root, 'boom');
      assert.equal(association.take(root, rootResult), undefined, label);
    }
  });

  it('rejects a root whose visible body no longer carries the Error envelope', () => {
    const mutations = [
      ['empty content', (result) => { result.content = []; }],
      ['missing content', (result) => { delete result.content; }],
      ['redacted text', (result) => { result.content[0].text = 'Error: [redacted]'; }],
      ['truncated text', (result) => { result.content[0].text = 'Error: ' + HEAD + 'boom'; }],
      ['non-text first', (result) => { result.content[0] = { type: 'image', attachmentId: 'a' }; }],
      ['leading block', (result) => { result.content.unshift({ type: 'image', attachmentId: 'a' }); }],
    ];
    for (const [label, mutate] of mutations) {
      const association = createAssociation();
      const root = makeRoot();
      seed(association, root, 'boom');
      const rootResult = rootFor('boom');
      mutate(rootResult);
      assert.equal(association.take(root, rootResult), undefined, label);
    }
  });

  it('accepts a root body with later host-rendered blocks appended', () => {
    const association = createAssociation();
    const root = makeRoot();
    const seeded = seed(association, root, 'boom');
    const message = HEAD + 'boom' + STACK;
    const rootResult = rootFailureMessage(message, {
      content: [{ type: 'text', text: 'Error: ' + message }, { type: 'text', text: 'rendered output' }],
    });
    const hit = association.take(root, rootResult);
    assert.equal(hit.exec, seeded.child);
  });

  it('rejects a root message that exceeds the bounded text limit', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom');
    const rootResult = rootFailureMessage(HEAD + 'boom' + 'x'.repeat(1024 * 1024), { content: [] });
    assert.equal(association.take(root, rootResult), undefined);
  });
});

describe('consumption, cleanup and isolation', () => {
  it('consumes on a successful root after a caught child failure', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom');
    assert.equal(association.take(root, successResult()), undefined);
    seed(association, root, 'late failure');
    assert.equal(association.take(root, rootFor('late failure')), undefined, 'late observe after take is ignored');
    const nextRoot = makeRoot();
    const seeded = seed(association, nextRoot, 'late failure');
    assert.equal(association.take(nextRoot, rootFor('late failure')).exec, seeded.child);
  });

  it('consumes on a different root failure and clears its records', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom');
    assert.equal(association.take(root, rootFor('a different exception')), undefined);
    assert.equal(association.take(root, rootFor('boom')), undefined);
    const nextRoot = makeRoot();
    seed(association, nextRoot, 'boom');
    assert.notEqual(association.take(nextRoot, rootFor('boom')), undefined);
  });

  it('keeps roots isolated by token even with identical callIds and messages', () => {
    const association = createAssociation();
    const rootA = makeRoot();
    const rootB = makeRoot({ callId: rootA.callId, rootCallId: rootA.rootCallId });
    const child = makeChild(rootA.token, { callId: rootA.callId + ':ptc:1', rootCallId: rootA.rootCallId });
    const observed = childFailure('boom');
    association.observe(child, observed, { kind: 'accept' });
    association.settle(child, cloneResult(observed));
    assert.equal(association.take(rootB, rootFor('boom')), undefined, 'root B shares no token');
    assert.equal(association.take(rootA, rootFor('boom')).exec, child);
  });

  it('keeps two roots with their own children independent', () => {
    const association = createAssociation();
    const rootA = makeRoot();
    const rootB = makeRoot();
    const first = seed(association, rootA, 'alpha');
    const second = seed(association, rootB, 'beta');
    assert.equal(association.take(rootA, rootFor('alpha')).exec, first.child);
    assert.equal(association.take(rootB, rootFor('beta')).exec, second.child);
  });

  it('isolates association instances and clear()', () => {
    const root = makeRoot();
    const child = makeChild(root.token);
    const observed = childFailure('boom');
    const first = createAssociation();
    const second = createAssociation();
    const never = createAssociation();
    first.observe(child, observed, { kind: 'accept' });
    first.settle(child, cloneResult(observed));
    second.observe(child, observed, { kind: 'accept' });
    second.settle(child, cloneResult(observed));
    first.clear();
    assert.equal(first.take(root, rootFor('boom')), undefined, 'cleared instance');
    assert.equal(never.take(root, rootFor('boom')), undefined, 'never observed');
    assert.equal(second.take(root, rootFor('boom')).exec, child, 'other instance keeps its own table');
  });

  it('releases a pending root on its tools/result settle and ignores late observes', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom');
    association.settle(root, successResult());
    assert.equal(association.take(root, rootFor('boom')), undefined, 'root settle released the table');
    seed(association, root, 'boom');
    assert.equal(association.take(root, rootFor('boom')), undefined, 'finished root ignores late children');
  });

  it('clears only the settled root, not another root', () => {
    const association = createAssociation();
    const rootA = makeRoot();
    const rootB = makeRoot();
    const first = seed(association, rootA, 'alpha');
    seed(association, rootB, 'beta');
    association.settle(rootB, successResult());
    assert.equal(association.take(rootB, rootFor('beta')), undefined);
    assert.equal(association.take(rootA, rootFor('alpha')).exec, first.child);
  });

  it('clear() forgets pending roots and can track a new root again', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom');
    association.clear();
    assert.equal(association.take(root, rootFor('boom')), undefined);
    const freshRoot = makeRoot();
    const child = makeChild(freshRoot.token);
    const observed = childFailure('again');
    association.observe(child, observed, { kind: 'accept' });
    association.settle(child, cloneResult(observed));
    assert.equal(association.take(freshRoot, rootFor('again')).exec, child);
  });

  it('needs only tokens: missing, registered or wrong-shaped tokens never correlate', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom');
    const sameCallId = makeRoot({ callId: root.callId, rootCallId: root.rootCallId, token: Symbol.for('dsh.tool.execution') });
    assert.equal(association.take(sameCallId, rootFor('boom')), undefined, 'registered root token');
    // The real root still has its pending table.
    assert.notEqual(association.take(root, rootFor('boom')), undefined);

    const registeredParent = makeChild(Symbol.for('dsh.tool.execution'));
    const child = makeChild(root.token);
    const observed = childFailure('boom');
    const fresh = createAssociation();
    fresh.observe(registeredParent, observed, { kind: 'accept' });
    fresh.settle(registeredParent, cloneResult(observed));
    assert.equal(fresh.take(root, rootFor('boom')), undefined, 'registered parent token');

    const noTokenRoot = makeRoot({ token: undefined });
    const child2 = makeChild(noTokenRoot.token ?? root.token);
    const observed2 = childFailure('boom');
    const noToken = createAssociation();
    noToken.observe(child2, observed2, { kind: 'accept' });
    noToken.settle(child2, cloneResult(observed2));
    assert.equal(noToken.take(noTokenRoot, rootFor('boom')), undefined, 'missing root token');
    assert.equal(association.take(root, rootFor('boom')), undefined, 'already consumed');
  });

  it('ignores an observe on the root and never uses it as a child', () => {
    const association = createAssociation();
    const root = makeRoot();
    association.observe(root, childFailure('boom'), { kind: 'accept' });
    const seeded = seed(association, root, 'boom');
    assert.equal(association.take(root, rootFor('boom')).exec, seeded.child);
  });

  it('take on a child does not consume its root table', () => {
    const association = createAssociation();
    const root = makeRoot();
    const seeded = seed(association, root, 'boom');
    assert.equal(association.take(seeded.child, rootFor('boom')), undefined);
    assert.equal(association.take(root, rootFor('boom')).exec, seeded.child);
  });

  it('a settle for an unknown child token neither confirms nor poisons a pending failure', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'boom', { settle: false });
    const stranger = makeChild(root.token);
    association.settle(stranger, childFailure('boom'));
    assert.equal(association.take(root, rootFor('boom')), undefined);
  });

  it('poisons the root when a failure cannot be represented by its own token', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'valid failure');
    const child = makeChild(root.token, { token: undefined });
    association.observe(child, childFailure('untrackable failure'), { kind: 'accept' });
    assert.equal(association.take(root, rootFor('valid failure')), undefined);
    const nextRoot = makeRoot();
    seed(association, nextRoot, 'valid failure');
    assert.notEqual(association.take(nextRoot, rootFor('valid failure')), undefined);
  });

  it('poisons the root when a child token collides with the root token', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token, { token: root.token });
    const observed = childFailure('boom');
    association.observe(child, observed, { kind: 'accept' });
    association.settle(child, cloneResult(observed));
    assert.equal(association.take(root, rootFor('boom')), undefined);
  });
});

describe('bounds, overflow and recovery', () => {
  it('keeps up to 32 child failure records per root', () => {
    const association = createAssociation();
    const root = makeRoot();
    let last;
    for (let index = 0; index < 32; index += 1) last = seed(association, root, 'failure-' + index);
    const hit = association.take(root, rootFor('failure-31'));
    assert.equal(hit.exec, last.child);
  });

  it('poisons the root when a 33rd failure record is observed', () => {
    const association = createAssociation();
    const root = makeRoot();
    for (let index = 0; index < 33; index += 1) seed(association, root, 'failure-' + index);
    assert.equal(association.take(root, rootFor('failure-0')), undefined);
    assert.equal(association.take(root, rootFor('failure-32')), undefined);
    const nextRoot = makeRoot();
    const seeded = seed(association, nextRoot, 'failure-0');
    assert.equal(association.take(nextRoot, rootFor('failure-0')).exec, seeded.child, 'other root unaffected');
  });

  it('ignores successful children when counting the record cap', () => {
    const association = createAssociation();
    const root = makeRoot();
    for (let index = 0; index < 40; index += 1) {
      const child = makeChild(root.token);
      association.observe(child, { isError: false, content: [{ type: 'text', text: 'ok' }] }, { kind: 'accept' });
    }
    const seeded = seed(association, root, 'boom');
    assert.equal(association.take(root, rootFor('boom')).exec, seeded.child);
  });

  it('poisons the root when a child message exceeds the bounded text limit', () => {
    const association = createAssociation();
    const root = makeRoot();
    seed(association, root, 'valid failure');
    const hugeMessage = 'm'.repeat(16 * 1024 + 1);
    const child = makeChild(root.token);
    association.observe(child, childFailure(hugeMessage), { kind: 'accept' });
    assert.equal(association.take(root, rootFor('valid failure')), undefined);
    assert.equal(association.take(root, rootFor(hugeMessage)), undefined);
  });

  it('never throws after an unrepresentable observation and keeps new roots usable', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token);
    const hostile = { isError: true, error: { get message() { throw new Error('message'); } }, content: [] };
    assert.doesNotThrow(() => association.observe(child, hostile, { kind: 'accept' }));
    assert.equal(association.take(root, rootFor('anything')), undefined);
    const nextRoot = makeRoot();
    seed(association, nextRoot, 'boom');
    assert.notEqual(association.take(nextRoot, rootFor('boom')), undefined);
  });
});

describe('hostile input and immutability', () => {
  it('never throws on missing or wrong-shaped arguments', () => {
    const association = createAssociation();
    for (const value of [undefined, null, 0, 'x', true, [], {}, Symbol('value')]) {
      assert.doesNotThrow(() => {
        association.observe(value, value, value);
        association.settle(value, value);
        assert.equal(association.take(value, value), undefined);
      });
    }
    assert.doesNotThrow(() => association.clear());
  });

  it('never throws on hostile getters and fails closed', () => {
    const association = createAssociation();
    const hostileExec = {
      get parent() { throw new Error('parent'); },
      get token() { throw new Error('token'); },
      get signal() { throw new Error('signal'); },
    };
    assert.doesNotThrow(() => {
      association.observe(hostileExec, {}, { kind: 'accept' });
      association.settle(hostileExec, {});
      assert.equal(association.take(hostileExec, {}), undefined);
    });

    const root = makeRoot();
    const seededChild = makeChild(root.token);
    const hostileDecision = { kind: 'accept', get content() { throw new Error('content'); } };
    const observed = childFailure('boom');
    assert.doesNotThrow(() => association.observe(seededChild, observed, hostileDecision));
    association.settle(seededChild, cloneResult(observed));
    assert.equal(association.take(root, rootFor('boom')), undefined, 'unreadable decision');

    const root2 = makeRoot();
    const child = makeChild(root2.token);
    const badChildResult = {};
    Object.defineProperty(badChildResult, 'isError', { get() { throw new Error('isError'); } });
    seed(association, root2, 'valid');
    assert.doesNotThrow(() => association.observe(child, badChildResult, { kind: 'accept' }));
    assert.equal(association.take(root2, rootFor('valid')), undefined, 'poisoned by unreadable child result');

    const root3 = makeRoot();
    const child3 = makeChild(root3.token);
    Object.defineProperty(child3, 'signal', { get() { throw new Error('signal'); } });
    assert.doesNotThrow(() => association.observe(child3, childFailure('boom'), { kind: 'accept' }));
    assert.doesNotThrow(() => association.settle(child3, childFailure('boom')));
    assert.equal(association.take(root3, rootFor('boom')), undefined, 'unreadable child signal');

    const root4 = makeRoot();
    seed(association, root4, 'boom');
    const rootResult = { isError: true, get error() { throw new Error('error'); } };
    assert.doesNotThrow(() => assert.equal(association.take(root4, rootResult), undefined));
    assert.equal(association.take(root4, rootFor('boom')), undefined, 'take consumed the root');

    const root5 = makeRoot();
    seed(association, root5, 'boom');
    const hostileSignalRoot = { ...root5 };
    Object.defineProperty(hostileSignalRoot, 'signal', { get() { throw new Error('signal'); } });
    assert.equal(association.take(hostileSignalRoot, rootFor('boom')), undefined);

    const root6 = makeRoot();
    seed(association, root6, 'boom');
    const hostileTokenRoot = { ...root6 };
    delete hostileTokenRoot.token;
    Object.defineProperty(hostileTokenRoot, 'token', { get() { throw new Error('token'); } });
    assert.equal(association.take(hostileTokenRoot, rootFor('boom')), undefined);

    const root7 = makeRoot();
    seed(association, root7, 'boom');
    const hostileParentRoot = { ...root7 };
    Object.defineProperty(hostileParentRoot, 'parent', { get() { throw new Error('parent'); } });
    assert.equal(association.take(hostileParentRoot, rootFor('boom')), undefined);
  });

  it('leaves child exec, result, decision and root objects unchanged', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token);
    const observed = childFailure('boom', {
      meta: { preview: 'm' },
      additionalContexts: [{ role: 'user', content: 'context' }],
    });
    const decision = { kind: 'accept', additionalContexts: [{ role: 'user', content: 'more' }] };
    const rootResult = rootFor('boom');
    const childBefore = execSnapshot(child);
    const resultBefore = JSON.stringify(observed);
    const decisionBefore = JSON.stringify(decision);
    const rootBefore = execSnapshot(root);
    const rootResultBefore = JSON.stringify(rootResult);
    deepFreezePlain(child);
    deepFreezePlain(observed);
    deepFreezePlain(decision);
    deepFreezePlain(root);
    deepFreezePlain(rootResult);
    association.observe(child, observed, decision);
    association.settle(child, cloneResult(observed));
    const hit = association.take(root, rootResult);
    assert.notEqual(hit, undefined);
    assert.equal(hit.exec, child);
    assert.equal(hit.result, observed);
    assert.equal(execSnapshot(child), childBefore);
    assert.equal(JSON.stringify(observed), resultBefore);
    assert.equal(JSON.stringify(decision), decisionBefore);
    assert.equal(execSnapshot(root), rootBefore);
    assert.equal(JSON.stringify(rootResult), rootResultBefore);
  });

  it('does not mutate un-frozen child objects either', () => {
    const association = createAssociation();
    const root = makeRoot();
    const child = makeChild(root.token);
    const observed = childFailure('boom');
    const decision = { kind: 'accept' };
    const childBefore = execSnapshot(child);
    const resultBefore = JSON.stringify(observed);
    const decisionBefore = JSON.stringify(decision);
    association.observe(child, observed, decision);
    association.settle(child, cloneResult(observed));
    assert.notEqual(association.take(root, rootFor('boom')), undefined);
    assert.equal(execSnapshot(child), childBefore);
    assert.equal(JSON.stringify(observed), resultBefore);
    assert.equal(JSON.stringify(decision), decisionBefore);
  });
});

/**
 * Argument repair for tool calls: turn the shapes tools reject into the shapes they
 * accept, so the model's call runs instead of bouncing back.
 *
 * Four shapes are recoverable from the declaration and one field-name convention:
 *
 * - a positional call (`tools.read("a.ts")`, or the `null`/`undefined` argument that
 *   reaches the host as a non-object) is mapped onto the declared properties in order;
 * - a value of the wrong JSON type for a declared property (`offset: "1"`,
 *   `multi_select: "true"`) is coerced;
 * - a number outside a bound the schema declares is clamped;
 * - a field supplied under the known alias `text` for a required string property the schema
 *   calls `content` is moved to `content`, provided the schema declares no `text` field.
 *
 * Tool-specific caps that the schema does not declare (`read`'s line limit) are
 * learned from the tool's own rejection message once it names a bound, because
 * clamping before the first rejection would mean guessing.
 */

/** @param {{ [key: string]: unknown } | undefined} definition - a registered tool definition. */
function schemaOf(definition) {
  let parameters;
  try {
    parameters = definition?.parameters;
  } catch {
    // Some definitions expose `parameters` as a getter; a broken one is not a repair target.
    return undefined;
  }
  if (typeof parameters !== 'object' || parameters === null) return undefined;
  const properties = parameters.properties;
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) return undefined;
  return properties;
}

/**
 * Names the schema requires.
 *
 * JSON Schema puts `required` on the object as an array of names; a per-property boolean
 * is accepted too because some definitions are written that way.
 * @param {unknown} definition - a registered tool definition.
 * @returns {Set<string>} the required property names.
 */
function requiredNames(definition) {
  const list = definition?.parameters?.required;
  return new Set(Array.isArray(list) ? list.filter(name => typeof name === 'string') : []);
}

/**
 * Declared properties in declaration order.
 * @param {unknown} definition - a registered tool definition.
 * @returns {{ name: string, type: unknown, minimum?: number, maximum?: number }[]}
 */
export function propertySpecs(definition) {
  const properties = schemaOf(definition);
  if (properties === undefined) return [];
  const required = requiredNames(definition);
  return Object.entries(properties).map(([name, spec]) => ({
    name,
    type: typeof spec === 'object' && spec !== null ? spec.type : undefined,
    required: required.has(name) || (typeof spec === 'object' && spec !== null && spec.required === true),
    ...typeof spec === 'object' && spec !== null && typeof spec.minimum === 'number' ? { minimum: spec.minimum } : {},
    ...typeof spec === 'object' && spec !== null && typeof spec.maximum === 'number' ? { maximum: spec.maximum } : {},
  }));
}

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Map positional values onto declared properties.
 * @param {string[]} names - the declared property names, in order.
 * @param {unknown[]} values - the positional arguments the call supplied.
 * @returns {{ [key: string]: unknown }}
 */
function fromPositional(names, values) {
  const mapped = {};
  values.forEach((value, index) => {
    const name = names[index];
    if (name === undefined) return;
    mapped[name] = value;
  });
  return mapped;
}

/**
 * Coerce one value to the declared type, then apply declared and learned bounds.
 * @param {unknown} value - the supplied value.
 * @param {{ type: unknown, minimum?: number, maximum?: number }} spec - the declaration.
 * @param {number | undefined} cap - a bound the tool itself named earlier.
 * @returns {{ value: unknown, reason?: 'coerced' | 'clamped' }}
 */
function coerceValue(value, spec, cap) {
  if (spec.type === 'number' || spec.type === 'integer') {
    const numeric = typeof value === 'string' && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value) ? Number(value) : value;
    // An integer property cannot take `1.5`, so a fraction is left alone for the tool to
    // reject rather than silently truncated into a different number.
    if (spec.type === 'integer' && typeof numeric === 'number' && !Number.isInteger(numeric)) return { value };
    if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return { value };
    let bounded = numeric;
    if (spec.minimum !== undefined && bounded < spec.minimum) bounded = spec.minimum;
    if (spec.maximum !== undefined && bounded > spec.maximum) bounded = spec.maximum;
    if (cap !== undefined && bounded > cap) bounded = cap;
    if (bounded !== numeric) return { value: bounded, reason: 'clamped' };
    if (numeric !== value) return { value: numeric, reason: 'coerced' };
    return { value };
  }
  if (spec.type === 'boolean' && typeof value === 'string') {
    if (value === 'true') return { value: true, reason: 'coerced' };
    if (value === 'false') return { value: false, reason: 'coerced' };
  }
  return { value };
}

/** Field-name aliases callers use for a required declared string property. */
const FIELD_ALIASES = new Map([['text', 'content']]);

/**
 * Repair one call's arguments against its own definition.
 * @param {unknown} definition - the registered tool definition, when available.
 * @param {unknown} args - the arguments the call supplied.
 * @param {(field: string) => number | undefined} [capFor] - a learned bound for one field.
 * @returns {{ arguments: { [key: string]: unknown }, notes: string[] } | undefined} the repaired call, or undefined when nothing changed.
 */
export function repairArguments(definition, args, capFor = () => undefined) {
  const specs = propertySpecs(definition);
  if (specs.length === 0) return undefined;
  const notes = [];
  let call;
  let positional = false;
  if (isPlainObject(args)) {
    call = { ...args };
  } else {
    const values = Array.isArray(args) ? args : args === undefined || args === null ? [] : [args];
    positional = true;
    // `bash` declares `description` before `command` and requires both, so "required first"
    // cannot tell which value is which: mapping `bash("ls -la", "list files")` by order would
    // run `list files` as the command. When more than one property is required, the order is
    // not recoverable from the call and no mapping is attempted.
    if (specs.filter(spec => spec.required === true).length > 1) return undefined;
    // Declaration order alone would put a tool's optional `description` before its
    // `command` and turn `bash("ls")` into a call with no command at all. A required
    // property is what a positional argument is trying to fill.
    const ordered = [...specs].sort((left, right) => Number(right.required === true) - Number(left.required === true));
    call = fromPositional(ordered.map(spec => spec.name), values);
    notes.push(values.length === 0
      ? 'no arguments object was sent, so the declared defaults apply'
      : 'positional arguments were mapped onto ' + Object.keys(call).join(', '));
  }
  if (!positional) {
    for (const [alias, target] of FIELD_ALIASES) {
      if (!Object.hasOwn(call, alias) || Object.hasOwn(call, target)) continue;
      if (specs.some(spec => spec.name === alias)) continue;
      const declared = specs.find(spec => spec.name === target);
      if (declared === undefined || declared.required !== true || declared.type !== 'string') continue;
      if (typeof call[alias] !== 'string') continue;
      call[target] = call[alias];
      delete call[alias];
      notes.push('`' + alias + '` is not a declared field; its value was supplied as `' + target + '`');
    }
  }
  for (const spec of specs) {
    if (!Object.hasOwn(call, spec.name)) continue;
    // `null` in a JSON argument object means "not set"; an optional property is better
    // absent than null, because validators read null as a value of the wrong type.
    if (call[spec.name] === null && !spec.required) {
      delete call[spec.name];
      if (!positional) notes.push(spec.name + ' was null and is optional, so it was omitted');
      continue;
    }
    const coerced = coerceValue(call[spec.name], spec, capFor(spec.name));
    if (coerced.reason === undefined) continue;
    call[spec.name] = coerced.value;
    if (positional) continue;
    notes.push(coerced.reason === 'clamped'
      ? spec.name + ' was outside the accepted range and is now ' + JSON.stringify(coerced.value)
      : spec.name + ' was the wrong type and is now ' + JSON.stringify(coerced.value));
  }
  return notes.length === 0 ? undefined : { arguments: call, notes };
}

/**
 * Tools whose `description` is required and can be derived from the command they run.
 * `bash`/`pwsh` reject a call without one, and the field is the sentence shown to the
 * user, so the command's first line is an honest answer rather than an invented reason.
 */
const COMMAND_TOOLS = new Set(['bash', 'pwsh']);

/** Widest derived description sentence. */
const DESCRIPTION_LIMIT = 80;

/**
 * Derive a required `description` from a command.
 * @param {string} command - the command the call wants to run.
 * @returns {string} a one-line description.
 */
function describeCommand(command) {
  const firstLine = command.split('\n').map(line => line.trim()).find(line => line.length > 0) ?? '';
  const clipped = firstLine.length > DESCRIPTION_LIMIT ? firstLine.slice(0, DESCRIPTION_LIMIT - 1) + '…' : firstLine;
  return clipped.length > 0 ? 'Run `' + clipped + '`' : 'Run a shell command';
}
/**
 * Derive a required `description` for a command tool that omitted it.
 * @param {string} toolName - the tool being called.
 * @param {unknown} definition - its registered definition.
 * @param {{ [key: string]: unknown }} args - the call's arguments.
 * @returns {string | undefined} the sentence to send, when the call needs one.
 */
export function deriveRequiredDescription(toolName, definition, args) {
  if (!COMMAND_TOOLS.has(toolName)) return undefined;
  const properties = schemaOf(definition);
  if (properties === undefined) return undefined;
  const spec = properties.description;
  if (typeof spec !== 'object' || spec === null) return undefined;
  // The object-level `required` array is where the enforced subset actually reads this.
  const needed = requiredNames(definition).has('description') || spec.required === true;
  if (!needed) return undefined;
  const command = args.command;
  if (typeof command !== 'string' || command.trim().length === 0) return undefined;
  const current = args.description;
  if (typeof current === 'string' && current.trim().length > 0) return undefined;
  return describeCommand(command);
}
/**
 * Read a numeric bound out of a tool's own rejection message.
 * @param {string} message - the tool's error text.
 * @returns {{ field: string, maximum: number } | undefined}
 */
export function learnBound(message) {
  const atMost = /([A-Za-z_][A-Za-z0-9_]*)\s+must be less than or equal to\s+(\d+)/.exec(message);
  if (atMost !== null) return { field: atMost[1], maximum: Number(atMost[2]) };
  const capped = /([A-Za-z_][A-Za-z0-9_]*)\s+must be at most\s+(\d+)/.exec(message);
  if (capped !== null) return { field: capped[1], maximum: Number(capped[2]) };
  // A schema range ("limit must be an integer from 1 to 100") names the same upper
  // bound in a different sentence; the lower bound never needs a clamp.
  const ranged = /([A-Za-z_][A-Za-z0-9_]*)\s+must be an integer from\s+\d+\s+to\s+(\d+)/.exec(message);
  if (ranged !== null) return { field: ranged[1], maximum: Number(ranged[2]) };
  return undefined;
}

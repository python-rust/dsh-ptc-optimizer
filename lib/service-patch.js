/**
 * The provider behind a Cordis service value.
 *
 * `ctx.get()` hands back a traceable proxy that wraps function properties per read, so
 * `service.resolve !== service.resolve` and a patch installed through the proxy lands on a
 * value nobody else reads. Cordis exposes the target itself under `cordis.original` (DSH's
 * own executor unwraps `ptcRuntime` the same way before calling `release`), and the chain
 * can be several proxies deep.
 * @param {any} value - the service as read from the context.
 * @returns {any} the innermost provider, or the value itself when it is not a proxy.
 */
export function unwrapService(value) {
  let current = value;
  for (let hop = 0; hop < 8; hop += 1) {
    const original = current?.[SERVICE_ORIGINAL];
    if (original === undefined || original === current || typeof original !== 'object') break;
    current = original;
  }
  return current;
}

/** Cordis's own unwrap symbol; `Symbol.for` so a second copy of this plugin agrees. */
export const SERVICE_ORIGINAL = Symbol.for('cordis.original');

/**
 * Take an own method off a service again.
 *
 * The real method lives on the prototype, so restoring it means deleting the own property
 * rather than assigning the old value back: assigning leaves a permanent own copy on the
 * instance, and every enable/disable cycle would then wrap the previous shim and keep its
 * closure alive. When the instance already had its own method before the patch, that value
 * is put back instead.
 * @param {any} provider - the unwrapped service instance.
 * @param {string} key - the method name.
 * @param {any} wrapper - the function this instance installed.
 * @param {boolean} hadOwn - whether the instance owned that method before the patch.
 * @param {any} original - the value to restore when it did.
 */
export function restoreMethod(provider, key, wrapper, hadOwn, original) {
  if (provider?.[key] !== wrapper) return;
  if (hadOwn) provider[key] = original;
  else delete provider[key];
}

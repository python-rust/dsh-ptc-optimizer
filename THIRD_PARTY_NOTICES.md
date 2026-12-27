# Third-party notices

## dsh-ptc-noargs

`lib/ptc-noargs.js` carries the scoped-repl prelude text from `lib/prelude.js` of
[TLEWA/dsh-ptc-noargs](https://github.com/TLEWA/dsh-ptc-noargs) 0.2.1
(npm `dsh-ptc-noargs@0.2.1`). The scoped-repl prelude text, the `/* dsh-ptc-noargs */`
marker, and the idempotence handles are kept byte-for-byte: they are load-bearing
for the scoped-repl format that DSH 0.4 uses. The pre-0.4 function-body prelude is
not carried because this plugin targets DSH 0.4 only.

The local integration follows that project's at-most-once environment-initializer approach,
adapted to this plugin's structure, logging prefix, and tests. It lives in
`lib/runtime-scope.js` and is installed through `lib/runtime.js`: when `ptcNoArgs` is enabled on a
TypeScript `scoped-repl` runtime, it imports `ENVIRONMENT_INITIALIZER` from `lib/ptc-noargs.js`
and shares the official `registerEnvironmentInitializer` slot across enabling instances. The
coordinator reference-counts the slot, attempts registration once per runtime provider, and
keeps the returned disposer until the last enabling instance releases it or the provider is
replaced. Unsupported runtimes and registration failures log a warning and skip. The plugin no
longer prepends preludes to programs or uses an automatic `tools/execute` rewrite; the copied
scoped-repl prelude text remains in `lib/ptc-noargs.js` byte-for-byte.

MIT License — Copyright (c) 2026 TLEWA

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

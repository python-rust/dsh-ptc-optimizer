# Third-party notices

## dsh-ptc-noargs

`lib/ptc-noargs.js` is a verbatim copy of `lib/prelude.js` from
[TLEWA/dsh-ptc-noargs](https://github.com/TLEWA/dsh-ptc-noargs) 0.2.1
(npm `dsh-ptc-noargs@0.2.1`). The prelude texts, the `/* dsh-ptc-noargs */`
marker, and the idempotence handles are kept byte-for-byte: they are load-bearing
for both PTC program formats, and the shape was validated by that project against
DSH 0.2.2-rc.x and 0.2.3-alpha.x.

The surrounding `registerPtcNoArgs()` wiring in `lib/index.js` follows that
project's design (the `tools/execute` rewrite, the at-most-once environment
initializer registration, and the never-fail-the-call failure handling) adapted to
this plugin's structure, logging prefix, and tests.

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

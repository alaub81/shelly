const vm = require('node:vm');

// Conservative test profile, not a complete firmware emulator. Keep Node-only
// convenience functions from silently hiding interpreter portability problems.
function applyShellyCompatibility(context) {
  vm.runInContext(`(function () {
    String.prototype.at = function (i) { return this.charCodeAt(i); };
    Array.prototype.shift = undefined;
    Array.prototype.unshift = undefined;
    Array.prototype.splice = undefined;
    String.prototype.charAt = undefined;
    String.prototype.substr = undefined;
    Object.prototype.hasOwnProperty = undefined;
    globalThis.isFinite = undefined;
    globalThis.isNaN = undefined;
    globalThis.parseInt = undefined;
    globalThis.parseFloat = undefined;
    let standardMath = Math;
    let math = {};
    let names = ['ceil', 'floor', 'round', 'max', 'min', 'abs', 'sqrt',
      'exp', 'log', 'pow', 'sin', 'cos', 'random'];
    for (let i = 0; i < names.length; i++) math[names[i]] = standardMath[names[i]];
    globalThis.Math = math;
  })();`, context);
}

module.exports = { applyShellyCompatibility };

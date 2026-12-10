'use strict';
/* Example implementation under test for bank-fixed.model.json.
 * It has a bug on purpose: withdraw() forgets to check `frozen`, so MB-7's
 * model comparison catches it:
 *   node src/cli.js explore examples/bank-fixed.model.json --sut examples/bank-impl.js
 *   node src/cli.js shrink  examples/bank-fixed.model.json --sut examples/bank-impl.js --out trace.json */
function createSut() {
  let balance = 100, frozen = false, withdrawnToday = 0;
  return {
    reset() { balance = 100; frozen = false; withdrawnToday = 0; },
    apply(name, args) {
      if (name === 'deposit') balance += args.amount;
      else if (name === 'withdraw') {
        // BUG: no `frozen` check, and no daily-limit check either.
        if (balance >= args.amount) { balance -= args.amount; withdrawnToday += args.amount; }
      }
      else if (name === 'freeze') frozen = true;
      else if (name === 'unfreeze') frozen = false;
      else if (name === 'newDay') withdrawnToday = 0;
    },
    observe() { return { balance, frozen, withdrawnToday }; },
  };
}
module.exports = { createSut };

// The model shipped with the spread coefficient's sign flipped, so an inverted
// curve lowered the reported probability. Pin the direction.
const test = require('node:test');
const assert = require('node:assert');
const { recessionProbabilityPct } = require('../src/new-routes');

test('recession probability rises as the 10Y-3M curve inverts', () => {
  const spreads = [3, 1.5, 0.5, 0, -0.5, -1.5];
  const probs = spreads.map(recessionProbabilityPct);
  for (let i = 1; i < probs.length; i++) assert.ok(probs[i] > probs[i - 1], `${spreads[i]}: ${probs}`);
  assert.ok(recessionProbabilityPct(-1.5) > 50);
  assert.ok(recessionProbabilityPct(1.5) < 10);
});

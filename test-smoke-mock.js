// Dry-run smoke-mode with a mock client (no API calls).
// Verifies: prompt construction, parse logic, error fallback, log schema, boundary tests.

import { runSim, runBoundaryTests, parseLLMResponse, VOCAB, SIGNALS, LLM_SYSTEM } from './world-scaffold.js';

let calls = 0, badParseCalls = 0, errCalls = 0;
const promptSamples = [];

const mockClient = {
  messages: {
    async create(req) {
      calls++;
      if (calls <= 3) {
        // v0.5: user content is [image, text]; keep the text part and note the image
        const c = req.messages[0].content;
        const user = Array.isArray(c)
          ? c.map(b => b.type === 'text' ? b.text : `[${b.type}: ${b.source?.media_type}]`).join('\n')
          : c;
        promptSamples.push({ system: req.system, user });
      }
      const r = Math.random();
      if (r < 0.05) { errCalls++; const e = new Error('mock 500'); e.status = 500; throw e; }
      if (r < 0.10) {
        badParseCalls++;
        return { content: [{ type: 'text', text: 'I think rest is best because hunger.' }],
                 usage: { input_tokens: 540, output_tokens: 12, cache_read_input_tokens: 130, cache_creation_input_tokens: 0 } };
      }
      const action = VOCAB[Math.floor(Math.random() * VOCAB.length)];
      const text = action === 'VOCALIZE' ? `${action}:${SIGNALS[Math.floor(Math.random()*8)]}` : action;
      return { content: [{ type: 'text', text }],
               usage: { input_tokens: 540, output_tokens: 5,
                        cache_read_input_tokens: calls > 1 ? 130 : 0,
                        cache_creation_input_tokens: calls === 1 ? 130 : 0 } };
    },
  },
};

console.log('=== TEST 1: parse logic ===');
const cases = [
  ['REST', { ok: true, action: 'REST', signal: null }],
  ['  MOVE_N  ', { ok: true, action: 'MOVE_N', signal: null }],
  ['VOCALIZE:sig_03', { ok: true, action: 'VOCALIZE', signal: 'sig_03' }],
  ['VOCALIZE:sig_99', { ok: false }],
  ['rest', { ok: false }],
  ['I think the agent should REST.', { ok: false }],
  ['', { ok: false }],
];
let parseFails = 0;
for (const [input, expected] of cases) {
  const got = parseLLMResponse(input);
  const passed = got.ok === expected.ok && (!expected.ok || (got.action === expected.action && got.signal === expected.signal));
  console.log(`  ${passed?'✓':'✗'} ${JSON.stringify(input)} → ${JSON.stringify(got)}`);
  if (!passed) parseFails++;
}

console.log('\n=== TEST 2: prompt structure ===');
const result = await runSim({ seed: 42, nAgents: 2, nTicks: 30, mode: 'smoke', client: mockClient });
console.log(`  ${calls} mock calls (parse fails: ${badParseCalls}, errors: ${errCalls})`);
console.log(`  sample user message (call 3, with memory):`);
console.log('    ' + promptSamples[2].user.split('\n').join('\n    '));

console.log('\n=== TEST 3: opacity check ===');
const forbiddenInPrompts = ['luminance','acoustic','vibration','thermal','chemical','substrate','nutritive','nociceptive','hunger','thirst','fatigue','injury','plant'];
let leaks = [];
for (const p of promptSamples) {
  for (const word of forbiddenInPrompts) {
    if (p.user.includes(word)) leaks.push(`'${word}' in user prompt`);
    if (p.system && JSON.stringify(p.system).includes(word)) leaks.push(`'${word}' in system prompt`);
  }
}
if (leaks.length === 0) console.log('  ✓ no semantic labels in prompts (system or user)');
else console.log('  ✗ semantic leaks:', [...new Set(leaks)]);

console.log('\n=== TEST 4: boundary tests on smoke-mode logs ===');
const tests = runBoundaryTests(result);
for (const t of tests) console.log(`  ${t.passed?'✓':'✗'} ${t.name} — ${t.detail}`);

console.log('\n=== TEST 5: log schema ===');
const a0 = result.agentLogs[0] || [];
console.log(`  agent_0 has ${a0.length} entries`);
if (a0.length) {
  const e = a0[0];
  const expectedKeys = ['tick','perceptual_frame','body_state','action_taken','outcome_valence','cognition_tier','parse_failed'];
  const missing = expectedKeys.filter(k => !(k in e));
  console.log(`  ${missing.length === 0 ? '✓' : '✗'} required keys present`);
  console.log(`  sample entry: ${JSON.stringify(e)}`);
  const tieredEntries = a0.filter(e => e.cognition_tier === 1).length;
  const stubFallbacks = a0.filter(e => e.parse_failed).length;
  console.log(`  tier-1 entries: ${tieredEntries}, parse fails (fell back to stub): ${stubFallbacks}`);
}

console.log('\n=== TEST 6: cost accounting ===');
const c = result.costSnapshot;
console.log(`  ${JSON.stringify(c, null, 2).split('\n').join('\n  ')}`);

const allPassed = parseFails === 0 && leaks.length === 0 && tests.every(t => t.passed);
console.log(`\n${allPassed ? 'ALL TESTS PASSED' : 'SOME TESTS FAILED'}`);
process.exit(allPassed ? 0 : 1);

# BUILD_NOTES — v0.1.3 → v0.2.0

What changed from the frozen JSX scaffold and why. Each change is the minimum needed to add smoke-mode cognition without touching world physics or the sensory interface.

## Platform

**Ported JSX → Node.js.** The original was a React/JSX bench intended for in-browser use. v0.2.0 runs from the terminal as a Node CLI. Reasons:

- Direct API calls to `api.anthropic.com` are blocked by browser CORS for client-side code (Anthropic does this on purpose so users don't expose keys in HTML).
- The scaffold doesn't need a UI — it needs to write logs and emit a diagnostic. CLI is simpler than running a Vite dev server plus a proxy.
- All v0.1.3 algorithms transferred verbatim. World physics, sensory interface, stub cognize, boundary tests, and analysis are unchanged. Only the React UI was dropped.

The diagnostic bundle button became a `diagnostic.txt` file written at end of run.

## Run loop

**Made async, parallel-per-tick.** The original loop was synchronous; LLM calls aren't. The change:

```js
// before (v0.1.3):
for (const ag of agents) {
  if (!ag.body.alive) continue;
  const frame = sample(world, ag.body);
  const { action, signal } = cognize(ag, frame);
  ...
}

// after (v0.2.0):
const aliveAgents = agents.filter(a => a.body.alive);
const samples = aliveAgents.map(ag => ({ ag, frame: sample(world, ag.body) }));
const results = await Promise.all(samples.map(async ({ ag, frame }) => {
  const r = await cognize(ag, frame, mode, client, costMeter);
  return { ag, frame, ...r };
}));
for (const { ag, frame, ...r } of results) { /* update memory, queue action, log */ }
```

All agents see the same post-`worldStep` state (samples gathered before any cognition fires). Cognition is independent across agents within a tick. World advances after all agents have returned. This is correct turn-based-sim semantics — sequential dispatch would cost ~5 hours of wall time at full scale; parallel-per-tick is ~30 minutes.

The handoff said don't touch the run loop. This was unavoidable to make `cognize` async. Stub mode still goes through the async path but resolves immediately, costs no measurable time (full 2,190-tick stub run: 0.7s, identical numbers to v0.1.3).

## holding: "plant" → "obj_01"

**Opaque object handle in agent body state.** Per the conversation: the agent saw `holding: "plant"` which is an English string and primes the LLM. Changed to `holding: "obj_01"` — still language, but the minimum-information version. The world's internal `worldLog` still uses `"plant_taken"` as ground-truth resolution state (world.log is allowed to contain anything since boundary test 3 only forbids agent IDs there).

Allowlist updated: dropped `"plant"`, added `"obj_01"`.

## Agent log schema

**Added two fields:** `cognition_tier` (0/1/2) and `parse_failed` (bool). Optional fields `error_kind` (parse|rate_limit|server|network), `fail_hash` (32-bit hex of failed response), and `fail_len` appear only when `parse_failed: true`.

The `fail_hash` is so we can tell whether the LLM keeps producing the same kind of bad output without storing the raw text (which would pollute the log with English).

These keys are added to the boundary-test `structuralKeys` whitelist.

## sim.log schema

**Added per-tick:** `tier_fires: { tier_0, tier_1, tier_2 }`, `parse_fails`, `cumulative_cost_usd`. Tier counters are 0 in stub mode.

## Cost meter

New module that tracks calls/input-tokens/output-tokens/cache-reads/cache-writes per model and computes USD using current pricing ($1/$5 Haiku 4.5, $3/$15 Sonnet 4.6, both Apr 2026). Cache-write 5-min at 1.25× base, cache-read at 0.1× base.

Notes on what's tracked:

- `errors`: terminal failures (both retry attempts threw) — fell back to stub
- `parse_fails`: LLM returned but response wasn't a valid action token — fell back to stub
- Transient errors (first attempt threw, retry succeeded) are NOT tracked separately. If retry-recovery patterns matter, that's a v0.3.0 logging refinement.

## LLM cognition path

**New: `llmCognize(agent, frame, client, model, costMeter)`.** Builds the opaque-frame prompt, calls the API with prompt-cached system message, parses the response strictly (trim only — no case normalization), falls back to `stubCognize` on parse failure or terminal error.

**Prompt structure** (held internally; `frameToOpaque` and `bodyToOpaque` map semantic → opaque):

- System (`~130 tokens`, cached): action vocabulary, response format, statement that channel meanings are not labeled.
- User (`~420 tokens`, per tick): current sensors as `{ch_a..ch_h}`, body state as `{i_1..i_4, facing, holding}`, last 10 frames + actions as `recent`, ending in `action:`.

Memory buffer in agent state stays at 20 frames; only the last 10 are sent to the prompt to keep input tokens down.

## Boundary test changes

**No-English test:** allowlist now `[VOCAB, SIGNALS, N, S, E, W, obj_01]`. Structural keys whitelist expanded to include `cognition_tier`, `parse_failed`, `error_kind`, `fail_hash`, `fail_len`, and the four error_kind values (`parse`, `rate_limit`, `server`, `network`).

**Cost test (wall time):** threshold relaxed from 60s to 60 minutes since smoke mode is API-bound. Stub mode still runs in < 1 second. The original "API cost = $0" assertion is dropped — cost is now reported in the diagnostic.

## Verification (locally, before sending)

- Stub mode 10 agents × 2,190 ticks, seed 42: matches v0.1.3 baseline exactly. Survival 10→10→10→10→10→3→2→1→0, cause tally `{thirst:5, hunger:5}`. Wall: 0.7s.
- Determinism check: PASS (identical logs across two runs).
- Mock-client smoke test (`test-smoke-mock.js`): all 6 dry-run tests pass — parse logic strict, no semantic leaks in prompts (system or user), boundary tests pass on smoke logs, schema correct, cost accounting consistent.

## What was NOT changed

- World physics
- Sensory interface (`sample` function and the 8-channel scalar derivation)
- Stub cognize logic
- Hunger/thirst/fatigue/injury rates and consume decrement
- Death thresholds
- World event probabilities (lightning, rain, fire ignition)

If any of these need to change, that's a separate decision and warrants a fresh build note.

## Known limitations heading into v0.3.0

- No tier escalation logic. Smoke is all-Haiku; tiered comes next.
- No Mahalanobis novelty implementation. Memory buffer holds the right window (20 frames); the trigger function is the gap.
- Sonnet 4.6 model ID is reserved (`claude-sonnet-4-6`) but no code path uses it yet.
- Transient-error retry counts not exposed in the diagnostic.
- Strict-parse rejects lowercase `rest`, `move_n`, etc. If Haiku 4.5 produces lowercase frequently, we may want to add case-insensitive matching as a v0.3.0 tweak — but only after measuring.

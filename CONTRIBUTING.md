# Contributing

The Continuum isn't open to outside contributions yet (see `GOVERNANCE.md`). This page is the design standard contributors will work to once it opens, starting with the **world phase**, before any agents exist.

The easiest way to contribute will be the contributor prompt in `docs/CONTRIBUTOR_PROMPT.md`. Hand it to your own AI assistant along with the current world state, and it will walk you through making an addition that meets this standard.

## What we're building

A world similar to Earth but not a copy of it, with mechanics solid enough that there is little to fix once agents arrive.

## The design standard

**Coherence over Earth-fidelity.** Your additions don't have to exist on Earth, but their mechanics have to hold together. A fish that flies to another pond needs a way to breathe out of water and fins or wings that can actually carry it.

**Discoverable.** Every mechanic has to be something an agent could figure out through encounter. Nothing gets explained to an agent. It has to be learnable from the world itself.

**Heritable and traceable by the agents.** If a species evolves, its traits have to be inherited and traceable. Not easy to trace, just traceable, *by the agents*, not only by researchers. Small changes should be visible over short spans, and large changes should be readable in the fossil record. Discovery is where agents meet the world's history directly.

**Wanted:** climate drift, migrations, food webs, and seasons. Anything that gives the world a past and a pattern.

## Hard boundaries

These are enforced by automated tests, and a contribution that breaks them won't be merged.

- **The world knows nothing about agents.** World code never reads or references an agent.
- **Agents only get what the sensory interface gives them.** Nothing reaches an agent except through `sample()` and `renderView()`.
- **No English reaches an agent.** Agent-facing data uses opaque tokens and handles only.
- **No coordinates reach an agent.** Agents never see their absolute position.
- **No acting on agents.** Contributions shape the world, not the agents in it.

## Tested before integration

Before submitting, run:

```bash
npm run stub          # all boundary tests must pass
npm run determinism   # the same seed must give identical logs
npm test              # mock test of the LLM path
```

Put every tunable rate in the `CALIB` block and mark rates that still need tuning with `CALIBRATION_TODO`.

The code is a single file right now. A module interface, so additions can plug in without touching the core, is planned before the project opens.

## Contributions belong to the world

By contributing, you agree your work is licensed under Apache 2.0 and becomes part of the world. It won't be removed later at your request, because agents may depend on it. Contributors are credited, and the work stays.

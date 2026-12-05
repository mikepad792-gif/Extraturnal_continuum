# Extraturnal Continuum

A multi-agent world simulation. Agents start in stone-age conditions with no language, no history, and no human intervention. The central question: does understanding emerge through encounter rather than training?

Current code: `world-scaffold.js` v0.5.2.

## Architecture

Three layers, kept strictly separate:

1. **World** (`initWorld`, `worldStep`): terrain, salt and fresh water, plants, shellfish, fire, lightning, rain, weather fronts. The world knows nothing about agents.
2. **Sensory interface** (`sample`): a pure, boundary-enforcing function from world state to what an agent can perceive.
3. **Visual synthesizer** (`renderView`, layer 2.5): renders an 11×11 cell, 176×176 px top-down PNG of the agent's surroundings. It reads only the fields `sample` reads.
4. **Agent cognition** (`cognize`): either a deterministic stub, or an LLM (Claude Haiku) that receives the image plus four unlabeled body signals and returns one action token.

All tunable rates live in the `CALIB` block, marked `CALIBRATION_TODO`.

## Key finding so far

Across six runs, agents fed opaque scalar sensor channels optimized one need (food or water) and died of the other. Replacing the scalars with a naturalistic top-down image let the model use its visual priors (green is food, blue is water). In the v0.5.1 smoke run, an agent managed both hunger and thirst and was still alive at tick 200.

## Run it

Requires Node 18 or newer.

```bash
npm install
npm run stub          # deterministic baseline, no API key, free
npm run determinism   # runs twice, confirms identical logs from the same seed
npm test              # mock-client dry run of the LLM path, no API calls
```

Smoke mode uses real API calls:

```bash
cp .env.example .env  # add your ANTHROPIC_API_KEY
npm run smoke         # 2 agents × 300 ticks on Haiku with vision
```

Each run writes logs, `summary.json`, and a paste-ready `diagnostic.txt` to `out/`.

## Boundary tests

Every run checks:

- **No-English:** agent logs contain only action tokens, signal tokens, and opaque object handles.
- **No-coordinate:** agents never see absolute position.
- **World-blindness:** the world log never references agents.
- **Wall time.**

A failing boundary test exits with code 2.

## Status

Built and run by one person so far. An open contributor model, starting with a world-building phase before any agents enter, is planned once the right conditions are in place.

- How the project is run, and the conditions that protect the world and its agents: `GOVERNANCE.md`
- The design standard for contributors: `CONTRIBUTING.md`
- A copy-paste prompt contributors can hand to their own AI assistant: `docs/CONTRIBUTOR_PROMPT.md`
- Build history: `docs/build-notes/`

## License

Apache 2.0. See `LICENSE` and `NOTICE`.

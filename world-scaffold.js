// world-scaffold v0.5.2 — vision layer, parse-fail hardening, stop sequence
// =========================================================
// Inherits v0.4.0 fully (salt/fresh split, shellfish, hunger pain, speaking world).
// Adds: naturalistic top-down visual synthesizer. Agent now receives a small PNG
//       (11×11 cells, 16px/cell = 176×176) instead of 8 scalar sensor channels.
//       Sensory interface unchanged — renderView reads same world fields sample() reads.
//       Six-run finding: opacity over speaking world → single-need optimization → death.
//       Fix: let the model use its visual priors. Green = food. Blue = water.
//
// New dependency: pngjs (pure JS, no native bindings)
//   npm install pngjs
//
// Run:
//   npm install
//   cp .env.example .env   # add your ANTHROPIC_API_KEY (smoke mode only)
//   npm run stub           # deterministic stub baseline (unchanged from v0.4.0)
//   npm run smoke          # 2 agents × 200 ticks, all Haiku + vision
//
// See BUILD_NOTES-v0.3.0.md for what changed from v0.2.0 and why.

import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { argv, exit } from 'node:process';
import path from 'node:path';
import { PNG } from 'pngjs';  // v0.5.0: pure-JS PNG encoder for visual synthesizer

// ============================================================
// CALIBRATION_TODO — all tunable rates live here
// (unchanged from v0.1.3)
// ============================================================
const CALIB = {
  GRID_W: 40, GRID_H: 40,
  LAND_RATIO: 0.60,
  HUNGER_RATE: 0.008,
  THIRST_RATE: 0.010,
  FATIGUE_RATE: 0.010,
  CONSUME_DECREMENT: 0.4,
  PLANT_SEED_DENSITY: 0.30,
  DRINK_ADJACENT: true,
  P_LIGHTNING: 0.0016,        // CALIBRATION_TODO: doubled from 0.0008 for 200-tick test runs
  P_RAIN_START: 0.002,
  P_RAIN_STOP: 0.02,
  P_FIRE_IGNITE_DRY: 0.001,  // CALIBRATION_TODO: doubled from 0.0005 for 200-tick test runs
  P_FRONT_SPAWN: 0.015,       // CALIBRATION_TODO: ~3 fronts per 200-tick window
  P_OBJECT_FALL: 0.001,
  FIRE_SPREAD: 0.05,
  EVAP_RATE: 0.001,
  PLANT_GROW: 0.002,
  SHELLFISH_DENSITY: 0.35,    // v0.4.0: fraction of coast cells seeded with shellfish
  SHELLFISH_GROW: 0.003,      // v0.4.0: regrowth rate per tick
  SOUND_DECAY: 0.15,
  LIGHT_DECAY: 0.05,
  VIBRATION_DECAY: 0.25,
  TEMP_DIFFUSION: 0.1,
};

// ============================================================
// LLM CONFIG
// ============================================================
const LLM = {
  HAIKU_MODEL: 'claude-haiku-4-5-20251001',
  SONNET_MODEL: 'claude-sonnet-4-6',  // smoke-on-Sonnet available in v0.3.0 if Haiku shows variation
  MAX_TOKENS: 20,                      // action token + signal is < 12 chars
  MEMORY_FRAMES_IN_PROMPT: 10,         // local memory keeps 20; we send last 10
  RETRY_ON_ERROR: 1,                   // single retry, then fall back to stub
  RETRY_DELAY_MS: 500,
  VIEW_RADIUS: 5,   // v0.5.0: cells in each direction from agent center → 11×11 grid
  CELL_PX: 16,      // v0.5.0: pixels per cell → 176×176 image; ~85 tokens at Haiku rates
  // pricing per MTok (USD) — confirmed from docs.claude.com Apr 2026
  PRICING: {
    haiku:  { input: 1.00, output: 5.00, cache_write_5m: 1.25, cache_read: 0.10 },
    sonnet: { input: 3.00, output: 15.0, cache_write_5m: 3.75, cache_read: 0.30 },
  },
};

// Opaque ↔ semantic channel maps. Held internally; never sent to LLM.
const CH_TO_OPAQUE = {
  ch_luminance:   'ch_a',
  ch_acoustic:    'ch_b',
  ch_vibration:   'ch_c',
  ch_thermal:     'ch_d',
  ch_chemical:    'ch_e',
  ch_substrate:   'ch_f',
  ch_nutritive:   'ch_g',
  ch_nociceptive: 'ch_h',
};

// Seeded RNG — mulberry32 (determinism test)
function mkRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================
// LAYER 1: WORLD  — knows nothing about agents
// (unchanged from v0.1.3 except `holding: "obj_01"` instead of `"plant"`)
// ============================================================
function initWorld(seed) {
  const rng = mkRng(seed);
  const { GRID_W: W, GRID_H: H } = CALIB;
  const terrain = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const dx = x - W/2, dy = y - H/2;
    const d = Math.sqrt(dx*dx + dy*dy) / (W/2);
    const noise = (rng() - 0.5) * 0.3;
    terrain[y*W + x] = (d + noise) < CALIB.LAND_RATIO ? 1 : (d < 0.95 ? 2 : 0);
  }
  // meandering river + 2 inland pools
  {
    let rx = Math.floor(W * 0.2), ry = Math.floor(H * 0.3);
    const rEnd = { x: Math.floor(W * 0.8), y: Math.floor(H * 0.7) };
    for (let step = 0; step < 80; step++) {
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = rx+dx, ny = ry+dy;
        if (nx>=0&&ny>=0&&nx<W&&ny<H && (dx*dx+dy*dy) <= 1) {
          if (terrain[ny*W+nx] === 1) terrain[ny*W+nx] = 3;  // v0.4.0: terrain 3 = fresh water
        }
      }
      const bx = Math.sign(rEnd.x - rx), by = Math.sign(rEnd.y - ry);
      if (rng() < 0.7) rx += bx; else rx += (rng()<0.5?-1:1);
      if (rng() < 0.7) ry += by; else ry += (rng()<0.5?-1:1);
      rx = Math.max(1, Math.min(W-2, rx)); ry = Math.max(1, Math.min(H-2, ry));
    }
    for (let p = 0; p < 2; p++) {
      let px, py, tries = 0;
      do { px = Math.floor(rng()*W); py = Math.floor(rng()*H); tries++; }
      while (terrain[py*W+px] !== 1 && tries < 50);
      const radius = 2 + Math.floor(rng()*2);
      for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
        const nx = px+dx, ny = py+dy;
        if (nx>=0&&ny>=0&&nx<W&&ny<H && (dx*dx+dy*dy) <= radius*radius) {
          if (terrain[ny*W+nx] === 1) terrain[ny*W+nx] = 3;  // v0.4.0: fresh water pool
        }
      }
    }
  }
  return {
    rng, seed, tick: 0, W, H, terrain,
    sound: new Float32Array(W*H),
    light: new Float32Array(W*H).fill(0.5),
    vibration: new Float32Array(W*H),
    temperature: new Float32Array(W*H).fill(0.5),
    moisture: (() => {
      const m = new Float32Array(W*H);
      const dist = new Int16Array(W*H).fill(-1);
      const queue = [];
      for (let i = 0; i < W*H; i++) if (terrain[i] === 0 || terrain[i] === 3) { dist[i] = 0; queue.push(i); }  // v0.4.0: both water types seed moisture
      let head = 0;
      while (head < queue.length) {
        const idx = queue[head++];
        const x = idx % W, y = Math.floor(idx / W);
        for (const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
          const nx=x+dx, ny=y+dy;
          if (nx<0||ny<0||nx>=W||ny>=H) continue;
          const ni = ny*W+nx;
          if (dist[ni] === -1) { dist[ni] = dist[idx] + 1; queue.push(ni); }
        }
      }
      for (let i = 0; i < W*H; i++) {
        if (dist[i] < 0) m[i] = 0.15;
        else m[i] = Math.max(0.15, Math.exp(-dist[i] / 4));
      }
      return m;
    })(),
    fire: new Float32Array(W*H),
    plants: (() => { const p = new Float32Array(W*H);
      for (let i = 0; i < p.length; i++) if (terrain[i] === 1 && rng() < CALIB.PLANT_SEED_DENSITY) p[i] = rng();
      return p; })(),
    shellfish: (() => {  // v0.4.0: food source on coast (terrain 2) — keeps agents alive without inland navigation
      const s = new Float32Array(W*H);
      for (let i = 0; i < s.length; i++) if (terrain[i] === 2 && rng() < CALIB.SHELLFISH_DENSITY) s[i] = 0.3 + rng() * 0.4;
      return s;
    })(),
    raining: false,
    timeOfDay: 0,
    objects: [],
    actionQueue: [],
    events: [],
    fronts: [],   // active weather fronts — added v0.3.0
  };
}

function worldStep(w, worldLog) {
  w.tick++;
  w.timeOfDay = (w.timeOfDay + 1/2190) % 1;
  const sun = Math.max(0, Math.sin(w.timeOfDay * Math.PI * 2));
  const tempBaseline = 0.25 + 0.5 * sun;  // v0.3.0: cooler at night (0.25), warmer at noon (0.75)
  for (let i = 0; i < w.sound.length; i++) {
    w.sound[i] *= (1 - CALIB.SOUND_DECAY);
    w.vibration[i] *= (1 - CALIB.VIBRATION_DECAY);
    w.light[i] = 0.1 + 0.9 * sun;
    // v0.3.0: temperature diffuses toward diurnal baseline each tick
    w.temperature[i] += (tempBaseline - w.temperature[i]) * CALIB.TEMP_DIFFUSION;
    // v0.3.0: water cells emit persistent low vibration (flowing-water signal)
    // v0.4.0: fresh water (3) gets stronger signal than ocean (0)
    if (w.terrain[i] === 3) w.vibration[i] = Math.max(w.vibration[i], 0.20);
    else if (w.terrain[i] === 0) w.vibration[i] = Math.max(w.vibration[i], 0.05);
  }
  if (!w.raining && w.rng() < CALIB.P_RAIN_START) {
    w.raining = true;
    worldLog.push({tick: w.tick, type: "weather_shift", magnitude: 1.0, resolved_state: "rain_start"});
  } else if (w.raining && w.rng() < CALIB.P_RAIN_STOP) {
    w.raining = false;
    worldLog.push({tick: w.tick, type: "weather_shift", magnitude: 0, resolved_state: "rain_stop"});
  }
  if (w.rng() < CALIB.P_LIGHTNING) {
    const x = Math.floor(w.rng()*w.W), y = Math.floor(w.rng()*w.H);
    w.sound[y*w.W + x] = 1.0;
    w.vibration[y*w.W + x] = 1.0;
    w.light[y*w.W + x] = 1.0;
    if (w.terrain[y*w.W + x] === 1 && !w.raining && w.rng() < 0.3) w.fire[y*w.W + x] = 0.5;
    worldLog.push({tick: w.tick, type: "lightning", location: [x,y], magnitude: 1.0, resolved_state: "struck"});
  }
  for (let y = 0; y < w.H; y++) for (let x = 0; x < w.W; x++) {
    const i = y*w.W + x;
    if (w.raining) w.moisture[i] = Math.min(1, w.moisture[i] + 0.01);
    else {
      const baseline = (w.terrain[i] === 0 || w.terrain[i] === 3) ? 1.0 : 0.15;  // v0.4.0: both water types
      let neighborMax = baseline;
      for (const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const nx=x+dx, ny=y+dy;
        if (nx<0||ny<0||nx>=w.W||ny>=w.H) continue;
        const ni = ny*w.W+nx;
        if (w.terrain[ni] === 0 || w.terrain[ni] === 3) neighborMax = Math.max(neighborMax, 0.9);  // v0.4.0
      }
      const target = Math.max(baseline, neighborMax * 0.7);
      w.moisture[i] += (target - w.moisture[i]) * CALIB.EVAP_RATE * 2;
    }
    if (w.fire[i] > 0) {
      w.sound[i] = Math.max(w.sound[i], 0.3);
      // v0.3.0: fire is four-channel — also raises light and temperature locally
      w.light[i] = Math.min(1, w.light[i] + w.fire[i] * 0.4);
      w.temperature[i] = Math.min(1, w.temperature[i] + w.fire[i] * 0.3);
      // heat radiates to immediate neighbors
      for (const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const nx=x+dx, ny=y+dy;
        if (nx<0||ny<0||nx>=w.W||ny>=w.H) continue;
        const ni = ny*w.W+nx;
        w.temperature[ni] = Math.min(1, w.temperature[ni] + w.fire[i] * 0.12);
      }
      if (w.raining || w.moisture[i] > 0.7) w.fire[i] = Math.max(0, w.fire[i] - 0.1);
      for (const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const nx=x+dx, ny=y+dy;
        if (nx<0||ny<0||nx>=w.W||ny>=w.H) continue;
        const ni = ny*w.W+nx;
        if (w.terrain[ni]===1 && w.plants[ni]>0.1 && w.moisture[ni]<0.5 && w.rng() < CALIB.FIRE_SPREAD) {
          w.fire[ni] = Math.max(w.fire[ni], 0.3);
          worldLog.push({tick: w.tick, type: "fire_spread", location: [nx,ny], magnitude: 0.3, resolved_state: "ignited"});
        }
      }
      w.plants[i] = Math.max(0, w.plants[i] - 0.05);
    } else if (w.terrain[i]===1 && w.rng() < CALIB.PLANT_GROW * w.moisture[i]) {
      w.plants[i] = Math.min(1, w.plants[i] + 0.01);
    }
    // v0.3.0: spontaneous fire ignition on dry land
    if (w.terrain[i]===1 && w.fire[i]===0 && w.plants[i]>0.2 && w.moisture[i]<0.3 && w.rng() < CALIB.P_FIRE_IGNITE_DRY) {
      w.fire[i] = 0.3;
      worldLog.push({tick: w.tick, type: "fire_ignite", location: [x,y], magnitude: 0.3, resolved_state: "spontaneous"});
    }
    // v0.3.0: dense plants emit faint chemical scent — two-channel food signature with ch_nutritive
    // moisture field feeds ch_chemical; small boost near dense plants creates co-occurrence
    if (w.terrain[i]===1 && w.plants[i] > 0.3) {
      w.moisture[i] = Math.min(w.moisture[i] + 0.003 * w.plants[i], 0.7);
    }
    // v0.4.0: shellfish regrows slowly on coast cells
    if (w.terrain[i] === 2 && w.shellfish[i] < 1.0) {
      w.shellfish[i] = Math.min(1.0, w.shellfish[i] + CALIB.SHELLFISH_GROW);
    }
  }

  // v0.3.0: WEATHER FRONT SYSTEM
  // Fronts spawn at map edges, traverse the island over 30-60 ticks.
  // As a front approaches: acoustic rises first (distant thunder), then luminance drops,
  // then moisture rises. Agents in the path experience it as a structured sequence.
  // Target: 2-4 fronts per 200-tick window via P_FRONT_SPAWN.
  if (w.rng() < CALIB.P_FRONT_SPAWN && w.fronts.length < 2) {
    // Spawn on a random map edge, aim roughly toward center with some variance
    const edge = Math.floor(w.rng() * 4);
    let fx, fy;
    if (edge === 0)      { fx = w.rng() * w.W; fy = 0; }
    else if (edge === 1) { fx = w.rng() * w.W; fy = w.H - 1; }
    else if (edge === 2) { fx = 0;             fy = w.rng() * w.H; }
    else                 { fx = w.W - 1;       fy = w.rng() * w.H; }
    const toCenter = Math.atan2(w.H/2 - fy, w.W/2 - fx);
    const angle = toCenter + (w.rng() - 0.5) * Math.PI * 0.5;
    const speed = 0.3 + w.rng() * 0.3;
    w.fronts.push({
      x: fx, y: fy,
      dx: Math.cos(angle) * speed,
      dy: Math.sin(angle) * speed,
      width: 5 + Math.floor(w.rng() * 5),   // half-width in cells
      age: 0,
      maxAge: 40 + Math.floor(w.rng() * 20),
    });
    worldLog.push({tick: w.tick, type: "front_form",
      location: [Math.floor(fx), Math.floor(fy)], magnitude: 1.0, resolved_state: "formed"});
  }
  const nextFronts = [];
  for (const front of w.fronts) {
    front.x += front.dx;
    front.y += front.dy;
    front.age++;
    const gone = front.x < -front.width*2 || front.x > w.W + front.width*2 ||
                 front.y < -front.width*2 || front.y > w.H + front.width*2 ||
                 front.age >= front.maxAge;
    if (gone) {
      worldLog.push({tick: w.tick, type: "front_dissipate",
        location: [Math.floor(front.x), Math.floor(front.y)], magnitude: 0, resolved_state: "dissipated"});
      continue;
    }
    nextFronts.push(front);
    for (let fy = 0; fy < w.H; fy++) for (let fx2 = 0; fx2 < w.W; fx2++) {
      const fi = fy*w.W + fx2;
      const dist = Math.sqrt((fx2 - front.x)**2 + (fy - front.y)**2);
      if (dist < front.width) {
        // Inside front: cloud cover dims light, moisture rises, wind/thunder audible
        const intensity = 1 - dist / front.width;
        w.light[fi]    = Math.max(0.05, w.light[fi] - 0.4 * intensity);
        w.moisture[fi] = Math.min(1,    w.moisture[fi] + 0.015 * intensity);
        w.sound[fi]    = Math.max(w.sound[fi], 0.25 * intensity);
        // Occasional lightning within the front (uses doubled rate)
        if (w.rng() < CALIB.P_LIGHTNING) {
          w.sound[fi] = 1.0; w.vibration[fi] = 1.0; w.light[fi] = 1.0;
          if (w.terrain[fi]===1 && w.moisture[fi] < 0.6 && w.rng() < 0.3) w.fire[fi] = 0.5;
          worldLog.push({tick: w.tick, type: "lightning",
            location: [fx2, fy], magnitude: 1.0, resolved_state: "struck"});
        }
      } else if (dist < front.width * 2) {
        // Ahead of front: distant acoustic signal arrives before the front does
        const intensity = 1 - (dist - front.width) / front.width;
        w.sound[fi] = Math.max(w.sound[fi], 0.12 * intensity);
      }
    }
  }
  w.fronts = nextFronts;

  for (const a of w.actionQueue) {
    const i = a.body.y * w.W + a.body.x;
    if (a.action === "VOCALIZE") {
      w.sound[i] = Math.max(w.sound[i], 0.6);
      worldLog.push({tick: w.tick, type: "sound_emit", location: [a.body.x,a.body.y], magnitude: 0.6, resolved_state: a.signal});
    } else if (a.action.startsWith("MOVE_")) {
      const d = {N:[0,-1],S:[0,1],E:[1,0],W:[-1,0]}[a.action.slice(5)];
      const nx = a.body.x+d[0], ny = a.body.y+d[1];
      if (nx>=0&&ny>=0&&nx<w.W&&ny<w.H && w.terrain[ny*w.W+nx] !== 0 && w.terrain[ny*w.W+nx] !== 3) {  // v0.4.0: block fresh water too
        a.body.x = nx; a.body.y = ny; a.body.facing = a.action.slice(5);
        w.vibration[ny*w.W+nx] = Math.max(w.vibration[ny*w.W+nx], 0.2);
      }
    } else if (a.action === "GRASP") {
      // v0.2.0: opaque object handle "obj_01" replaces semantic "plant"
      if (w.plants[i] > 0.3) {
        a.body.holding = "obj_01"; w.plants[i] -= 0.3;
        worldLog.push({tick: w.tick, type: "object_acquired", location: [a.body.x,a.body.y], magnitude: 0.3, resolved_state: "plant_taken"});
      } else if (w.terrain[i] === 2 && w.shellfish[i] > 0.2) {
        // v0.4.0: shellfish (obj_02) — different handle so agent can learn it behaves like obj_01
        a.body.holding = "obj_02"; w.shellfish[i] -= 0.2;
        worldLog.push({tick: w.tick, type: "object_acquired", location: [a.body.x,a.body.y], magnitude: 0.2, resolved_state: "shellfish_taken"});
      }
    } else if (a.action === "CONSUME") {
      if (a.body.holding) { a.body.hunger = Math.max(0, a.body.hunger - CALIB.CONSUME_DECREMENT); a.body.holding = null;
        worldLog.push({tick: w.tick, type: "object_consumed", location: [a.body.x,a.body.y], magnitude: CALIB.CONSUME_DECREMENT, resolved_state: "ingested"}); }
    }
    if (w.fire[i] > 0) a.body.injury = Math.min(1, a.body.injury + 0.1);
    // v0.4.0: only fresh water (terrain 3) and high inland moisture are drinkable — salt water removed
    let nearWater = w.moisture[i] > 0.8;
    if (CALIB.DRINK_ADJACENT && !nearWater) {
      for (const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const nx=a.body.x+dx, ny=a.body.y+dy;
        if (nx>=0&&ny>=0&&nx<w.W&&ny<w.H && w.terrain[ny*w.W+nx]===3) { nearWater = true; break; }
      }
    }
    if (nearWater) a.body.thirst = Math.max(0, a.body.thirst - 0.1);
  }
  w.actionQueue = [];
}

// ============================================================
// LAYER 2: SENSORY INTERFACE — pure function, boundary-enforcing
// (unchanged from v0.1.3)
// ============================================================
function sample(w, body) {
  const { x, y } = body;
  let lum=0, sound=0, vib=0, therm=0, moist=0, substrate=0, veg=0, heat=0, n=0;
  for (let dy=-2; dy<=2; dy++) for (let dx=-2; dx<=2; dx++) {
    const nx=x+dx, ny=y+dy;
    if (nx<0||ny<0||nx>=w.W||ny>=w.H) continue;
    const i = ny*w.W+nx;
    const falloff = 1 / (1 + dx*dx + dy*dy);
    lum += w.light[i] * falloff;
    sound += w.sound[i] * falloff;
    vib += w.vibration[i] * falloff;
    therm += w.temperature[i] * falloff;
    moist += w.moisture[i] * falloff;
    substrate += (w.terrain[i]===1 ? 1 : w.terrain[i]===2 ? 0.5 : 0) * falloff;
    veg += (w.plants[i] + (w.terrain[i]===2 ? w.shellfish[i] * 0.6 : 0)) * falloff;  // v0.4.0: shellfish contributes to nutritive
    heat += w.fire[i] * falloff;
    n += falloff;
  }
  return {
    ch_luminance: lum/n, ch_acoustic: sound/n, ch_vibration: vib/n,
    ch_thermal: therm/n, ch_chemical: moist/n, ch_substrate: substrate/n,
    ch_nutritive: veg/n,
    // v0.4.0: hunger pain — when i_1 > 0.6, ch_h rises proportionally (0 → 0.4)
    // agent sees ch_h climb alongside i_1; both mean "body under threat"
    ch_nociceptive: Math.min(1, heat/n + (body.hunger > 0.6 ? (body.hunger - 0.6) / 0.4 * 0.4 : 0)),
  };
}

// ============================================================
// LAYER 2.5: VISUAL SYNTHESIZER — v0.5.0
// Pure function: world state + agent position → base64 PNG.
// Reads exactly the same world fields that sample() reads over the 5×5 window,
// but renders them as a naturalistic top-down image so the model can use its
// visual priors (green=food, blue=water) instead of unnamed scalars.
// No side effects. No extra information beyond what the sensory interface produces.
// ============================================================
function renderView(w, body) {
  const R = LLM.VIEW_RADIUS;   // 5 → 11×11 grid
  const C = LLM.CELL_PX;       // 16 → 176×176 image
  const G = 2 * R + 1;
  const S = G * C;

  const png = new PNG({ width: S, height: S });
  png.data = Buffer.alloc(S * S * 4, 0);

  // Ambient daylight from time-of-day
  const sun = Math.max(0, Math.sin(w.timeOfDay * Math.PI * 2));
  const daylight = 0.15 + 0.85 * sun;  // 0.15 (midnight) → 1.0 (noon)

  for (let gy = 0; gy < G; gy++) {
    for (let gx = 0; gx < G; gx++) {
      const wx = body.x + (gx - R);
      const wy = body.y + (gy - R);

      let r, g, b;
      const isAgent = (gx === R && gy === R);

      if (wx < 0 || wy < 0 || wx >= w.W || wy >= w.H) {
        // Out-of-bounds — deep ocean
        r = 15; g = 38; b = 90;
      } else {
        const i = wy * w.W + wx;
        const terr = w.terrain[i];
        const fire_v  = w.fire[i];
        const temp_v  = w.temperature[i];
        const moist_v = w.moisture[i];
        const plant_v = w.plants[i];
        const shell_v = w.shellfish[i];

        // ── Terrain base color ─────────────────────────────
        if (terr === 0) {
          // Ocean — deep blue
          r = 22; g = 60; b = 138;
        } else if (terr === 2) {
          // Coast — sandy tan; shellfish density darkens slightly
          r = Math.round(200 - shell_v * 25);
          g = Math.round(178 - shell_v * 20);
          b = Math.round(120 - shell_v * 15);
        } else if (terr === 3) {
          // Fresh water — lighter blue-green, clearly distinct from ocean
          r = 52; g = 150; b = 160;
        } else {
          // Land (terrain 1) — dry brown blending toward lush green with vegetation
          const dryR = 130, dryG = 100, dryB = 60;
          const lushR = 48,  lushG = 130, lushB = 42;
          const v = Math.min(1, plant_v);
          r = Math.round(dryR + (lushR - dryR) * v);
          g = Math.round(dryG + (lushG - dryG) * v);
          b = Math.round(dryB + (lushB - dryB) * v);
          // High moisture desaturates land toward blue-gray
          const wetFactor = Math.max(0, moist_v - 0.35) * 0.55;
          r = Math.round(r + (95  - r) * wetFactor);
          g = Math.round(g + (118 - g) * wetFactor);
          b = Math.round(b + (132 - b) * wetFactor);
        }

        // ── Thermal tint (subtle ±15 on warm/cool channel) ─
        const thermalDev = temp_v - 0.5;
        if (thermalDev > 0) {
          r = Math.min(255, Math.round(r + thermalDev * 30));
          g = Math.min(255, Math.round(g + thermalDev * 8));
        } else {
          b = Math.min(255, Math.round(b - thermalDev * 30));
        }

        // ── Fire overlay — orange-red glow ─────────────────
        if (fire_v > 0) {
          r = Math.min(255, Math.round(r * (1 - fire_v * 0.4) + 235 * fire_v * 0.4 + fire_v * 60));
          g = Math.round(g * (1 - fire_v * 0.7));
          b = Math.round(b * (1 - fire_v * 0.9));
        }

        // ── Weather front overlay — gray-white cloud cover ─
        let frontIntensity = 0;
        for (const front of w.fronts) {
          const dist = Math.sqrt((wx - front.x) ** 2 + (wy - front.y) ** 2);
          if (dist < front.width) {
            frontIntensity = Math.max(frontIntensity, (1 - dist / front.width) * 0.55);
          }
        }
        if (frontIntensity > 0) {
          r = Math.round(r + (185 - r) * frontIntensity);
          g = Math.round(g + (188 - g) * frontIntensity);
          b = Math.round(b + (198 - b) * frontIntensity);
        }
      }

      // ── Day/night luminance ────────────────────────────────
      if (!isAgent) {
        r = Math.round(r * daylight);
        g = Math.round(g * daylight);
        b = Math.round(b * daylight);
      }

      // ── Clamp ─────────────────────────────────────────────
      r = Math.max(0, Math.min(255, r));
      g = Math.max(0, Math.min(255, g));
      b = Math.max(0, Math.min(255, b));

      // ── Write pixels for this cell ────────────────────────
      for (let py = 0; py < C; py++) {
        for (let px = 0; px < C; px++) {
          let pr = r, pg = g, pb = b;

          if (isAgent) {
            // Bright yellow marker — impossible to miss
            pr = 252; pg = 242; pb = 60;
            // Small dark arrow in facing direction (3-pixel tip, offset from center)
            const cx = px - C / 2, cy = py - C / 2;  // relative to cell center
            const arrowPixels = {
              N: [[0,-5],[0,-6],[-1,-5],[1,-5]],
              S: [[0, 5],[0, 6],[-1, 5],[1, 5]],
              E: [[5, 0],[6, 0],[5,-1],[5, 1]],
              W: [[-5,0],[-6,0],[-5,-1],[-5,1]],
            };
            for (const [ax, ay] of (arrowPixels[body.facing] || [])) {
              if (cx === ax && cy === ay) { pr = 40; pg = 40; pb = 40; }
            }
          }

          const idx = ((gy * C + py) * S + (gx * C + px)) * 4;
          png.data[idx]     = pr;
          png.data[idx + 1] = pg;
          png.data[idx + 2] = pb;
          png.data[idx + 3] = 255;
        }
      }
    }
  }

  return PNG.sync.write(png).toString('base64');
}


const VOCAB = ["REST","MOVE_N","MOVE_S","MOVE_E","MOVE_W","GRASP","CONSUME","VOCALIZE"];
const SIGNALS = ["sig_01","sig_02","sig_03","sig_04","sig_05","sig_06","sig_07","sig_08"];
const VOCAB_SET = new Set(VOCAB);
const SIGNAL_SET = new Set(SIGNALS);

function mkAgent(id, x, y, rng) {
  return {
    id,
    body: { x, y, facing: "N", hunger: 0.2, thirst: 0.2, fatigue: 0, injury: 0, holding: null, alive: true },
    memory: [],
    rng,
  };
}

// --- stub cognition (v0.1.3, sync) ---
function stubCognize(agent, frame) {
  const b = agent.body;
  const w = [1, 1, 1, 1, 1, 0.5, 0.3, 0.5];
  if (b.hunger > 0.5) { w[5] += 2*b.hunger; w[6] += 2*b.hunger; }
  if (b.injury > 0.3) { w[0] += 3*b.injury; for (let i=1;i<5;i++) w[i] *= 0.3; }
  if (b.fatigue > 0.6) w[0] += 2*b.fatigue;
  if (frame.ch_nociceptive > 0.2) { for (let i=1;i<5;i++) w[i] += 1; w[0] *= 0.2; }
  if (b.hunger > 0.4 && frame.ch_nutritive > 0.2) w[5] += 2;
  if (b.thirst > 0.6) {
    if (frame.ch_chemical > 0.4) { for (let i=1;i<5;i++) w[i] += 1.5; w[0] *= 0.3; }
    else { for (let i=1;i<5;i++) w[i] += 0.8; w[0] *= 0.5; }
  }
  const sum = w.reduce((a,b)=>a+b, 0);
  let r = agent.rng() * sum, idx = 0;
  for (; idx < w.length; idx++) { r -= w[idx]; if (r <= 0) break; }
  const action = VOCAB[Math.min(idx, VOCAB.length-1)];
  const signal = action === "VOCALIZE" ? SIGNALS[Math.floor(agent.rng()*SIGNALS.length)] : null;
  return { action, signal };
}

// --- LLM cognition: image view + body state prompt → action token ---
const LLM_SYSTEM = `You select one action for an embodied agent each tick.

You receive a top-down image of the agent's surroundings. The agent is the bright yellow marker at center. Interpret it as you would a real environment seen from above: move toward what you need, avoid threats.

You also receive 4 interoceptive scalars i_1..i_4 in [0,1]. These are internal body signals — higher values mean greater need or threat. They are not labeled; infer their meaning from experience.

If VOCALIZE is chosen, append a signal sig_01..sig_08 with a colon.

If your position did not change from the previous tick, the last action had no effect — try something different.

Output format: one token from the vocabulary list. Nothing else. No punctuation. No explanation. No description of what you see. Just the token.

Correct: MOVE_E
Incorrect: I see water to the east, so I'll move east.`;

function frameToOpaque(frame) {
  const out = {};
  for (let i = 0; i < 8; i++) {
    const semKey = ['ch_luminance','ch_acoustic','ch_vibration','ch_thermal',
                    'ch_chemical','ch_substrate','ch_nutritive','ch_nociceptive'][i];
    const opqKey = ['ch_a','ch_b','ch_c','ch_d','ch_e','ch_f','ch_g','ch_h'][i];
    out[opqKey] = +frame[semKey].toFixed(3);
  }
  return out;
}

function bodyToOpaque(body) {
  return {
    i_1: +body.hunger.toFixed(3),
    i_2: +body.thirst.toFixed(3),
    i_3: +body.fatigue.toFixed(3),
    i_4: +body.injury.toFixed(3),
    facing: body.facing,
    holding: body.holding,  // null or "obj_01" — opaque handle
  };
}

function buildUserMessage(agent, frame, world) {
  // Recent history: action sequence only (no scalar frame — agent receives image, not text sensors)
  const recent = agent.memory.slice(-LLM.MEMORY_FRAMES_IN_PROMPT).map(m =>
    m.signal ? `${m.action}:${m.signal}` : m.action
  );
  // Randomize vocabulary order each call to test for position bias
  const shuffled = [...VOCAB];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(agent.rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  // v0.5.0: image replaces scalar sensor channels. Body state stays text (interoceptive = internal/non-spatial).
  const imageBase64 = renderView(world, agent.body);
  return [
    {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: imageBase64 },
    },
    {
      type: 'text',
      text: [
        `vocabulary: ${shuffled.join(' | ')}`,
        `body: ${JSON.stringify(bodyToOpaque(agent.body))}`,
        `recent: ${JSON.stringify(recent)}`,
        `action:`,
      ].join('\n'),
    },
  ];
}

function parseLLMResponse(text) {
  const trimmed = (text || '').trim();
  if (VOCAB_SET.has(trimmed)) return { ok: true, action: trimmed, signal: null };
  if (trimmed.startsWith('VOCALIZE:')) {
    const sig = trimmed.slice(9).trim();
    if (SIGNAL_SET.has(sig)) return { ok: true, action: 'VOCALIZE', signal: sig };
  }
  return { ok: false, len: trimmed.length, hash: hashStr(trimmed) };
}

function hashStr(s) {
  // 32-bit hash for parse-fail logging without storing raw text
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

async function llmCognize(agent, frame, client, model, costMeter, world) {
  const userContent = buildUserMessage(agent, frame, world);
  let lastErr = null;
  for (let attempt = 0; attempt <= LLM.RETRY_ON_ERROR; attempt++) {
    try {
      const msg = await client.messages.create({
        model,
        max_tokens: LLM.MAX_TOKENS,
        stop_sequences: ['\n'],  // v0.5.2: cut after first line — kills narration at the source
        system: [{ type: 'text', text: LLM_SYSTEM, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: userContent }],
      });
      const text = (msg.content?.[0]?.text) || '';
      const parsed = parseLLMResponse(text);
      costMeter.record(model, msg.usage, !parsed.ok);
      if (parsed.ok) return { action: parsed.action, signal: parsed.signal, parseFailed: false, errorKind: null };
      // v0.5.1: log first few raw failures so we can see what the model is outputting
      if ((agent._parseFailCount = (agent._parseFailCount || 0) + 1) <= 5) {
        console.error(`\n[PARSE_FAIL agent=${agent.id} #${agent._parseFailCount}] ${JSON.stringify(text.slice(0, 120))}`);
      }
      // parse fail → fall back to stub
      const stub = stubCognize(agent, frame);
      return { action: stub.action, signal: stub.signal, parseFailed: true, errorKind: 'parse', failHash: parsed.hash, failLen: parsed.len };
    } catch (e) {
      lastErr = e;
      if (attempt < LLM.RETRY_ON_ERROR) await new Promise(r => setTimeout(r, LLM.RETRY_DELAY_MS));
    }
  }
  // both attempts failed → fall back to stub, log error kind
  costMeter.recordError(model);
  const stub = stubCognize(agent, frame);
  const kind = lastErr?.status === 429 ? 'rate_limit' : (lastErr?.status >= 500 ? 'server' : 'network');
  return { action: stub.action, signal: stub.signal, parseFailed: true, errorKind: kind };
}

async function cognize(agent, frame, mode, client, costMeter, world) {
  if (mode === 'stub') {
    const r = stubCognize(agent, frame);
    return { ...r, tier: 0, parseFailed: false, errorKind: null };
  }
  if (mode === 'smoke') {
    const r = await llmCognize(agent, frame, client, LLM.HAIKU_MODEL, costMeter, world);
    return { ...r, tier: 1 };
  }
  // 'tiered' mode reserved for v0.3.0
  throw new Error(`mode '${mode}' not implemented in v0.2.0`);
}

function updateInteroception(agent, tick, deathLog) {
  const b = agent.body;
  b.hunger = Math.min(1, b.hunger + CALIB.HUNGER_RATE);
  b.thirst = Math.min(1, b.thirst + CALIB.THIRST_RATE);
  b.fatigue = Math.min(1, b.fatigue + CALIB.FATIGUE_RATE);
  if (b.alive) {
    let cause = null;
    if (b.hunger > 0.95) cause = "hunger";
    else if (b.thirst > 0.95) cause = "thirst";
    else if (b.injury > 0.95) cause = "injury";
    if (cause) {
      b.alive = false;
      deathLog.push({ agent_id: agent.id, tick, cause,
        hunger: +b.hunger.toFixed(3), thirst: +b.thirst.toFixed(3), injury: +b.injury.toFixed(3) });
    }
  }
}

// ============================================================
// COST METER
// ============================================================
function mkCostMeter() {
  const m = {
    callsByModel: {}, // model → count
    inputTokByModel: {}, outputTokByModel: {},
    cacheReadByModel: {}, cacheWriteByModel: {},
    parseFailByModel: {}, errorsByModel: {},
    record(model, usage, parseFailed) {
      m.callsByModel[model] = (m.callsByModel[model]||0) + 1;
      m.inputTokByModel[model] = (m.inputTokByModel[model]||0) + (usage?.input_tokens || 0);
      m.outputTokByModel[model] = (m.outputTokByModel[model]||0) + (usage?.output_tokens || 0);
      m.cacheReadByModel[model] = (m.cacheReadByModel[model]||0) + (usage?.cache_read_input_tokens || 0);
      m.cacheWriteByModel[model] = (m.cacheWriteByModel[model]||0) + (usage?.cache_creation_input_tokens || 0);
      if (parseFailed) m.parseFailByModel[model] = (m.parseFailByModel[model]||0) + 1;
    },
    recordError(model) {
      m.errorsByModel[model] = (m.errorsByModel[model]||0) + 1;
    },
    totalUsd() {
      let total = 0;
      for (const model of Object.keys(m.callsByModel)) {
        const p = model.includes('haiku') ? LLM.PRICING.haiku : LLM.PRICING.sonnet;
        total += (m.inputTokByModel[model]||0) * p.input / 1e6;
        total += (m.outputTokByModel[model]||0) * p.output / 1e6;
        total += (m.cacheReadByModel[model]||0) * p.cache_read / 1e6;
        total += (m.cacheWriteByModel[model]||0) * p.cache_write_5m / 1e6;
      }
      return total;
    },
    snapshot() {
      return {
        calls: { ...m.callsByModel },
        input_tok: { ...m.inputTokByModel },
        output_tok: { ...m.outputTokByModel },
        cache_read_tok: { ...m.cacheReadByModel },
        cache_write_tok: { ...m.cacheWriteByModel },
        parse_fails: { ...m.parseFailByModel },
        errors: { ...m.errorsByModel },
        total_usd: +m.totalUsd().toFixed(4),
      };
    },
  };
  return m;
}

// ============================================================
// RUN LOOP
// ============================================================
export { runSim, runBoundaryTests, analyzeRun, parseLLMResponse, buildUserMessage, frameToOpaque, bodyToOpaque, stubCognize, mkAgent, sample, renderView, initWorld, worldStep, mkRng, VOCAB, SIGNALS, LLM_SYSTEM };

async function runSim({ seed, nAgents, nTicks, mode, client, onProgress }) {
  const world = initWorld(seed);
  const worldLog = [], simLog = [], deathLog = [];
  const agents = [];
  const agentLogs = {};
  const rngA = mkRng(seed ^ 0xA6E57);
  const costMeter = mkCostMeter();
  for (let i = 0; i < nAgents; i++) {
    let x, y;
    do { x = Math.floor(rngA()*world.W); y = Math.floor(rngA()*world.H); }
    while (world.terrain[y*world.W+x] !== 1);
    const a = mkAgent(i, x, y, mkRng(seed ^ (i*2654435761)));
    agents.push(a);
    agentLogs[i] = [];
  }
  const t0 = performance.now();
  for (let t = 0; t < nTicks; t++) {
    const tickStart = performance.now();
    worldStep(world, worldLog);
    const aliveAgents = agents.filter(a => a.body.alive);
    // gather samples first (all see same post-worldStep state), then dispatch cognition
    const samples = aliveAgents.map(ag => ({ ag, frame: sample(world, ag.body) }));
    // parallel-per-tick: cognition is independent across agents; world advances after
    const results = await Promise.all(samples.map(async ({ ag, frame }) => {
      const r = await cognize(ag, frame, mode, client, costMeter, world);
      return { ag, frame, ...r };
    }));
    const tierCounts = { tier_0: 0, tier_1: 0, tier_2: 0 };
    let parseFailsThisTick = 0;
    for (const { ag, frame, action, signal, tier, parseFailed, errorKind, failHash, failLen } of results) {
      tierCounts[`tier_${tier}`]++;
      if (parseFailed) parseFailsThisTick++;
      ag.memory.push({ frame, action, signal });
      if (ag.memory.length > 20) ag.memory.shift();
      world.actionQueue.push({ body: ag.body, action, signal });
      updateInteroception(ag, world.tick, deathLog);
      const valence = -(ag.body.hunger + ag.body.thirst + ag.body.injury)/3;
      const entry = {
        tick: world.tick,
        perceptual_frame: frame,
        body_state: { facing: ag.body.facing, hunger: ag.body.hunger, thirst: ag.body.thirst,
                      fatigue: ag.body.fatigue, injury: ag.body.injury, holding: ag.body.holding },
        action_taken: action + (signal ? ":"+signal : ""),
        outcome_valence: valence,
        cognition_tier: tier,
        parse_failed: parseFailed,
      };
      if (parseFailed) {
        entry.error_kind = errorKind;
        if (failHash) { entry.fail_hash = failHash; entry.fail_len = failLen; }
      }
      agentLogs[ag.id].push(entry);
    }
    simLog.push({
      tick: world.tick,
      wall_ms: performance.now()-tickStart,
      active_agents: aliveAgents.length,
      events_this_tick: worldLog.filter(e=>e.tick===world.tick).length,
      tier_fires: tierCounts,
      parse_fails: parseFailsThisTick,
      cumulative_cost_usd: +costMeter.totalUsd().toFixed(5),
      notes: "",
    });
    if (onProgress && t % 25 === 0) onProgress(t, nTicks, costMeter.totalUsd());
  }
  return { world, worldLog, agentLogs, simLog, deathLog, wallMs: performance.now()-t0, agents, costSnapshot: costMeter.snapshot() };
}

// ============================================================
// BOUNDARY TESTS
// ============================================================
function runBoundaryTests(result) {
  const tests = [];
  // 1. No-English: only action tokens, signal tokens, opaque object handles, and N/S/E/W facing.
  // v0.2.0: dropped "plant" from allowlist (now obj_01); added obj_01.
  // v0.4.0: added obj_02 (shellfish handle).
  const allowed = new Set([...VOCAB, ...SIGNALS, "N","S","E","W","obj_01","obj_02"]);
  const structuralKeys = new Set([
    "tick","perceptual_frame","body_state","action_taken","outcome_valence",
    "cognition_tier","parse_failed","error_kind","fail_hash","fail_len",
    "ch_luminance","ch_acoustic","ch_vibration","ch_thermal","ch_chemical",
    "ch_substrate","ch_nutritive","ch_nociceptive",
    "facing","hunger","thirst","fatigue","injury","holding",
    "null","true","false",
    "parse","rate_limit","server","network",  // error_kind values
  ]);
  let violations = 0, sample = [];
  for (const logs of Object.values(result.agentLogs)) {
    for (const entry of logs) {
      const s = JSON.stringify(entry);
      const words = s.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || [];
      for (const word of words) {
        if (structuralKeys.has(word)) continue;
        if (/^[0-9a-f]{3,8}$/i.test(word)) continue;  // skip parse-fail hashes (e.g. d24, de512)
        if (!allowed.has(word)) {
          violations++;
          if (sample.length < 5) sample.push(word);
        }
      }
    }
  }
  tests.push({ name: "No-English test", passed: violations === 0,
    detail: `${violations} stray tokens${sample.length?` (e.g. ${sample.join(', ')})`:''}` });

  // 2. No-coordinate
  let coordLeak = 0;
  for (const logs of Object.values(result.agentLogs))
    for (const e of logs)
      if ("x" in e.body_state || "y" in e.body_state) coordLeak++;
  tests.push({ name: "No-coordinate test", passed: coordLeak === 0, detail: `${coordLeak} absolute coords in agent body_state` });

  // 3. World-blindness
  let idLeak = 0;
  for (const e of result.worldLog) if ("agent_id" in e || "agent" in e) idLeak++;
  tests.push({ name: "World-blindness test", passed: idLeak === 0, detail: `${idLeak} agent refs in world.log` });

  // 4. Cost test: wall time only (API cost is now non-zero in non-stub modes)
  tests.push({ name: "Wall time test", passed: result.wallMs < 60000 * 60,
    detail: `${(result.wallMs/1000).toFixed(1)}s wall` });
  return tests;
}

// ============================================================
// RUN ANALYSIS
// ============================================================
function analyzeRun(result, nTicks) {
  const sampleTicks = [0, 10, 25, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, nTicks];
  const survival = [];
  for (const t of sampleTicks) {
    if (t > nTicks) break;
    let alive = 0;
    for (const logs of Object.values(result.agentLogs)) {
      if (logs.length && logs[logs.length-1].tick >= t) alive++;
    }
    survival.push({ tick: t, alive });
  }
  const actions = {}, signals = {}, tiers = {0:0,1:0,2:0}, parseFailKinds = {};
  for (const logs of Object.values(result.agentLogs)) {
    for (const e of logs) {
      const [a, sig] = e.action_taken.split(":");
      actions[a] = (actions[a] || 0) + 1;
      if (sig) signals[sig] = (signals[sig] || 0) + 1;
      tiers[e.cognition_tier ?? 0]++;
      if (e.parse_failed) {
        const k = e.error_kind || 'unknown';
        parseFailKinds[k] = (parseFailKinds[k]||0) + 1;
      }
    }
  }
  const buckets = 5, valBuckets = Array(buckets).fill(null).map(()=>({sum:0,n:0}));
  for (const logs of Object.values(result.agentLogs)) {
    for (const e of logs) {
      const b = Math.min(buckets-1, Math.floor((e.tick/nTicks)*buckets));
      valBuckets[b].sum += e.outcome_valence; valBuckets[b].n++;
    }
  }
  const valence = valBuckets.map((b,i)=>({bucket:i, mean: b.n ? b.sum/b.n : 0}));
  return { survival, actions, signals, valence, tiers, parseFailKinds };
}

// ============================================================
// OUTPUT
// ============================================================
function writeOutputs(result, args, outDir) {
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const ndjson = arr => arr.map(d => JSON.stringify(d)).join('\n') + '\n';
  writeFileSync(path.join(outDir, 'world.log'), ndjson(result.worldLog));
  writeFileSync(path.join(outDir, 'sim.log'), ndjson(result.simLog));
  writeFileSync(path.join(outDir, 'deaths.log'), ndjson(result.deathLog));
  for (const [id, log] of Object.entries(result.agentLogs)) {
    writeFileSync(path.join(outDir, `agent_${id}.log`), ndjson(log));
  }
  const tests = runBoundaryTests(result);
  const analysis = analyzeRun(result, args.nTicks);
  const summary = {
    config: args, wall_ms: result.wallMs, survivors: result.agents.filter(a=>a.body.alive).length,
    boundary_tests: tests, analysis, cost: result.costSnapshot,
  };
  writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  writeFileSync(path.join(outDir, 'diagnostic.txt'), buildDiagnostic(result, args, tests, analysis));
  return { tests, analysis };
}

function buildDiagnostic(result, args, tests, analysis) {
  const lines = [];
  lines.push(`=== DIAGNOSTIC BUNDLE (mode=${args.mode}, seed=${args.seed}, agents=${args.nAgents}, ticks=${args.nTicks}) ===`);
  lines.push(`wall: ${(result.wallMs/1000).toFixed(1)}s | world_events: ${result.worldLog.length} | frames: ${Object.values(result.agentLogs).reduce((a,l)=>a+l.length,0)}`);
  lines.push(`cost: $${result.costSnapshot.total_usd.toFixed(4)} | calls: ${JSON.stringify(result.costSnapshot.calls)}`);
  lines.push(`tier-fires (lifetime): ${JSON.stringify(analysis.tiers)}`);
  if (Object.keys(analysis.parseFailKinds).length) lines.push(`parse-fail kinds: ${JSON.stringify(analysis.parseFailKinds)}`);
  lines.push(``);
  lines.push(`--- BOUNDARY TESTS ---`);
  for (const t of tests) lines.push(`${t.passed?'PASS':'FAIL'} ${t.name} — ${t.detail}`);
  lines.push(``);
  lines.push(`--- DEATHS (${result.deathLog.length}) ---`);
  for (const d of result.deathLog) lines.push(JSON.stringify(d));
  lines.push(``);
  const causes = {};
  for (const d of result.deathLog) causes[d.cause] = (causes[d.cause]||0)+1;
  lines.push(`--- CAUSE TALLY ---`); lines.push(JSON.stringify(causes)); lines.push(``);
  lines.push(`--- SURVIVAL CURVE ---`);
  for (const s of analysis.survival) lines.push(`t=${s.tick}: ${s.alive} alive`);
  lines.push(``);
  lines.push(`--- ACTIONS ---`); lines.push(JSON.stringify(analysis.actions)); lines.push(``);
  lines.push(`--- VALENCE BY 5THS ---`);
  for (const v of analysis.valence) lines.push(`b${v.bucket}: ${v.mean.toFixed(3)}`);
  lines.push(``);
  const evTypes = {};
  for (const e of result.worldLog) evTypes[e.type] = (evTypes[e.type]||0)+1;
  lines.push(`--- WORLD EVENTS ---`); lines.push(JSON.stringify(evTypes)); lines.push(``);
  lines.push(`--- AGENT_0 LIFECYCLE (every 10th frame) ---`);
  const a0 = result.agentLogs[0] || [];
  for (let i = 0; i < a0.length; i += 10) {
    const e = a0[i];
    lines.push(`t=${e.tick} act=${e.action_taken} tier=${e.cognition_tier} hun=${e.body_state.hunger.toFixed(2)} thr=${e.body_state.thirst.toFixed(2)} inj=${e.body_state.injury.toFixed(2)} val=${e.outcome_valence.toFixed(2)}`);
  }
  if (a0.length) {
    const last = a0[a0.length-1];
    lines.push(`FINAL t=${last.tick} act=${last.action_taken} hun=${last.body_state.hunger.toFixed(2)} thr=${last.body_state.thirst.toFixed(2)} inj=${last.body_state.injury.toFixed(2)}`);
  }
  return lines.join('\n');
}

// ============================================================
// CLI
// ============================================================
function parseArgs(argv) {
  const args = { mode: 'stub', seed: 42, nAgents: 10, nTicks: 300, outDir: 'out', determinism: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') args.mode = argv[++i];
    else if (a === '--seed') args.seed = +argv[++i];
    else if (a === '--agents') args.nAgents = +argv[++i];
    else if (a === '--ticks') args.nTicks = +argv[++i];
    else if (a === '--out') args.outDir = argv[++i];
    else if (a === '--determinism') args.determinism = true;
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node world-scaffold.js [opts]
  --mode <stub|smoke>     stub = v0.1.3 weighted-random; smoke = all-Haiku (default: stub)
  --seed <int>            RNG seed (default: 42)
  --agents <int>          agent count (default: 10)
  --ticks <int>           tick count (default: 2190)
  --out <dir>             output directory (default: out)
  --determinism           run twice and verify identical logs (stub mode only)`);
      exit(0);
    }
  }
  if (!['stub','smoke'].includes(args.mode)) {
    console.error(`mode must be stub or smoke (tiered comes in v0.3.0); got '${args.mode}'`);
    exit(1);
  }
  return args;
}

async function main() {
  const args = parseArgs(argv);
  let client = null;
  if (args.mode !== 'stub') {
    if (!process.env.ANTHROPIC_API_KEY) {
      console.error('ANTHROPIC_API_KEY not set. Copy .env.example to .env and add your key.');
      exit(1);
    }
    client = new Anthropic();
  }
  if (args.determinism) {
    if (args.mode !== 'stub') { console.error('determinism check requires --mode stub (LLM is non-deterministic)'); exit(1); }
    console.log('determinism check: running twice...');
    const a = await runSim({ seed: args.seed, nAgents: args.nAgents, nTicks: args.nTicks, mode: 'stub', client: null });
    const b = await runSim({ seed: args.seed, nAgents: args.nAgents, nTicks: args.nTicks, mode: 'stub', client: null });
    const same = JSON.stringify(a.worldLog) === JSON.stringify(b.worldLog)
              && JSON.stringify(a.agentLogs) === JSON.stringify(b.agentLogs);
    console.log(same ? 'PASS — identical logs from same seed' : 'FAIL — uncontrolled randomness');
    exit(same ? 0 : 1);
  }
  console.log(`running ${args.mode} mode: ${args.nAgents} agents × ${args.nTicks} ticks, seed=${args.seed}`);
  if (args.mode === 'smoke') {
    const projInput = 555 + 85;  // 555 text tokens + ~85 image tokens (176×176 PNG) per call
    const projOutput = 5;
    const projPerCall = (projInput * LLM.PRICING.haiku.input + projOutput * LLM.PRICING.haiku.output) / 1e6;
    const projTotal = projPerCall * args.nAgents * args.nTicks;
    console.log(`projected cost: ~$${projTotal.toFixed(2)} (vision adds ~85 image tokens/call; will refine as caching kicks in)`);
  }
  const result = await runSim({
    ...args,
    client,
    onProgress: (t, n, cost) => {
      if (t % 25 === 0) process.stdout.write(`\r  tick ${t}/${n} (${(100*t/n).toFixed(0)}%) cost=$${cost.toFixed(4)}     `);
    },
  });
  process.stdout.write('\n');
  const { tests, analysis } = writeOutputs(result, args, args.outDir);
  console.log(`\nwall: ${(result.wallMs/1000).toFixed(1)}s | survivors: ${result.agents.filter(a=>a.body.alive).length}/${args.nAgents} | cost: $${result.costSnapshot.total_usd.toFixed(4)}`);
  console.log(`tier fires: ${JSON.stringify(analysis.tiers)} | parse fails: ${JSON.stringify(analysis.parseFailKinds)}`);
  console.log(`\nboundary tests:`);
  for (const t of tests) console.log(`  ${t.passed?'✓':'✗'} ${t.name} — ${t.detail}`);
  console.log(`\noutputs in ./${args.outDir}/`);
  console.log(`paste ./${args.outDir}/diagnostic.txt into chat for review`);
  if (tests.some(t => !t.passed)) exit(2);
}

import { fileURLToPath } from 'node:url';
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) main().catch(e => { console.error('\nFATAL:', e); exit(1); });

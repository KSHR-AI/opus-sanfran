# Mirage — how to work in this repo

Third-person open-world game, San Francisco, in the browser. Everything is
generated programmatically. **No imported art assets** — textures are drawn to
`<canvas>` or made in shaders, meshes are built from geometry, audio is
synthesised with WebAudio.

## Run it

```
node tools/serve.mjs                 # http://127.0.0.1:5173/index.html?preset=onfoot-day
python3 -m http.server 5173          # also works — no build step, no node_modules
```

## Screenshot it (this is how work is judged)

```
node tools/shot.mjs --preset onfoot-day --out shots/mine.png
```

Presets: `onfoot-day` (bar 01,02,05) · `chase-day` (bar 04) · `dusk` (bar 06) ·
`overcast-combat` (bar 03,07). The harness boots its own static server on an
ephemeral port, so it is safe to run concurrently with other agents.

Exit codes: `0` a usable PNG was written · `1` fatal, no PNG. **Module errors do
not fail the shot** — they are printed loudly on stderr and exit stays 0, so one
builder's broken module cannot fail every other critic's screenshot. Pass
`--strict` to exit 2 on module errors instead.

Screenshots are reproducible: `shot.mjs` runs the page with a fixed 1/60s frame
step and the world stops advancing the moment `window.__READY` is set, so two
shots of the same preset and seed differ on ~0.04% of pixels at a mean delta of
2/765 — GPU noise, not the scene moving. Pass `--realtime` for wall-clock timing.

## Play it

```
node tools/serve.mjs      # then open http://127.0.0.1:5173/index.html
node tools/playtest.mjs   # drives the game with real key input and asserts it works
node tools/perf.mjs       # real frame time, in a headed foreground window
```

`perf.mjs` is the only trustworthy source of a frame-time number here. It opens a
VISIBLE window (a background tab is rAF-throttled to ~1 Hz, which is where the
"0.3 fps" reading came from), refuses to report anything unless the GPU is the
real one, turns off `renderer.info.autoReset` before counting draw calls, and
runs at deviceScaleFactor 2 because that is what the machine actually renders.
`--uncapped` gives frame COST with vsync out of the way; without it you get the
cadence a player feels, including the refresh histogram — a run whose frames are
split between the 8 ms and 17 ms buckets is juddering no matter what its p50
says. `--ab` decomposes the frame by stage, `--latency` times keydown to motion.
Run it ONE AT A TIME and never next to a shot.

WASD move · Shift sprint · **E** enter/exit the hero car · Space brake · click to
capture the mouse and look. `src/modules/70-gameplay.js` (integrator-owned) is
the seam between 60-actors' character and 50-vehicles' car; it is a hard no-op
until the first real input, which is why it never shows up in a screenshot.

## File ownership — the rule that makes parallel work safe

| Path | Owner |
|---|---|
| `src/main.js` | **Foundation / integrator only.** Builders must not edit it. |
| `index.html`, `tools/`, `vendor/` | Foundation / integrator only. |
| `src/modules/<piece>.js` | Exactly one builder. Yours. |
| `src/lib/<piece>/**` | The same builder, for helpers. |

Never touch another piece's file. Modules never `import` each other — they pass
objects through `ctx.registry`.

Modules are discovered at runtime from the `src/modules/` directory listing.
There is no manifest to edit: **drop a `.js` file in and it loads.** Files load
in alphabetical order, so prefix with a number to control ordering.

## The module contract

```js
// src/modules/<piece>.js
export function install(ctx) {}        // required — called once, may be async
export function update(ctx, dt) {}     // optional — called every frame, dt in seconds
```

```js
ctx = { scene, renderer, camera, THREE, registry, time, rng }
```

| key | what it is |
|---|---|
| `scene` | `THREE.Scene`, background + fog preset by the host |
| `renderer` | `THREE.WebGLRenderer` — ACESFilmic, sRGB output, shadows on |
| `camera` | `THREE.PerspectiveCamera`, already framed for the active preset |
| `THREE` | the three.js namespace (also `import * as THREE from 'three'`) |
| `registry` | shared blackboard: `.set/.get/.has/.require/.on(key, fn)`, `.modules` |
| `time` | **a live object mutated in place**, not a number: `{ elapsed, dt, frame, timeOfDay }`. Caching `const t = ctx.time` is fine; `ctx.time + dt` is not. |
| `rng` | seeded RNG. **Call `ctx.rng.fork('my-piece')` in `install` and use that.** |

Additive extras, safe to rely on: `ctx.preset` (camera + sun + atmosphere for the
active preset, incl. `sunDirection` / `sunPosition` / `wetness` / `overcast` /
`streetlights`), `ctx.params` (URLSearchParams), `ctx.container`, `ctx.viewport`.

Addons are vendored and verified working:
`import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'`
(the whole `examples/jsm` tree is under `vendor/jsm/`).

`scene.background` and `scene.environment` are currently a **placeholder**
procedural canvas gradient, there only so PBR materials don't reflect black. A
lighting/sky module is expected to replace both outright — do not treat the
gradient as the intended sky.

A module that throws in `install` is skipped; a module that throws in `update` is
disabled after the first throw. Either way the rest of the scene keeps rendering.
Check `window.__ERRORS` and the `shot.mjs` stderr log.

## Registry conventions

- `registry.set('render', fn)` — claim the frame render (e.g. a post-processing
  composer). `fn(ctx, dt)`. Only one module may do this.
- `registry.on('player', obj => ...)` — react to something another piece publishes,
  whether it registered before or after you.

## URL parameters

`?preset=` · `?t=<hours>` (overrides the preset's sun) · `?seed=` ·
`?fixeddt=1` (fixed 1/60s frame step) · `?only=a,b` / `?skip=a,b` (bisect a
broken module).

## The bar

`reference/gtav/` — seven GTA V screenshots, read `reference/BAR.md` first. They
are the **fidelity** target (light, materials, street density, framing). The
**content** target is San Francisco: steep hills, fog, the bay, Victorians,
cable-car tracks. Not LA. No palm-lined boulevards.

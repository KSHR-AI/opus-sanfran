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

Exit codes: `0` clean · `2` PNG written but the page logged errors · `1` fatal.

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
| `time` | live object mutated in place: `{ elapsed, dt, frame, timeOfDay }` |
| `rng` | seeded RNG. **Call `ctx.rng.fork('my-piece')` in `install` and use that.** |

Additive extras, safe to rely on: `ctx.preset` (camera + sun + atmosphere for the
active preset, incl. `sunDirection` / `sunPosition` / `wetness` / `overcast` /
`streetlights`), `ctx.params` (URLSearchParams), `ctx.container`, `ctx.viewport`.

Addons are vendored: `import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'`.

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
`?only=a,b` / `?skip=a,b` (bisect a broken module).

## The bar

`reference/gtav/` — seven GTA V screenshots, read `reference/BAR.md` first. They
are the **fidelity** target (light, materials, street density, framing). The
**content** target is San Francisco: steep hills, fog, the bay, Victorians,
cable-car tracks. Not LA. No palm-lined boulevards.

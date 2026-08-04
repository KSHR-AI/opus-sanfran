/**
 * 50-vehicles-traffic — everything on wheels.
 *
 *   • procedurally lofted sedans / coupes / SUVs / hatchbacks / delivery vans /
 *     pickups / Muni trolley-buses, with clearcoat paint, tinted glass, chrome,
 *     rubber and correct proportions (see lib/50-vehicles-traffic/carbody.js)
 *   • the drivable hero car
 *   • AI traffic flowing in the lanes, headlights and taillights when it is dark
 *   • cars parked nose-to-tail along both curbs, the way an SF block actually looks
 *   • burning wrecks with fire and vertical smoke columns for the combat framing
 *
 * CAMERA OWNERSHIP
 *   This module owns the camera ONLY when `ctx.preset.kind === 'chase'`, and even
 *   then it does not touch it until the player presses a key: the rig seeds itself
 *   from `ctx.preset.camera` and stays a strict no-op until live input arrives, so
 *   the hand-tuned bar framing is never silently overridden. For every other
 *   preset kind the rig is not created at all.
 *
 * TERRAIN
 *   `registry.on('terrain', ...)` supplies ground height and, if it publishes
 *   them, lane centre lines. Everything is duck-typed, sanity-checked once and
 *   permanently disabled on the first bad answer — a terrain module that throws
 *   or returns NaN must not take the traffic down with it.
 */
import * as THREE from 'three';
import { ARCHETYPES, bodyGeometry, wheelGeometries } from '../lib/50-vehicles-traffic/carbody.js';
import { FireColumn } from '../lib/50-vehicles-traffic/vfx.js';
import { buildLaneGraph } from '../lib/50-vehicles-traffic/lanegraph.js';
import { createTraffic } from '../lib/50-vehicles-traffic/traffic.js';
import { buildSignals } from '../lib/50-vehicles-traffic/signals.js';
import {
  rimTexture, plateTexture, smokeTexture, flameTexture,
  contactShadowTexture, glowTexture, scorchTexture, signTexture,
} from '../lib/50-vehicles-traffic/textures.js';

const TAG = '[50-vehicles-traffic]';

/* ============================================================== module state */

const S = {
  installed: false,
  scene: null,
  preset: null,
  rng: null,
  lightsOn: false,
  night: false,
  vehicles: [],      // every vehicle in the world
  moving: [],        // every AI-driven vehicle, wherever it is in the district
  traffic: null,     // the driver system over the lane graph — see lib/traffic.js
  signals: null,     // the phase clock for all 21 crossings — see lib/signals.js
  collide: null,     // registry 'collision', once 70-gameplay publishes it
  /* What the collision sensor actually catches. Split by probe, because a
     single "the AI brakes for things" counter cannot tell a working probe with
     nothing in front of it from a broken one. Published as
     vehicles.sensorStats. */
  sensed: { calls: 0, actor: 0, static: 0, nearestActor: Infinity },
  wheels: null,      // instanced tyre/rim pool
  fires: [],
  /* POSSESSION IS A ROLE, NOT AN IDENTITY.
   *
   * `hero` is not a designated car any more — it is whichever vehicle the
   * player is driving, or the last one they drove. It is seeded at install with
   * the coupe the chase preset frames, and it is NEVER null: every hero*
   * accessor and `heroFrame()` dereference it without a guard, and so does
   * 70-gameplay's collision bench, which is reachable while on foot.
   *
   * `seated` is the separate question of whether anybody is actually at the
   * wheel. Getting out leaves `hero` pointing at the car you abandoned (so the
   * camera and the accessors stay coherent for the frame you step out on) and
   * clears `seated`, which is what stops an abandoned car from being treated as
   * the player everywhere in traffic.js. See tickTraffic.
   */
  hero: null,
  seated: false,
  lanes: null,
  navgraph: null,    // the district lane graph — see publishNavGraph

  ground: null,
  rig: null,
  mats: new Map(),
  tmp: {
    m: new THREE.Matrix4(), m2: new THREE.Matrix4(), q: new THREE.Quaternion(),
    v: new THREE.Vector3(), v2: new THREE.Vector3(), e: new THREE.Euler(),
  },
};

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

/* ================================================================== terrain */

/**
 * Duck-typed adapter over whatever the terrain module publishes. Every call is
 * wrapped: one throw or one non-finite answer and we fall back to flat ground
 * for the rest of the run rather than NaN-ing every vehicle matrix.
 */
function makeGround() {
  return {
    fn: null,
    normals: false,
    heightAt(x, z) {
      if (!this.fn) return 0;
      let y;
      try { y = this.fn(x, z); } catch (err) {
        console.warn(`${TAG} terrain height query threw — falling back to flat ground`, err);
        this.fn = null;
        return 0;
      }
      return Number.isFinite(y) ? y : 0;
    },
    adopt(t) {
      if (!t || this.fn) return false;
      const names = ['heightAt', 'getHeight', 'sampleHeight', 'groundHeight', 'elevationAt', 'heightAtWorld'];
      for (const n of names) {
        const f = typeof t[n] === 'function' ? t[n].bind(t) : null;
        if (!f) continue;
        try {
          const a = f(0, 0), b = f(14.5, -63.25), c = f(-40, 120);
          if (![a, b, c].every(Number.isFinite)) continue;
          this.fn = f;
          console.log(`${TAG} using terrain.${n}() for ground height (h(0,0)=${a.toFixed(2)})`);
          return true;
        } catch { /* try the next name */ }
      }
      return false;
    },
  };
}

/* ==================================================================== lanes */

/**
 * Lane model for the hero street.
 *
 * The whole scene is authored around one street running along Z through the
 * origin with the camera looking down -Z. Defaults match the street grid the
 * terrain piece lays down (centre line on x=0, lane centres at +-3.21 and
 * +-6.14, kerbs at +-8.4) so traffic sits on the painted lanes whether or not
 * that module has published anything yet.
 *
 * The kerb lane is the PARKED lane — that is what an SF arterial looks like, and
 * it also keeps moving traffic from driving through the parked row.
 */
function makeLanes() {
  return {
    centerX: 0,               // double-yellow
    laneW: 2.93,
    halfRoad: 8.4,
    // dir: -1 travels away from the camera (-Z), +1 comes toward it.
    lanes: [
      { x: 3.21, dir: -1 },
      { x: -3.21, dir: +1 },
    ],
    // yaw 0 faces +Z, yaw PI faces -Z: each row parks with its side's flow.
    parkRows: [
      { x: -6.95, yaw: 0, from: -7 },
      { x: 6.95, yaw: Math.PI, from: -9.5 },
    ],
    source: 'fallback',
  };
}

/**
 * Re-point the lane model at the street the terrain module actually built.
 *
 * Duck-typed against `terrain.streets[]`: an axis-'z' street with `line`,
 * `halfRoad`, `parkEdge` and a `lanes[]` of `{ side, index, offset, width }`.
 * Side +1 is the side whose traffic heads -Z (verified against `laneAt`).
 * Anything unrecognised or non-finite leaves the fallback in place — a wrong
 * answer here parks 40 cars on a sidewalk.
 */
function adoptStreets(t, model) {
  const streets = t && t.streets;
  if (!Array.isArray(streets) || !streets.length) return false;
  let best = null;
  for (const s of streets) {
    if (!s || s.axis !== 'z' || !Array.isArray(s.lanes) || s.lanes.length < 2) continue;
    if (!Number.isFinite(s.line) || !Number.isFinite(s.halfRoad)) continue;
    if (!best || Math.abs(s.line) < Math.abs(best.line)) best = s;
  }
  // The chase and on-foot cameras are both pinned to x = 0 looking down -Z, so
  // if the nearest north-south street is not essentially under them, we are not
  // looking at the street we think we are — keep the fallback and say so.
  if (!best || Math.abs(best.line) > 6) return false;

  const lanes = [];
  for (const l of best.lanes) {
    const x = best.line + Number(l && l.offset);
    if (!Number.isFinite(x) || (l.side !== 1 && l.side !== -1)) return false;
    lanes.push({ x, dir: l.side === 1 ? -1 : 1 });
  }
  const parkEdge = Number.isFinite(best.parkEdge) ? best.parkEdge : best.halfRoad - 2.4;
  if (!Number.isFinite(parkEdge) || parkEdge < 2) return false;

  model.lanes = lanes;
  model.centerX = best.line;
  model.halfRoad = best.halfRoad;
  model.laneW = Number(best.laneWidth) || model.laneW;
  model.parkRows = [
    { x: best.line - (parkEdge + 1.15), yaw: 0, from: -7 },
    { x: best.line + (parkEdge + 1.15), yaw: Math.PI, from: -9.5 },
  ];
  model.source = `terrain.streets:${best.id || '?'}`;
  return true;
}

/* ================================================================ materials */

function mat(key, make) {
  if (!S.mats.has(key)) S.mats.set(key, make());
  return S.mats.get(key);
}

const PAINT = [
  0xdfe2e4, 0xc9ccd0, 0x9aa0a7, 0x6f757c, 0x3b4046, 0x181b20,
  0x22314c, 0x2d4a58, 0x1f3d2e, 0x7d1f1c, 0x4a2530, 0x8a7f6b,
  0x5a6b7a, 0xb8b2a4,
];

function paintMaterial(hex, { matte = false } = {}) {
  // Automotive paint is a diffuse basecoat under a thin specular clearcoat — NOT
  // a mirror. Push metalness up and the roof turns into a chrome plate that
  // mirrors the sky and the whole car loses its form; the clearcoat lobe alone
  // carries the highlight.
  return mat(`paint:${hex}:${matte}`, () => new THREE.MeshPhysicalMaterial({
    color: hex,
    metalness: matte ? 0.05 : 0.14,
    roughness: matte ? 0.70 : 0.44,
    clearcoat: matte ? 0.25 : 0.85,
    clearcoatRoughness: matte ? 0.42 : 0.21,
    envMapIntensity: matte ? 0.42 : 0.50,
  }));
}

function slotMaterial(slot, hex, variant) {
  if (variant === 'burnt') {
    switch (slot) {
      case 'paint': return mat('burnt:paint', () => new THREE.MeshStandardMaterial({
        color: 0x14120f, roughness: 0.88, metalness: 0.28, envMapIntensity: 0.5,
      }));
      case 'glass': return mat('burnt:glass', () => new THREE.MeshStandardMaterial({
        color: 0x08090a, roughness: 0.95, metalness: 0.1, envMapIntensity: 0.25,
      }));
      case 'chrome': return mat('burnt:chrome', () => new THREE.MeshStandardMaterial({
        color: 0x2a2724, roughness: 0.72, metalness: 0.6, envMapIntensity: 0.5,
      }));
      case 'tail': case 'head': case 'plate': case 'accent':
        return mat('burnt:dark', () => new THREE.MeshStandardMaterial({
          color: 0x100f0d, roughness: 0.9, metalness: 0.2, envMapIntensity: 0.3,
        }));
      default: return mat('burnt:trim', () => new THREE.MeshStandardMaterial({
        color: 0x0c0b0a, roughness: 0.95, metalness: 0.05, envMapIntensity: 0.2,
      }));
    }
  }

  switch (slot) {
    case 'paint':
      return paintMaterial(hex, { matte: variant === 'matte' });
    case 'glass':
      // Deliberately opaque. There is no modelled interior, so a transparent
      // window would show the road through the far side of the car; heavily
      // tinted glass with a strong environment reflection reads correctly and
      // is what makes the greenhouse glow warm at golden hour.
      return mat('glass', () => new THREE.MeshPhysicalMaterial({
        color: 0x080a0e, metalness: 0.0, roughness: 0.10,
        clearcoat: 1.0, clearcoatRoughness: 0.06, envMapIntensity: 1.05,
      }));
    case 'trim':
      return mat('trim', () => new THREE.MeshStandardMaterial({
        color: 0x1a1c20, roughness: 0.78, metalness: 0.15, envMapIntensity: 0.6,
      }));
    case 'chrome':
      return mat('chrome', () => new THREE.MeshStandardMaterial({
        color: 0x9fa6ae, roughness: 0.28, metalness: 0.95, envMapIntensity: 0.9,
      }));
    case 'tail': {
      const on = variant !== 'unlit';
      return mat(`tail:${S.night}:${on}`, () => new THREE.MeshStandardMaterial({
        color: 0x3a0507, roughness: 0.22, metalness: 0.1,
        emissive: 0xe01005,
        emissiveIntensity: !on ? 0.06 : (S.night ? 1.5 : (S.lightsOn ? 0.62 : 0.16)),
        envMapIntensity: 0.9,
      }));
    }
    case 'head': {
      const on = variant !== 'unlit';
      return mat(`head:${S.night}:${on}`, () => new THREE.MeshStandardMaterial({
        color: 0xb8c2cf, roughness: 0.12, metalness: 0.25,
        emissive: 0xfff0cf,
        emissiveIntensity: !on ? 0.05 : (S.night ? 2.6 : (S.lightsOn ? 1.35 : 0.2)),
        envMapIntensity: 1.1,
      }));
    }
    case 'plate':
      return mat('plate', () => {
        const pt = plateTexture(S.rng);
        return new THREE.MeshStandardMaterial({
          map: pt, color: 0xffffff, roughness: 0.55, metalness: 0.05,
          // Plates have their own lamp; a dead-black rectangle reads as a hole.
          emissive: 0xffffff, emissiveMap: pt, emissiveIntensity: S.night ? 0.5 : 0.22,
          side: THREE.DoubleSide, envMapIntensity: 0.8,
        });
      });
    case 'accent':
      return mat(`accent:${hex}`, () => new THREE.MeshStandardMaterial({
        color: hex, roughness: 0.5, metalness: 0.1, envMapIntensity: 0.9,
      }));
    default:
      return paintMaterial(hex);
  }
}

/* =============================================================== wheel pool */

/**
 * Every tyre in the city is one InstancedMesh and every rim face is another, so
 * ~160 wheels cost two draw calls instead of hundreds.
 */
class WheelPool {
  constructor(scene, max) {
    const { tyre, rim } = wheelGeometries();
    const tyreMat = new THREE.MeshStandardMaterial({
      color: 0x141519, roughness: 0.92, metalness: 0.0, envMapIntensity: 0.45,
    });
    // The disc carries BOTH the alloy and the tyre's sidewall, so it cannot be
    // full-metal: at 0.82 metalness the black sidewall band renders as a dark
    // mirror and smears golden-hour sky across what should be matte rubber.
    const rimMat = new THREE.MeshStandardMaterial({
      map: rimTexture(5), color: 0xf0f2f5, roughness: 0.44, metalness: 0.55,
      envMapIntensity: 0.95, transparent: false,
    });
    this.tyres = new THREE.InstancedMesh(tyre, tyreMat, max);
    this.rims = new THREE.InstancedMesh(rim, rimMat, max);
    for (const m of [this.tyres, this.rims]) {
      m.castShadow = true;
      m.receiveShadow = true;
      m.frustumCulled = false;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.count = 0;
      scene.add(m);
    }
    this.n = 0;
    this.max = max;
    this._flip = new THREE.Matrix4().makeRotationY(Math.PI);
    this._t = new THREE.Matrix4();
    this._r = new THREE.Matrix4();
    this._s = new THREE.Matrix4();
    this._w = new THREE.Matrix4();
    this._y = new THREE.Matrix4();
  }

  alloc(count) {
    const base = this.n;
    this.n = Math.min(this.max, this.n + count);
    this.tyres.count = this.n;
    this.rims.count = this.n;
    return base;
  }

  /**
   * Write one wheel's world matrices from the vehicle transform + local slot.
   *
   * `steer` is a yaw applied about the wheel's own centre, BEFORE the rolling
   * rotation, and it is only ever passed for the front pair. A car that swings
   * through a corner with its front wheels pointing dead ahead reads as a
   * sliding sprite; a couple of degrees of visible steer is what makes the
   * turn look driven.
   */
  write(slot, parentMatrix, w, spin, steer = 0) {
    if (slot >= this.max) return;
    const sx = Math.sign(w.x) || 1;
    this._t.makeTranslation(w.x, w.y, w.z);
    this._r.makeRotationX(spin);
    if (steer) this._r.premultiply(this._y.makeRotationY(steer));
    // tyre: radius on Y/Z, width on X
    this._w.copy(this._t).multiply(this._r).multiply(this._s.makeScale(w.w, w.r, w.r));
    this._w.premultiply(parentMatrix);
    this.tyres.setMatrixAt(slot, this._w);
    // rim face: sits on the outer sidewall, flipped to face outward on the left
    this._t.makeTranslation(w.x + sx * (w.w * 0.5 + 0.004), w.y, w.z);
    this._w.copy(this._t).multiply(this._r);
    if (sx < 0) this._w.multiply(this._flip);
    this._w.multiply(this._s.makeScale(1, w.r, w.r));
    this._w.premultiply(parentMatrix);
    this.rims.setMatrixAt(slot, this._w);
  }

  flush() {
    this.tyres.instanceMatrix.needsUpdate = true;
    this.rims.instanceMatrix.needsUpdate = true;
  }
}

/* ================================================================= vehicles */

function glowPlane(size, color, opacity, facing) {
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(size, size),
    new THREE.MeshBasicMaterial({
      map: glowTexture(), color, transparent: true, opacity,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.FrontSide,
      toneMapped: true, fog: false,
    }),
  );
  if (facing < 0) m.rotation.y = Math.PI;
  m.renderOrder = 6;
  return m;
}

/* --------------------------------------------------------- contact shadow -- */

/**
 * The ground plane under a vehicle, in the vehicle's own frame.
 *
 * The mesh is a PlaneGeometry rotated by euler(-PI/2, 0, PI/2) in XYZ order, i.e.
 * R = Rx(-90) * Rz(90). That sends local +X to world -Z and local +Y to world -X,
 * so with three.js' default flipped V the canvas maps as
 *     canvasX / S = 0.5 - z / planeLen
 *     canvasY / S = 0.5 + x / planeWid
 * Get this wrong and the four dark pools land somewhere other than under the four
 * tyres, which looks worse than no shadow at all — hence the derivation in full.
 */
const SHADOW_PAD = { len: 1.34, wid: 2.05 };

function contactShadow(key, spec, wheels) {
  const PL = spec.len * SHADOW_PAD.len;
  const PW = spec.wid * SHADOW_PAD.wid;
  // World metres -> canvas UV. `along` is the car's length (canvas x), `across`
  // its width (canvas y); the two axes have different scales, so every radius has
  // to be converted separately or round pools come out as lozenges.
  const cx = (z) => 0.5 - z / PL;
  const cy = (x) => 0.5 + x / PW;
  const along = (m) => m / PL;
  const across = (m) => m / PW;

  // The pools have to reach OUTBOARD of the tyre, because from any street-level
  // camera the ground directly under the car is hidden by the car — the only part
  // of this texture anyone ever sees is the fringe that escapes the silhouette.
  const spots = wheels.map((w) => ({
    cx: cx(w.z), cy: cy(w.x),
    rx: along(w.r * 1.75),
    ry: across(w.r * 1.45),
  }));
  const tracks = [];
  if (wheels.length >= 4) {
    for (const s of [-1, 1]) {
      const side = wheels.filter((w) => Math.sign(w.x) === s);
      if (side.length < 2) continue;
      const zA = Math.min(...side.map((w) => w.z));
      const zB = Math.max(...side.map((w) => w.z));
      tracks.push({
        cx: cx((zA + zB) * 0.5), cy: cy(s * Math.abs(side[0].x)),
        rx: along((zB - zA) * 0.5 + spec.tyre * 0.8),
        ry: across(spec.tyreW * 1.7),
      });
    }
  }
  return contactShadowTexture(key, {
    body: { cx: 0.5, cy: 0.5, rx: along(spec.len * 0.61), ry: across(spec.wid * 0.76) },
    tracks,
    spots,
  });
}

/**
 * Build one vehicle: a single merged mesh with per-slot materials, an ambient
 * contact blob and (when it is dark) additive lamp glows. Wheels live in the
 * shared instanced pool.
 */
function makeVehicle(key, hex, opts = {}) {
  const { geometry, wheels, lamps, spec } = bodyGeometry(key);
  const variant = opts.variant || null;
  const mats = geometry.userData.slots.map((slot) => {
    // A parked car's lamps are off. Emissive headlights on every kerbside car
    // turns a quiet block into a showroom.
    if (opts.parked && (slot === 'tail' || slot === 'head')) return slotMaterial(slot, hex, 'unlit');
    return slotMaterial(slot, opts.accent && slot === 'accent' ? opts.accent : hex, variant);
  });
  const mesh = new THREE.Mesh(geometry, mats);
  mesh.castShadow = true;
  mesh.receiveShadow = true;

  const group = new THREE.Group();
  group.add(mesh);
  group.name = `vehicle-${key}`;

  // Ambient contact darkening — grounds the car even where the sun shadow is
  // soft or the vehicle sits outside the shadow cascade. Four hard pools at the
  // contact patches inside one soft body pool; a single flat ellipse left the road
  // under the car reading exactly as bright as the road beside it.
  const blob = new THREE.Mesh(
    new THREE.PlaneGeometry(spec.len * SHADOW_PAD.len, spec.wid * SHADOW_PAD.wid),
    new THREE.MeshBasicMaterial({
      map: contactShadow(key, spec, wheels), color: 0x000000, transparent: true,
      opacity: variant === 'burnt' ? 0.86 : 0.78, depthWrite: false, fog: true,
    }),
  );
  blob.rotation.set(-Math.PI / 2, 0, Math.PI / 2);
  blob.position.y = 0.018;
  blob.renderOrder = 1;
  group.add(blob);

  if (S.lightsOn && variant !== 'burnt' && !opts.parked) {
    // Daylight running lamps read as a small hot core, not a halo; only after
    // sunset does the glow itself become a light source in frame.
    const gain = (opts.glow ?? 1) * (S.night ? 0.85 : 0.30);
    for (const l of lamps.head) {
      const g = glowPlane(Math.max(0.75, l.w * 2.4) * (S.night ? 1.25 : 0.9), 0xfff0cf, gain, +1);
      g.position.set(l.x, l.y, l.z + 0.02);
      group.add(g);
    }
    for (const l of lamps.tail) {
      const g = glowPlane(Math.max(0.5, l.w * 1.7), 0xff2a12, gain * 0.8, -1);
      g.position.set(l.x, l.y, l.z - 0.02);
      group.add(g);
    }
  }

  // After dark the headlights have to put light ON something or the street reads
  // as a row of glowing dots. One additive pool per car on the road ahead — no
  // real lights, because 40 vehicles x 2 spotlights blows the uniform budget and
  // tanks the frame long before it looks good.
  if (S.night && !opts.parked && variant !== 'burnt') {
    const pool = new THREE.Mesh(
      new THREE.PlaneGeometry(6.2, 17),
      new THREE.MeshBasicMaterial({
        map: glowTexture(), color: 0xffe3b0, transparent: true, opacity: 0.30,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: true,
      }),
    );
    pool.rotation.x = -Math.PI / 2;
    pool.position.set(0, 0.03, spec.len * 0.5 + 6.4);
    pool.renderOrder = 3;
    group.add(pool);
  }

  if (opts.taxiSign) {
    const sign = new THREE.Mesh(
      new THREE.BoxGeometry(0.66, 0.20, 0.26),
      new THREE.MeshStandardMaterial({
        map: signTexture('TAXI', '#f6d21f', '#141414'),
        emissive: 0xffcc44, emissiveIntensity: S.lightsOn ? 0.55 : 0.12,
        roughness: 0.5, metalness: 0.0,
      }),
    );
    sign.position.set(0, spec.hgt + 0.10, spec.len * 0.06);
    sign.castShadow = true;
    group.add(sign);
  }

  const slot = S.wheels.alloc(wheels.length);
  const v = {
    key, group, mesh, spec, wheels, lamps, slot,
    spin: 0, yaw: 0, x: 0, z: 0, speed: 0, dynamic: false,
    /* On the record, not just in the closure, because "can the player get into
       this?" is a question asked from 70-gameplay's nearest-car scan and the
       only thing distinguishing the two burnt-out shells with flat tyres from a
       driveable car is this string. Before possession was a role there was
       exactly one drivable car and nobody had to ask. */
    variant: variant,
    drivable: variant !== 'burnt',
    wheelScale: opts.flatTyres ? 0.86 : 1,
  };
  S.vehicles.push(v);
  return v;
}

/** Place a vehicle, conform it to the ground and push its wheel matrices. */
function placeVehicle(v, x, z, yaw, roll = 0) {
  v.x = x; v.z = z; v.yaw = yaw;
  const g = S.ground;
  const y = g.heightAt(x, z);
  // Pitch/roll from the ground under the axles — SF is not flat.
  const half = v.spec.len * 0.42;
  const sinY = Math.sin(yaw), cosY = Math.cos(yaw);
  const yF = g.heightAt(x + sinY * half, z + cosY * half);
  const yR = g.heightAt(x - sinY * half, z - cosY * half);
  const pitch = Math.atan2(yR - yF, half * 2);
  const halfW = v.spec.wid * 0.45;
  const yL = g.heightAt(x - cosY * halfW, z + sinY * halfW);
  const yRt = g.heightAt(x + cosY * halfW, z - sinY * halfW);
  const bank = Math.atan2(yL - yRt, halfW * 2);

  v.group.position.set(x, (yF + yR) * 0.5, z);
  S.tmp.e.set(pitch, yaw, bank + roll, 'YXZ');
  v.group.quaternion.setFromEuler(S.tmp.e);
  v.group.updateMatrixWorld(true);
  writeWheels(v);
}

function writeWheels(v) {
  const pm = v.group.matrixWorld;
  // Local +Z is forward, so the front axle is the one with positive z.
  const steer = v.steer || 0;
  for (let i = 0; i < v.wheels.length; i++) {
    const w = v.wheels[i];
    S.wheels.write(v.slot + i, pm, {
      x: w.x, y: w.y * v.wheelScale, z: w.z,
      r: w.r * v.wheelScale, w: w.w,
    }, v.spin, w.z > 0 ? steer : 0);
  }
}

/* ============================================================== the traffic */

function pickArchetype(r) {
  const roll = r();
  if (roll < 0.34) return 'sedan';
  if (roll < 0.50) return 'suv';
  if (roll < 0.64) return 'hatch';
  if (roll < 0.75) return 'coupe';
  if (roll < 0.85) return 'pickup';
  return 'van';
}

function spawnTraffic(ctx) {
  const r = S.rng;
  const lanes = S.lanes.lanes;
  // Nothing moving inside 30m: ref 04 has clear road around the hero and a car
  // running alongside the camera at frame-zero just crowds the composition.
  // Moving traffic fills the hero street's whole reachable length, not a fixed
  // 270 m window: the street now ends at the seawall and a car has to be able
  // to be anywhere on it. Still nothing inside 30 m — ref 04 wants clear road
  // around the hero at frame zero.
  const zNear = -30, zFar = (S.wrap ? S.wrap.far : -300) + 14;

  for (let li = 0; li < lanes.length; li++) {
    const lane = lanes[li];
    let z = zNear - r() * 22;
    while (z > zFar) {
      const gap = 16 + r() * 32;
      z -= gap;
      let key = pickArchetype(r);
      let hex = PAINT[Math.floor(r() * PAINT.length)];
      const opts = {};
      if (r() < 0.10) { key = 'sedan'; hex = 0xf0b400; opts.taxiSign = true; opts.variant = 'matte'; }
      else if (r() < 0.055) { key = 'bus'; hex = 0xe6e7e6; opts.accent = 0xb02b23; }
      const v = makeVehicle(key, hex, opts);
      // These two draws are kept in this order and at this magnitude on
      // purpose: every colour, archetype and kerb slot downstream comes off
      // the same stream, so changing the count of rng() calls here reshuffles
      // the whole city and every preset frame with it.
      const speed = (lane.dir < 0 ? 11.5 : 12.5) + r() * 5.5;
      const jitter = (r() - 0.5) * 0.42;
      if (!addDriver(v, lane.x, z, { speed, jitter })) {
        // No lane graph: leave it standing where it was asked for rather than
        // dropping it, so the frame still has traffic in it.
        placeVehicle(v, lane.x + jitter, z, lane.dir < 0 ? Math.PI : 0);
        S.scene.add(v.group);
      }
    }
  }
  console.log(`${TAG} ${S.moving.length} moving vehicle(s) seeded on the hero street`);
}

/**
 * Is (x, z) inside an intersection box?
 *
 * NOBODY PARKS IN AN INTERSECTION. Until traffic could turn, nothing ever
 * drove through the middle of a crossing, so the two parked-car spawners
 * below — which stride a street at a fixed interval and never looked — quietly
 * left cars standing on the crosswalks at z = -14 and z = -90 and on corner
 * returns all over the district. A turning car now drives through exactly that
 * space, so the first thing a corner would have shown is an AI car inside a
 * parked one.
 */
function inIntersection(x, z, pad = 1.2) {
  const g = S.navgraph;
  if (!g) return false;
  for (const n of g.nodes) {
    if (Math.abs(x - n.x) <= n.halfX + pad && Math.abs(z - n.z) <= n.halfZ + pad) return true;
  }
  return false;
}

function spawnParked(ctx) {
  const r = S.rng;
  let n = 0;
  const combat = S.preset.kind === 'combat';
  for (let row of S.lanes.parkRows) {
    // In the combat framing the right kerb is where the wrecks burn — keep it clear.
    if (combat && row.x > 0) row = { ...row, from: -46 };
    // Start well down the block: a car parked level with the camera fills a
    // third of the frame with a door and reads as an obstruction, not scenery.
    let z = row.from - r() * 3;
    while (z > -150) {
      // Gaps thin out down the block; keep the near kerb solid so the frame reads
      // like an SF commercial street rather than a car park with holes in it.
      if (r() < (z > -60 ? 0.06 : 0.16)) { z -= 4.5 + r() * 9; continue; }
      /* Every draw this slot would have made is made whether or not the car
         is built, and in the original order — the whole city downstream comes
         off this one stream, and skipping a draw reshuffles it. */
      const key = pickArchetype(r);
      const spec = ARCHETYPES[key];
      const hex = PAINT[Math.floor(r() * PAINT.length)];
      const matte = r() < 0.25;
      const jx = (r() - 0.5) * 0.22;
      const jyaw = (r() - 0.5) * 0.05;
      const pz = z - spec.len * 0.5;
      const step = spec.len + 0.6 + r() * 1.15;
      if (!inIntersection(row.x, pz, spec.len * 0.5)) {
        const v = makeVehicle(key, hex, { parked: true, variant: matte ? 'matte' : null });
        placeVehicle(v, row.x + jx, pz, row.yaw + jyaw);
        S.scene.add(v.group);
        n++;
      }
      z -= step;
    }
  }
  console.log(`${TAG} ${n} parked vehicle(s)`);
}

/**
 * Parked cars on every OTHER street in the district.
 *
 * `spawnParked` above fills the two hero-street kerbs and nothing else, which
 * is why 59 vehicles all sat inside x -6..6. One street over there was not a
 * car in the city. This walks the terrain's own street list and parks a capped
 * budget of cars along the remaining kerbs, nearest the origin first — a cap,
 * because a car is a real mesh group and the kerb length of the district is
 * 5.5 km, which at hero-street density would be six hundred of them.
 */
function spawnDistrictParked(ctx, budget = 48, perStreet = 8) {
  const t = S.terrain;
  const streets = t && Array.isArray(t.streets) ? t.streets : null;
  if (!streets) {
    // Loud, because the failure mode is silent and looks like a design choice:
    // 59 cars on the hero street and not one anywhere else in the district.
    console.warn(`${TAG} no terrain street list at spawn time — the rest of the `
      + 'district gets no parked cars. (Terrain sorts first alphabetically, so this '
      + 'means it published late or published a different shape.)');
    return 0;
  }
  const r = S.rng;
  // where spawnParked already put cars: the hero kerbs from z=-7 to z=-150
  const heroDone = (x, z) => Math.abs(x - S.lanes.centerX) < 12 && z < 36 && z > -158;

  // One bucket of candidate kerb slots PER STREET, in along-street order.
  const perStreetSlots = new Map();
  for (const s of streets) {
    if (!Number.isFinite(s.line) || !Number.isFinite(s.halfRoad)) continue;
    const isNS = s.axis === 'z';
    const parkEdge = Number.isFinite(s.parkEdge) ? s.parkEdge : s.halfRoad - 2.4;
    const off = parkEdge + 1.15;
    const a0 = s.from + 14, a1 = s.to - 14;
    const id = s.id || `${s.axis}${s.index}`;
    const bucket = [];
    for (const sd of [-1, 1]) {
      for (let a = a0 + r() * 14; a < a1; a += 15 + r() * 16) {
        const x = isNS ? s.line + sd * off : a;
        const z = isNS ? a : s.line + sd * off;
        if (heroDone(x, z)) continue;
        if (inIntersection(x, z, 3.0)) continue;      // never on a crosswalk
        // Parked with the flow: +X half of a NS street heads north (-Z), the
        // +Z half of an EW street heads east (+X).
        const yaw = isNS ? (sd > 0 ? Math.PI : 0) : (sd > 0 ? Math.PI / 2 : -Math.PI / 2);
        bucket.push({ x, z, yaw, a, id });
      }
    }
    // Sorted ALONG the street, not by side: the floor below strides this list,
    // and a list ordered side-then-along makes that stride cover each side's
    // first half and neither side's far end.
    bucket.sort((a, b) => a.a - b.a);
    if (bucket.length) perStreetSlots.set(id, bucket);
  }

  /* A GUARANTEED FLOOR PER STREET, SPREAD ALONG THE WHOLE STREET.
   *
   * This used to sort every slot in the district by distance from the origin
   * and take them nearest-first under a per-street cap. The cap bought each
   * street some cars — but nearest-first spent all of them on the one end of
   * the street closest to the origin, so z = -394 ended up with zero vehicles
   * over its entire 200 m and z = -318 with one. A street is not "served" by
   * cars parked on its far corner.
   *
   * So: deal `floor` slots to every street, STRIDED across that street's own
   * slot list, before anything is dealt twice. Whatever budget is left over
   * then goes nearest-the-origin-first, which keeps the camera's own blocks
   * dense. A car is ~2 meshes and the kerb length of the district is 5.5 km,
   * which at hero-street density would be six hundred of them — hence a
   * budget at all. */
  const chosen = [];
  const taken = new Set();
  const ids = [...perStreetSlots.keys()];
  const floor = Math.max(1, Math.min(perStreet, Math.floor(budget / Math.max(1, ids.length))));
  for (const id of ids) {
    const bucket = perStreetSlots.get(id);
    const k = Math.min(floor, bucket.length);
    for (let i = 0; i < k; i++) {
      const idx = Math.floor(((i + 0.5) * bucket.length) / k);
      const key = `${id}#${Math.min(idx, bucket.length - 1)}`;
      if (taken.has(key)) continue;
      taken.add(key);
      chosen.push(bucket[Math.min(idx, bucket.length - 1)]);
    }
  }
  const rest = [];
  for (const id of ids) {
    const bucket = perStreetSlots.get(id);
    for (let i = 0; i < bucket.length; i++) {
      if (taken.has(`${id}#${i}`)) continue;
      rest.push({ ...bucket[i], key: `${id}#${i}`, d: bucket[i].x ** 2 + (bucket[i].z + 40) ** 2 });
    }
  }
  rest.sort((a, b) => a.d - b.d);
  const used = new Map();
  for (const id of ids) used.set(id, floor);
  for (const p of rest) {
    if (chosen.length >= budget) break;
    const k = used.get(p.id) || 0;
    if (k >= perStreet) continue;
    used.set(p.id, k + 1);
    chosen.push(p);
  }

  let n = 0;
  for (const p of chosen) {
    const key = pickArchetype(r);
    const hex = PAINT[Math.floor(r() * PAINT.length)];
    const v = makeVehicle(key, hex, { parked: true, variant: r() < 0.25 ? 'matte' : null });
    placeVehicle(v, p.x + (r() - 0.5) * 0.2, p.z, p.yaw + (r() - 0.5) * 0.04);
    S.scene.add(v.group);
    n++;
  }
  console.log(`${TAG} ${n} parked vehicle(s) on the rest of the district `
    + `(floor ${floor}/street over ${ids.length} streets)`);
  return n;
}

/**
 * MOVING traffic on the streets that are not the hero street.
 *
 * `spawnTraffic` above drives `S.lanes`, which `adoptStreets` fills from the
 * ONE street nearest x = 0 — so by construction every moving car in the city
 * was on the hero street, and the six east-west streets and two perimeter
 * north-south streets were paved corridors with nothing alive on them. These
 * cars are driven by the same lane-graph agents as everything else — the only
 * thing this function decides is WHERE they start.
 *
 * Deliberately sparse: two per street, one each way. A quiet cross street with
 * two cars moving on it reads as a city; the same street with twelve reads as a
 * freeway, and every car is real geometry the frame has to pay for.
 */
function spawnCrossTraffic(ctx, perStreet = 2) {
  const t = S.terrain;
  const streets = t && Array.isArray(t.streets) ? t.streets : null;
  if (!streets) return 0;
  const r = S.rng;
  const heroX = S.lanes.centerX;
  let n = 0;
  for (const s of streets) {
    if (!Number.isFinite(s.line) || !Array.isArray(s.lanes) || s.lanes.length < 2) continue;
    if (s.axis === 'z' && Math.abs(s.line - heroX) < 1) continue;   // hero street is spawnTraffic's
    const axis = s.axis === 'z' ? 'z' : 'x';
    const from = s.from + 16, to = s.to - 16;
    if (to - from < 60) continue;
    for (let i = 0; i < perStreet; i++) {
      const l = s.lanes[i % s.lanes.length];
      if (!Number.isFinite(l.offset)) continue;
      const key = pickArchetype(r);
      const hex = PAINT[Math.floor(r() * PAINT.length)];
      const v = makeVehicle(key, hex, {});
      const speed = 9.5 + r() * 4.5;
      const jitter = (r() - 0.5) * 0.3;
      const a0 = from + (to - from) * ((i + 0.5) / perStreet) + (r() - 0.5) * 40;
      const along = Math.max(from, Math.min(to, a0));
      // Seat it on the lane graph at the point it would have stood on. Which
      // lane, and therefore which way it faces, is the graph's answer now —
      // `nearestEdge` is total, so it always has one.
      const x = axis === 'z' ? s.line + l.offset : along;
      const z = axis === 'z' ? along : s.line + l.offset;
      if (!addDriver(v, x, z, { speed, jitter })) {
        placeVehicle(v, x, z, 0);
        S.scene.add(v.group);
      }
      n++;
    }
  }
  console.log(`${TAG} ${n} moving vehicle(s) on the cross streets`);
  return n;
}

/* ========================================================= driving the graph */

/**
 * Seat a vehicle on the lane graph and hand it to the driver system.
 *
 * `x, z` is where the spawner WANTED it; `nearestEdge` is total, so the graph
 * always has an answer, and the vehicle ends up in the correct lane of that
 * street facing the way that lane travels. Returns false only when there is no
 * graph at all, in which case the caller leaves the car standing.
 *
 * NO rng() DRAWS IN HERE. Every colour, archetype and kerb slot in the city
 * comes off S.rng in call order, so one extra draw on this path reshuffles the
 * whole street and every preset frame with it. The per-driver speed multiplier
 * is hashed from the spawn point instead — deterministic, and free.
 */
function addDriver(v, x, z, opts = {}) {
  if (!S.traffic) return false;
  const h = Math.abs(Math.sin(x * 12.9898 + z * 78.233) * 43758.5453) % 1;
  const a = S.traffic.add(v, x, z, {
    speed: opts.speed,
    jitter: opts.jitter || 0,
    // A street where every car does exactly the posted limit reads as a
    // conveyor belt. +-10% is enough to break the lockstep without anybody
    // visibly speeding.
    limitScale: 0.9 + h * 0.2,
    wheelbase: wheelbaseOf(v),
    rng: S.aiRng,
  });
  if (!a) return false;
  if (opts.speed != null) a.speed = Math.min(opts.speed, a.cruise);
  v.dynamic = true;
  const p = a.pose();
  placeVehicle(v, p.x, p.z, p.yaw);
  S.scene.add(v.group);
  S.moving.push(v);
  return true;
}

/** Front-to-rear axle distance, straight off the body's own wheel positions. */
function wheelbaseOf(v) {
  if (!v.wheels || v.wheels.length < 2) return 2.6;
  let lo = Infinity, hi = -Infinity;
  for (const w of v.wheels) { if (w.z < lo) lo = w.z; if (w.z > hi) hi = w.z; }
  return Math.max(1.6, hi - lo);
}

/**
 * WHAT THE AI CAN SEE THAT IS NOT ANOTHER CAR.
 *
 * The driver's own cone handles vehicles — it reads their positions directly.
 * This is the other half, and it is the answer to "AI cars collide with
 * nothing at all": a short forward probe into the collision world, which is
 * where the pedestrians, the player on foot and every static footprint in the
 * city live. Returns metres of clear road ahead, or Infinity.
 *
 * Two probes, because the two hazards want different rules:
 *
 *   ACTORS   masked to MASK_ACTOR so it sees peds and the player and NOT the
 *            parked rows, out to a speed-scaled distance. A car brakes for a
 *            body in the road.
 *   STATICS  short, narrow, and only where terrain says there is road. The
 *            kerbs of this city are lined with poles, bins and news racks that
 *            a wide static probe would brake for at every corner; what this is
 *            actually for is the barricades that close the district and
 *            anything a builder drops in the carriageway.
 *
 * The collision service belongs to 70-gameplay, which sorts AFTER this module,
 * so it arrives via registry.on() and stays null until it does. Null means "no
 * sensor", never "clear".
 *
 * ONE THING TO KNOW ABOUT THE ACTOR HALF. 70-gameplay refills the dynamic
 * broad phase inside its own update, and that update is a hard no-op until the
 * first real input — which is what keeps every preset frame inert. So in a
 * screenshot run, and in any harness that never presses a key, there are ZERO
 * actor dynamics registered and this probe cannot hit anything. That is not a
 * bug in either module and it is not worth working around: nothing is moving
 * in a screenshot either. It does mean a headless run that measures "how often
 * does traffic brake for a pedestrian" and does not wake gameplay first will
 * measure zero and be measuring nothing.
 *
 * Measured with gameplay awake, a pedestrian pinned 9 m in front of a car
 * doing 9.1 m/s: the probe fires and the car stops 4.4 m short of it. With
 * gameplay asleep the same car passes within 0.98 m still doing 4.3 m/s.
 *
 * The STATIC half needs no such thing — footprints are in the grid from the
 * moment the world is built.
 */
const MASK_ACTOR = 2;          // 70-gameplay/collision.js — peds and the player

function trafficSensor(a, pose) {
  const c = S.collide;
  if (!c || !c.enabled || a.speed < 0.5) return Infinity;
  const v = a.v;
  const y = v.group.position.y;
  const sy = Math.sin(pose.yaw), cy = Math.cos(pose.yaw);
  const front = a.half + 0.9;
  S.sensed.calls++;

  /* 70-gameplay refills the dynamic broad phase in ITS update, which runs
     after ours, so these probes read last frame's actor positions. At 1/60 s a
     pedestrian has moved under 2 cm; the probe reach is metres. */
  const reach = Math.min(13, 3.4 + a.speed * 1.3);
  for (let i = 0; i < 4; i++) {
    const d = front + (reach - front) * (i / 3);
    if (c.overlaps(pose.x + sy * d, pose.z + cy * d, 1.05,
      { mask: MASK_ACTOR, statics: false, self: v })) {
      S.sensed.actor++;
      if (d < S.sensed.nearestActor) S.sensed.nearestActor = d;
      return d - a.half;
    }
  }

  const sReach = Math.min(9, 2.8 + a.speed * 0.7);
  const road = S.terrain && typeof S.terrain.isRoad === 'function' ? S.terrain.isRoad : null;
  for (let i = 0; i < 3; i++) {
    const d = front + (sReach - front) * (i / 2);
    const px = pose.x + sy * d, pz = pose.z + cy * d;
    if (road && !road(px, pz)) continue;
    if (c.overlaps(px, pz, 0.85,
      { mask: 0, statics: true, yLo: y + 0.35, yHi: y + 1.25 })) {
      S.sensed.static++;
      return d - a.half;
    }
  }
  return Infinity;
}

/**
 * The traffic frame.
 *
 * This used to move cars in z only, flip their yaw between 0 and PI, and
 * teleport them back to the far end of a fixed window when they ran out of
 * street. There is no wrapping here and no window: an agent that reaches the
 * end of its lane takes a turn, and the district's outermost edges only turn
 * back inward, so nothing can leave and nothing has to be put back.
 */
function tickTraffic(dt) {
  const T = S.traffic;
  if (!T) return;
  if (S.signals) S.signals.step(dt);
  /* ONLY A CAR WITH SOMEBODY IN IT IS "THE HERO".
   *
   * traffic.js gives `extra.hero` privileges no other vehicle has: it obeys no
   * signal, it is never timed out as a stalled agent, and — the dangerous one —
   * it CLAIMS THE JUNCTION BOX IT SITS IN, unconditionally and forever
   * (heroBusy, traffic.js ~767). That is correct for a player bearing down on a
   * crossing and catastrophic for a car they parked in one and walked away
   * from: it is commit a18c03b's burning wrecks again, a box no phase can ever
   * clear, and traffic.js's own note is that two of those stop the district
   * permanently.
   *
   * An abandoned car is not a player, it is furniture. Passing null drops it
   * back onto the ordinary blocker/pass path that already exists for the parked
   * rows. At boot nothing changes: the hero starts stationary at (3.21, -1.05),
   * 13 m from the nearest node against a 10.9 m claim radius, and every other
   * use of `extra.hero` is gated on |speed| > 0.5 or is a no-op for a vehicle
   * that is already in `others`. */
  T.step(dt, S.vehicles, { hero: S.seated ? S.hero : null, sensor: trafficSensor });
  for (const a of T.agents) {
    const v = a.v;
    const p = a.pos || a.pose();
    v.spin -= (a.speed * dt) / v.spec.tyre;
    placeVehicle(v, p.x, p.z, p.yaw);
  }
}

/* ================================================================== wrecks */

function spawnWrecks(ctx) {
  const r = S.rng;
  const smoke = smokeTexture();
  const flame = flameTexture();
  /* NOT IN THE JUNCTION. These two sat at z = -9.8 and -17.2, and the crossing
   * at (0, -14) has a 7.4 m half-box — so both burnt-out cars were parked
   * INSIDE the signalised intersection, permanently. That is the precise thing
   * traffic.js's own `firstOn` comment says seizes a district ("a car that
   * enters an intersection on green and then finds the far side full stops IN
   * THE BOX ... two of those and nothing in the district moves again"), except
   * that a wreck never leaves. Measured on the build before this phase: six AI
   * cars queued dead behind them on the z = -14 carriageway, motionless for up
   * to 142 s of a 190 s run, with the whole east approach stacked from x = 7 to
   * x = 39. No driver behaviour can route round a junction that is blocked in
   * every phase; the fix belongs where the wrecks are placed.
   *
   * They move to the far side of the crossing, keeping their spacing and their
   * yaws, and straddle the street instead of stacking in one lane: one on the
   * southbound side at z = -23.2, one on the northbound side 7.4 m further on.
   * Each blocks one lane, on opposite sides, with room to be passed one at a
   * time — which is the difference between an obstacle and a road closure.
   *
   * The frame is better for it, not worse. The two columns now stand clear of
   * the plane tree that used to swallow the near one, they read as two separate
   * fires rather than one smear, and the crossing and its wet crosswalk sit in
   * the foreground with the flames reflected down the asphalt. */
  const spots = [
    { x: S.lanes.centerX - 2.8, z: -23.2, yaw: Math.PI * 0.82, key: 'coupe', scale: 1.05 },
    { x: S.lanes.centerX + 5.4, z: -30.6, yaw: Math.PI * 1.26, key: 'sedan', scale: 0.92 },
  ];
  for (const s of spots) {
    const v = makeVehicle(s.key, 0x14120f, { variant: 'burnt', flatTyres: true });
    placeVehicle(v, s.x, s.z, s.yaw, 0.035 * (r() - 0.5));
    S.scene.add(v.group);

    const scorch = new THREE.Mesh(
      new THREE.PlaneGeometry(11 * s.scale, 11 * s.scale),
      new THREE.MeshBasicMaterial({
        map: scorchTexture(), color: 0x000000, transparent: true,
        opacity: 0.72, depthWrite: false, fog: true,
      }),
    );
    scorch.rotation.x = -Math.PI / 2;
    scorch.position.set(s.x, S.ground.heightAt(s.x, s.z) + 0.012, s.z);
    scorch.renderOrder = 0;
    S.scene.add(scorch);

    const fire = new FireColumn({
      origin: new THREE.Vector3(s.x, S.ground.heightAt(s.x, s.z) + 0.5, s.z),
      flameTex: flame, smokeTex: smoke, rng: r, scale: s.scale,
      wind: new THREE.Vector3(0.62, 0, -0.22),
    });
    S.scene.add(fire.group);
    S.fires.push(fire);
  }
  // Pre-warm so the column is already tall on frame one — a screenshot is taken
  // half a second after boot and an unwarmed plume is just a puff at the bumper.
  for (let i = 0; i < 300; i++) for (const f of S.fires) f.step(1 / 45);
  console.log(`${TAG} ${S.fires.length} burning wreck(s)`);
}

/* ============================================================== chase rig */

/**
 * Yaw-only follow frame. Using the hero's full transform would drag the camera
 * through the car's pitch and roll, so cresting an SF hill would swing the
 * horizon; a chase rig tracks heading and height only.
 */
const _ONE = new THREE.Vector3(1, 1, 1);
function heroFrame(m) {
  const h = S.hero;
  S.tmp.e.set(0, h.yaw, 0, 'YXZ');
  S.tmp.q.setFromEuler(S.tmp.e);
  return m.compose(h.group.position, S.tmp.q, _ONE);
}

/**
 * Chase camera. Seeded from the preset so frame zero is byte-identical to the
 * host framing, and completely inert until a key is pressed.
 */
function makeChaseRig(ctx) {
  const cam = ctx.camera;
  const rig = {
    engaged: false,
    keys: Object.create(null),
    offset: new THREE.Vector3(),
    lookOffset: new THREE.Vector3(),
    pos: cam.position.clone(),
    look: new THREE.Vector3().fromArray(ctx.preset.camera.lookAt),
  };

  const onKey = (down) => (e) => {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (!['w', 'a', 's', 'd', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'Shift'].includes(k)) return;
    rig.keys[k] = down;
    if (down && !rig.engaged) engage();
    e.preventDefault();
  };

  function engage() {
    rig.engaged = true;
    /* THIS RIG IS ONLY A SEAT WHILE IT STILL OWNS THE CAR.
     *
     * It drives the car itself when 70-gameplay is absent or has not claimed the
     * wheel yet, so engaging is a seat like any other — but `disabled` is set by
     * releaseChaseRig() the moment gameplay takes over, and from then on this
     * function must not claim anything.
     *
     * Unguarded it is a live deadlock, not a tidiness point. The keydown
     * listener below is on `window` and never comes off; takeWheel() clears
     * `engaged` when the player switches cars; so a player who takes a second
     * car, gets out, and presses W ON FOOT re-enters here and sets seated on an
     * ABANDONED car. tickTraffic would then hand that car to traffic.js as the
     * hero for the rest of the session, and a hero claims the junction box it
     * sits in for ever — commit a18c03b's wrecks, three key presses from the
     * pavement. */
    if (!rig.disabled) S.seated = true;
    const hero = S.hero;
    if (!hero) return;
    // Freeze the *current* camera relationship so engaging cannot snap: whatever
    // the preset framing was on frame zero is exactly what the rig starts from.
    const inv = heroFrame(S.tmp.m).invert();
    rig.offset.copy(cam.position).applyMatrix4(inv);
    rig.lookOffset.copy(rig.look).applyMatrix4(inv);
    console.log(`${TAG} chase camera engaged from preset framing`);
  }

  addEventListener('keydown', onKey(true));
  addEventListener('keyup', onKey(false));
  return rig;
}

/**
 * One integration step of the hero car from an abstract command, with no camera
 * side effects. Split out of tickChase so that 70-gameplay — which owns the
 * unified foot/vehicle control scheme — can drive the same physics and the same
 * wheel pool in every preset, not just `kind === 'chase'`.
 *
 *   cmd = { throttle: -1..1, steer: -1..1, brake: 0|1, boost: bool }
 */
function driveHero(cmd, dt) {
  const hero = S.hero;
  if (!hero) return;
  const throttle = cmd.throttle || 0;
  const steer = cmd.steer || 0;
  const brake = cmd.brake ? 1 : 0;

  const maxSpeed = cmd.boost ? 46 : 33;
  hero.speed += throttle * (throttle > 0 ? 11 : 16) * dt;
  hero.speed *= 1 - (0.45 + brake * 3.2) * dt;
  hero.speed = clamp(hero.speed, -9, maxSpeed);

  const grip = clamp(Math.abs(hero.speed) / 9, 0, 1);
  hero.yaw += steer * 1.35 * dt * grip * Math.sign(hero.speed || 1);
  // The AI's front wheels steer into their corners; the player's would have
  // stayed dead straight through every one of his. Same pool, same field.
  hero.steer = (hero.steer || 0) + (steer * 0.52 - (hero.steer || 0)) * Math.min(1, 12 * dt);
  const x = hero.x + Math.sin(hero.yaw) * hero.speed * dt;
  const z = hero.z + Math.cos(hero.yaw) * hero.speed * dt;
  hero.spin -= (hero.speed * dt) / hero.spec.tyre;
  placeVehicle(hero, x, z, hero.yaw);
}

/* ============================================================== possession */

/**
 * Promote any vehicle to player-driven.
 *
 * This is the whole of "make driving any car possible". Every driving path in
 * the project already dereferences `S.hero` at CALL time — driveHero, heroFrame,
 * place(), and the four hero* accessors — so possession is one field, repointed.
 * No call site in 70-gameplay has to change to follow it.
 *
 * EVICTION. If the car has an AI driver it is taken off the lane graph here,
 * before the player's first frame of control. What the agent leaves behind is
 * deliberately everything the car already had:
 *
 *   - `v.speed` was written by stepAgent last frame and is not touched, so a
 *     car boosted at 12 m/s is still doing 12 m/s on the frame you take it. The
 *     alternative — zeroing it — is a hand-brake the player never pulled.
 *   - `v.x / v.z / v.yaw` are not touched either. Yanking an agent off mid-edge
 *     must not snap the car to a lane centre or a node; it stays exactly where
 *     the last frame put it, mid-corner if that is where you caught it.
 *   - the agent is spliced out of `agents` AND out of the `agentOf` map, so
 *     nothing is left steering a car you are sitting in, and it comes out of
 *     `S.moving` (spliced in place — that array is published by reference).
 *
 * Returns `{ v, evicted }`. `evicted` is the wanted-level signal: true means
 * this car had somebody in it. It is the caller's business what that costs.
 */
function takeWheel(v) {
  if (!v || !v.spec) return null;
  if (v.drivable === false) return null;
  const prev = S.hero;
  let evicted = false;

  if (S.traffic) {
    const a = S.traffic.remove(v);
    if (a) {
      evicted = true;
      // stepAgent's last write already left v.speed === a.speed; assigning it
      // again costs nothing and makes the momentum contract explicit rather
      // than an inherited side effect of another module's frame order.
      v.speed = a.speed;
    }
  }
  const mi = S.moving.indexOf(v);
  if (mi >= 0) S.moving.splice(mi, 1);

  v.dynamic = true;
  S.hero = v;
  S.seated = true;
  // The rig's cached offset was measured against the OLD car's frame. Left
  // alone, taking a second car swings the camera by the difference between the
  // two. 70-gameplay reseeds its own chase cam in seatPlayer(); this is the
  // same reset for the preset-owned rig.
  if (S.rig && S.rig.engaged && !S.rig.disabled && prev !== v) S.rig.engaged = false;
  console.log(`${TAG} took the wheel of ${v.key}${evicted ? ' (EVICTED its driver)' : ' (parked)'} `
    + `at ${v.x.toFixed(1)}, ${v.z.toFixed(1)} — speed ${v.speed.toFixed(1)} m/s`);
  return { v, evicted };
}

/**
 * Drop the current car where it stands.
 *
 * It keeps its pose, it keeps its box in the collision world (70-gameplay's
 * syncDynamic adds EVERY entry of `vehicles.all` as a solid, so an abandoned car
 * is an obstacle with no work from here), and it does NOT get an AI driver back.
 * Handing a stolen car back to the lane graph would drive it away from under the
 * player who just parked it, and re-seating it on the nearest edge is exactly
 * the teleport takeWheel refuses to do.
 *
 * `S.hero` deliberately stays pointing at it — see the S.hero comment.
 */
function releaseWheel() {
  const v = S.hero;
  S.seated = false;
  if (!v) return null;
  // A car left in gear would keep rolling: driveHero is no longer integrating
  // it, so its speed would be a stale number every reader still believes.
  v.speed = 0;
  v.steer = 0;
  writeWheels(v);
  S.wheels.flush();
  console.log(`${TAG} left ${v.key} at ${v.x.toFixed(1)}, ${v.z.toFixed(1)} — `
    + 'stays put, stays solid, no driver');
  return v;
}

function tickChase(ctx, dt) {
  const rig = S.rig;
  // `disabled` is set by 70-gameplay when it takes the wheel, so the two never
  // integrate the same car twice in one frame.
  if (!rig || rig.disabled || !rig.engaged) return;   // hard no-op until live input
  const hero = S.hero;
  if (!hero) return;
  const k = rig.keys;
  driveHero({
    throttle: (k.w || k.ArrowUp ? 1 : 0) - (k.s || k.ArrowDown ? 1 : 0),
    steer: (k.a || k.ArrowLeft ? 1 : 0) - (k.d || k.ArrowRight ? 1 : 0),
    brake: k[' '] ? 1 : 0,
    boost: !!k.Shift,
  }, dt);

  const cam = ctx.camera;
  const f = heroFrame(S.tmp.m);
  const want = S.tmp.v.copy(rig.offset).applyMatrix4(f);
  const wantLook = S.tmp.v2.copy(rig.lookOffset).applyMatrix4(f);
  const a = 1 - Math.exp(-6.5 * dt);
  cam.position.lerp(want, a);
  rig.look.lerp(wantLook, 1 - Math.exp(-9 * dt));
  cam.lookAt(rig.look);
}

/* ================================================================== install */

/**
 * 00-placeholder ("DELETE ME once real pieces land") drops a 1.75m red marker box
 * at the on-foot anchor — which is exactly where the chase preset parks the hero
 * car, so it renders *through* the bodywork in every chase-day screenshot. The
 * terrain piece already hides that module's ground slabs for the same reason.
 *
 * Matched by its exact box dimensions AND its exact colour AND the presence of
 * the `placeholder` registry key, so this cannot touch another builder's mesh.
 * Nothing is disposed or removed — one `visible = false`, loudly logged.
 */
function hidePlaceholderMarker(ctx) {
  if (!ctx.registry.has('placeholder')) return;
  let hidden = 0;
  ctx.scene.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.parameters || !o.material) return;
    const p = o.geometry.parameters;
    if (p.width !== 0.55 || p.height !== 1.75 || p.depth !== 0.35) return;
    if (!o.material.color || o.material.color.getHex() !== 0xd9452f) return;
    o.visible = false;
    hidden++;
  });
  if (hidden) {
    console.warn(`${TAG} hid ${hidden} placeholder marker box(es) standing inside the hero car. `
      + 'Foundation should delete src/modules/00-placeholder.js.');
  }
}

/* =================================================================== navgraph
 *
 * The directed lane graph, published as registry 'navgraph'; the signal phase
 * clock, published as registry 'signals'; and the driver system that consumes
 * both. Every moving car in the city runs on these three.
 *
 * Built from terrain, not from S.lanes: S.lanes is the hero street's local
 * layout, the graph is the whole district. Wrapped so a terrain shape this
 * doesn't understand costs the city its navigation, not its 129 vehicles.
 */
function publishNavGraph(registry, terrain) {
  if (S.navgraph || !terrain) return;
  try {
    const g = buildLaneGraph(terrain);
    if (!g.nodes.length || !g.edges.length) throw new Error('empty graph');
    S.navgraph = g;
    registry.set('navgraph', g);
    const st = g.stats();
    console.log(`${TAG} navgraph — ${st.nodes} nodes, ${st.edges} lane edges, ${st.turns} turns `
      + `(${st.straight} straight / ${st.left} left / ${st.right} right / ${st.uturn} u-turn)`);

    /* ---- signals ------------------------------------------------------ */
    const sig = buildSignals(g, terrain);
    S.signals = sig;
    registry.set('signals', sig);
    console.log(`${TAG} signals — ${sig.nodes.length} crossings on a ${sig.cycle.toFixed(1)} s cycle `
      + `(${sig.timings.greenNS}s NS / ${sig.timings.greenEW}s EW green, ${sig.timings.amber}s amber, `
      + `${sig.timings.allRed}s all-red), green-waved north at 9 m/s. Phase clock owned here.`);

    /* ---- the drivers -------------------------------------------------- */
    /* `onRoad` gates the pass manoeuvre — the one thing in the driver that
       puts a car outside its own lane. traffic.js takes no registry and no
       terrain, so the query goes in as a callback alongside `signals`. Wrapped:
       a terrain that throws must cost the city its overtakes, not its cars. */
    const isRoad = terrain && typeof terrain.isRoad === 'function' ? terrain.isRoad : null;
    S.traffic = createTraffic(g, {
      rng: S.aiRng,
      signals: sig,
      onRoad: isRoad ? (x, z) => { try { return !!isRoad(x, z); } catch { return false; } } : null,
    });
  } catch (err) {
    console.warn(`${TAG} lane graph build failed — navigation unavailable`, err);
  }
}

export function install(ctx) {
  const { scene, THREE: T, registry, preset } = ctx;
  S.installed = true;
  S.scene = scene;
  S.preset = preset;
  S.rng = ctx.rng.fork('50-vehicles-traffic');
  /* A SEPARATE STREAM FOR THE DRIVERS. Turn choices are drawn every time a car
     reaches a node, i.e. forever; sharing S.rng would make the colour of a
     parked car three blocks away depend on how many left turns had been taken
     by then. Forked, so it is still seeded and still reproducible. */
  S.aiRng = ctx.rng.fork('50-vehicles-traffic/ai');
  // Golden hour and later: everything on the street has its lights on. Ref 04 is
  // shot with the sun at ~6 degrees; ref 06 is well after sunset.
  S.lightsOn = !!preset.streetlights || preset.overcast > 0.75 || preset.sunElevation < 9;
  S.night = !!preset.streetlights || preset.sunElevation < 0;
  S.ground = makeGround();
  S.lanes = makeLanes();
  S.wheels = new WheelPool(scene, 640);
  hidePlaceholderMarker(ctx);

  // Terrain sorts before us alphabetically, so in practice this fires
  // synchronously, before anything is spawned. If it ever fires late we still
  // re-ground everything; only the lane layout would already be committed.
  registry.on('terrain', (t) => {
    S.terrain = t;
    const D = t && (t.district || (t.roadNetwork && t.roadNetwork.district));
    // 24 m clear of the kerb line at each end, so a car never wraps out of
    // existence on top of the barricade that closes the street.
    if (D && Number.isFinite(D.minZ)) S.wrap = { near: D.maxZ - 24, far: D.minZ + 24 };
    const hadGround = S.ground.adopt(t);
    let lanesOk = false;
    try { lanesOk = adoptStreets(t, S.lanes); } catch (err) {
      console.warn(`${TAG} terrain street adoption failed, keeping fallback lanes`, err);
    }
    if (lanesOk) {
      console.log(`${TAG} lanes from ${S.lanes.source}: `
        + S.lanes.lanes.map((l) => `${l.x.toFixed(2)}${l.dir < 0 ? '↓' : '↑'}`).join(' ')
        + ` | parking at ${S.lanes.parkRows.map((p) => p.x.toFixed(2)).join(' / ')}`);
    } else {
      console.warn(`${TAG} terrain published no usable street lanes — using the fallback layout`);
    }
    if (hadGround && S.vehicles.length) regroundAll();
    publishNavGraph(registry, t);
  });

  /* ---- hero ---------------------------------------------------------- */
  // Framing note: the chase preset puts the camera at (0, 2.62, 8.4) looking
  // down -Z. Ref 04 has the car dead centre with its roof just under the
  // horizon, which lands the rear bumper about 1.2m in front of the camera
  // origin — hence z = -1.05 for a 4.6m car.
  // The camera is hard-fixed on x = 0, so in the chase framing the hero has to
  // ride the inner edge of its lane: far enough right that the double-yellow
  // reads down its left flank (as in ref 04), near enough to centre that the
  // camera still looks like it is sitting behind the car.
  const heroLane = S.lanes.lanes.filter((l) => l.dir < 0).sort((a, b) => Math.abs(a.x) - Math.abs(b.x))[0]
    || { x: 1.05, dir: -1 };
  const heroX = preset.kind === 'chase' ? S.lanes.centerX + 1.05 : heroLane.x;
  S.hero = makeVehicle('coupe', 0x1b2028, { glow: 1 });
  S.hero.dynamic = true;
  S.hero.speed = 0;
  S.hero.yaw = Math.PI;
  placeVehicle(S.hero, heroX, -1.05, Math.PI);
  scene.add(S.hero.group);

  spawnTraffic(ctx);
  spawnParked(ctx);
  spawnDistrictParked(ctx);
  spawnCrossTraffic(ctx);
  if (preset.kind === 'combat') spawnWrecks(ctx);

  if (preset.kind === 'chase') S.rig = makeChaseRig(ctx);

  S.wheels.flush();

  registry.set('vehicles', {
    /* A GETTER, NOT A SNAPSHOT. `hero` used to be the one blessed car, captured
       here at install; readers that cached the object — tools/playtest.mjs reads
       `v.hero.group.position` — would have gone on watching the car you got out
       of. Resolving on every read is what makes every existing hero* call site
       follow possession without being rewritten. */
    get hero() { return S.hero; },
    /** Is anybody actually at the wheel? `hero` alone cannot answer this. */
    get seated() { return S.seated; },
    all: S.vehicles,
    moving: S.moving,
    lanes: S.lanes,
    heroPosition: () => S.hero.group.position.clone(),

    /* ---- possession ------------------------------------------------------
       Driving is a ROLE now. Any vehicle can hold it; exactly one does at a
       time; the AI driver of a car you take is evicted, not left steering. */
    /**
     * Promote `v` to player-driven. Returns `{ v, evicted }` — `evicted` is
     * true iff the car had an AI driver, which is the signal a wanted level is
     * raised from — or null if `v` cannot be driven (a burnt-out shell).
     */
    takeWheel(v) { const r = takeWheel(v); if (r) S.wheels.flush(); return r; },
    /** Drop the current car where it stands. It stays put and stays solid. */
    releaseWheel() { return releaseWheel(); },
    /**
     * Every vehicle a player could get into, nearest first, within `range` of
     * (x, z). Burnt-out shells are excluded. `occupied` is what taking it would
     * cost you. Distance is to the body centre — the caller owns its own
     * door-reach rule; this owns "what is a car and can it be driven".
     */
    drivableNear(x, z, range = 4) {
      const out = [];
      for (const v of S.vehicles) {
        if (v.drivable === false || !v.spec) continue;
        const d = Math.hypot(v.x - x, v.z - z);
        if (d > range) continue;
        out.push({ v, d, occupied: !!this.driverOf(v), speed: v.speed || 0 });
      }
      return out.sort((a, b) => a.d - b.d);
    },

    /* ---- control surface for 70-gameplay ----------------------------------
       The wheel pool is one InstancedMesh for the whole city, so a caller that
       moved hero.group directly would leave its tyres standing in the road.
       Everything below goes through placeVehicle()/flush() so the car, its
       ground conform and its wheels stay one object. */
    /** Integrate the hero one step. cmd = {throttle,steer,brake,boost}. */
    drive(cmd, dt) { driveHero(cmd, dt); S.wheels.flush(); },
    /** Teleport the hero (used to seat it on a lane after a respawn). */
    place(x, z, yaw) { placeVehicle(S.hero, x, z, yaw); S.wheels.flush(); },
    /** Current heading in the same convention as drive(): forward = (sin,0,cos). */
    heroYaw: () => S.hero.yaw,
    heroSpeed: () => S.hero.speed,
    /** Half-length / half-width, for door placement and enter-range tests. */
    heroSize: () => ({ len: S.hero.spec.len, wid: S.hero.spec.wid }),
    /** Hand the wheel to 70-gameplay: this module's own chase rig stands down. */
    releaseChaseRig() { if (S.rig) S.rig.disabled = true; },

    /* ---- the AI, for anything that wants to read or steer it ------------- */
    /** Every AI driver: { v, edge, s, phase, speed, turns, travelled, pose() }. */
    get drivers() { return S.traffic ? S.traffic.agents : []; },
    /** Turn-kind histogram and frame counters for the whole AI fleet. */
    get trafficStats() { return S.traffic ? S.traffic.stats : null; },
    /** What the collision-world probe caught: actor hits vs static hits. */
    get sensorStats() { return S.sensed; },
    /** The driver of a given vehicle, or null. O(1) — it is asked per frame now. */
    driverOf(v) { return S.traffic ? S.traffic.driverOf(v) : null; },

    /* ---- runtime spawning ------------------------------------------------ */
    /**
     * BUILD A VEHICLE AFTER INSTALL AND PUT IT ON THE ROAD.
     *
     * Every other spawner in this file runs once, inside install, off `S.rng`.
     * This is the other kind: a car that did not exist when the world was built.
     * 90-police is the caller — a pursuit unit cannot be seeded at boot, because
     * whether there is one at all is a question about something the player has
     * not done yet.
     *
     * DETERMINISM. It draws NOTHING from `S.rng`. Every colour, archetype and
     * kerb slot in the city comes off that one stream in call order, so a draw
     * here — made or not made depending on how the player is driving — would
     * reshuffle the whole district. The caller passes the colour it wants; the
     * per-driver speed multiplier is hashed from the spawn point, exactly as
     * `addDriver` does for the boot fleet.
     *
     * THE WHEEL POOL IS FINITE AND HAS NO FREE LIST. `WheelPool.alloc` only ever
     * moves forward and `write` silently drops a slot past `max`, so a car
     * spawned over the ceiling would render with no wheels and log nothing.
     * This refuses instead, loudly, and the caller is expected to recycle its
     * fleet rather than spawn a fresh car per event. `wheelBudget` is published
     * below so it can see the ceiling coming.
     *
     * opts: { key, hex, accent, variant, glow, parked, drive, speed, jitter,
     *         yaw, limitScale }
     *   drive:false  place it and leave it standing (no AI driver, no lane seat)
     *   yaw          only used when drive is false
     * Returns { v, driver } — `driver` is null for a parked spawn or when there
     * is no lane graph — or null if it could not be built.
     */
    spawn(x, z, opts = {}) {
      if (!S.installed) return null;
      if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
      const key = opts.key || 'sedan';
      const arche = ARCHETYPES[key];
      if (!arche) { console.warn(`${TAG} spawn: unknown archetype "${key}"`); return null; }
      const need = 4;                       // every archetype here is four-wheeled
      if (S.wheels.n + need > S.wheels.max) {
        console.warn(`${TAG} spawn refused: the wheel pool is full `
          + `(${S.wheels.n}/${S.wheels.max} used). Recycle a vehicle instead of spawning one.`);
        return null;
      }
      const v = makeVehicle(key, opts.hex != null ? opts.hex : 0xdfe2e4, {
        accent: opts.accent, variant: opts.variant, glow: opts.glow, parked: !!opts.parked,
      });
      let driver = null;
      if (opts.drive !== false) {
        if (addDriver(v, x, z, { speed: opts.speed, jitter: opts.jitter })) {
          driver = S.traffic.driverOf(v);
          if (driver && Number.isFinite(opts.limitScale)) driver.limitScale = opts.limitScale;
        }
      }
      if (!driver) {
        placeVehicle(v, x, z, Number.isFinite(opts.yaw) ? opts.yaw : 0);
        S.scene.add(v.group);
      }
      S.wheels.flush();
      console.log(`${TAG} spawned a ${key} at ${v.x.toFixed(1)}, ${v.z.toFixed(1)} `
        + `${driver ? 'with an AI driver' : 'standing'} — wheels ${S.wheels.n}/${S.wheels.max}`);
      return { v, driver };
    },
    /** How much of the shared wheel pool is spoken for. There is no free list. */
    get wheelBudget() { return { used: S.wheels.n, max: S.wheels.max, spare: S.wheels.max - S.wheels.n }; },
    /**
     * Put an AI driver back on a vehicle that has none — the other half of
     * `takeWheel`'s eviction, and what lets a caller recycle a car it spawned
     * rather than build a new one. Returns the driver, or null.
     */
    reseat(v, opts = {}) {
      if (!v || !S.traffic || S.traffic.driverOf(v)) return null;
      if (v === S.hero && S.seated) return null;         // not out from under the player
      if (!addDriver(v, v.x, v.z, opts)) return null;
      const a = S.traffic.driverOf(v);
      if (a && Number.isFinite(opts.limitScale)) a.limitScale = opts.limitScale;
      return a;
    },
    /**
     * TEST HOOK — run the traffic frame `secs` forward without waiting for it.
     *
     * The failure this exists for takes 130 s of simulated time to appear (a
     * car dies behind a parked obstacle only AFTER driving normally to reach
     * it), and a suite that has to sit through that in real time will not be
     * run. This is the SAME code path as `update()` — the same `tickTraffic`,
     * the same signal clock, the same collision sensor — stepped at 1/60 s and
     * never in one big step, because a large dt is a regime the driver has not
     * been measured in. It moves the world, so callers must expect it to; it is
     * inert unless somebody calls it.
     */
    advance(secs, step = 1 / 60) {
      const n = Math.max(0, Math.min(120000, Math.round(secs / step)));
      for (let i = 0; i < n; i++) tickTraffic(step);
      S.wheels.flush();
      return n * step;
    },
    /**
     * Send an AI car to a place. Falls back to wandering when it arrives.
     *
     * A HOOK, NOT A BEHAVIOUR: nothing in traffic uses it, every AI car wanders
     * on weighted turns. But it is no longer untested. Four cars sent to the
     * four corners of the district, 480-556 m of planned route each, all four
     * arrived — closest approach 1.1 / 1.3 / 2.2 / 4.6 m at t = 75 / 90 / 113 /
     * 73 s — and each dropped its route on arrival and went back to wandering,
     * which is this contract, not a failure.
     *
     * WHAT IT DOES NOT DO, for whoever wires up the pursuit. It plans ONCE. A
     * moving target needs it called again every frame, which is what it is
     * built for — `navgraph.route` caches on (from edge, to edge), so a target
     * drifting down one block is a cache hit and the plan does not flicker. And
     * `route(e, e)` returns a one-edge chain when the target is on the edge you
     * are already on, which is "you have arrived" and not a plan; the agent now
     * carries straight on rather than taking a random turn, but closing the
     * last few metres onto a target that is BEHIND you needs a loop the search
     * will not give you.
     */
    sendTo(v, x, z) {
      const a = this.driverOf(v);
      if (!a || !S.navgraph) return false;
      const r = S.navgraph.route(a.edge, { x, z });
      if (!r) return false;
      a.route = r;
      a.pickNext();
      return true;
    },
  });
  registry.set('traffic.lanes', S.lanes);

  /* 70-gameplay sorts after us, so the collision world does not exist yet.
     Until it arrives the AI drives on vehicle-to-vehicle sensing alone; a null
     service means "no sensor", never "the road is clear". */
  registry.on('collision', (c) => {
    S.collide = c;
    console.log(`${TAG} AI traffic wired to the collision world `
      + `(enabled=${c.enabled}) — peds, the player and static footprints are now `
      + 'things an AI car brakes for. The actor half is live only once gameplay '
      + 'is awake; see trafficSensor.');
  });

  console.log(`${TAG} installed — ${S.vehicles.length} vehicles, ${S.wheels.n} wheels, `
    + `lights=${S.lightsOn}, lanes=${S.lanes.source}, kind=${preset.kind}`);
}

function regroundAll() {
  for (const v of S.vehicles) placeVehicle(v, v.x, v.z, v.yaw);
  S.wheels.flush();
}

/* =================================================================== update */

export function update(ctx, dt) {
  if (!S.installed) return;
  const d = Math.min(dt, 0.05);
  tickTraffic(d);
  tickChase(ctx, d);
  if (S.rig && S.rig.engaged) writeWheels(S.hero);
  S.wheels.flush();
  for (const f of S.fires) f.step(d);
}

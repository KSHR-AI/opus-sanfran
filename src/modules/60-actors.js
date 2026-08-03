/**
 * 60-actors — the player character, sidewalk pedestrians, and (only when the
 * preset is an on-foot / combat one) the third-person camera rig.
 *
 * WHY THE FIGURE IS BUILT THE WAY IT IS
 *   In bar images 01/02/03 the character occupies 45-65% of the frame height, so
 *   the silhouette is the single loudest thing in the shot. Everything here is
 *   aimed at that: 1.81 m and 7.5 heads tall, a trapezius slope instead of a box
 *   top, separate jacket / tee / denim / shoe shells so the value breaks land on
 *   real garment edges, and a per-foot contact decal so the shoes sit ON the
 *   road rather than hover above it (see "ground contact" below — it is the one
 *   thing that separates a figure standing in a street from a sprite pasted over
 *   a photo of one).
 *
 * CAMERA CONTRACT
 *   The rig initialises from `ctx.preset.camera` and is a HARD NO-OP until real
 *   input arrives. Screenshots therefore always use exactly the preset framing;
 *   the character is placed to match the framing, never the other way round.
 *
 * DEBUG QUERY PARAMS
 *   ?actors=walk|run|cover|idle   force the player's locomotion state
 *   ?nodecal=1                    hide the ground contact decals (A/B the term)
 *
 * CONSUMES   registry 'terrain'        -> ground height  (optional)
 *            registry 'sidewalkPaths'  -> [{ a:[x,z], b:[x,z], width }] (optional)
 *            registry 'sky'            -> read-only, for the shadow report
 * PUBLISHES  registry 'player'  { group, position, heading, eye, actor }
 *            registry 'actors'  { player, peds, groundAt }
 */

import { makeSkeleton, buildGeometryKit } from '../lib/60-actors/body.js';
import { driveActor } from '../lib/60-actors/pose.js';
import {
  clothTexture, denimTexture, skinTexture, headTexture, hairTexture,
  shoeTexture, clothNormalMap, footContactTexture, FOOT_CONTACT_SIZE,
} from '../lib/60-actors/textures.js';

/* ------------------------------------------------------------------ state -- */

const S = {
  ready: false,
  THREE: null,
  scene: null,
  player: null,
  peds: [],
  groundAt: () => 0,
  rig: null,
  input: null,
  paths: null,
  footTex: null,
  footGeo: null,
  kind: 'onfoot',
  /** Set by 70-gameplay while the player is driving; see registry 'player'. */
  suspended: false,
};

/* ------------------------------------------------------------------ setup -- */

/** Where the feet must land so the figure sits in the frame the preset asked for. */
const FRAMING = {
  onfoot: { ndc: [-0.115, -0.885], heading: 0.10 },
  combat: { ndc: [0.150, -0.930], heading: -0.55 },
};

function anchorFromFraming(ctx, ndcX, ndcY) {
  const { THREE, camera } = ctx;
  camera.updateMatrixWorld();
  const p = new THREE.Vector3(ndcX, ndcY, 0.5).unproject(camera);
  const dir = p.sub(camera.position).normalize();
  const out = new THREE.Vector3(0, 0, -4);
  if (Math.abs(dir.y) < 1e-4) return out;
  let y = S.groundAt(0, 0);
  for (let i = 0; i < 4; i++) {
    const t = (y - camera.position.y) / dir.y;
    if (!(t > 0.2 && t < 200)) return out;
    out.copy(camera.position).addScaledVector(dir, t);
    y = S.groundAt(out.x, out.z);
  }
  out.y = y;
  return out;
}

function makeMaterials(ctx, rng) {
  const { THREE } = ctx;
  const cloth = clothTexture(THREE, rng, { base: '#c6c9cd' });
  const denim = denimTexture(THREE, rng);
  const normal = clothNormalMap(THREE, rng, 1.7);
  const shoe = shoeTexture(THREE, rng, '#98948d', '#e9e5dd');
  const shoeDark = shoeTexture(THREE, rng, '#57534e', '#a9a59d');
  const tones = ['#966f56', '#7d5941', '#523a2b'];
  const hairs = ['#241c17', '#171310', '#3a2a1c', '#4a4038'];
  const skinTex = tones.map((t) => skinTexture(THREE, rng, t));
  const headTex = tones.map((t, i) => headTexture(THREE, rng, t, hairs[i % hairs.length]));
  const hairTex = hairs.map((h) => hairTexture(THREE, rng, h));

  const clothMat = (color, rough = 0.94) => new THREE.MeshStandardMaterial({
    map: cloth, normalMap: normal, normalScale: new THREE.Vector2(0.55, 0.55),
    color: new THREE.Color(color), roughness: rough, metalness: 0, vertexColors: true,
  });

  return {
    cloth, denim, normal,
    jacket: clothMat,
    tee: (color) => new THREE.MeshStandardMaterial({
      map: cloth, normalMap: normal, normalScale: new THREE.Vector2(0.4, 0.4),
      color: new THREE.Color(color), roughness: 0.96, metalness: 0, vertexColors: true,
    }),
    denimMat: (color) => new THREE.MeshStandardMaterial({
      map: denim, normalMap: normal, normalScale: new THREE.Vector2(0.5, 0.5),
      color: new THREE.Color(color), roughness: 0.92, metalness: 0, vertexColors: true,
    }),
    skinMat: (i) => new THREE.MeshStandardMaterial({
      map: skinTex[i % skinTex.length], color: 0xffffff,
      roughness: 0.68, metalness: 0, vertexColors: true,
    }),
    headMat: (i) => new THREE.MeshStandardMaterial({
      map: headTex[i % headTex.length], color: 0xffffff,
      roughness: 0.62, metalness: 0, vertexColors: true,
    }),
    hairMat: (i) => new THREE.MeshStandardMaterial({
      map: hairTex[i % hairTex.length], color: 0xffffff,
      roughness: 0.90, metalness: 0, vertexColors: true,
    }),
    shoeMat: (dark, color) => new THREE.MeshStandardMaterial({
      map: dark ? shoeDark : shoe, color: new THREE.Color(color || 0xffffff),
      roughness: 0.66, metalness: 0, vertexColors: true,
    }),
  };
}

const OUTFITS = [
  // jacket        tee       denim     shoes             hair skin
  { j: 0x517470, t: 0xb8b3a7, d: 0xcfd0d8, s: [false, 0xffffff], hair: 0, skin: 0 },
  { j: 0x3d444e, t: 0xb8b2a6, d: 0x9aa2b4, s: [true, 0xdad6ce], hair: 1, skin: 1 },
  { j: 0x6c4438, t: 0xcfcabc, d: 0x8f97a8, s: [true, 0xc8c4bc], hair: 2, skin: 2 },
  { j: 0x8d8577, t: 0xc4bfb2, d: 0xc2c6d0, s: [false, 0xe6e2da], hair: 0, skin: 1 },
  { j: 0x2f3d52, t: 0xd8d4c8, d: 0xb0b6c4, s: [true, 0xb8b4ac], hair: 3, skin: 0 },
  { j: 0x5a5f4a, t: 0xa9a496, d: 0x8a92a4, s: [false, 0xd0ccc4], hair: 1, skin: 2 },
  { j: 0x99414a, t: 0xd2cec2, d: 0xa6aebe, s: [true, 0xcecac2], hair: 2, skin: 1 },
  { j: 0x46586b, t: 0xbfbaad, d: 0xcacfd8, s: [false, 0xdedad2], hair: 0, skin: 2 },
];

function createActor(ctx, kit, M, outfit) {
  const { THREE } = ctx;
  const group = new THREE.Group();
  const rig = makeSkeleton(THREE);
  group.add(rig.root);

  const parts = [
    ['jacket', M.jacket(outfit.j)],
    ['tee', M.tee(outfit.t)],
    ['denim', M.denimMat(outfit.d)],
    ['skin', M.skinMat(outfit.skin)],
    ['head', M.headMat(outfit.skin)],
    ['hair', M.hairMat(outfit.hair)],
    ['shoes', M.shoeMat(outfit.s[0], outfit.s[1])],
  ];
  const meshes = [];
  const identity = new THREE.Matrix4();
  for (const [key, mat] of parts) {
    const m = new THREE.SkinnedMesh(kit[key], mat);
    m.name = `actor-${key}`;
    m.castShadow = true;
    m.receiveShadow = true;
    m.frustumCulled = false;
    group.add(m);
    m.bind(rig.skeleton, identity);
    meshes.push(m);
  }

  return {
    group, meshes, bones: rig.byName, skeleton: rig.skeleton,
    speed: 0, stance: 'stand',
    anim: { phase: 0, blend: 0, seed: 0 },
    contacts: null,
  };
}

/* ----------------------------------------------------- ground contact ------ */
/*
 * WHY PER-FOOT AND NOT ONE PUCK
 *
 * Every daylight preset here puts the sun high (on-foot: 57deg elevation,
 * azimuth 152deg). That vector throws a standing 1.81 m figure's shadow only
 * 1.18 m, in the direction (-0.47, -0.88) — i.e. away from the camera and a
 * little left — so the body itself hides most of its own cast shadow and only a
 * sliver clears the left hip. Measured against a shadow-free render, that
 * sliver bottoms out at 0.22x the lit pavement and stops ~20 px short of the
 * shoes. Reference 01 has the same sun geometry and the same framing, and the
 * thing that sells the contact there is not the cast shadow, it is the hard
 * dark seam where the boot sole meets the road.
 *
 * A single body-sized decal cannot draw that seam: its centre sits under the
 * hips, never under either shoe, and it slides as one unit through the walk
 * cycle. So there is one decal per foot, driven from that foot's bones, and it
 * fades out as the sole lifts. Measured: the pavement pixel at the sole
 * junction goes from 0x7e6d5a (identical to pavement two metres away) to black,
 * and the darkening decays to nothing over ~6 cm.
 *
 * FADING A MULTIPLY DECAL. `opacity` is useless here: three's MultiplyBlending
 * is blendFunc(ZERO, SRC_COLOR), so the framebuffer ends up multiplied by the
 * fragment's rgb. Lowering alpha (premultiplied) drives that rgb toward 0 —
 * i.e. toward BLACK, not toward invisible. The only correct fade is to lerp the
 * multiplier toward white in the shader, which is what uStrength does.
 */
const CONTACT_VS = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const CONTACT_FS = `
uniform sampler2D uMap;
uniform float uStrength;
varying vec2 vUv;
void main() {
  float k = texture2D(uMap, vUv).r;      // linear transmission, 1 = untouched
  gl_FragColor = vec4(vec3(mix(1.0, k, uStrength)), 1.0);
}`;

function makeFootDecal(ctx) {
  const { THREE } = ctx;
  if (!S.footTex) {
    S.footTex = footContactTexture(THREE);
    // Plane authored in XY then laid flat: local +Y ends up along world -Z, so
    // mesh.rotation.y can just track the heel->toe heading.
    S.footGeo = new THREE.PlaneGeometry(FOOT_CONTACT_SIZE[0], FOOT_CONTACT_SIZE[1]);
    S.footGeo.rotateX(-Math.PI / 2);
  }
  const mat = new THREE.ShaderMaterial({
    uniforms: { uMap: { value: S.footTex }, uStrength: { value: 0 } },
    vertexShader: CONTACT_VS,
    fragmentShader: CONTACT_FS,
    blending: THREE.MultiplyBlending,
    // three refuses to set up MultiplyBlending without this flag. It only picks
    // the blend func — blendFuncSeparate(ZERO, SRC_COLOR, ZERO, SRC_ALPHA) —
    // and since this shader writes its own alpha of 1.0 and never premultiplies,
    // the framebuffer just gets dst.rgb *= src.rgb, which is what we want.
    premultipliedAlpha: true,
    transparent: true,        // route it into the transparent pass
    depthWrite: false,
    toneMapped: false,
    fog: false,
  });
  const m = new THREE.Mesh(S.footGeo, mat);
  m.renderOrder = 2;
  m.frustumCulled = false;
  if (S.noDecal) m.visible = false;
  return m;
}

/** Both foot decals for one actor, added straight to the scene (world space). */
function attachContacts(ctx, actor, scale = 1) {
  actor.contacts = [
    { side: 'L', mesh: makeFootDecal(ctx), foot: actor.bones.footL, toe: actor.bones.toeL },
    { side: 'R', mesh: makeFootDecal(ctx), foot: actor.bones.footR, toe: actor.bones.toeR },
  ];
  for (const c of actor.contacts) {
    c.mesh.scale.setScalar(scale);
    ctx.scene.add(c.mesh);
  }
}

function makePistol(ctx) {
  const { THREE } = ctx;
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color: 0x27292d, roughness: 0.38, metalness: 0.7 });
  // Slide + barrel run along the hand's local -Z (out past the thumb); the grip
  // hangs along -Y, which is the direction the fingers curl.
  const slide = new THREE.Mesh(new THREE.BoxGeometry(0.030, 0.042, 0.168), mat);
  slide.position.set(0, 0.010, -0.058);
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.100, 0.040), mat);
  grip.position.set(0, -0.050, 0.014);
  grip.rotation.x = -0.22;
  const guard = new THREE.Mesh(new THREE.BoxGeometry(0.020, 0.030, 0.008), mat);
  guard.position.set(0, -0.022, -0.030);
  g.add(slide, grip, guard);
  g.traverse((o) => { o.castShadow = true; });
  return g;
}

/* ------------------------------------------------------------------ paths -- */

/**
 * A WALKING LANE.
 *
 *   { axis, c, dir, from, to, hero }
 *
 * `axis` is the axis the walker travels ALONG — 'z' for a north-south street,
 * 'x' for an east-west one — and `c` is the fixed coordinate on the other axis,
 * i.e. which of the four sidewalk lines of that street this is. `from`..`to` is
 * the walkable span of that street, and the walker wraps inside it.
 *
 * The axis used to be implicit: every lane was `{ x, dir }`, the update loop
 * only ever integrated z, and it wrapped at the hard-coded literals 22 and
 * -150. That is why all thirty pedestrians in the city lived in one 22 x 113 m
 * box on the hero street — seeding one anywhere else made it walk the wrong
 * way down the wrong axis and then teleport back to the hero block.
 */
function defaultPaths() {
  // Fallback only — used if no terrain module ever publishes a street grid.
  return [
    { axis: 'z', c: -12.4, dir: 1, from: -150, to: 22, hero: true },
    { axis: 'z', c: -10.9, dir: -1, from: -150, to: 22, hero: true },
    { axis: 'z', c: 10.9, dir: 1, from: -150, to: 22, hero: true },
    { axis: 'z', c: 12.4, dir: -1, from: -150, to: 22, hero: true },
  ];
}

/**
 * Walking lanes down BOTH sidewalks of EVERY street in the district. Derived
 * from the terrain contract so pedestrians never end up strolling down the
 * middle of the road: `halfRoad` is the kerb line and `halfCorridor` the back
 * of the sidewalk.
 *
 * This used to pick the single street nearest x = 0 and return four lanes on
 * it. Ten streets, forty lanes now; `hero` marks the four that the on-foot
 * preset actually frames, so the seeder can still keep the camera's own block
 * populated instead of averaging the crowd away to nothing.
 */
function pathsFromTerrain(terrain) {
  const list = terrain && terrain.streets;
  if (!Array.isArray(list) || !list.length) return null;
  let heroLine = Infinity;
  for (const s of list) {
    if (s.axis === 'z' && Math.abs(s.line) < Math.abs(heroLine)) heroLine = s.line;
  }
  const out = [];
  for (const s of list) {
    if (!Number.isFinite(s.line) || !Number.isFinite(s.halfRoad)) continue;
    const halfC = Number.isFinite(s.halfCorridor) ? s.halfCorridor : s.halfRoad + 4.2;
    const inner = s.halfRoad + 1.15;
    const outer = s.halfRoad + (halfC - s.halfRoad) * 0.72;
    // The axis the walker travels along is the street's own axis; 8 m of inset
    // keeps them off the seawall parapet, the retaining wall and the hoarding.
    const axis = s.axis === 'z' ? 'z' : 'x';
    const from = (Number.isFinite(s.from) ? s.from : -150) + 8;
    const to = (Number.isFinite(s.to) ? s.to : 22) - 8;
    if (to - from < 30) continue;
    const hero = axis === 'z' && s.line === heroLine;
    for (const [off, dir] of [[-outer, 1], [-inner, -1], [inner, 1], [outer, -1]]) {
      out.push({ axis, c: s.line + off, dir, from, to, hero });
    }
  }
  return out.length ? out : null;
}

/**
 * Crosswalk lines on the hero street near the camera. Sidewalk walkers are
 * always far away — the pavement sits outside the horizontal FOV for the first
 * ~25 m — so the only pedestrians that ever read at a useful size in an on-foot
 * frame are the ones crossing the road in front of you.
 */
function crossingsFromTerrain(terrain) {
  const xs = terrain && terrain.intersections;
  if (!Array.isArray(xs) || !xs.length) return null;
  const out = [];
  for (const it of xs) {
    if (Math.abs(it.x) > 6) continue;                 // hero street only
    if (it.z > -6 || it.z < -150) continue;           // ahead of the camera
    const halfZ = it.halfZ ?? 8;
    const halfX = it.halfX ?? 10;
    out.push({ z: it.z + halfZ + 2.1, x0: -halfX - 3.4, x1: halfX + 3.4 });
    out.push({ z: it.z - halfZ - 2.1, x0: -halfX - 3.4, x1: halfX + 3.4 });
  }
  out.sort((a, b) => b.z - a.z);
  return out.slice(0, 3);
}

/** Optional `sidewalkPaths` publisher support, normalised to the lane shape. */
function adoptPaths(list) {
  if (!Array.isArray(list) || !list.length) return;
  const out = [];
  for (const p of list) {
    if (!p) continue;
    if (typeof p.x === 'number') {
      out.push({ axis: 'z', c: p.x, dir: p.dir || 1, from: -150, to: 22, hero: true });
      continue;
    }
    if (Array.isArray(p.a) && Array.isArray(p.b)) {
      const [ax, az] = p.a, [bx, bz] = p.b;
      // Longer span decides the axis the walker travels along.
      if (Math.abs(bz - az) >= Math.abs(bx - ax)) {
        out.push({
          axis: 'z', c: (ax + bx) * 0.5, dir: bz < az ? 1 : -1,
          from: Math.min(az, bz), to: Math.max(az, bz), hero: true,
        });
      } else {
        out.push({
          axis: 'x', c: (az + bz) * 0.5, dir: bx > ax ? 1 : -1,
          from: Math.min(ax, bx), to: Math.max(ax, bx), hero: false,
        });
      }
    }
  }
  if (out.length) S.paths = out;
}

/**
 * Seat one pedestrian on a lane at along-coordinate `a`.
 * The lane's axis decides which world coordinate `a` is.
 */
function seatPed(ped, lane, a) {
  ped.lane = lane;
  ped.dir = lane.dir;
  const along = Math.max(lane.from, Math.min(lane.to, a));
  if (lane.axis === 'x') { ped.x = along; ped.z = lane.c + (ped.jitter || 0); }
  else { ped.z = along; ped.x = lane.c + (ped.jitter || 0); }
}

/**
 * The seating plan: which lane each of `count` pedestrians walks, and where on
 * it. Two constituencies, and the previous code only served the first:
 *
 *   - the ON-FOOT CAMERA, which frames ~120 m down the hero street and needs
 *     bodies at a readable size in that window;
 *   - the OTHER NINE STREETS, which had literally zero pedestrians, so 19 of
 *     the district's 21 intersections had never seen a person.
 *
 * So a fixed share stays on the hero street's four lanes spread down the
 * camera's block, and the rest are dealt round-robin across every other lane in
 * the district, spread along that lane's whole length.
 */
function seatingPlan(paths, count, heroShare, rng) {
  const hero = paths.filter((p) => p.hero);
  const rest = paths.filter((p) => !p.hero);
  const plan = [];
  const nHero = rest.length ? Math.min(count, heroShare) : count;
  for (let i = 0; i < nHero; i++) {
    const lane = hero.length ? hero[i % hero.length] : paths[i % paths.length];
    // Deterministic spread down the camera's block rather than uniform
    // sampling: pure random leaves gaps, and the gap that matters is the first
    // 25 m, the only stretch where a pedestrian is more than four pixels tall.
    const a = 9 - ((i + 0.5) / nHero) * 118 + rng.range(-4.5, 4.5);
    plan.push({ lane, a });
  }
  // STRIDE, not `i % rest.length`. There are 36 non-hero lanes and 18 walkers
  // to deal out; modulo hands all 18 to the first 18 lanes, which is four
  // whole streets populated and five with nobody on them — the same cliff in
  // miniature. Striding puts one on every other lane instead, so every street
  // in the district gets somebody on it.
  const nRest = count - nHero;
  for (let i = 0; i < nRest; i++) {
    const lane = rest[Math.floor((i * rest.length) / nRest) % rest.length];
    const span = lane.to - lane.from;
    const a = lane.from + span * ((i % 3) + 0.5) / 3 + rng.range(-span * 0.14, span * 0.14);
    plan.push({ lane, a });
  }
  return plan;
}

/* ------------------------------------------------------------------ input -- */

/**
 * The rig only wakes up on genuine user input. Until then update() never touches
 * ctx.camera, so every screenshot is exactly the preset framing.
 */
function makeInput(ctx) {
  const keys = new Set();
  const state = { active: false, keys, dyaw: 0, dpitch: 0 };
  const el = ctx.renderer.domElement;

  const wake = () => { state.active = true; };
  addEventListener('keydown', (e) => {
    if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
      keys.add(e.code);
      wake();
    }
  });
  addEventListener('keyup', (e) => keys.delete(e.code));
  addEventListener('blur', () => keys.clear());
  el.addEventListener('pointerdown', () => {
    if (document.pointerLockElement === el || !el.requestPointerLock) return;
    // requestPointerLock returns a promise in current Chrome and rejects in
    // headless; unguarded that rejection is recorded as a page error.
    try { const r = el.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch { /* no capture */ }
  });
  addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== el) return;
    state.dyaw -= e.movementX * 0.0026;
    state.dpitch -= e.movementY * 0.0021;
    wake();
  });
  return state;
}

function makeRig(ctx, anchor) {
  const { THREE, camera } = ctx;
  const focus = anchor.clone().setY(anchor.y + 1.42);
  const off = camera.position.clone().sub(focus);
  const flat = Math.hypot(off.x, off.z) || 1;
  return {
    yaw: Math.atan2(off.x, off.z),
    pitch: Math.atan2(off.y, flat),
    dist: off.length(),
    focusHeight: 1.42,
    tmp: new THREE.Vector3(),
  };
}

/* ---------------------------------------------------------------- install -- */

export function install(ctx) {
  const { THREE, scene, registry, preset } = ctx;
  const rng = ctx.rng.fork('60-actors');
  // relaneP() re-runs the seating plan when a street grid arrives late, and the
  // plan wants jitter; give it its own stream so re-seating cannot shift the
  // draws every other generator downstream of `rng` depends on.
  S.rng2 = ctx.rng.fork('60-actors-relane');
  S.THREE = THREE;
  S.scene = scene;
  S.kind = preset.kind || 'onfoot';
  S.debugPose = ctx.params.get('actors') || null;
  S.noDecal = ctx.params.get('nodecal') === '1';

  S.paths = defaultPaths();
  registry.on('terrain', (t) => {
    if (!t) return;
    // surfaceAt is the one that already includes the kerb rise, so a pedestrian
    // on the pavement stands 155 mm higher than one in the roadway.
    if (typeof t.surfaceAt === 'function') {
      S.groundAt = (x, z) => {
        const s = t.surfaceAt(x, z);
        return s && Number.isFinite(s.y) ? s.y : 0;
      };
    } else {
      const fn = t.heightAt || t.getHeight || t.sampleHeight || t.elevationAt;
      if (typeof fn !== 'function') return;
      S.groundAt = (x, z) => {
        const y = fn.call(t, x, z);
        return Number.isFinite(y) ? y : 0;
      };
    }
    if (typeof t.normalAt === 'function') S.normalAt = (x, z) => t.normalAt(x, z);
    const lanes = pathsFromTerrain(t);
    if (lanes) S.paths = lanes;
    S.crossings = crossingsFromTerrain(t);
    if (S.player) { placePlayer(ctx); relaneP(); }
  });
  registry.on('sidewalkPaths', adoptPaths);
  registry.on('sidewalks', adoptPaths);

  const kit = buildGeometryKit(THREE);
  const M = makeMaterials(ctx, rng);

  /* ---- player ---- */
  const player = createActor(ctx, kit, M, OUTFITS[0]);
  player.group.name = 'player';
  player.anim.seed = 0.7;
  player.stance = S.kind === 'combat' ? 'cover' : 'stand';
  scene.add(player.group);
  attachContacts(ctx, player);
  if (S.kind === 'combat') {
    const gun = makePistol(ctx);
    player.bones.handR.add(gun);
    gun.position.set(0.004, -0.086, 0.002);
    gun.rotation.set(0.12, 0.06, 0.0);
  }
  if (S.kind !== 'onfoot' && S.kind !== 'combat') {
    player.group.visible = false;
    player.contacts.forEach((c) => { c.mesh.visible = false; });
  }
  S.player = player;
  placePlayer(ctx);

  /* ---- third-person rig (dormant until input) ---- */
  if (S.kind === 'onfoot' || S.kind === 'combat') {
    S.rig = makeRig(ctx, player.group.position);
    S.input = makeInput(ctx);
  }

  /* ---- pedestrians, across the whole district ----------------------------
   * 30 lane walkers: 12 on the hero street's four lanes down the camera's own
   * block, 18 dealt round-robin over the other nine streets' 36 lanes. A body
   * is seven meshes, so this budget is deliberately flat against the 24 it
   * replaces plus six: the fix here is WHERE they are, not how many. */
  const count = 30;
  const HERO_SHARE = 12;
  const plan = seatingPlan(S.paths, count, HERO_SHARE, rng);
  for (let i = 0; i < count; i++) {
    const outfit = OUTFITS[1 + (i % (OUTFITS.length - 1))];
    const ped = createActor(ctx, kit, M, outfit);
    ped.group.name = `ped-${i}`;
    const h = rng.range(0.93, 1.06);
    ped.group.scale.setScalar(h);
    ped.anim.seed = rng.range(0, 12);
    ped.anim.phase = rng.range(0, 1);
    ped.jitter = rng.range(-0.55, 0.55);
    ped.planIndex = i;
    seatPed(ped, plan[i].lane, plan[i].a);
    ped.speed = rng.bool(0.15) ? 0 : rng.range(1.05, 1.62);
    scene.add(ped.group);
    attachContacts(ctx, ped, h);
    S.peds.push(ped);
  }

  /* ---- crosswalk traffic, the only pedestrians that read at close range ---- */
  const crossings = S.crossings || [];
  for (let i = 0; i < crossings.length * 2; i++) {
    const cw = crossings[i % crossings.length];
    const outfit = OUTFITS[1 + ((i + 3) % (OUTFITS.length - 1))];
    const ped = createActor(ctx, kit, M, outfit);
    ped.group.name = `ped-cross-${i}`;
    const h = rng.range(0.94, 1.05);
    ped.group.scale.setScalar(h);
    ped.anim.seed = rng.range(0, 12);
    ped.anim.phase = rng.range(0, 1);
    ped.mode = 'cross';
    ped.cw = cw;
    ped.dir = i % 2 === 0 ? 1 : -1;
    ped.z = cw.z + rng.range(-0.9, 0.9);
    ped.x = ped.dir > 0 ? cw.x0 + rng.range(0, cw.x1 - cw.x0) : cw.x1 - rng.range(0, cw.x1 - cw.x0);
    ped.speed = rng.range(1.2, 1.7);
    scene.add(ped.group);
    attachContacts(ctx, ped, h);
    S.peds.push(ped);
  }

  registry.set('player', {
    group: player.group,
    position: player.group.position,
    get heading() { return player.group.rotation.y; },
    eye: new THREE.Vector3(),
    actor: player,

    /* ---- control handover for 70-gameplay --------------------------------
       While the player is sitting in a car this module must stop walking the
       body and stop moving the camera, otherwise both pieces integrate the same
       frame and the figure wanders off under the road. `rig` is exposed so the
       hand-back after climbing out can leave the camera where the driver was
       already looking instead of snapping to a stale yaw. Both are inert unless
       something sets them — nothing here changes the dormant-until-input rule. */
    get suspended() { return S.suspended; },
    set suspended(v) { S.suspended = !!v; },
    get rig() { return S.rig; },
    get input() { return S.input; },
  });
  registry.set('actors', { player, peds: S.peds, groundAt: (x, z) => S.groundAt(x, z) });

  reportSunShadow(ctx);

  S.ready = true;
  console.log(`[60-actors] player + ${S.peds.length} pedestrians, kind=${S.kind}`);
}

/* ------------------------------------------------- sun shadow diagnostics -- */

/**
 * The directional sun belongs to 20-sky-atmosphere. This function READS it and
 * reports; it deliberately changes nothing, because three separate experiments
 * showed the figure's cast shadow is not limited by any shadow-map parameter:
 *
 *   frustum  +/-62 m @ 2048 = 6.05 cm/texel. Refitting to +/-18 m (1.76 cm)
 *            left the shadow pixel-for-pixel the same.
 *   bias     -0.0004 over near/far 1..1100 erodes bias*(far-near) = 0.44 m along
 *            the light ray. Retightening near/far to 250..560 (0.11 m) also
 *            changed nothing measurable.
 *   radius   the PCF path here is a 5-tap Vogel disk; dropping radius 1 -> 0.25
 *            changed nothing either.
 *
 * What actually limits it is the sun vector. At azimuth 152 / elevation 57 the
 * ground shadow runs (-0.47, -0.88) for 1.18 m — away from the camera — so the
 * body occludes its own shadow and only a sliver clears the left hip. Measured
 * against a cast-shadow-free render that sliver reaches 0.22x the lit pavement,
 * which is the same depth reference 02's shadow measures, and it fades ~20 px
 * before the soles because the shoes themselves hide the last of it.
 *
 * So: nothing to fix in the shadow map, and the sole/ground junction has to be
 * drawn explicitly. That is what the per-foot contact decals above are for.
 */
function sunLight(ctx) {
  const sky = ctx.registry.get('sky');
  return (sky && (sky.light || sky.sun)) || ctx.scene.getObjectByName('sun') || null;
}

function reportSunShadow(ctx) {
  const sun = sunLight(ctx);
  if (!sun || !sun.castShadow) { console.log('[60-actors] sun shadow: off for this preset'); return; }
  const c = sun.shadow.camera;
  const texel = Math.abs(c.right - c.left) / sun.shadow.mapSize.x;
  console.log('[60-actors] sun.shadow (owned by 20-sky-atmosphere) = ' + JSON.stringify({
    mapSize: [sun.shadow.mapSize.x, sun.shadow.mapSize.y],
    ortho: [c.left, c.right, c.top, c.bottom, c.near, c.far],
    texel_m: +texel.toFixed(4),
    radius: sun.shadow.radius,
    bias: sun.shadow.bias,
    normalBias: sun.shadow.normalBias,
    // bias is added to depth in normalised [near,far] units, so this is how far
    // the shadow is eroded along the light ray in metres.
    world_erosion_m: +(Math.abs(sun.shadow.bias) * (c.far - c.near)).toFixed(3),
  }));
}

/** Re-seat sidewalk pedestrians if a street grid shows up after they were created. */
function relaneP() {
  const walkers = S.peds.filter((p) => p.mode !== 'cross');
  if (!walkers.length || !S.paths || !S.paths.length) return;
  // Same plan the seeder used, so a late terrain publish reproduces the layout
  // rather than dropping every walker back onto lane 0.
  const plan = seatingPlan(S.paths, walkers.length, Math.min(12, walkers.length), S.rng2);
  walkers.forEach((ped, i) => seatPed(ped, plan[i].lane, plan[i].a));
}

function placePlayer(ctx) {
  const f = FRAMING[S.kind] || FRAMING.onfoot;
  const p = anchorFromFraming(ctx, f.ndc[0], f.ndc[1]);
  S.player.group.position.copy(p);
  S.player.group.rotation.y = f.heading;
}

/* ----------------------------------------------------------------- update -- */

const V = { x: 0, z: 0 };

export function update(ctx, dt) {
  if (!S.ready) return;
  const { THREE, camera, time } = ctx;
  const t = time.elapsed;
  const player = S.player;

  /* ---- player locomotion (only ever moves under real input) ---- */
  if (S.input && S.input.active && !S.suspended) {
    const k = S.input.keys;
    V.x = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
    V.z = (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0) - (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0);
    const mag = Math.hypot(V.x, V.z);
    const run = k.has('ShiftLeft') || k.has('ShiftRight');
    const target = mag > 0 ? (run ? 5.1 : 1.65) : 0;
    player.speed += (target - player.speed) * Math.min(1, dt * 7);
    if (mag > 0) {
      const yaw = S.rig.yaw + Math.atan2(V.x, V.z) + Math.PI;
      let d = yaw - player.group.rotation.y;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      player.group.rotation.y += d * Math.min(1, dt * 9);
      const g = player.group;
      g.position.x -= Math.sin(g.rotation.y) * player.speed * dt;
      g.position.z -= Math.cos(g.rotation.y) * player.speed * dt;
      g.position.y = S.groundAt(g.position.x, g.position.z);
    }
    if (player.stance === 'cover') player.stance = 'stand';
  }

  // ?actors=walk|run|cover|idle forces the player's locomotion state. Debug-only
  // affordance for inspecting a cycle head-on; absent, nothing changes.
  if (S.debugPose) {
    if (S.debugPose === 'cover') player.stance = 'cover';
    else { player.stance = 'stand'; player.speed = S.debugPose === 'run' ? 5.1 : (S.debugPose === 'walk' ? 1.5 : 0); }
  }

  driveActor(player, dt, t);
  updateContacts(player);

  /* ---- pedestrians ---- */
  for (const ped of S.peds) {
    if (ped.mode === 'cross') {
      ped.x += ped.dir * ped.speed * dt;
      if (ped.x > ped.cw.x1) ped.x = ped.cw.x0;
      if (ped.x < ped.cw.x0) ped.x = ped.cw.x1;
      ped.group.rotation.y = ped.dir > 0 ? -Math.PI / 2 : Math.PI / 2;
    } else {
      // Walk along the lane's OWN axis and wrap inside the lane's OWN span.
      // This used to be `ped.z += ...` with the literals 22 and -150 — one
      // street's worth of corridor, hard-coded, which is what confined every
      // pedestrian in the city to the hero block no matter where it was seeded.
      //
      // Only the ALONG axis is written here. The cross axis belongs to
      // 70-gameplay, which owns the dodge and the lane spring; writing it back
      // from the lane every frame would erase the crowd solver's work.
      const lane = ped.lane;
      const span = lane.to - lane.from;
      if (lane.axis === 'x') {
        if (ped.speed > 0.05) {
          ped.x += ped.dir * ped.speed * dt;
          if (ped.x > lane.to) ped.x -= span;
          else if (ped.x < lane.from) ped.x += span;
        }
        ped.group.rotation.y = ped.dir > 0 ? -Math.PI / 2 : Math.PI / 2;
      } else {
        if (ped.speed > 0.05) {
          ped.z += ped.dir * ped.speed * dt;
          if (ped.z > lane.to) ped.z -= span;
          else if (ped.z < lane.from) ped.z += span;
        }
        ped.group.rotation.y = ped.dir > 0 ? Math.PI : 0;
      }
    }
    ped.group.position.set(ped.x, S.groundAt(ped.x, ped.z), ped.z);
    driveActor(ped, dt, t);
    updateContacts(ped);
  }

  /* ---- third-person camera: hard no-op with zero input ---- */
  if (S.rig && S.input && S.input.active && !S.suspended) {
    const r = S.rig;
    r.yaw += S.input.dyaw;
    r.pitch = Math.max(-0.9, Math.min(0.62, r.pitch + S.input.dpitch));
    S.input.dyaw = 0;
    S.input.dpitch = 0;
    const g = player.group.position;
    const fx = g.x, fy = g.y + r.focusHeight, fz = g.z;
    const cp = Math.cos(r.pitch);
    camera.position.set(
      fx + Math.sin(r.yaw) * cp * r.dist,
      fy + Math.sin(r.pitch) * r.dist,
      fz + Math.cos(r.yaw) * cp * r.dist,
    );
    camera.lookAt(fx - Math.sin(r.yaw) * 0.35, fy - 0.10, fz - Math.cos(r.yaw) * 0.35);
  }

  const pub = ctx.registry.get('player');
  if (pub) pub.eye.set(player.group.position.x, player.group.position.y + 1.62, player.group.position.z);
}

const _T = { up: null, q1: null, q2: null, n: null, a: null, b: null };

/* Ankle and toe bone heights above the sole in the bind pose (see body.js). */
const ANKLE_H = 0.090;
const TOE_H = 0.030;
/* Sole within 2 cm of the ground = full contact; nothing left by 25 cm of lift. */
const LIFT_FULL = 0.020;
const LIFT_GONE = 0.250;
/* How far the quad floats above the surface it darkens, in metres. */
const LIFT_OFF_GROUND = 0.012;

/**
 * Seat both foot decals for one actor.
 *
 * Position comes from the foot and toe BONES, not the actor's root, so the
 * darkening walks with the shoes. Strength ramps off with sole lift, which is
 * the whole point: a foot in mid-swing has no contact to draw, and a decal that
 * stays at full strength through a stride is the thing that reads as a puck
 * sliding under the character.
 *
 * SF streets run to 16% grade and a quad lifted LIFT_OFF_GROUND gets
 * depth-rejected on its uphill half, so tilt into the terrain normal whenever
 * the terrain module publishes one.
 */
function updateContacts(actor) {
  const list = actor.contacts;
  if (!list) return;
  const T = S.THREE;
  if (!_T.up) {
    _T.up = new T.Vector3(0, 1, 0);
    _T.q1 = new T.Quaternion();
    _T.q2 = new T.Quaternion();
    _T.n = new T.Vector3();
    _T.a = new T.Vector3();
    _T.b = new T.Vector3();
  }
  const s = actor.group.scale.x || 1;

  for (const c of list) {
    if (!c.mesh.visible) continue;
    c.foot.getWorldPosition(_T.a);        // ankle
    c.toe.getWorldPosition(_T.b);         // ball of the foot

    // Contact point sits toward the ball, which is what actually seals.
    const cx = _T.a.x * 0.42 + _T.b.x * 0.58;
    const cz = _T.a.z * 0.42 + _T.b.z * 0.58;
    const ground = S.groundAt(cx, cz);
    const sole = Math.min(_T.a.y - ANKLE_H * s, _T.b.y - TOE_H * s);
    const lift = sole - ground;

    const k = (LIFT_GONE - lift) / (LIFT_GONE - LIFT_FULL);
    c.mesh.material.uniforms.uStrength.value = Math.max(0, Math.min(1, k));
    c.mesh.position.set(cx, ground + LIFT_OFF_GROUND, cz);

    // Heel -> toe heading. Falls back to the body heading if the two bones
    // project onto each other (only happens in a degenerate pose).
    const dx = _T.b.x - _T.a.x;
    const dz = _T.b.z - _T.a.z;
    const yaw = (dx * dx + dz * dz) > 1e-6
      ? Math.atan2(-dx, -dz)
      : actor.group.rotation.y;

    if (!S.normalAt) { c.mesh.rotation.set(0, yaw, 0); continue; }
    const n = S.normalAt(cx, cz);
    _T.n.set(n.x || 0, n.y ?? 1, n.z || 0).normalize();
    _T.q1.setFromUnitVectors(_T.up, _T.n);
    _T.q2.setFromAxisAngle(_T.up, yaw);
    c.mesh.quaternion.copy(_T.q1).multiply(_T.q2);
  }
}

/**
 * 80-mission / beacon.js — the thing you drive at.
 *
 * ONE beacon exists for a whole run and is MOVED to the current objective,
 * because the design is "the current dropoff is always marked, so the skill is
 * routing, not searching" — marking all ten sites at once would turn the run
 * into a shopping list and cost ten pillars of overdraw for nine of them.
 *
 * NO IMPORTED ART. The fade is a 4 x 64 canvas gradient, the pillar is an
 * open-ended cylinder, and the ground ring is a real ring whose vertices are
 * CONFORMED TO THE TERRAIN — a flat 9.5 m disc on one of this city's grades
 * buries half of itself in the asphalt and floats the other half a metre up,
 * which is exactly the tell that a marker was placed by something that had
 * never looked at the ground it was on.
 *
 * Everything is additive, depth-write off, and rendered late (renderOrder 6) so
 * it reads as light rather than as a plastic tube standing in the road.
 *
 * ------------------------------------------------------------- reading at range
 *
 * THREE PARTS, THREE JOBS, and they are not interchangeable:
 *
 *   ring    9.5 m on the road — WHERE the trigger is. Only useful up close.
 *   pillar  a 26 m column, DEPTH TESTED. Clears traffic, buses, streetlights and
 *           the props, so from anywhere on the same street you can see the drop
 *           over the roof of whatever is queued in front of you. It is occluded
 *           by buildings, which is correct: a marker that punches through a city
 *           block at eye level stops reading as a place in the world.
 *   spire   a 1.1 m thin beam, `depthTest: false`, to 78 m. This is the only
 *           part that answers "over BUILDINGS at range" — it is drawn on top of
 *           everything, so a dropoff two blocks away is a hairline of light
 *           standing above the rooftops. It is deliberately the faintest thing
 *           here (0.13 of an additive pass): at 60 m it is 25 px of haze, at
 *           300 m it is 5 px, and at no range is it a wall across the frame.
 *
 * HEIGHT IS NOT THE LEVER FOR READABILITY. The first cut of this was a 60 m
 * pillar, which at the 40 m range you actually approach a beacon at fills the
 * whole vertical frame — the "beacon dominates the shot" failure. Angular width
 * and contrast are what make a marker legible far away, so the pillar came down
 * to 26 m and the range work moved to the narrow, always-on-top spire.
 *
 * BRIGHTNESS IS PRESET-DEPENDENT, and it has to be. These materials are
 * `toneMapped: false`, so they bypass ACES entirely: an opacity that reads as a
 * lit column under a midday sun is a blown-white slab against dusk's near-black
 * wet road at exposure 1.15. `setIntensity(k)` scales every material, and
 * 80-mission derives k from the preset's own sun.
 */

/**
 * The layer the over-the-rooftops spire lives on. Nothing else in this project
 * touches `.layers`, so bit 1 is free. The main camera enables it; the wet
 * road's mirror camera does not — see the spire, below.
 */
export const SPIRE_LAYER = 1;

export const COLOURS = {
  pickup: 0xffc24a,     // amber — go and get it
  dropoff: 0x46e6ff,    // cyan  — hand it over
  done: 0x8affa0,
};

/** The column ramp: solid at the road, gone by the top. */
const PILLAR_RAMP = [[0, 0.95], [0.18, 0.50], [0.50, 0.13], [0.86, 0.02], [1, 0]];
/** The spire ramp: it has to still be THERE above the rooftops, so it holds. */
const SPIRE_RAMP = [[0, 0.30], [0.12, 0.95], [0.60, 0.70], [0.88, 0.16], [1, 0]];

/** 4 x 64 vertical alpha ramp, bottom of the texture at the road. */
function fadeTexture(THREE, stops = PILLAR_RAMP) {
  const c = document.createElement('canvas');
  c.width = 4; c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 64, 0, 0);
  for (const [at, a] of stops) grad.addColorStop(at, `rgba(255,255,255,${a})`);
  g.fillStyle = grad;
  g.fillRect(0, 0, 4, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace || undefined;
  return tex;
}

/**
 * Build the beacon. `heightAt(x, z)` is used to conform the ground ring; pass
 * the terrain's own sampler so the ring sits on the road at every grade.
 *
 * @returns {{group, setSite(site), setColour(hex), pulse(), step(dt), dispose()}}
 */
export function makeBeacon(THREE, heightAt, opts = {}) {
  const radius = opts.radius != null ? opts.radius : 9.5;
  /** Column height, metres. Over traffic, under the skyline. */
  const PILLAR_H = opts.height != null ? opts.height : 26;
  /** The over-the-rooftops beam. */
  const SPIRE_H = opts.spire != null ? opts.spire : 78;
  const group = new THREE.Group();
  group.name = 'mission-beacon';
  group.visible = false;
  group.matrixAutoUpdate = true;

  const tex = fadeTexture(THREE);
  const spireTex = fadeTexture(THREE, SPIRE_RAMP);
  const mat = (color, map) => new THREE.MeshBasicMaterial({
    color, map: map || null, transparent: true, opacity: 0.85,
    depthWrite: false, blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide, toneMapped: false, fog: false,
  });

  /* ---- the pillar: a column of light you see over a bus, not over a block -- */
  const pillarMat = mat(COLOURS.pickup, tex);
  const pillar = new THREE.Mesh(
    new THREE.CylinderGeometry(radius * 0.34, radius * 0.30, PILLAR_H, 28, 1, true), pillarMat);
  pillar.position.y = PILLAR_H * 0.5;
  pillar.renderOrder = 6;
  pillar.frustumCulled = false;
  group.add(pillar);

  /* An inner, brighter core so the column still reads at 200 m, where the
     outer shell is two pixels of haze. */
  const coreMat = mat(COLOURS.pickup, tex);
  coreMat.opacity = 0.4;
  const core = new THREE.Mesh(
    new THREE.CylinderGeometry(radius * 0.10, radius * 0.09, PILLAR_H * 1.05, 12, 1, true), coreMat);
  core.position.y = PILLAR_H * 0.53;
  core.renderOrder = 6;
  core.frustumCulled = false;
  group.add(core);

  /* ---- the spire: the only part drawn over the city ---------------------- */
  /* `depthTest: false` — this is the thing that answers "visible over
     buildings". Kept hairline-thin and very faint so that being on top of the
     frame at all times is a glint above the roofline and never a bar across
     the street. renderOrder above the pillar so the two composite in order. */
  const spireMat = mat(COLOURS.pickup, spireTex);
  spireMat.depthTest = false;
  spireMat.opacity = 0.13;
  const spire = new THREE.Mesh(
    new THREE.CylinderGeometry(0.46, 0.30, SPIRE_H, 8, 1, true), spireMat);
  spire.position.y = SPIRE_H * 0.5;
  spire.renderOrder = 8;
  spire.frustumCulled = false;
  /* AND IT IS KEPT OUT OF THE WET-ROAD MIRROR. 10-terrain-streets renders a
     planar reflection by re-rendering the scene from a mirrored camera; a 78 m
     beam that ignores depth reflects into a bright wedge running from the
     vanishing point to the bottom of the frame, which at dusk is the single
     most dominating thing in the shot (measured — first cut of this file). The
     pillar, ring and token still reflect, because a column of light on a wet
     street is exactly what should be in that mirror. Layer 1 is unused by every
     other module; the main camera opts into it, the mirror's private camera
     does not. */
  spire.layers.set(SPIRE_LAYER);
  group.add(spire);

  /* Every VERTICAL part comes out of that mirror, not only the spire. A column
     reflected in a wet road does not read as a reflection: the mirror image of
     something 26 m tall runs from its base to the bottom edge of the frame,
     widening as it approaches the downward vanishing point, so at dusk (wetness
     0.9) the beacon's reflection is several times the on-screen area of the
     beacon. The RING stays in the mirror — it lies flat on the road, so its
     reflection is itself, and it is what keeps the marker wet-looking. */
  pillar.layers.set(SPIRE_LAYER);
  core.layers.set(SPIRE_LAYER);

  /* ---- the ring: exactly the trigger radius, drawn on the road ----------- */
  const SEG = 72;
  const ringGeo = new THREE.RingGeometry(radius * 0.86, radius, SEG, 1);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMat = mat(COLOURS.pickup);
  ringMat.opacity = 0.7;
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.renderOrder = 6;
  ring.frustumCulled = false;
  group.add(ring);
  const ringBase = ringGeo.attributes.position.array.slice();

  /* ---- the token: something that moves, so a still frame reads as live --- */
  const tokenMat = mat(COLOURS.pickup);
  tokenMat.opacity = 0.95;
  const token = new THREE.Mesh(new THREE.OctahedronGeometry(0.9, 0), tokenMat);
  token.position.y = 2.6;
  token.renderOrder = 7;
  group.add(token);

  const state = {
    t: 0, pulse: 0, site: null, y: 0, near: 1,
    k: opts.intensity != null ? opts.intensity : 1,
  };

  /** Drop the ring onto whatever the ground does under it. */
  function conformRing(cx, cz) {
    const pos = ringGeo.attributes.position;
    const base = ringBase;
    const y0 = heightAt(cx, cz);
    for (let i = 0; i < pos.count; i++) {
      const x = base[i * 3], z = base[i * 3 + 2];
      const h = heightAt(cx + x, cz + z);
      pos.array[i * 3 + 1] = (Number.isFinite(h) ? h : y0) - y0 + 0.05;
    }
    pos.needsUpdate = true;
    ringGeo.computeBoundingSphere();
    return y0;
  }

  return {
    group,
    get visible() { return group.visible; },
    set visible(v) { group.visible = !!v; },

    /** Move the beacon to a site and colour it for what the site is. */
    setSite(site) {
      if (!site) { group.visible = false; state.site = null; return; }
      state.site = site;
      const y = conformRing(site.x, site.z);
      state.y = y;
      group.position.set(site.x, y, site.z);
      const c = COLOURS[site.kind] || COLOURS.pickup;
      pillarMat.color.setHex(c);
      coreMat.color.setHex(c);
      ringMat.color.setHex(c);
      tokenMat.color.setHex(c);
      spireMat.color.setHex(c);
      group.visible = true;
      state.pulse = 1;
    },

    /**
     * Global brightness, 0..1+. The materials are `toneMapped: false`, so the
     * same opacity that reads as light at noon reads as white paint at dusk.
     * 80-mission derives this from the preset's sun; see its BEACON_K.
     */
    setIntensity(k) { state.k = Number.isFinite(k) ? Math.max(0, k) : 1; return state.k; },
    get intensity() { return state.k; },
    /** What the marker is made of, for a test that wants to assert on it. */
    get parts() { return { pillar, core, ring, token, spire }; },

    /** A hit — flare, so collecting reads even when the HUD is off-screen. */
    pulse() { state.pulse = 1.6; },

    /**
     * @param {number} dt
     * @param {{x:number,z:number}} [viewer]  where the player is, for the near
     *   fade. Omit and the marker stays at full strength.
     */
    step(dt, viewer) {
      if (!group.visible) return;
      state.t += dt;
      state.pulse = Math.max(0, state.pulse - dt * 1.6);
      const breathe = 0.78 + 0.22 * Math.sin(state.t * 2.4);
      const flare = 1 + state.pulse * 1.4;

      /* NEAR FADE. A marker is for finding a place, not for standing in front
         of one: at 22 m the column is 190 px wide and additive over a sunlit
         street, so it whitens the block you are driving into and hides the
         traffic you are about to hit — measured on onfoot-day at 22 m, which is
         about two seconds out at city speed. It thins to a quarter by the time
         you are on the trigger, where you no longer need telling. Full strength
         is back by 38 m, which is where finding it still matters. */
      if (viewer) {
        const d = Math.hypot(group.position.x - viewer.x, group.position.z - viewer.z);
        state.near = Math.max(0.25, Math.min(1, (d - radius * 0.9) / 28));
      }
      const k = state.k * state.near;
      pillarMat.opacity = Math.min(1, 0.30 * breathe * flare * k);
      coreMat.opacity = Math.min(1, 0.26 * (1.6 - breathe * 0.5) * flare * k);
      ringMat.opacity = Math.min(1, 0.62 * breathe * flare * k);
      tokenMat.opacity = Math.min(1, 0.9 * flare * k);
      spireMat.opacity = Math.min(1, 0.13 * (0.82 + 0.18 * breathe) * flare * k);
      token.rotation.y = state.t * 1.5;
      token.rotation.x = Math.sin(state.t * 1.1) * 0.35;
      token.position.y = 2.6 + Math.sin(state.t * 1.7) * 0.35;
      const s = 1 + state.pulse * 0.12;
      ring.scale.setScalar(s);
    },

    dispose() {
      group.parent && group.parent.remove(group);
      for (const m of [pillar, core, ring, token, spire]) {
        m.geometry.dispose();
        m.material.dispose();
      }
      tex.dispose();
      spireTex.dispose();
    },
  };
}

export default makeBeacon;

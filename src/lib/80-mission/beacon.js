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
 */

export const COLOURS = {
  pickup: 0xffc24a,     // amber — go and get it
  dropoff: 0x46e6ff,    // cyan  — hand it over
  done: 0x8affa0,
};

/** 4 x 64 vertical alpha ramp: solid at the road, gone by the top. */
function fadeTexture(THREE) {
  const c = document.createElement('canvas');
  c.width = 4; c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 64, 0, 0);
  grad.addColorStop(0.00, 'rgba(255,255,255,0.95)');
  grad.addColorStop(0.18, 'rgba(255,255,255,0.50)');
  grad.addColorStop(0.50, 'rgba(255,255,255,0.13)');
  grad.addColorStop(0.86, 'rgba(255,255,255,0.02)');
  grad.addColorStop(1.00, 'rgba(255,255,255,0.00)');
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
  const group = new THREE.Group();
  group.name = 'mission-beacon';
  group.visible = false;
  group.matrixAutoUpdate = true;

  const tex = fadeTexture(THREE);
  const mat = (color, map) => new THREE.MeshBasicMaterial({
    color, map: map || null, transparent: true, opacity: 0.85,
    depthWrite: false, blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide, toneMapped: false, fog: false,
  });

  /* ---- the pillar: a column of light you can see over a parked van -------- */
  const pillarMat = mat(COLOURS.pickup, tex);
  const pillar = new THREE.Mesh(
    new THREE.CylinderGeometry(radius * 0.34, radius * 0.34, 10, 28, 1, true), pillarMat);
  pillar.position.y = 5.0;
  pillar.renderOrder = 6;
  pillar.frustumCulled = false;
  group.add(pillar);

  /* An inner, brighter core so the column still reads at 200 m, where the
     outer shell is two pixels of haze. */
  const coreMat = mat(COLOURS.pickup, tex);
  coreMat.opacity = 0.4;
  const core = new THREE.Mesh(
    new THREE.CylinderGeometry(radius * 0.10, radius * 0.10, 12, 12, 1, true), coreMat);
  core.position.y = 6.0;
  core.renderOrder = 6;
  core.frustumCulled = false;
  group.add(core);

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

  const state = { t: 0, pulse: 0, site: null, y: 0 };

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
      group.visible = true;
      state.pulse = 1;
    },

    /** A hit — flare, so collecting reads even when the HUD is off-screen. */
    pulse() { state.pulse = 1.6; },

    step(dt) {
      if (!group.visible) return;
      state.t += dt;
      state.pulse = Math.max(0, state.pulse - dt * 1.6);
      const breathe = 0.78 + 0.22 * Math.sin(state.t * 2.4);
      const flare = 1 + state.pulse * 1.4;
      pillarMat.opacity = Math.min(1, 0.30 * breathe * flare);
      coreMat.opacity = Math.min(1, 0.26 * (1.6 - breathe * 0.5) * flare);
      ringMat.opacity = Math.min(1, 0.62 * breathe * flare);
      tokenMat.opacity = Math.min(1, 0.9 * flare);
      token.rotation.y = state.t * 1.5;
      token.rotation.x = Math.sin(state.t * 1.1) * 0.35;
      token.position.y = 2.6 + Math.sin(state.t * 1.7) * 0.35;
      const s = 1 + state.pulse * 0.12;
      ring.scale.setScalar(s);
    },

    dispose() {
      group.parent && group.parent.remove(group);
      for (const m of [pillar, core, ring, token]) {
        m.geometry.dispose();
        m.material.dispose();
      }
      tex.dispose();
    },
  };
}

export default makeBeacon;

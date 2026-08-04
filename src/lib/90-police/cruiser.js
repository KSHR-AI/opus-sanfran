/**
 * 90-police / cruiser.js
 *
 * DRESSING A STOCK BODY AS A POLICE CAR.
 *
 * The hull, the wheels, the glass and the lamps are 50-vehicles-traffic's — a
 * cruiser is one of its archetypes, spawned through its own runtime spawn API,
 * in white. Everything a player recognises as "police" is added here as children
 * of that vehicle's group, so it inherits the car's pose, its ground conform and
 * its shadow for free:
 *
 *   LIVERY     black door panels with the star and the lettering, laid on the
 *              measured flank (see hull.js) so they curve with the bodywork.
 *   LIGHTBAR   a housing on the roof with a red half and a blue half, each a
 *              lens box with an emissive map, an additive sprite that carries
 *              the halo, and — after dark — one real point light per car.
 *   PUSH BAR   the tubular bumper on the nose. It is the single cheapest shape
 *              that says "this car is not a taxi" from three blocks away.
 *
 * THE FLASH PATTERN IS BUILT FOR A STILL FRAME AS WELL AS FOR MOTION.
 * `shot.mjs` freezes the world the moment __READY is set, so whatever the
 * lightbar happens to be doing at t ≈ 0.5 s IS the screenshot. A pattern with
 * dark gaps has a real chance of photographing dead. So the two halves never go
 * out together: the idle side drops to a dim standby rather than to black, and
 * the active side double-blinks. Every instant of the cycle has one hot lens.
 */
import { doorTexture, lensTexture, glowTexture, hoodTexture } from './livery.js';
import { hullProfile, flankDecal } from './hull.js';

/** Full cycle, seconds. Two halves: red leads, blue follows. */
const FLASH_PERIOD = 1.0;
/** What the idle half sits at, as a fraction of the lit intensity. */
const STANDBY = 0.15;

export const COLORS = { red: 0xff2418, blue: 0x2f6bff };

/**
 * @param THREE  the namespace
 * @param v      the vehicle record from vehicles.spawn()
 * @param opts   { unit, night, lightsOn }
 * @returns a dress object with `flash(elapsed, on)` and `dispose()`
 */
export function dressAsCruiser(THREE, v, opts = {}) {
  const unit = opts.unit || 1;
  const night = !!opts.night;
  const lightsOn = !!opts.lightsOn;
  const spec = v.spec;
  const L = spec.len, W = spec.wid, H = spec.hgt;
  const profile = hullProfile(v.key, v.mesh.geometry, spec);

  const group = new THREE.Group();
  group.name = `police-dress-${unit}`;
  v.group.add(group);

  /* ---- livery ---------------------------------------------------------- */

  const belt = spec.belt * H;
  const zDoorA = (spec.cab[0] - 0.5) * L + 0.06;
  const zDoorB = (spec.cab[1] - 0.5) * L - 0.10;
  const yLo = Math.max(spec.clearance + 0.16, belt * 0.40);
  const yHi = belt - 0.045;
  const doorMap = doorTexture(THREE, unit);
  const doorMat = new THREE.MeshPhysicalMaterial({
    map: doorMap, color: 0xffffff, roughness: 0.40, metalness: 0.06,
    clearcoat: 0.75, clearcoatRoughness: 0.22, envMapIntensity: 0.5,
    side: THREE.DoubleSide,
  });
  for (const side of [1, -1]) {
    const g = flankDecal(THREE, profile, {
      side, z0: zDoorA, z1: zDoorB, y0: yLo, y1: yHi, lift: 0.014, rows: 16, cols: 7,
    });
    const m = new THREE.Mesh(g, doorMat);
    m.castShadow = false;
    m.receiveShadow = true;
    m.renderOrder = 2;
    group.add(m);
  }

  // The bonnet star, flat on the hood, for the camera that is in front of you.
  const zHood = L * 0.30;
  const hood = new THREE.Mesh(
    new THREE.PlaneGeometry(W * 0.52, W * 0.52),
    new THREE.MeshStandardMaterial({
      map: hoodTexture(THREE, unit), transparent: true, roughness: 0.45,
      metalness: 0.05, envMapIntensity: 0.5, depthWrite: false,
    }),
  );
  hood.rotation.set(-Math.PI / 2 + 0.06, 0, Math.PI);
  hood.position.set(0, profile.roofY(zHood) + 0.006, zHood);
  hood.renderOrder = 3;
  group.add(hood);

  /* ---- push bar --------------------------------------------------------- */

  const barMat = new THREE.MeshStandardMaterial({
    color: 0x24272c, roughness: 0.42, metalness: 0.72, envMapIntensity: 0.8,
  });
  const zNose = L * 0.5 - 0.12;
  /* THE BAR HAS TO END BELOW THE BONNET LINE. Sized off `belt` alone it stood
     0.19 m above the nose of a saloon and read as a black stick floating over
     the bonnet — the nose of every archetype here drops to about half its
     height, so the ceiling is the measured hull top at the nose, not the
     beltline back at the doors. */
  const noseTop = profile.roofY(zNose);
  const barLo = Math.max(0.28, spec.clearance + 0.16);
  const barHi = Math.max(barLo + 0.22, Math.min(belt * 0.86, noseTop - 0.05));
  const barW = profile.halfWidth(zNose, (barLo + barHi) * 0.5) * 0.88;
  const zBarFace = profile.frontZ + 0.055;
  for (const s of [-1, 1]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.062, barHi - barLo, 0.085), barMat);
    post.position.set(s * barW * 0.70, (barLo + barHi) * 0.5, zBarFace);
    post.castShadow = true;
    group.add(post);
  }
  for (const y of [barLo + 0.05, barHi - 0.04]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(barW * 1.56, 0.062, 0.072), barMat);
    rail.position.set(0, y, zBarFace);
    rail.castShadow = true;
    group.add(rail);
  }
  const centre = new THREE.Mesh(new THREE.BoxGeometry(0.065, barHi - barLo, 0.078), barMat);
  centre.position.set(0, (barLo + barHi) * 0.5, zBarFace);
  group.add(centre);
  // The stubs that tie it back to the chassis, so it is bolted on rather than
  // hovering half a metre in front of the number plate.
  for (const s of [-1, 1]) {
    const stay = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.16), barMat);
    stay.position.set(s * barW * 0.70, barLo + 0.06, zBarFace - 0.12);
    group.add(stay);
  }

  // A-pillar spotlight, driver's side, the way every US cruiser carries one.
  const zPillar = (spec.cab[1] - 0.5) * L - 0.02;
  const spotBody = new THREE.Mesh(
    new THREE.CylinderGeometry(0.055, 0.055, 0.17, 10),
    new THREE.MeshStandardMaterial({ color: 0x8f959c, roughness: 0.34, metalness: 0.9, envMapIntensity: 0.9 }),
  );
  spotBody.rotation.set(Math.PI / 2, 0, 0.22);
  spotBody.position.set(-profile.halfWidth(zPillar, belt) - 0.05, belt + 0.07, zPillar);
  spotBody.castShadow = true;
  group.add(spotBody);

  /* ---- lightbar --------------------------------------------------------- */

  const zBar = L * 0.06;
  const roof = profile.roofY(zBar);
  const barHalf = Math.max(0.34, profile.halfWidth(zBar, roof - 0.10) * 0.72);
  const bar = new THREE.Group();
  bar.position.set(0, roof + 0.012, zBar);
  group.add(bar);

  const housingMat = new THREE.MeshStandardMaterial({
    color: 0x15171b, roughness: 0.55, metalness: 0.35, envMapIntensity: 0.6,
  });
  // Two feet and a spine — a modern bar sits ON the roof, not IN it.
  for (const s of [-1, 1]) {
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.045, 0.16), housingMat);
    foot.position.set(s * barHalf * 0.72, 0.022, 0);
    foot.castShadow = true;
    bar.add(foot);
  }
  const spine = new THREE.Mesh(new THREE.BoxGeometry(barHalf * 2.02, 0.038, 0.185), housingMat);
  spine.position.set(0, 0.062, 0);
  spine.castShadow = true;
  bar.add(spine);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(barHalf * 2.02, 0.030, 0.20), housingMat);
  visor.position.set(0, 0.148, 0);
  visor.castShadow = true;
  bar.add(visor);
  // The dark centre module between the two lens banks.
  const hub = new THREE.Mesh(new THREE.BoxGeometry(barHalf * 0.34, 0.075, 0.19), housingMat);
  hub.position.set(0, 0.106, 0);
  bar.add(hub);

  const lensW = barHalf * 0.78;
  const heads = [];
  for (const [side, hex] of [[-1, COLORS.red], [1, COLORS.blue]]) {
    const map = lensTexture(THREE, side < 0 ? '#ff3020' : '#4a7dff');
    const mat = new THREE.MeshStandardMaterial({
      map, color: 0xffffff, emissive: hex, emissiveMap: map, emissiveIntensity: 1.0,
      roughness: 0.18, metalness: 0.1, envMapIntensity: 0.8,
      transparent: true, opacity: 0.97,
    });
    const lens = new THREE.Mesh(new THREE.BoxGeometry(lensW, 0.072, 0.185), mat);
    lens.position.set(side * (barHalf * 0.20 + lensW * 0.5), 0.106, 0);
    bar.add(lens);

    // The halo. A sprite rather than a quad: the bar is read from in front, from
    // behind and from the side over the course of one chase, and a fixed quad is
    // invisible from two of those.
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(THREE), color: hex, transparent: true,
      blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.9,
      fog: false, toneMapped: true,
    }));
    halo.scale.set(1.5, 1.5, 1);
    halo.position.copy(lens.position);
    halo.position.y += 0.02;
    halo.renderOrder = 8;
    bar.add(halo);

    let light = null;
    if (lightsOn) {
      // One per car, not two: a pursuit is up to five cars and the uniform
      // budget is shared with 40-street-props' streetlights.
      light = new THREE.PointLight(hex, 0, 22, 2);
      light.position.set(side * 0.18, 0.16, 0);
      bar.add(light);
    }
    heads.push({ side, lens, mat, halo, light, hex });
  }

  const dress = {
    unit, group, bar, heads,
    /** Lit or dark. A unit not on a call still has a lightbar; it is just off. */
    active: true,
    /**
     * Drive the pattern from world time.
     *
     * `on` false parks it at a dead bar (housing only) — an off-duty cruiser in
     * traffic must not strobe, or the city looks like a permanent emergency.
     */
    flash(elapsed, on = true) {
      const gain = night ? 1.0 : 0.85;
      if (!on) {
        for (const h of heads) {
          h.mat.emissiveIntensity = 0.06;
          h.halo.material.opacity = 0;
          h.halo.visible = false;
          if (h.light) h.light.intensity = 0;
        }
        return;
      }
      const u = ((elapsed % FLASH_PERIOD) + FLASH_PERIOD) % FLASH_PERIOD / FLASH_PERIOD;
      // Red owns the first half of the cycle, blue the second; inside its own
      // half each head double-blinks, which is what reads as a strobe rather
      // than as a lamp being switched on and off.
      const sub = (u % 0.25) / 0.25;
      const pulse = sub < 0.55 ? 1 : 0.42;
      for (const h of heads) {
        const leads = h.side < 0 ? u < 0.5 : u >= 0.5;
        const k = leads ? pulse : STANDBY;
        h.mat.emissiveIntensity = (night ? 5.2 : 2.4) * k * gain;
        h.halo.visible = true;
        h.halo.material.opacity = (night ? 1.0 : 0.55) * k;
        const s = (night ? 2.5 : 1.3) * (0.55 + 0.45 * k);
        h.halo.scale.set(s, s, 1);
        if (h.light) h.light.intensity = 34 * k;
      }
    },
  };
  return dress;
}

export default { dressAsCruiser, COLORS };

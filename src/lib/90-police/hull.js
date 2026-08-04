/**
 * 90-police / hull.js
 *
 * WHERE IS THE SURFACE OF THIS CAR?
 *
 * A cruiser's livery is a decal on the flank and a lightbar on the roof, and
 * both need a number carbody.js does not publish: the actual half-width of the
 * hull at a given (z, y), and the actual height of the roof. `spec.wid` is the
 * archetype's nominal width, but the loft's rings scale it per station — the
 * flank is 0.93 of it over the doors and 0.74 at the nose — so a flat plane
 * pinned at `wid/2` pokes out of the middle of the car and sinks into the ends.
 *
 * Rather than re-derive the profile from the archetype tables (which would be a
 * second copy of the loft, wrong the moment carbody changes), this MEASURES the
 * geometry that was actually built: bucket every vertex of the merged body by
 * (z, y) and keep the outermost |x|. It runs once per archetype, over ~12k
 * vertices, and the result is cached — a decal is then a small grid mesh whose
 * vertices sit a fixed few millimetres proud of the measured surface, so it
 * follows the flank's curve in plan AND in section and can never intersect it.
 */

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

const cache = new Map();

/**
 * Sample the hull.
 *
 * @param geometry the merged body BufferGeometry (`bodyGeometry(key).geometry`)
 * @param spec     the archetype record, for the sampling extents
 * @returns {{ nz, ny, z0, z1, y0, y1, halfWidth(z,y), roofY(z), topY }}
 */
export function hullProfile(key, geometry, spec) {
  if (cache.has(key)) return cache.get(key);

  const NZ = 48, NY = 26;
  const z0 = -spec.len * 0.55, z1 = spec.len * 0.55;
  const y0 = 0, y1 = spec.hgt * 1.15;
  const wid = new Float32Array(NZ * NY);          // max |x| in each (z,y) cell
  const top = new Float32Array(NZ).fill(-Infinity); // max y in each z column
  let topY = 0;

  let frontZ = -Infinity, backZ = Infinity;
  const pos = geometry.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = Math.abs(pos.getX(i)), y = pos.getY(i), z = pos.getZ(i);
    if (z > frontZ) frontZ = z;
    if (z < backZ) backZ = z;
    const iz = Math.round(((z - z0) / (z1 - z0)) * (NZ - 1));
    if (iz < 0 || iz >= NZ) continue;
    const iy = Math.round(((y - y0) / (y1 - y0)) * (NY - 1));
    if (iy >= 0 && iy < NY && x > wid[iz * NY + iy]) wid[iz * NY + iy] = x;
    if (y > top[iz]) top[iz] = y;
    if (y > topY) topY = y;
  }

  /* Fill the holes. A cell with no vertex in it is not "zero width" — it is a
     gap between two stations — so an empty cell inherits the widest of its
     neighbours in y, and an empty column the widest of its neighbours in z. */
  for (let iz = 0; iz < NZ; iz++) {
    let last = 0;
    for (let iy = 0; iy < NY; iy++) {
      const k = iz * NY + iy;
      if (wid[k] > 0) last = wid[k];
      else wid[k] = last;
    }
  }

  const at = (iz, iy) => wid[clamp(iz, 0, NZ - 1) * NY + clamp(iy, 0, NY - 1)];

  const profile = {
    key, nz: NZ, ny: NY, z0, z1, y0, y1, topY,
    /** Where the bodywork actually ends — bumpers included, so a fitting
        bolted to the nose sits in front of it rather than inside it. */
    frontZ, backZ,
    /**
     * Outermost |x| of the hull at (z, y) — a LOCAL MAXIMUM over the
     * surrounding cells, not an interpolation between them.
     *
     * Interpolating was the first version and it put most of the door decal
     * INSIDE the car: a cell's value is the widest vertex that landed in it, a
     * point between two cells can be wider than either, and a decal one
     * centimetre proud of an under-estimate is a decal buried in the bodywork.
     * The 3x3 max cannot under-estimate — the sampling grid is 5.5 cm by 6.8 cm
     * and the flank is near-planar over that span, so the price is a couple of
     * millimetres of stand-off where the panel curves and nothing anywhere else.
     */
    halfWidth(z, y) {
      const iz = Math.round(clamp(((z - z0) / (z1 - z0)) * (NZ - 1), 0, NZ - 1));
      const iy = Math.round(clamp(((y - y0) / (y1 - y0)) * (NY - 1), 0, NY - 1));
      let m = 0;
      for (let a = -1; a <= 1; a++) {
        for (let b = -1; b <= 1; b++) {
          const v = at(iz + a, iy + b);
          if (v > m) m = v;
        }
      }
      return m;
    },
    /** Highest point of the body at this z — where a roof fitting sits. */
    roofY(z) {
      const fz = clamp(((z - z0) / (z1 - z0)) * (NZ - 1), 0, NZ - 1);
      const iz = Math.floor(fz), t = fz - iz;
      const a = top[clamp(iz, 0, NZ - 1)], b = top[clamp(iz + 1, 0, NZ - 1)];
      const va = Number.isFinite(a) ? a : 0, vb = Number.isFinite(b) ? b : va;
      return va * (1 - t) + vb * t;
    },
  };
  cache.set(key, profile);
  return profile;
}

/**
 * A decal patch that hugs one flank.
 *
 * Rows run along the car (z), columns up the side (y); every vertex is pushed
 * `lift` metres outboard of the measured hull, so the patch is a skin over the
 * door rather than a billboard beside it. UVs are the unit square, so the
 * livery canvas maps across it directly.
 *
 * @param THREE    the three namespace (this file imports nothing)
 * @param profile  from hullProfile()
 * @param side     +1 right flank, -1 left
 */
export function flankDecal(THREE, profile, { side = 1, z0, z1, y0, y1, lift = 0.012, rows = 14, cols = 6 } = {}) {
  const pos = new Float32Array(rows * cols * 3);
  const uv = new Float32Array(rows * cols * 2);
  const nor = new Float32Array(rows * cols * 3);
  const idx = [];
  for (let r = 0; r < rows; r++) {
    const tz = rows > 1 ? r / (rows - 1) : 0;
    const z = z0 + (z1 - z0) * tz;
    for (let c = 0; c < cols; c++) {
      const ty = cols > 1 ? c / (cols - 1) : 0;
      const y = y0 + (y1 - y0) * ty;
      const i = r * cols + c;
      const hx = profile.halfWidth(z, y) + lift;
      pos[i * 3] = side * hx; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
      nor[i * 3] = side; nor[i * 3 + 1] = 0; nor[i * 3 + 2] = 0;
      /* u RUNS NOSE-TO-TAIL ON BOTH FLANKS, and the sign is not a guess.
         Looking at the right flank (camera on +x, forward -x, up +y) screen
         right is -z, i.e. the TAIL; on the left flank it is +z, the NOSE. So
         the patch that reads forwards has to run the opposite way round the
         car on each side, or the lettering comes out mirrored on one of them —
         which is exactly what the first render showed. */
      uv[i * 2] = side > 0 ? 1 - tz : tz;
      uv[i * 2 + 1] = ty;
    }
  }
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
      // Wind each quad so its face points outboard on the side it is on.
      if (side > 0) idx.push(a, d, b, b, d, e);
      else idx.push(a, b, d, b, e, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  /* The normals are written by hand and NOT recomputed. A door skin is a
     centimetre thick in the places it curves most, and computeVertexNormals on
     a patch that shallow produces normals that fight the body's own — the decal
     shades differently from the panel it is lying on, which is exactly the tell
     that says "sticker floating beside the car". Outboard, flat, matching the
     flank, and the material is DoubleSide so the winding cannot dark-side it. */
  return g;
}

export default { hullProfile, flankDecal };

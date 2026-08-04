/**
 * 80-mission / pointer.js — where the objective is, in screen pixels.
 *
 * A beacon only tells you where to go while it is in the frame. Turn the car
 * around, or drive past the block the drop is behind, and the one piece of
 * information the whole run depends on is gone. This is the other half of the
 * waypoint: an arrow pinned to the edge of the screen, on the side the target
 * is on, pointing at it.
 *
 * NO MINIMAP, deliberately. A minimap is a second render of the city, a second
 * frame budget and a second thing to read; a beacon plus an edge arrow costs
 * one triangle of DOM and answers the same question faster.
 *
 * ---------------------------------------------------------------- the maths
 *
 * Deliberately NOT `Vector3.project()`. That is a perspective divide by `w`,
 * and for a point BEHIND the camera `w` is negative: the divide flips both
 * axes, so a target directly behind you projects to plausible-looking NDC in
 * front of you and the arrow points confidently the wrong way. It is the
 * classic off-screen-indicator bug and it is invisible until someone turns
 * around, which in a delivery run is every single time you overshoot a drop.
 *
 * So the camera basis is used directly and the FORWARD COMPONENT IS CHECKED
 * FIRST:
 *
 *   f = dot(rel, forward)   > 0 in front, <= 0 behind
 *   r = dot(rel, right)
 *   u = dot(rel, camUp)
 *
 * In front, r/f and u/f over the frustum's tangents are the NDC coordinates and
 * also the screen direction. Behind, they are meaningless, so the direction
 * falls back to the horizontal BEARING — which is well defined all the way
 * round, including for a target exactly behind (bearing 180 puts the arrow at
 * the bottom of the screen, pointing down, which is what "it is behind you"
 * looks like).
 *
 * The result is clamped to an inset rectangle. The top inset is larger than the
 * others because the mission panel lives at top-centre and an arrow parked
 * under the clock is unreadable.
 *
 * Pure maths on plain objects — no THREE, no DOM — so it runs in node.
 */

/** Screen insets for the arrow, px. Top clears the mission panel. */
export const INSET = { top: 122, side: 56, bottom: 62 };

const DEG = 180 / Math.PI;

/**
 * @param {object} o
 *   camPos  {x,y,z} camera world position
 *   fwd     {x,y,z} camera world forward, unit length
 *   fov     vertical field of view, degrees
 *   aspect  width / height
 *   target  {x,y,z} world point to indicate
 *   width   viewport width, css px
 *   height  viewport height, css px
 *   inset   optional {top, side, bottom}
 * @returns {{
 *   forward:number, onScreen:boolean, behind:boolean, bearing:number,
 *   ndcX:number, ndcY:number, x:number, y:number, angle:number, distance:number
 * }}  x/y are the arrow position in css px from the top-left, angle is degrees
 *     clockwise with 0 pointing up the screen.
 */
export function screenPointer(o) {
  const inset = o.inset || INSET;
  const W = o.width;
  const H = o.height;
  const fx = o.fwd.x, fy = o.fwd.y, fz = o.fwd.z;

  /* Camera basis, built by hand rather than read off the camera's matrix,
     because the matrix is one frame stale here: 70-gameplay writes
     camera.position/lookAt in its own update and three only refreshes
     matrixWorld inside render(). fwd comes from getWorldDirection, which is
     computed from the quaternion and is therefore current.

       right = normalize(fwd x worldUp)     — horizontal by construction
       camUp = right x fwd                  — unit, since both are unit and
                                              perpendicular */
  let rx = -fz;
  let rz = fx;
  const rl = Math.hypot(rx, rz) || 1;
  rx /= rl; rz /= rl;
  const ux = -rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy;
  const ul = Math.hypot(ux, uy, uz) || 1;

  const dx = o.target.x - o.camPos.x;
  const dy = o.target.y - o.camPos.y;
  const dz = o.target.z - o.camPos.z;

  const f = dx * fx + dy * fy + dz * fz;
  const r = dx * rx + dz * rz;
  const u = (dx * ux + dy * uy + dz * uz) / ul;

  const tanY = Math.tan((o.fov * Math.PI) / 360);
  const tanX = tanY * o.aspect;

  // Horizontal bearing: 0 straight ahead, +90 to the right, ±180 behind. Valid
  // everywhere, which is why it is the fallback when the projection is not.
  const fhl = Math.hypot(fx, fz) || 1;
  const bf = (dx * fx + dz * fz) / fhl;
  const bearing = Math.atan2(r, bf) * DEG;

  const behind = f <= 0.05;
  let ndcX = 0;
  let ndcY = 0;
  let sx;
  let sy;
  if (!behind) {
    ndcX = r / (f * tanX);
    ndcY = u / (f * tanY);
    sx = ndcX;
    sy = -ndcY;
  } else {
    const a = (bearing / DEG);
    sx = Math.sin(a);
    sy = -Math.cos(a);
  }

  const onScreen = !behind && Math.abs(ndcX) <= 1 && Math.abs(ndcY) <= 1;

  // Clamp the direction to the inset rectangle, measured from screen centre.
  const l = Math.hypot(sx, sy);
  if (l < 1e-6) { sx = 0; sy = 1; } else { sx /= l; sy /= l; }
  const limX = (W / 2 - inset.side) * (sx >= 0 ? 1 : -1);
  const limY = sy >= 0 ? (H / 2 - inset.bottom) : -(H / 2 - inset.top);
  const tx = Math.abs(sx) > 1e-4 ? limX / sx : Infinity;
  const ty = Math.abs(sy) > 1e-4 ? limY / sy : Infinity;
  const t = Math.min(tx, ty);

  return {
    forward: f,
    behind,
    onScreen,
    bearing,
    ndcX,
    ndcY,
    x: W / 2 + sx * t,
    y: H / 2 + sy * t,
    angle: Math.atan2(sx, -sy) * DEG,
    distance: Math.hypot(dx, dz),
  };
}

/** '142 m' / '1.24 km' — the same reading the panel uses. */
export function formatDistance(m) {
  if (!Number.isFinite(m)) return '';
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`;
}

export default screenPointer;

/**
 * 60-actors / pose.js — procedural animation.
 *
 * Bind pose has every bone at identity rotation, so `bone.rotation` IS the joint
 * angle in its parent's frame. Signs, once and for all (character faces -Z):
 *   arm  rotation.x > 0  -> hand swings forward
 *   arm  rotation.z > 0  -> hand swings toward +X (abduction on the right arm)
 *   leg  rotation.x > 0  -> knee swings forward
 *   knee rotation.x < 0  -> shin folds back (the only direction a knee bends)
 *
 * Every cycle here has to be presentable at *any* phase: the screenshot harness
 * captures at an unpinned elapsed time, so there is no such thing as a frame to
 * tune for.
 */

const TAU = Math.PI * 2;

function clearPose(B) {
  for (const k in B) {
    B[k].rotation.set(0, 0, 0);
    B[k].scale.set(1, 1, 1);
  }
  B.hips.position.set(0, 0.965, 0);
}

/** wrapped gaussian bump, used to shape knee flexion over a gait cycle */
function bump(theta, centre, width) {
  let d = theta - centre;
  while (d > Math.PI) d -= TAU;
  while (d < -Math.PI) d += TAU;
  return Math.exp(-(d / width) * (d / width));
}

/* ------------------------------------------------------------------- idle -- */

/**
 * Relaxed standing. Contrapposto: weight on the left leg, right leg unlocked and
 * turned out, pelvis tilted, shoulders counter-tilted, arms abducted ~9deg with
 * flexed elbows so they clear the torso instead of intersecting it.
 */
export function poseIdle(B, t, seed = 0) {
  clearPose(B);
  const s = t + seed;
  const breath = Math.sin(s * 1.05);
  const sway = Math.sin(s * 0.37 + seed);
  const sway2 = Math.sin(s * 0.23 + seed * 1.7);

  B.hips.position.y += -0.014 + breath * 0.004;
  B.hips.position.x += sway * 0.006;
  B.hips.rotation.z = -0.052 + sway * 0.012;
  B.hips.rotation.y = 0.030 + sway2 * 0.020;
  B.hips.rotation.x = 0.020;

  B.spine.rotation.z = 0.028;
  B.spine.rotation.x = -0.020 + breath * 0.008;
  B.chest.rotation.z = 0.034;
  B.chest.rotation.y = -0.030 - sway2 * 0.018;
  B.chest.rotation.x = -0.030 + breath * 0.014;

  B.neck.rotation.x = 0.045;
  B.head.rotation.y = 0.055 + sway2 * 0.075;
  B.head.rotation.x = -0.020 + breath * 0.010;
  B.head.rotation.z = -0.020;

  // Abduction sign: rotation.z > 0 swings a leg toward +X. The right leg must
  // therefore take POSITIVE z to open the stance; negative closes it and the two
  // shoes read as one white blob.
  // weight leg (left)
  B.upLegL.rotation.x = -0.020;
  B.upLegL.rotation.z = -0.030;
  B.upLegL.rotation.y = 0.070;
  B.loLegL.rotation.x = -0.040;
  B.footL.rotation.x = 0.010;
  // free leg (right): forward, turned out, knee unlocked
  B.upLegR.rotation.x = 0.125;
  B.upLegR.rotation.z = 0.075;
  B.upLegR.rotation.y = -0.210;
  B.loLegR.rotation.x = -0.205;
  B.footR.rotation.x = 0.085;

  // ~7deg abduction and a real elbow bend: arms pressed flat to the hips is the
  // loudest fake tell in a still frame.
  B.armR.rotation.z = 0.120 + sway * 0.012;
  B.armR.rotation.x = -0.055 + sway * 0.028;
  B.foreArmR.rotation.x = 0.340;
  B.foreArmR.rotation.y = -0.180;
  B.handR.rotation.x = 0.16;
  B.handR.rotation.z = 0.06;

  B.armL.rotation.z = -0.132 - sway * 0.012;
  B.armL.rotation.x = -0.030 - sway * 0.028;
  B.foreArmL.rotation.x = 0.310;
  B.foreArmL.rotation.y = 0.165;
  B.handL.rotation.x = 0.14;
  B.handL.rotation.z = -0.06;
}

/* ------------------------------------------------------------------- walk -- */

/**
 * @param phase 0..1 gait cycle. phase 0 = right heel strike.
 * @param run   0 = stroll, 1 = flat-out run
 */
export function poseWalk(B, phase, run = 0, t = 0, seed = 0) {
  clearPose(B);
  const th = phase * TAU;
  const A = 0.30 + 0.30 * run;
  const armA = 0.40 + 0.26 * run;

  const leg = (side, ofs) => {
    const a = th + ofs;
    const U = side > 0 ? B.upLegR : B.upLegL;
    const L = side > 0 ? B.loLegR : B.loLegL;
    const F = side > 0 ? B.footR : B.footL;
    U.rotation.x = A * Math.cos(a);
    U.rotation.z = side * 0.012;   // feet track just outside the midline
    L.rotation.x = -(0.10 + 0.16 * bump(a, 0.55 * Math.PI, 0.5)
      + (0.95 + 0.55 * run) * bump(a, 1.32 * Math.PI, 0.78));
    F.rotation.x = 0.14 * Math.cos(a + 2.5) - (0.22 + 0.2 * run) * bump(a, 0.95 * Math.PI, 0.34)
      + 0.10 * bump(a, 1.7 * Math.PI, 0.5);
  };
  leg(1, 0);
  leg(-1, Math.PI);

  B.hips.position.y += -0.012 - 0.030 * run - (0.014 + 0.020 * run) * Math.cos(2 * th);
  B.hips.position.x += 0.024 * Math.sin(th);
  B.hips.rotation.z = 0.055 * Math.sin(th);
  B.hips.rotation.y = 0.10 * Math.cos(th);
  B.hips.rotation.x = 0.02 + 0.10 * run;

  B.spine.rotation.y = -0.05 * Math.cos(th);
  B.spine.rotation.x = 0.02 + 0.08 * run;
  B.chest.rotation.y = -0.13 * Math.cos(th);
  B.chest.rotation.z = -0.03 * Math.sin(th);
  B.chest.rotation.x = 0.02 + 0.10 * run;
  B.neck.rotation.x = -0.02 - 0.16 * run;
  B.head.rotation.y = 0.05 * Math.cos(th) + 0.05 * Math.sin(t * 0.5 + seed);
  B.head.rotation.x = -0.03 - 0.06 * run;

  const arm = (side, ofs) => {
    const a = th + ofs;
    const U = side > 0 ? B.armR : B.armL;
    const F = side > 0 ? B.foreArmR : B.foreArmL;
    const H = side > 0 ? B.handR : B.handL;
    U.rotation.x = -armA * Math.cos(a);
    U.rotation.z = side * (0.135 + 0.05 * run);
    F.rotation.x = 0.24 + 0.40 * run + (0.32 + 0.42 * run) * Math.max(0, -Math.cos(a));
    F.rotation.y = side * -0.11;
    H.rotation.x = 0.14;
  };
  arm(1, 0);
  arm(-1, Math.PI);
}

/* --------------------------------------------------------- cover / combat -- */

/**
 * Tucked behind a vehicle: hips dropped ~22 cm, knees loaded, torso pitched
 * about 40deg over the bonnet line, head craned back up so the eyeline clears it.
 *
 * The leg angles are solved so the ankles land back near their bind height —
 * there is no IK here, so the crouch depth and the knee/hip angles have to agree
 * or the figure sinks through the road.
 *
 * Note the arms: the chest is already pitched forward, so an upper arm at
 * identity would point forward-and-down. Every arm angle below is *relative to
 * that*, which is why the numbers are negative.
 */
export function poseCover(B, t, seed = 0) {
  clearPose(B);
  const s = t + seed;
  const breath = Math.sin(s * 1.6);
  const settle = Math.sin(s * 0.7 + seed) * 0.014;

  B.hips.position.y += -0.220 + breath * 0.005;
  B.hips.position.z += 0.030;
  B.hips.rotation.x = 0.10;
  B.hips.rotation.y = -0.18;
  B.hips.rotation.z = 0.03;

  B.spine.rotation.x = 0.34;
  B.spine.rotation.y = 0.14;
  B.chest.rotation.x = 0.30 + breath * 0.010;
  B.chest.rotation.y = 0.20;
  B.chest.rotation.z = 0.06;
  B.neck.rotation.x = -0.34;
  B.head.rotation.x = -0.16;
  B.head.rotation.y = -0.20 + settle;

  // trail leg, deeply loaded
  B.upLegR.rotation.x = 0.52;
  B.upLegR.rotation.z = 0.16;
  B.upLegR.rotation.y = -0.22;
  B.loLegR.rotation.x = -1.58;
  B.footR.rotation.x = 0.66;
  // lead leg, planted wider
  B.upLegL.rotation.x = 0.35;
  B.upLegL.rotation.z = -0.20;
  B.upLegL.rotation.y = 0.18;
  B.loLegL.rotation.x = -1.53;
  B.footL.rotation.x = 0.74;

  // weapon hand tucked in at the chest, muzzle across the body
  // Pitch budget matters here: chest 0.74 + arm + forearm + wrist is the world
  // pitch of the hand, and the muzzle runs along the hand's local -Z. Let that
  // sum reach 90deg and the pistol points straight at the sky.
  B.armR.rotation.x = -0.78 + settle;
  B.armR.rotation.z = 0.24;
  B.armR.rotation.y = -0.20;
  B.foreArmR.rotation.x = 1.05;
  B.foreArmR.rotation.y = -0.45;
  B.handR.rotation.x = -0.55;
  B.handR.rotation.z = 0.20;

  // support arm hanging down along the panel
  B.armL.rotation.x = -0.72 - settle;
  B.armL.rotation.z = -0.24;
  B.armL.rotation.y = 0.16;
  B.foreArmL.rotation.x = 0.62;
  B.foreArmL.rotation.y = 0.30;
  B.handL.rotation.x = 0.10;
}

/* ------------------------------------------------------------------ mixer -- */

/**
 * Drive one actor's skeleton from a locomotion state. Keeps the gait phase on
 * the actor so pedestrians never march in lockstep.
 */
export function driveActor(actor, dt, t) {
  const st = actor.anim;
  const speed = actor.speed || 0;
  const run = Math.max(0, Math.min(1, (speed - 1.9) / 3.4));
  if (speed > 0.08) {
    // stride length grows with speed: ~0.78 m per step walking, longer running
    const stride = 0.80 + 0.62 * run;
    st.phase = (st.phase + (speed * dt) / (stride * 2)) % 1;
    st.blend = Math.min(1, st.blend + dt * 6);
  } else {
    st.phase = (st.phase + dt * 0.28) % 1;
    st.blend = Math.max(0, st.blend - dt * 5);
  }
  const B = actor.bones;
  if (actor.stance === 'cover') { poseCover(B, t, st.seed); return; }
  if (st.blend > 0.995) poseWalk(B, st.phase, run, t, st.seed);
  else if (st.blend < 0.005) poseIdle(B, t, st.seed);
  else {
    // cheap cross-fade: pose walk, cache, pose idle, lerp the quaternions
    poseWalk(B, st.phase, run, t, st.seed);
    const cache = {};
    for (const k in B) cache[k] = { q: B[k].quaternion.clone(), p: B[k].position.clone() };
    poseIdle(B, t, st.seed);
    for (const k in B) {
      B[k].quaternion.slerp(cache[k].q, st.blend);
      B[k].position.lerp(cache[k].p, st.blend);
    }
  }
}

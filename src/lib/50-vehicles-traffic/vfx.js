/**
 * 50-vehicles-traffic / vfx.js
 *
 * Camera-facing particle quads for the burning wrecks in the combat framing.
 *
 * Not THREE.Sprite (one draw call each) and not InstancedMesh (awkward per-particle
 * alpha): one BufferGeometry holding N quads, billboarded in the vertex shader,
 * with per-vertex centre / size / rotation / alpha / tint rewritten on the CPU each
 * frame. A few hundred particles is nothing for the CPU and it is a single draw
 * call that composites correctly through the ACES tonemap.
 */
import * as THREE from 'three';

const VERT = /* glsl */`
attribute vec3 aCenter;
attribute vec2 aCorner;
attribute vec4 aP;      // x=size  y=rotation  z=alpha  w=unused
attribute vec3 aColor;
varying vec2 vUv;
varying float vAlpha;
varying vec3 vTint;
void main() {
  vUv = aCorner + 0.5;
  vAlpha = aP.z;
  vTint = aColor;
  vec4 mv = modelViewMatrix * vec4(aCenter, 1.0);
  float c = cos(aP.y), s = sin(aP.y);
  vec2 q = aCorner * aP.x;
  mv.xy += vec2(q.x * c - q.y * s, q.x * s + q.y * c);
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */`
uniform sampler2D uMap;
uniform float uIntensity;
varying vec2 vUv;
varying float vAlpha;
varying vec3 vTint;
void main() {
  vec4 t = texture2D(uMap, vUv);
  float a = t.a * vAlpha;
  if (a < 0.004) discard;
  gl_FragColor = vec4(vTint * t.rgb * uIntensity, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class ParticleQuads {
  constructor(map, count, { additive = false, intensity = 1 } = {}) {
    this.count = count;
    const g = new THREE.BufferGeometry();
    const centers = new Float32Array(count * 4 * 3);
    const corners = new Float32Array(count * 4 * 2);
    const params = new Float32Array(count * 4 * 4);
    const colors = new Float32Array(count * 4 * 3);
    const index = new Uint16Array(count * 6);
    const C = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
    for (let i = 0; i < count; i++) {
      for (let v = 0; v < 4; v++) {
        corners[(i * 4 + v) * 2] = C[v][0];
        corners[(i * 4 + v) * 2 + 1] = C[v][1];
      }
      const b = i * 4;
      index.set([b, b + 1, b + 2, b, b + 2, b + 3], i * 6);
    }
    g.setAttribute('aCenter', new THREE.BufferAttribute(centers, 3));
    g.setAttribute('aCorner', new THREE.BufferAttribute(corners, 2));
    g.setAttribute('aP', new THREE.BufferAttribute(params, 4));
    g.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 4 * 3), 3));
    g.setIndex(new THREE.BufferAttribute(index, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 400);

    this.geometry = g;
    this.aCenter = centers;
    this.aP = params;
    this.aColor = colors;

    this.material = new THREE.ShaderMaterial({
      uniforms: { uMap: { value: map }, uIntensity: { value: intensity } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 12;
  }

  set(i, x, y, z, size, rot, alpha, r, gg, b) {
    const c = this.aCenter, p = this.aP, col = this.aColor;
    for (let v = 0; v < 4; v++) {
      const k = (i * 4 + v);
      c[k * 3] = x; c[k * 3 + 1] = y; c[k * 3 + 2] = z;
      p[k * 4] = size; p[k * 4 + 1] = rot; p[k * 4 + 2] = alpha; p[k * 4 + 3] = 0;
      col[k * 3] = r; col[k * 3 + 1] = gg; col[k * 3 + 2] = b;
    }
  }

  hide(i) { this.set(i, 0, -999, 0, 0, 0, 0, 0, 0, 0); }

  flush() {
    this.geometry.getAttribute('aCenter').needsUpdate = true;
    this.geometry.getAttribute('aP').needsUpdate = true;
    this.geometry.getAttribute('aColor').needsUpdate = true;
  }
}

/* --------------------------------------------------------------------------- */

const lerp = (a, b, t) => a + (b - a) * t;

/**
 * One burning vehicle: a fast additive flame cluster sitting in the engine bay /
 * cabin, and a tall dark smoke column above it. Ref 07's columns are near
 * vertical, dark at the base and blowing out to grey by the time they clear the
 * rooftops — so the puffs brighten and desaturate with age.
 */
export class FireColumn {
  constructor({ origin, flameTex, smokeTex, rng, scale = 1, wind = new THREE.Vector3(0.55, 0, -0.2) }) {
    this.origin = origin.clone();
    this.rng = rng;
    this.scale = scale;
    this.wind = wind;
    this.group = new THREE.Group();

    this.smokeN = 74;
    this.flameN = 30;
    this.smoke = new ParticleQuads(smokeTex, this.smokeN, { additive: false, intensity: 1 });
    this.flame = new ParticleQuads(flameTex, this.flameN, { additive: true, intensity: 0.72 });
    this.group.add(this.smoke.mesh, this.flame.mesh);

    this.sP = [];
    for (let i = 0; i < this.smokeN; i++) this.sP.push(this._newSmoke(-(i / this.smokeN) * 5.4));
    this.fP = [];
    for (let i = 0; i < this.flameN; i++) this.fP.push(this._newFlame(-(i / this.flameN) * 0.62));

    this.light = new THREE.PointLight(0xff7a26, 0, 26, 2);
    this.light.position.copy(origin).add(new THREE.Vector3(0, 1.0, 0));
    this.group.add(this.light);
    this.t = 0;
  }

  _newSmoke(age = 0) {
    const r = this.rng;
    return {
      age,
      life: 4.6 + r() * 2.4,
      x: (r() - 0.5) * 0.7 * this.scale,
      y: 0.35 + r() * 0.4,
      z: (r() - 0.5) * 0.7 * this.scale,
      vx: (r() - 0.5) * 0.34,
      vy: 2.5 + r() * 2.0,
      vz: (r() - 0.5) * 0.34,
      rot: r() * Math.PI * 2,
      spin: (r() - 0.5) * 0.55,
      s0: 0.85 + r() * 0.6,
      s1: 4.6 + r() * 3.4,
      dark: 0.55 + r() * 0.45,
    };
  }

  _newFlame(age = 0) {
    const r = this.rng;
    return {
      age,
      life: 0.42 + r() * 0.42,
      x: (r() - 0.5) * 1.25 * this.scale,
      y: 0.18 + r() * 0.42,
      z: (r() - 0.5) * 1.75 * this.scale,
      vy: 1.7 + r() * 2.2,
      rot: (r() - 0.5) * 0.5,
      spin: (r() - 0.5) * 0.7,
      s0: 0.50 + r() * 0.45,
      s1: 1.05 + r() * 0.60,
    };
  }

  step(dt) {
    this.t += dt;
    const o = this.origin;
    const w = this.wind;

    for (let i = 0; i < this.smokeN; i++) {
      const p = this.sP[i];
      p.age += dt;
      if (p.age > p.life) { this.sP[i] = this._newSmoke(p.age - p.life); this.smoke.hide(i); continue; }
      if (p.age < 0) { this.smoke.hide(i); continue; }
      const u = p.age / p.life;
      // buoyant rise that slows, plus wind shear that grows with height
      const rise = p.vy * p.age * (1 - 0.30 * u);
      const y = p.y + rise;
      const shear = 0.10 + 0.55 * u * u;
      const x = p.x + (p.vx + w.x * shear) * p.age;
      const z = p.z + (p.vz + w.z * shear) * p.age;
      const size = lerp(p.s0, p.s1, Math.pow(u, 0.62)) * this.scale;
      // dark and dense at the base, greying and thinning as it climbs
      const grey = lerp(0.055, 0.40, Math.pow(u, 0.85)) * p.dark + 0.02;
      const warm = Math.max(0, 1 - u * 5.5);
      const alpha = Math.min(1, u * 7.0) * (1 - Math.pow(u, 1.9)) * 0.95;
      this.smoke.set(
        i, o.x + x, o.y + y, o.z + z, size, p.rot + p.spin * p.age, alpha,
        grey + warm * 0.35, grey * 0.94 + warm * 0.16, grey * 0.88,
      );
    }

    for (let i = 0; i < this.flameN; i++) {
      const p = this.fP[i];
      p.age += dt;
      if (p.age > p.life) { this.fP[i] = this._newFlame(p.age - p.life); this.flame.hide(i); continue; }
      if (p.age < 0) { this.flame.hide(i); continue; }
      const u = p.age / p.life;
      const y = p.y + p.vy * p.age * (1 - 0.35 * u);
      const size = lerp(p.s0, p.s1, u) * this.scale;
      const alpha = Math.sin(Math.min(1, u) * Math.PI) * 0.72;
      const hot = 1 - u;
      // Deep orange with only a small hot core — a white-cored additive stack of
      // 30 quads just clips to a featureless blob.
      this.flame.set(
        i, o.x + p.x, o.y + y, o.z + p.z, size, p.rot + p.spin * p.age, alpha,
        1.0, lerp(0.24, 0.68, hot), lerp(0.03, 0.19, hot * hot),
      );
    }

    this.light.intensity = (34 + Math.sin(this.t * 11.3) * 8 + Math.sin(this.t * 27.7) * 5) * this.scale;
    this.smoke.flush();
    this.flame.flush();
  }
}

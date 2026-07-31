/**
 * 10-terrain-streets / reflection.js
 *
 * A planar reflection pass that feeds a texture INTO the road's own PBR
 * material, instead of being a mirror mesh of its own.
 *
 * Why it has to work this way: reference 07 is a wet road that mirrors the
 * buildings and the burning wrecks, not just the sky. An environment map alone
 * can never show you the car next to you. And it cannot be a screen-space pass
 * either, because the composer belongs to 20-sky-atmosphere — so the reflection
 * has to be mesh-side: render the world once from a mirrored camera into a
 * render target, then let the asphalt shader mix that in behind a Fresnel term
 * and the puddle mask.
 *
 * The plane is re-fitted to the road under the camera every frame (see
 * `setPlane`), because San Francisco streets are not level — a fixed y=0 mirror
 * would be wrong the moment you crest a hill. Fragments whose height strays too
 * far from the fitted plane fade back to plain environment reflection.
 *
 * Maths for the mirrored camera and the oblique near-plane clip follows
 * three's own Reflector.js (vendor/jsm/objects/Reflector.js).
 */

export class PlanarReflection {
  constructor(THREE, renderer, scene, camera, opts = {}) {
    this.THREE = THREE;
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.clipBias = opts.clipBias ?? 0.008;
    this.enabled = true;
    /** Objects to hide while rendering the mirror (the road itself, water). */
    this.hidden = opts.hidden || [];

    const w = opts.width || 640;
    const h = opts.height || 360;
    this.target = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples: opts.samples ?? 0,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this.target.texture.wrapS = THREE.ClampToEdgeWrapping;
    this.target.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.target.texture.minFilter = THREE.LinearFilter;
    this.target.texture.magFilter = THREE.LinearFilter;
    this.target.texture.generateMipmaps = false;

    this.virtualCamera = new THREE.PerspectiveCamera();

    // These uniform objects are created ONCE and handed to every material that
    // wants them. MeshStandardMaterial has no `.uniforms`, so anything created
    // inside onBeforeCompile is unreachable afterwards — sharing the object is
    // the only way the per-frame values actually reach the shader.
    this.uniforms = {
      tReflect: { value: this.target.texture },
      uReflMatrix: { value: new THREE.Matrix4() },
      uReflStrength: { value: 0 },
      uPlaneOrigin: { value: new THREE.Vector3() },
      uPlaneNormal: { value: new THREE.Vector3(0, 1, 0) },
      uReflFade: { value: new THREE.Vector2(opts.fadeStart ?? 3.0, opts.fadeEnd ?? 11.0) },
    };

    // scratch
    this._plane = new THREE.Plane();
    this._normal = new THREE.Vector3(0, 1, 0);
    this._origin = new THREE.Vector3();
    this._rot = new THREE.Matrix4();
    this._lookAt = new THREE.Vector3();
    this._view = new THREE.Vector3();
    this._target = new THREE.Vector3();
    this._camPos = new THREE.Vector3();
    this._clipPlane = new THREE.Vector4();
    this._q = new THREE.Vector4();
  }

  /** Point + unit normal of the mirror plane, in world space. */
  setPlane(origin, normal) {
    this._origin.copy(origin);
    this._normal.copy(normal).normalize();
    this.uniforms.uPlaneOrigin.value.copy(this._origin);
    this.uniforms.uPlaneNormal.value.copy(this._normal);
  }

  setSize(w, h) {
    if (this.target.width !== w || this.target.height !== h) this.target.setSize(w, h);
  }

  render(strength = 1) {
    const { renderer, scene, camera } = this;
    if (!this.enabled || strength <= 0.001) {
      this.uniforms.uReflStrength.value = 0;
      return;
    }
    const normal = this._normal;
    const origin = this._origin;

    this._camPos.setFromMatrixPosition(camera.matrixWorld);
    this._view.subVectors(origin, this._camPos);
    if (this._view.dot(normal) > 0) {          // camera is under the road
      this.uniforms.uReflStrength.value = 0;
      return;
    }
    this._view.reflect(normal).negate().add(origin);

    this._rot.extractRotation(camera.matrixWorld);
    this._lookAt.set(0, 0, -1).applyMatrix4(this._rot).add(this._camPos);
    this._target.subVectors(origin, this._lookAt).reflect(normal).negate().add(origin);

    const vc = this.virtualCamera;
    vc.position.copy(this._view);
    vc.up.set(0, 1, 0).applyMatrix4(this._rot).reflect(normal);
    vc.lookAt(this._target);
    vc.near = camera.near;
    vc.far = camera.far;
    vc.updateMatrixWorld();
    vc.projectionMatrix.copy(camera.projectionMatrix);

    // world -> reflection-image uv. Built before the oblique hack below, which
    // only rewrites the depth row and so leaves x/y projection untouched.
    const m = this.uniforms.uReflMatrix.value;
    m.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    m.multiply(vc.projectionMatrix);
    m.multiply(vc.matrixWorldInverse);

    // Oblique near plane, so nothing under the road leaks into its reflection.
    this._plane.setFromNormalAndCoplanarPoint(normal, origin);
    this._plane.applyMatrix4(vc.matrixWorldInverse);
    const cp = this._clipPlane.set(this._plane.normal.x, this._plane.normal.y, this._plane.normal.z, this._plane.constant);
    const pm = vc.projectionMatrix;
    const q = this._q;
    q.x = (Math.sign(cp.x) + pm.elements[8]) / pm.elements[0];
    q.y = (Math.sign(cp.y) + pm.elements[9]) / pm.elements[5];
    q.z = -1.0;
    q.w = (1.0 + pm.elements[10]) / pm.elements[14];
    cp.multiplyScalar(2.0 / cp.dot(q));
    pm.elements[2] = cp.x;
    pm.elements[6] = cp.y;
    pm.elements[10] = cp.z + 1.0 - this.clipBias;
    pm.elements[14] = cp.w;

    // ---- render the mirrored view -------------------------------------------
    const prevTarget = renderer.getRenderTarget();
    const prevXr = renderer.xr.enabled;
    const prevShadowAuto = renderer.shadowMap.autoUpdate;
    const restore = [];
    for (const o of this.hidden) { restore.push(o.visible); o.visible = false; }

    renderer.xr.enabled = false;
    renderer.shadowMap.autoUpdate = false;
    renderer.setRenderTarget(this.target);
    renderer.state.buffers.depth.setMask(true);
    if (renderer.autoClear === false) renderer.clear();
    try {
      renderer.render(scene, vc);
    } finally {
      renderer.xr.enabled = prevXr;
      renderer.shadowMap.autoUpdate = prevShadowAuto;
      renderer.setRenderTarget(prevTarget);
      for (let i = 0; i < this.hidden.length; i++) this.hidden[i].visible = restore[i];
    }

    this.uniforms.uReflStrength.value = strength;
  }
}

/* ---------------------------------------------------------------- shaders -- */

/**
 * Turn a MeshStandardMaterial into wet road surface: large-scale tonal patches
 * and puddles from a macro mask, and the planar reflection mixed in over the
 * top with a Fresnel weight and a roughness-driven blur.
 *
 * Injection points matter. three only applies tone mapping when rendering to
 * the canvas, never to a plain render target, so the reflection texture holds
 * raw linear radiance — which means it must be mixed in BEFORE
 * <tonemapping_fragment>, i.e. straight after <opaque_fragment>. Mixing after
 * tone mapping would double-map it and blow the highlights out.
 */
export function makeWetSurface(material, uniforms, opts = {}) {
  // three dispatches on the GLSL type, so a plain {x,y} uploads as a vec2.
  const vec2 = (x, y) => ({ x, y });
  const shared = {
    ...uniforms,
    tMacro: { value: opts.macroMap || null },
    tGrain: { value: opts.grainMap || null },
    uMacroScale: { value: opts.macroScale ?? 1 / 74 },
    uPuddleScale: { value: opts.puddleScale ?? 1 / 26 },
    uPoolEdge: { value: vec2(opts.poolEdge?.[0] ?? 0.480, opts.poolEdge?.[1] ?? 0.512) },
    uGrainScale: { value: opts.grainScale ?? 1 / 2.5 },
    uGrainAmt: { value: opts.grainAmount ?? 0 },
    uGrainFade: { value: vec2(opts.grainFade?.[0] ?? 26, opts.grainFade?.[1] ?? 70) },
    uWetness: { value: opts.wetness ?? 0 },
    uPuddleDepth: { value: opts.puddleDepth ?? 0.45 },
    uToneAmount: { value: opts.toneAmount ?? 0.30 },
    uPolish: { value: opts.polish ?? 0.22 },
    uGutter: { value: opts.gutter ?? 0 },
    uBlur: { value: opts.blur ?? 0.012 },
    uFresnelFloor: { value: opts.fresnelFloor ?? 0.035 },
    uPoolMirror: { value: opts.poolMirror ?? 4.6 },
    uSheen: { value: opts.sheen ?? 0.10 },
  };
  material.userData.wetUniforms = shared;

  material.onBeforeCompile = (shader) => {
    for (const k in shared) shader.uniforms[k] = shared[k];

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform mat4 uReflMatrix;
        varying vec3 vWorldXYZ;
        varying vec4 vReflUv;
        #ifdef MIRAGE_ROAD_UV
          attribute vec2 uv1;
          varying vec2 vRoadUv;
        #endif`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        vec4 wxyz = modelMatrix * vec4( transformed, 1.0 );
        vWorldXYZ = wxyz.xyz;
        vReflUv = uReflMatrix * wxyz;
        #ifdef MIRAGE_ROAD_UV
          vRoadUv = uv1;
        #endif`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D tReflect;
        uniform sampler2D tMacro;
        uniform sampler2D tGrain;
        uniform float uReflStrength;
        uniform vec3 uPlaneOrigin;
        uniform vec3 uPlaneNormal;
        uniform vec2 uReflFade;
        uniform float uMacroScale;
        uniform float uPuddleScale;
        uniform vec2 uPoolEdge;
        uniform float uGrainScale;
        uniform float uGrainAmt;
        uniform vec2 uGrainFade;
        uniform float uWetness;
        uniform float uPuddleDepth;
        uniform float uToneAmount;
        uniform float uPolish;
        uniform float uGutter;
        uniform float uBlur;
        uniform float uFresnelFloor;
        uniform float uPoolMirror;
        uniform float uSheen;
        varying vec3 vWorldXYZ;
        varying vec4 vReflUv;
        #ifdef MIRAGE_ROAD_UV
          varying vec2 vRoadUv;
        #endif
        float wetPuddle;
        float lanePolish;
        float gutter;
        float aggregate;`)
      // Large-scale albedo variation FIRST: without 10-30m tonal regions a
      // tiling detail texture reads as wallpaper no matter how good it is.
      .replace('#include <map_fragment>', `#include <map_fragment>
        vec3 macroTex = texture2D( tMacro, vWorldXYZ.xz * uMacroScale ).rgb;
        // uv1.x = nearness to a wheel path, uv1.y = nearness to the gutter.
        // Water runs to the kerb and tyres polish two bands per lane; both are
        // lane-space facts a world-space noise texture can never know.
        gutter = 0.0;
        lanePolish = 0.0;
        #ifdef MIRAGE_ROAD_UV
          lanePolish = vRoadUv.x;
          gutter = vRoadUv.y;
        #endif
        // The pool edge, cut at its OWN much smaller repeat. Two things make a
        // puddle read as a puddle instead of as fog: the rim is hard (under
        // 20 cm — here about one texel of the mask) and the pools are 2-8 m,
        // not 15 m. Everything outside the rim must stay dry, gritty asphalt.
        float poolRaw = texture2D( tMacro, vWorldXYZ.xz * uPuddleScale ).r;
        float pool = smoothstep( uPoolEdge.x, uPoolEdge.y, poolRaw + 0.055 * gutter );
        wetPuddle = pool * uWetness;
        // Near-field aggregate. Gated to the roadway: the same helper surfaces
        // the sidewalk, and darkening THAT would push the value split the wrong
        // way. Faded out with distance so it never becomes mip shimmer.
        aggregate = 0.0;
        #ifdef MIRAGE_ROAD_UV
          if ( uGrainAmt > 0.0001 ) {
            // The distance ramp is the whole point of this layer. It ran
            // [30, 85] m, which is to say it was off everywhere the "sandpaper
            // at range" complaint was about: measured, our grain fell 37.2 ->
            // 25.5 near-to-mid where plate 01 falls 22.6 -> 12.6. Grain is a
            // near-field phenomenon — a real road stops resolving individual
            // stones within a car length or two — so the ramp belongs in the
            // first ten metres, not the last fifty.
            float gFade = 1.0 - smoothstep( uGrainFade.x, uGrainFade.y, length( vViewPosition ) );
            aggregate = ( texture2D( tGrain, vWorldXYZ.xz * uGrainScale ).r - 0.5 ) * 2.0 * gFade;
            diffuseColor.rgb *= 1.0 + uGrainAmt * aggregate;
            // The pale grains are grey stone, not bright bitumen. Without this
            // the warm tint rides up with luminance and a sunlit road reads as
            // sand; the dark matrix keeps all of its warmth.
            float gl = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
            diffuseColor.rgb = mix( diffuseColor.rgb, vec3( gl ), 0.22 * max( aggregate, 0.0 ) );
          }
        #endif
        diffuseColor.rgb *= 1.0 - uToneAmount * ( 0.5 - macroTex.g ) * 2.0;
        // Two LIGHTER bands per lane. Tyres wear the bitumen film off the
        // stone, so a wheel path is the one part of a carriageway that gets
        // paler with age, not darker — plates 04 and 07 both show the polished
        // pair running away from the camera as the brightest asphalt in frame
        // outside the paint. Round 3 had this sign inverted, which turned the
        // single strongest bit of lane-space structure into a subtraction.
        diffuseColor.rgb *= 1.0 + uPolish * lanePolish;
        diffuseColor.rgb *= 1.0 - 0.28 * macroTex.b * ( 1.0 - lanePolish );
        // The gutter: road grit, exhaust soot and whatever the last rain
        // carried downhill, all of it stopped by the kerb face. It is the
        // darkest band on a dry road and it is what draws the eye along the
        // kerb line, which is why its absence reads as "the road just ends".
        diffuseColor.rgb *= 1.0 - uGutter * gutter;
        diffuseColor.rgb *= 1.0 - uPuddleDepth * wetPuddle;`)
      // Grazing angles plus a bright sky dome turn any normal map into moire
      // ripples on a wet road — the surface stops reading as asphalt and starts
      // reading as poured mercury. Fade the perturbation out as the view
      // flattens, which is roughly what microfacet masking does anyway.
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        #ifndef FLAT_SHADED
        {
          // Every normalize() here is length-guarded. On a sliver triangle
          // vNormal or vViewPosition interpolates to ~zero, and normalize(0)
          // is NaN in GLSL — a NaN normal makes the hemisphere fill term NaN,
          // which rasterises as pure white and then blooms. That is what put a
          // blown-out bar on the right-hand kerb in every wet preset; it was
          // albedo-, envmap- and reflection-independent, which is the signature
          // of a bad normal rather than a bad material.
          float lenN = length( vNormal );
          vec3 flatN = lenN > 1e-6 ? vNormal / lenN : normal;
          float lenV = length( vViewPosition );
          vec3 viewDir = lenV > 1e-6 ? vViewPosition / lenV : vec3( 0.0, 0.0, 1.0 );
          float ndvG = saturate( dot( normal, viewDir ) );
          vec3 mixedN = mix( flatN, normal, smoothstep( 0.12, 0.82, ndvG ) );
          float lenM = length( mixedN );
          normal = lenM > 1e-6 ? mixedN / lenM : flatN;
        }
        #endif`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        // Only the wheel paths get polished, and only a little. Everything else
        // outside a pool stays matte — see the note in asphaltCanvases.
        roughnessFactor *= 1.0 - 0.06 * uWetness * macroTex.b - 0.14 * lanePolish;
        // Gutter grit is the roughest thing on a dry road and the first place
        // standing water shows up on a wet one, so it goes both ways.
        roughnessFactor = mix( roughnessFactor, min( 1.0, roughnessFactor + 0.10 ), gutter * ( 1.0 - uWetness ) );
        roughnessFactor = clamp( roughnessFactor + 0.14 * aggregate, 0.30, 1.0 );
        roughnessFactor = mix( roughnessFactor, 0.06, wetPuddle );`)
      .replace('#include <opaque_fragment>', `#include <opaque_fragment>
        if ( uReflStrength > 0.001 ) {
          vec2 ruv = vReflUv.xy / max( 1e-5, vReflUv.w );
          // let the surface normal ripple the mirror; puddles stay near-flat
          ruv += normal.xy * 0.0055 * ( 1.0 - 0.85 * wetPuddle );
          float blur = uBlur * roughnessFactor * ( 1.0 - 0.92 * wetPuddle ) + 0.0008;
          vec3 refl =
              texture2D( tReflect, ruv ).rgb * 0.44
            + texture2D( tReflect, ruv + vec2( 0.0,  blur ) ).rgb * 0.19
            + texture2D( tReflect, ruv + vec2( 0.0, -blur ) ).rgb * 0.19
            + texture2D( tReflect, ruv + vec2(  blur * 0.35, 0.0 ) ).rgb * 0.09
            + texture2D( tReflect, ruv + vec2( -blur * 0.35, 0.0 ) ).rgb * 0.09;
          // Schlick against water's F0. A soaked road at 10 degrees grazing is
          // still only ~35% mirror; anything more and asphalt reads as mercury.
          float ndv = saturate( dot( normalize( normal ), normalize( vViewPosition ) ) );
          float fres = uFresnelFloor + ( 1.0 - uFresnelFloor ) * pow( 1.0 - ndv, 5.0 );
          float dev = abs( dot( vWorldXYZ - uPlaneOrigin, uPlaneNormal ) );
          float valid = 1.0 - smoothstep( uReflFade.x, uReflFade.y, dev );
          float onScreen = step( -0.02, ruv.x ) * step( ruv.x, 1.02 )
                         * step( -0.02, ruv.y ) * step( ruv.y, 1.02 );
          // Outside a pool the mirror term has to be nearly nothing. A broad
          // base weight is what turns a wet road into a milky veil with no
          // reflected content: reference 07 is hard-rimmed pools that mirror
          // the sky and the wrecks, sitting in near-black gritty asphalt, and
          // the wet/dry boundary is the highest-contrast edge in the frame.
          float k = uReflStrength * valid * onScreen * fres
                  * uWetness * ( uSheen + uPoolMirror * wetPuddle );
          gl_FragColor.rgb = mix( gl_FragColor.rgb, refl, clamp( k, 0.0, 0.86 ) );
        }`);
  };
  // Without this every wet material compiles its own program variant.
  material.customProgramCacheKey = () => 'mirage-wet-surface-3';
  return material;
}

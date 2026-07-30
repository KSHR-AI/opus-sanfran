/**
 * 00-placeholder — Foundation-owned. DELETE ME once real pieces land.
 *
 * Exists so (a) the screenshot harness always has something to photograph and
 * (b) this file is the worked example of the module contract every builder
 * implements. Copy the shape, not the content.
 *
 *   export function install(ctx)        // required, called once
 *   export function update(ctx, dt)     // optional, called every frame
 *
 *   ctx = { scene, renderer, camera, THREE, registry, time, rng }
 */

let spinner = null;

export function install(ctx) {
  const { scene, THREE, preset, rng } = ctx;

  // Proof, in the run log, that every contract key is really populated.
  console.log('[00-placeholder] ctx keys =', Object.keys(ctx).join(', '));
  console.log('[00-placeholder] contract check =', JSON.stringify({
    scene: !!ctx.scene, renderer: !!ctx.renderer, camera: !!ctx.camera,
    THREE: !!ctx.THREE, registry: !!ctx.registry, time: !!ctx.time,
    rng: typeof ctx.rng === 'function',
  }));

  const r = rng.fork('placeholder');

  // --- sun -----------------------------------------------------------------
  const sun = new THREE.DirectionalLight(preset.sunColor, preset.sunIntensity);
  sun.position.copy(preset.sunPosition);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.03;
  const cam = sun.shadow.camera;
  cam.left = -140; cam.right = 140; cam.top = 140; cam.bottom = -140;
  cam.near = 1; cam.far = 900;
  cam.updateProjectionMatrix();
  scene.add(sun);
  scene.add(sun.target);

  scene.add(new THREE.HemisphereLight(preset.skyColor, preset.groundColor, preset.ambientIntensity));

  // --- ground plane --------------------------------------------------------
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(1200, 1200),
    // Deliberately NOT metallic. Real wet asphalt needs a proper environment /
    // reflection pass; faking it with metalness against a stub env just renders
    // black, which would read as "harness broken" to every downstream critic.
    new THREE.MeshStandardMaterial({
      color: 0x43464b,
      roughness: THREE.MathUtils.lerp(0.95, 0.45, preset.wetness),
      metalness: 0,
    }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  ground.name = 'placeholder-ground';
  scene.add(ground);

  // Centre stripe, so the shot reads as a street heading away from camera.
  const stripe = new THREE.Mesh(
    new THREE.PlaneGeometry(0.22, 400),
    new THREE.MeshStandardMaterial({ color: 0xd8b23a, roughness: 0.8 }),
  );
  stripe.rotation.x = -Math.PI / 2;
  stripe.position.set(-2.2, 0.012, -180);
  scene.add(stripe);

  // --- a few boxes ---------------------------------------------------------
  const group = new THREE.Group();
  group.name = 'placeholder-blocks';
  const palette = [0xb9b1a3, 0x9aa4ae, 0xc3a58c, 0x8d9b8f, 0xb08a7e];

  for (let i = 0; i < 18; i++) {
    const side = i % 2 === 0 ? -1 : 1;
    const w = r.range(8, 15);
    const d = r.range(9, 16);
    const h = r.range(8, 30);
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      new THREE.MeshStandardMaterial({ color: r.pick(palette), roughness: r.range(0.55, 0.9) }),
    );
    box.position.set(side * r.range(17, 24), h / 2, -22 - i * 15 - r.range(0, 7));
    box.castShadow = true;
    box.receiveShadow = true;
    group.add(box);
  }
  scene.add(group);

  // Foreground marker at the on-foot anchor, so framing is legible in the PNG.
  spinner = new THREE.Mesh(
    new THREE.BoxGeometry(0.55, 1.75, 0.35),
    new THREE.MeshStandardMaterial({ color: 0xd9452f, roughness: 0.5 }),
  );
  spinner.position.set(0.35, 0.9, -0.2);
  spinner.castShadow = true;
  scene.add(spinner);

  // Presets that say it is dark enough for streetlights get streetlights, so the
  // dusk baseline is legible rather than a black rectangle.
  if (preset.streetlights) {
    for (let i = 0; i < 7; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const z = -12 - i * 26;
      const lamp = new THREE.PointLight(0xffbb66, 90, 60, 2);
      lamp.position.set(side * 8.5, 7.5, z);
      scene.add(lamp);
      const post = new THREE.Mesh(
        new THREE.CylinderGeometry(0.12, 0.16, 7.6, 6),
        new THREE.MeshStandardMaterial({ color: 0x2a2c30, roughness: 0.7 }),
      );
      post.position.set(side * 8.8, 3.8, z);
      post.castShadow = true;
      scene.add(post);
      const bulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.3, 10, 8),
        new THREE.MeshBasicMaterial({ color: 0xffd9a0 }),
      );
      bulb.position.copy(lamp.position);
      scene.add(bulb);
    }
  }

  // Anything a later module might want to hang off is published, not imported.
  ctx.registry.set('placeholder', { ground, sun, blocks: group });
}

export function update(ctx, dt) {
  if (spinner) spinner.rotation.y += dt * 0.35;
}

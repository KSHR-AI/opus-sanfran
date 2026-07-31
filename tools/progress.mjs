#!/usr/bin/env node
/**
 * tools/progress.mjs — regenerates ../progress.html, the Gauntlet Loop progress page.
 *
 *   node tools/progress.mjs
 *
 * The page shows, per piece, our current frame beside the GTA V plate it is judged
 * against, plus the critic verdict and score for each round. It is a static snapshot:
 * the frames it points at (shots/current/*.png) update on their own because the page
 * meta-refreshes every 15s, but the verdicts, scores and round counter below are baked
 * in here and only change when this script is re-run.
 *
 * TO ADVANCE A ROUND:
 *   1. Re-shoot the six per-piece frames, each at its own preset:
 *        node tools/shot.mjs --strict --preset <preset> --out shots/current/<piece>.png
 *      (presets are the `preset` field of each CRITIC entry below). Check each printed
 *      `modules=7/7 errors=0` and that the PNG is not black before believing it.
 *   2. Add the new round to each piece's entry, bump ROUND_NO, and update the
 *      round-specific prose (the status banner, the scoreboard columns and the
 *      "honest problems" queue near the bottom are written by hand, not derived).
 *   3. Update the round-2 additions if the new round has them:
 *        ROUND1_SCORE   per-piece prior score, or null where none was archived
 *        MEASURED       per-module improved/regressed/standing, from A/B reverts
 *        WHOLE_FRAME    the four presets beside the plate each answers to
 *        ARBITERS       the whole-frame lenses and their scores
 *        FRAME_PROBLEMS the merged ranked whole-frame list
 *   4. node tools/progress.mjs
 *
 * Do not hand-edit progress.html — it is generated and will be overwritten.
 *
 * HOUSE RULE: this page is the run's record, so it never invents one. Where a round's
 * verdict or score was not archived, it says so and shows the remediation commit that
 * is on the record instead. Scores are printed bare because the critics attached no
 * scale to them; do not dress them up as n/5 or n/10. This applies to the three
 * whole-frame ARBITERS as much as to the per-piece scores: round 2 filed none, so
 * three empty slots are rendered rather than three plausible numbers.
 *
 * SECOND HOUSE RULE, added in round 2: when a later measurement contradicts something
 * this page already said, the old claim is struck through and the number that overturned
 * it is printed next to it. It is not deleted. A record that quietly edits itself is not
 * a record. (See the "honest problems" list, items 1 and 3.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ROUND_NO = 2;

// Round-2 critic verdicts, verbatim. One entry per piece, in page order.
const data = [
  {
    "piece": "10-terrain-streets",
    "goal": "Owns the ground: an SF heightfield of steep hills with the street grid draped over it, the bay water plane, and every road surface material — worn asphalt with patch seams and tar lines, lane paint and crosswalk wear, curbs, painted red curbs, concrete sidewalks with expansion joints, and inset cable-car track slots. It is the wet-road piece: puddle masks, roughness/normal variation and mirror reflections must be mesh- or material-side (a planar Reflector mesh plus env-map + puddle masks), NOT a screen-space post pass, because the composer belongs to 20-sky-atmosphere. It MUST publish in install: registry.set('terrain', { heightAt(x,z), laneAt(...), sidewalkPolys, roadNetwork }) — four other pieces place geometry off it, so this contract is load-bearing and must exist even before the surfacing is finished.",
    "preset": "overcast-combat",
    "barImages": [
      "07-combat-burningcars-wetroad.webp",
      "04-driving-goldenhour-chasecam.png",
      "05-daylight-crosswalk-traffic.png"
    ],
    "round2": {
      "score": 3,
      "barStillWins": true,
      "biggestGap": "The asphalt albedo is wrong at the most basic level: it is a warm brown, high-frequency salt-and-pepper speckle with essentially zero low-frequency structure. Ref 07 and ref 04 asphalt is near-neutral desaturated gray whose visible variation is almost entirely LOW frequency — broad tonal blotches of differing aggregate, straight-edged patch rectangles, black tar-snake seams, a darker gutter band, and two lighter wheel-polish tracks per lane — with per-pixel grain as a subtle sub-layer. Ours inverts that: all grain, no structure, and the wrong hue. This is a material defect, not a lighting one: it reproduces identically under overcast-combat (flat diffuse) and chase-day (low golden sun), two different cameras. The in-frame control proves it — in the same crop, the sidewalk, the concrete cable-car strip and the curb all render neutral gray under the same grade, so the warm cast lives in the road's own albedo, not in 20-sky-atmosphere's tone map.",
      "whyItLooksFake": "The road is brown. Zoom on /tmp/ours-road3.png next to /tmp/ref-road3.png and ours reads as coffee grounds or a speckled granite countertop, not asphalt — saturated orange-brown, with near-black grains against near-white grains (roughly ±60% value swing) where the reference sits within a few percent of neutral. Worse, the grain is the same apparent size and contrast at 30 m as at 2 m: the noise never attenuates toward the horizon, so it never resolves into a surface. No photograph of a street does that — real aggregate collapses into smooth tone by mid-distance. Secondary tell in the wet preset: the puddles are hard-edged rectangular mirror slabs with perfectly straight boundaries running parallel to the curb, reflecting sharp un-blurred crosswalk bars, and they are brighter/silver than the dry road. Ref 07's wet asphalt is darker than dry, with organic irregular boundaries and roughness-blurred reflections."
    }
  },
  {
    "piece": "20-sky-atmosphere",
    "goal": "Owns all light and the final image: an analytic sky dome (hard blue midday, the dusk deep-blue-to-orange gradient, flat bright overcast), sun disc with atmospheric bloom, the directional sun plus shadow setup, hemisphere/ambient fill, aerial-perspective fog, SF marine-layer fog bank rolling over the hills, and a PMREM environment map built from its own sky that replaces the host's placeholder background and environment. It is the sole owner of registry.set('render'): a composer with bloom, tonemap grade, subtle vignette/grain and optional SSAO — no other piece may claim that key. Must look right in all four presets, since every other piece is lit by it.",
    "preset": "dusk",
    "barImages": [
      "06-dusk-streetlights-wetroad.webp",
      "04-driving-goldenhour-chasecam.png",
      "01-daylight-street-onfoot.webp"
    ],
    "round2": {
      "score": 5,
      "barStillWins": true,
      "biggestGap": "Sky-driven ambient fill overpowers the sun key, so nothing in the frame is ever actually in shadow. Note first: the requested dusk frame (/tmp/critic-20-sky-atmosphere-r2.png) is this piece's BEST work and is genuinely near the bar — the sky gradient is almost numerically identical to ref 06 (ours zenith 59,63,82 / horizon 124,83,66 vs ref 51,59,84 / 123,85,66) and the full-frame luminance histograms nearly overlay. The failure appears the instant there is a key light, in the two sunlit presets I also captured: /tmp/critic-20-chase.png and /tmp/critic-20-day.png. Measured region averages, chase-day vs ref 04 at matched sky brightness (ours 201, ref 204): our backlit asphalt averages lum 70 where ref 04's is 40, and our camera-facing right facade is 119 where ref's is 78 — sky:road collapses to 2.9:1 against the reference's 5.1:1. Same story at midday vs ref 01: our brightest sunlit ground reaches only 135 where ref 01 hits 209, and our deepest open shade bottoms out at (35,43,62) — blue, B>R by 27 — where ref 01's shade is (38,25,20) and (2,0,0), warm and crushed. Every surface, whichever way it faces, lands in the same 60–130 midtone band. No key/fill ratio means no light direction, no form, no depth: the sunlit presets read as an HDRI-lit architectural render, not a photograph. Dusk survives only because dusk has no key light to lose.",
      "whyItLooksFake": "In the golden-hour chase shot the sun is straight down the street, directly behind the buildings — yet the camera-facing brick facades on BOTH sides are fully lit, bright saturated brick-red and near-white stone, as legible and contrasty as if they were front-lit at noon. In ref 04 the equivalent backlit facades are dark grey-brown silhouettes with at most a rim, and the road is a dark plane broken only by a specular streak toward the sun. Ours has no silhouette anywhere and a flat, evenly bright road. A viewer who never sees a number reads it instantly: the light is coming from everywhere, so it is coming from nowhere."
    }
  },
  {
    "piece": "30-buildings",
    "goal": "Owns the built edge of the street: San Francisco Victorians with bay windows and bracketed cornices, stucco three-flats, brick and corrugated commercial storefronts with roll-up doors, and a downtown tower cluster receding into haze. Facades need real material response — window glass that reflects the sky, painted trim, worn stucco and brick drawn to canvas — and rooflines must step with the hill grade rather than sit level. Consumes registry.on('terrain', ...) for ground height and block footprints and does ALL placement inside that callback, so load order never matters.",
    "preset": "onfoot-day",
    "barImages": [
      "01-daylight-street-onfoot.webp",
      "02-daylight-wetlot-onfoot.webp",
      "05-daylight-crosswalk-traffic.png"
    ],
    "round2": {
      "score": 4,
      "barStillWins": true,
      "biggestGap": "Every window in the frame — sunlit facade, shaded facade, upper storey, storefront, near and far — is the same flat dark navy value. Roughly 60 openings, one value. Nothing on the buildings varies pane to pane, so the whole street wall reads as painted cardboard rather than as buildings people live behind.",
      "whyItLooksFake": "Glass is never brighter than the wall it sits in. On a clear midday street, sky-reflecting panes are usually the brightest thing on a facade and a row of them is wildly uneven — bright, black, curtained, bright again. Ours sample rgb(14,18,27) to rgb(63,74,97) across the entire shot, all the same blue hue, with the sunlit facade in /tmp/LIT.png showing 15+ identical navy rectangles sitting directly next to bright blue sky. Second tell reinforcing it: the glass is coplanar with its white casing, so there is no dark reveal line under any window head or sill, and the projecting bays throw almost no shadow on their own wall — the facades have no depth to catch light. (The mid-block pink building at ~x=500 is a fully blank untextured box with zero openings, the same failure taken to its limit.)"
    }
  },
  {
    "piece": "40-street-props",
    "goal": "Owns street density — the single biggest 'is this real' lever after light: streetlights (with visible pools and glow at dusk), traffic signals, utility poles with sagging wire spans and Muni overhead catenary, hanging shop signage and awnings, hydrants, parking meters, newspaper boxes, bus shelters, trash bags, dumpsters and litter/debris scatter. Street trees are SF species — cypress, ficus, London plane — explicitly NO palm trees. Consumes registry.on('terrain', ...) for sidewalk polygons and ground height and does all placement inside that callback.",
    "preset": "onfoot-day",
    "barImages": [
      "01-daylight-street-onfoot.webp",
      "05-daylight-crosswalk-traffic.png",
      "06-dusk-streetlights-wetroad.webp"
    ],
    "round2": {
      "score": 4,
      "barStillWins": true,
      "biggestGap": "The street trees have no architecture. In the reference a street tree is a thick pale trunk rising off the sidewalk, forking into major limbs, with the crown starting well above head height and the storefronts and sidewalk fully visible underneath it. Ours is a continuous green curtain that hangs from the top of frame down to van-roof / awning level with no trunk visible anywhere in the shot. It is the largest-screen-area prop in the frame and it is the one that reads as \"asset\", not \"place\".",
      "whyItLooksFake": "You cannot see under our canopies. In the daylight shot the mid-ground on both sides is a solid mass of foliage pressed flat against the buildings, occluding the shopfronts, the sidewalk and the receding street. A real street lined with London planes or ficus reads as a colonnade — trunk, gap, trunk, gap — with a lit floor running away beneath it, and that under-canopy corridor is most of the depth cue in reference 05. Ours has zero of it, so the mid-distance collapses into a green wall and the whole frame loses the layer where perspective should be doing its work."
    }
  },
  {
    "piece": "50-vehicles-traffic",
    "goal": "Owns everything that is a vehicle: procedurally built sedans, SUVs, taxis, delivery vans and Muni buses with clearcoat paint, tinted glass, chrome, rubber tires and correct proportions; the drivable hero car; AI traffic flowing in the lanes with headlights/taillights at dusk; parked cars along curbs; and burning wrecks with fire and vertical smoke columns for the combat framing. Owns the chase camera ONLY when ctx.preset.kind === 'chase' — the rig initializes from ctx.preset.camera and only diverges under live input, and is a hard no-op for other kinds so the hand-tuned bar framing is never silently overridden. Consumes registry.on('terrain', ...) for lane paths and ground height.",
    "preset": "chase-day",
    "barImages": [
      "04-driving-goldenhour-chasecam.png",
      "05-daylight-crosswalk-traffic.png",
      "07-combat-burningcars-wetroad.webp"
    ],
    "round2": {
      "score": 4,
      "barStillWins": true,
      "biggestGap": "Vehicle paint has essentially no environment reflection — every car in frame is a uniformly-lit, seamless solid-color slab, so nothing reads as painted metal.",
      "whyItLooksFake": "Sample the hero car in either shot: the roof, the shoulder and the door side all land at nearly the same value. There is no graded sky reflection running down the horizontals and no dark ground reflection on the verticals — the two things that, in ref 04 and ref 07, tell your eye \"this is clearcoat over metal.\" Compounding it, the greenhouse is one continuous opaque matte band with no B-pillar, no window frame and no dark interior behind it, so the glass renders brighter and flatter than real tinted glass ever does. The loft is also completely seamless: no door shut lines, no beltline crease, no separate bumper/valance, no chrome handles or mirror caps. With no edges to catch a highlight and no reflection gradient to grade across them, a car at 20m in our frame (the blue wagon at left in chase-day, the van in the combat shot) collapses to a single flat blue shape, while the yellow taxi at the same distance in ref 05 still shows black window frames, a chrome bumper strip, a specular hot spot on the hood and dark tire in an arch. Two secondary tells stack on top: the only bright specular on the hero coupe is a wide uniform peach band along the roof/trunk lip that reads as emissive tape rather than a reflection, and the two chrome exhaust tips render as pale round pegs at the bottom of the rear fascia where a real car shows dark recessed outlets. Note that the fire and vertical smoke columns in overcast-combat do render, and wheels with 5-spoke rims are visibly present at 3/4 angles — those are not the problem."
    }
  },
  {
    "piece": "60-actors",
    "goal": "Owns the player character and pedestrians — the figure fills a large fraction of frame in bars 01/02/03/07, so a bad silhouette reads as fake instantly: correct human proportions, clothed body with separated shirt/trousers/shoes, plausible walk and cover/aim stances, and a tight contact shadow grounding the feet. Also owns sidewalk pedestrian traffic for street life. Owns the third-person camera ONLY when ctx.preset.kind is 'onfoot' or 'combat' — rig initializes from ctx.preset.camera, diverges only under live input, hard no-op otherwise; the character is placed to match the given framing, never the reverse. No HUD or minimap. Consumes registry.on('terrain', ...) for ground height.",
    "preset": "onfoot-day",
    "barImages": [
      "01-daylight-street-onfoot.webp",
      "02-daylight-wetlot-onfoot.webp",
      "03-combat-cover-explosion.webp"
    ],
    "round2": {
      "score": 4,
      "barStillWins": true,
      "biggestGap": "The figure's silhouette is completely unbroken — every contour is a single clean swept curve (shoulder→sleeve, hip→trouser→shoe, hair→sky), so at ~350px of a 720px frame the character reads as a smooth-carved mannequin rather than a clothed person. In refs 01 and 02 the outline is deliberately ragged at every one of those junctions.",
      "whyItLooksFake": "The trouser cuff meets the shoe in a perfectly straight line with zero denim stack. In ref 02 the jeans crumple and pile over the sneaker tops with two or three visible fold rolls, and the orange sole juts past the upper; in ref 01 the socks stack above the boot and the boot tongue breaks the ankle. Ours goes cylinder → shoe with a razor cut. Same failure repeats up the body: the jacket hem is a dead-horizontal slice across the hips with no jut or left/right asymmetry (ref 02's shirt tail hangs unevenly past the hip), the sleeve ends in a clean band instead of bunching at the wrist, the hands are tapered stumps with no thumb break, and the hair is a smooth dome giving a mathematically clean arc against the sky. The pedestrians are worse — the one at x≈900 has arms fused into the torso and reads as a chess piece. Two things I checked and am explicitly NOT charging you for: the lighting is not flat (sampled jacket center lum 103 → right edge 59 → sleeve 42, a legitimate 2.5x directional falloff), and the walk pose under ?actors=walk is genuinely good — asymmetric arm swing, real stride, believable weight. The rig is fine. The surface it's wearing is not."
    }
  }
];

// Round 1 left no archived verdict text in this repo. What IS on the record is
// the remediation commit each builder landed in response to it. We show that and
// leave the round-1 score explicitly blank rather than reconstructing a number.
const ROUND1 = {
  '10-terrain-streets': {
    fix: ['c258231', 'give the asphalt a dark floor and real aggregate'],
    build: [
      ['c4b23f5', 'SF heightfield, draped street grid, wet road surfacing'],
      ['90d2538', 'calibrate wet surfacing against the reference plates'],
      ['21b29f2', "narrow the hero street to the city's agreed kerb line"],
    ],
  },
  '20-sky-atmosphere': {
    fix: ['e25ae28', 'put the chroma back in the twilight sky'],
    build: [
      ['854c129', 'analytic sky dome, sun/shadow rig, PMREM env from own sky'],
      ['a00083c', 'composer with depth fog, bloom, tonemap grade'],
      ['0f7ad64', 'read live camera in the composer, widen dusk afterglow'],
      ['f41fab4', 'match dusk sky to measured reference, depth AO, shadow-gain toe'],
      ['258054e', 'endpoint-preserving contrast, daylight sky and shadow fill'],
    ],
  },
  '30-buildings': {
    fix: ['4651ca2', 'cut window openings into the wall instead of pasting them on'],
    build: [
      ['cb384af', 'San Francisco built edge — Victorians, flats, storefronts, brick, downtown'],
      ['ba42c33', 'make the terrain race safe, commit the build only on success'],
      ['413adfe', 'give every wall metre-to-building-scale wear'],
    ],
  },
  '40-street-props': {
    fix: ['dedee54', 'make the traffic signals read as signals in full sun'],
    build: [
      ['fa60f32', 'SF street furniture, overhead wire net, and street trees'],
      ['03f30ae', 'near-field road scatter, crown-correct debris, lamp banners'],
    ],
  },
  '50-vehicles-traffic': {
    fix: ['5d833ff', 'cut real wheel arches into the loft'],
    build: [
      ['b80a741', 'procedural vehicles, AI traffic, wrecks, chase rig'],
      ['534bdbe', 'consume terrain street lanes, yaw-only chase rig, polish'],
    ],
  },
  '60-actors': {
    fix: ['23cef4e', 'anchor the ground shadow at the soles, per foot'],
    build: [
      ['fd98c93', 'player character, pedestrians, dormant third-person rig'],
      ['be9e716', 'verify and tighten the contact decal, tilt it into the grade'],
    ],
  },
};

// Round-1 scores, per piece. All null: the round-1 critics recorded no score
// (see ROUND1 above). The movement cell therefore prints the absence, not a
// delta, and no piece can carry a *critic* regression mark this round. Do not
// fill these with a reconstructed number to make the arrow work.
const ROUND1_SCORE = {
  '10-terrain-streets': null, '20-sky-atmosphere': null, '30-buildings': null,
  '40-street-props': null, '50-vehicles-traffic': null, '60-actors': null,
};

// Measured per-module movement, from the round-2 integration verification pass
// (commit 7214c3d). Each figure was produced by reverting ONE module at a time
// inside a HEAD worktree and re-measuring, so every line is attributable to that
// module's round-2 commit and nothing else.
//
// This is a SEPARATE AXIS from the critic score above. A builder can move the
// number they aimed at and break one nobody was watching in the same commit, so
// improved/regressed are listed side by side and never netted into one arrow.
// `standing` is measured state the A/B says round 2 did not cause. Where a
// module got no pixel measurement this round, it says "not measured" — which is
// not the same claim as "unchanged".
const MEASURED = {
  '10-terrain-streets': {
    improved: [
      'Near-field road luminance 76.8 → <b>57.2</b> (bar plate 01: 51.6). Was "poured concrete, 49% too bright".',
      'Warm cast R−B +11 → <b>+27.1</b> (bar: +26.1) — the asphalt finally has a hue.',
      'Surface grain hp 8.1 → <b>32.2</b> (bar: 22.6). Within 11% of the bar on all three figures; the verification pass called it <b>the round’s best single change</b>.',
    ],
    regressed: [
      'The grain does not attenuate with distance: <b>32.2 near / 24.0 mid, ratio 0.75</b>, where the bar goes 22.6 → 12.7 (0.56). That is the sandpaper read at range.',
      '<code>overcast-combat</code> has a visible material seam down one roadway. Sampling across y=560: luminance <b>48 → 103</b> and R−B <b>+13 → −7.6</b> — the wet mirror is a cooler, brighter <i>different material</i> butted against dry asphalt. Plate 07’s road never flips hue (+18 → +70) and varies 1.6×, not 2.1×.',
      'Largest single contributor to the dusk over-orange: reverting this module alone drops dusk highlight chroma by <b>21.1</b>.',
    ],
    standing: [],
    // The critic verdict quoted directly above this block on the page says the
    // road is "the wrong hue"; the first measured line in this block says the
    // hue now matches the bar. Both are on the record and they collide on the
    // same card, so the card resolves it rather than leaving the reader to find
    // the amendment 3000px further down.
    note: '<b>This block and the verdict above it disagree, on purpose.</b> The round-2 critic charged the asphalt as "the wrong hue"; the measurement says the warm cast is the cast plate 01 has (+27.1 vs +26.1) and the near-field luminance is close too (57.2 vs 51.6). Where they <i>agree</i> is the grain — the critic wrote that "the noise never attenuates toward the horizon" and the ratio measures it at 0.75 against the bar\'s 0.56. Read together, the eye and the probe are describing one defect, and it is not colour. It is #3 on the merged whole-frame list below.',
  },
  '20-sky-atmosphere': {
    improved: [],
    regressed: [
      '<b>+4.1</b> of the dusk highlight-chroma excess is this module’s round-2 commit — the smallest of the four contributors, but a contributor.',
    ],
    standing: [
      '<code>dusk</code> is the closest to the bar we have anywhere in the set: p05 <b>16 vs 17</b>, p95 <b>85 vs 91</b>, zenith <b>62.6 vs 57.3</b> against plate 06.',
      'The daylight key light is <b>the single most damaging thing left in the whole set</b>, and the per-module A/B is explicit that no round-2 change caused it — it is the standing state of the daylight rig. See the whole-frame section below for the numbers.',
    ],
  },
  '30-buildings': {
    improved: [
      'Cut window openings instead of pasted ones: dusk top-2% highlights 170.6 → <b>130.6</b> (bar plate 06: 126.9). The recessed windows stopped glowing.',
    ],
    regressed: [
      '<b>+12.0</b> of the dusk highlight-chroma excess is this module’s round-2 commit.',
    ],
    standing: [],
  },
  '40-street-props': {
    improved: [
      'The traffic signals now read as red/amber/green lenses in full sun. In round 1 they were dark boxes.',
    ],
    regressed: [
      '<b>The clearest regression of the round.</b> The dusk lamp pool went <b>27.6 → 78.4</b> from this module’s round-2 commit — from 27% <i>under</i> the bar (37.6) to <b>108% over</b> it — and flatter with it (hp 13.9 → 8.4).',
      '<b>+15.1</b> of the dusk highlight-chroma excess.',
    ],
    standing: [],
  },
  '50-vehicles-traffic': {
    improved: [],
    regressed: [],
    standing: [],
    notMeasured: 'No round-2 pixel A/B exists for this module — the verification pass isolated the four modules that moved the dusk grade, and this was not one of them. What is verified here is behavioural, not photometric: enter → drive → exit works in all five playtest targets, and the chase rig is a hard no-op in the three non-chase presets.',
  },
  '60-actors': {
    improved: [],
    regressed: [],
    standing: [],
    notMeasured: 'No round-2 pixel A/B exists for this module. What is verified is behavioural: nine isolated reps of the enter → drive → exit → walk cycle measured <b>1.26–1.28 m</b> of walk travel with a worst frame of 11 ms at a sustained 120 fps.',
  },
};

// ---------------------------------------------------------------------------
// WHOLE-FRAME ROUND 2. The per-piece critics each judge one module through one
// preset; this section judges the four finished frames as frames. The pairing
// preset → plate is not a choice made here: onfoot-day/dusk/overcast-combat are
// the pairings the verification pass measured against, and chase-day → 04 is
// AGENTS.md's own preset table.
//
// The frames are shots/final/*.png at commit 7214c3d — deliberately NOT re-shot
// for this page. They are the exact frames every number below was measured from,
// and a fresh capture would no longer be the thing described.
const WHOLE_FRAME = [
  {
    preset: 'onfoot-day',
    plate: '01-daylight-street-onfoot.webp',
    verdict: 'weakest',
    line: 'The weakest of our four, and the one that carries the set’s worst problem: the daylight key light. Brightest 2% of non-sky pixels reach lum <b>184.1</b> against the plate’s <b>245.2</b>, and the colour of that key is R−B <b>+1.5</b> against <b>+28.7</b>. Sunlit facade lum 108.9 / R−B −7.5 vs the plate’s 162.9 / +61.4; shaded facade 44.4 vs 23.8, so the shadows sit <b>1.9× too bright</b>. Whole-frame R−B <b>−17.6</b> vs +5.8 — blue sky fill, not sun, is setting the cast. The module logs a 57° sun; the pixels do not show one.',
  },
  {
    preset: 'chase-day',
    plate: '04-driving-goldenhour-chasecam.png',
    verdict: 'unmeasured',
    line: 'No whole-frame photometry was recorded for <code>chase-day</code> in round 2 — the verification pass measured the other three — and this page will not back-fill numbers it does not have. What <i>is</i> on the record for this frame: it shoots clean at 7/7 modules, 0 errors, non-black, and the drive/enter/exit cycle works in it. The pairing to plate 04 is AGENTS.md’s preset table, not a choice made here.',
  },
  {
    preset: 'dusk',
    plate: '06-dusk-streetlights-wetroad.webp',
    verdict: 'closest',
    line: 'Closest to the bar of anything we have — p05 <b>16 vs 17</b>, p95 <b>85 vs 91</b>, zenith <b>62.6 vs 57.3</b> — and simultaneously the frame with the clearest round-2 regression. It is over-lit and about <b>3× too orange</b>: highlight chroma R−B <b>+87.2</b> against the plate’s <b>+29.1</b>. Four modules each pushed it there (terrain +21.1, props +15.1, buildings +12.0, sky +4.1) and the lamp pool alone went 27.6 → <b>78.4</b> against a bar of 37.6.',
  },
  {
    preset: 'overcast-combat',
    plate: '07-combat-burningcars-wetroad.webp',
    verdict: 'seam',
    line: 'A visible material seam runs down one roadway. Sampling across y=560: luminance <b>48 → 103</b>, R−B <b>+13 → −7.6</b> — the hue flips sign, so the wet mirror is not wet asphalt, it is a second material butted against the first. Plate 07’s road never flips hue (+18 → +70) and varies 1.6×, not 2.1×. The frame is also nearly monochrome: saturation <b>0.021 vs 0.174</b>.',
  },
];

// The three whole-frame arbiters. Round 2 archived no arbiter verdict and no
// arbiter score, so all three slots print the absence. HOUSE RULE, restated:
// where a score was not recorded this page says so — it does not manufacture a
// number to fill a box that looks empty. Do not "reconstruct" these from the
// per-piece scores; they are a different judgement of a different artefact.
const ARBITERS = [
  { lens: 'Lens 1', role: 'Independent whole-frame arbiter — first pass' },
  { lens: 'Lens 2', role: 'Independent whole-frame arbiter — second pass' },
  { lens: 'Lens 3', role: 'Independent whole-frame arbiter — third pass' },
];

// The merged, ranked whole-frame problem list. Since the three arbiters filed
// nothing, the merge has exactly one source: the round-2 integration
// verification pass at 7214c3d, whose findings ARE whole-frame and ARE measured.
// Each item carries the measurement that earned its rank and the module that
// owns the fix. Ranked by how much of the frame the defect governs.
const FRAME_PROBLEMS = [
  {
    n: 1,
    head: 'The daylight key light in <code>onfoot-day</code> — our flagship on-foot preset is lit like an overcast render.',
    owner: '20-sky-atmosphere',
    body: 'Sunlight is landing colourless and weak while blue sky fill sets the whole frame’s cast, and the shadows sit 1.9× too bright. This is why <code>onfoot-day</code> is the weakest of the four while <code>dusk</code> — which has no key light to lose — is the closest to the bar we have.',
    table: [
      ['brightest 2% of non-sky pixels, luminance', '184.1', '245.2'],
      ['…their R−B (the colour of the key)', '+1.5', '+28.7'],
      ['sunlit facade', 'lum 108.9, R−B −7.5', 'lum 162.9, R−B +61.4'],
      ['shaded facade', 'lum 44.4', 'lum 23.8'],
      ['frame median (non-sky)', '36.3', '65.6'],
      ['whole-frame R−B', '−17.6', '+5.8'],
    ],
    caveats: [
      'The per-module A/B is explicit: <b>no single round-2 change caused this</b>. It is the standing state of 20-sky-atmosphere’s daylight rig, which is why it is ranked #1 rather than listed as a regression.',
      'Fair caveat, and it applies to <b>the median row only</b>: our street is an SF canyon, 13.2% sky against the plate’s 20.3%, so part of that gap is framing. The highlight chroma and the sunlit-facade numbers are not explained by framing.',
    ],
  },
  {
    n: 2,
    head: 'Dusk is over-lit and 3× too orange — and four modules each pushed it there, so nobody owns the sum.',
    owner: 'cross-module — no single owner, which is the problem',
    body: 'Highlight chroma R−B <b>+87.2</b> against the bar’s <b>+29.1</b>. Reverting one module at a time: <b>terrain +21.1, props +15.1, buildings +12.0, sky +4.1</b>. The lamp pool alone went <b>27.6 → 78.4</b> from 40-street-props’ round-2 commit — from 27% under the bar (37.6) to <b>108% over</b> — and flattened with it (hp 13.9 → 8.4). Every one of those four commits was a defensible local improvement. The sum is not.',
    table: null,
    caveats: ['Round 3 needs one module accountable for the dusk grade end to end, or the same four-way drift happens again.'],
  },
  {
    n: 3,
    head: 'The asphalt grain does not attenuate with distance.',
    owner: '10-terrain-streets',
    body: 'Ours <b>32.2 near / 24.0 mid</b>, ratio <b>0.75</b>; the bar goes 22.6 → 12.7, ratio <b>0.56</b>. Near-field asphalt is now within 11% of the bar on luminance, hue and grain — the material itself is close. It is the falloff that is missing, and that is what produces the sandpaper read at range.',
    table: null,
    caveats: ['Note this sits directly under the round’s best change. Same module, same commit: the near field was fixed and the distance behaviour was not looked at.'],
  },
  {
    n: 4,
    head: '<code>overcast-combat</code> has a visible material seam down one roadway, and the frame is nearly monochrome.',
    owner: '10-terrain-streets',
    body: 'Across y=560: luminance <b>48 → 103</b> and R−B <b>+13 → −7.6</b>. The hue flipping sign is the tell — the wet mirror is not wet asphalt, it is a second material with a hard butt joint against the dry road. Plate 07 never flips hue (+18 → +70) and varies 1.6×, not 2.1×. Whole-frame saturation <b>0.021 vs 0.174</b>: overcast is not the same thing as colourless.',
    table: null,
    caveats: [],
  },
];

// Which bar plate each reference file pins down (reference/BAR.md).
const BAR_ROLE = {
  '01-daylight-street-onfoot.webp': 'Harsh midday key, long hard shadows, on-foot third-person framing, worn asphalt with patch seams',
  '02-daylight-wetlot-onfoot.webp': 'Standing water on concrete, sharp contact shadows, roll-up doors, litter as scatter detail',
  '03-combat-cover-explosion.webp': 'Cover stance behind a vehicle, fireball + smoke plume, enemy NPCs mid-animation',
  '04-driving-goldenhour-chasecam.png': 'Chase-cam height/FOV, low sun with atmospheric bloom, lane paint and road wear, terrain rise at horizon',
  '05-daylight-crosswalk-traffic.png': 'Traffic density and variety at an intersection, crosswalk wear, street trees, pedestrians',
  '06-dusk-streetlights-wetroad.webp': 'The dusk gradient, streetlight pools on wet road, headlights as light sources, near-black shadows that hold detail',
  '07-combat-burningcars-wetroad.webp': 'Mirror-wet asphalt reflecting sky and wrecks, vertical smoke columns, overcast diffuse light',
};

const OWNS = {
  '10-terrain-streets': 'the ground',
  '20-sky-atmosphere': 'all light and the final image',
  '30-buildings': 'the built edge of the street',
  '40-street-props': 'street density',
  '50-vehicles-traffic': 'everything that is a vehicle',
  '60-actors': 'the player character and pedestrians',
};

const e = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const scoreClass = (n) => (n <= 3 ? 'bad' : n === 4 ? 'mid' : 'ok');

// The MEASURED / WHOLE_FRAME / FRAME_PROBLEMS strings above are author-written
// and deliberately carry inline markup (<b>, <i>, <code>) so a measurement can
// bold its own number. They are interpolated raw. Everything sourced from a
// critic verdict still goes through e(). Keep that split: verdict text is
// quoted evidence and must never be able to inject markup into this page.
const raw = (s) => String(s);

const hasRegression = (p) => (MEASURED[p]?.regressed?.length || 0) > 0;

const movementCell = (d) => {
  const r1 = ROUND1_SCORE[d.piece];
  if (r1 === null || r1 === undefined) {
    return `<td class="cell-move"><span class="move"><i>not recorded</i> <b>→</b> ${d.round2.score}</span></td>`;
  }
  const delta = d.round2.score - r1;
  const dir = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
  return `<td class="cell-move"><span class="move ${dir}">${r1} <b>→</b> ${d.round2.score}</span></td>`;
};

const measuredCell = (piece) => {
  const m = MEASURED[piece];
  if (m.notMeasured) return '<td><span class="chip na">not measured</span></td>';
  const bits = [];
  if (m.improved.length) bits.push(`<span class="chip up">improved ×${m.improved.length}</span>`);
  if (m.regressed.length) bits.push(`<span class="chip down">regressed ×${m.regressed.length}</span>`);
  if (!bits.length) bits.push('<span class="chip na">not measured</span>');
  return `<td class="cell-chips">${bits.join(' ')}</td>`;
};

// Round 1 → round 2, per piece, on both axes at once: the critic score (which
// has no round-1 value to move from) and the measured A/B (which does).
const movementBlock = (d) => {
  const m = MEASURED[d.piece];
  const r1 = ROUND1_SCORE[d.piece];
  const list = (cls, mark, items) => items.map((t) => `        <li class="${cls}"><span class="mk">${mark}</span><span>${raw(t)}</span></li>`).join('\n');
  const rows = [
    m.improved.length ? list('up', '▲', m.improved) : '',
    m.regressed.length ? list('down', '▼', m.regressed) : '',
    m.standing.length ? list('flat', '=', m.standing) : '',
  ].filter(Boolean).join('\n');

  return `    <div class="mv${hasRegression(d.piece) ? ' mv-reg' : ''}">
      <h3 class="mv-h">Round 1 → round ${ROUND_NO} <span class="dim">— score movement, then measured movement</span></h3>
      <p class="mv-score">
        <span class="mv-label">Critic score</span>
        <span class="move"><i>${r1 === null ? 'not recorded' : r1}</i> <b>→</b> ${d.round2.score}</span>
        <span class="mv-why">Round 1 archived no score for any piece, so there is no delta to draw. This page will not
        reconstruct one — and because of that, <b>no piece carries a critic regression mark this round</b>.
        The regression evidence below is measured, not scored.</span>
      </p>
      ${m.notMeasured
        ? `<p class="mv-none">${raw(m.notMeasured)}</p>`
        : `<ul class="mv-list">\n${rows}\n      </ul>
      ${m.note ? `<p class="mv-note">${raw(m.note)}</p>` : ''}
      <p class="mv-src">Source: the round-2 integration verification pass at <code>7214c3d</code>, which isolated each
      figure by reverting this one module inside a HEAD worktree and re-measuring.</p>`}
    </div>`;
};

const summaryRows = data.map((d) => `        <tr${hasRegression(d.piece) ? ' class="row-reg"' : ''}>
          <th scope="row"><code>${e(d.piece)}</code></th>
          <td class="dim">${e(OWNS[d.piece])}</td>
          <td><span class="preset">${e(d.preset)}</span></td>
          <td class="cell-na">not recorded</td>
          <td><span class="score-pill ${scoreClass(d.round2.score)}">${d.round2.score}</span></td>
${movementCell(d)}
${measuredCell(d.piece)}
          <td class="cell-verdict">${d.round2.barStillWins ? '<span class="wins">bar still wins</span>' : '<span class="passed">ours wins</span>'}</td>
        </tr>`).join('\n');

const cards = data.map((d, i) => {
  const r1 = ROUND1[d.piece];
  const primary = d.barImages[0];
  const secondary = d.barImages.slice(1);
  return `  <section class="piece" id="${e(d.piece)}">
    <header class="piece-head">
      <div class="piece-id">
        <span class="idx">${String(i + 1).padStart(2, '0')}</span>
        <h2>${e(d.piece)}</h2>
        <span class="owns">owns ${e(OWNS[d.piece])}</span>
      </div>
      <div class="piece-flags">
        <span class="preset">preset · ${e(d.preset)}</span>
        <span class="round-chip">round ${ROUND_NO}</span>
        ${hasRegression(d.piece) ? '<span class="flag-reg">MEASURED REGRESSION</span>' : ''}
        ${d.round2.barStillWins ? '<span class="flag-wins">BAR STILL WINS</span>' : '<span class="flag-passed">OURS WINS</span>'}
        <span class="score-block ${scoreClass(d.round2.score)}">
          <b>${d.round2.score}</b><i>round-${ROUND_NO} critic score</i>
        </span>
      </div>
    </header>

    <div class="pair">
      <figure class="shot-fig">
        <div class="shot"><img src="shots/current/${e(d.piece)}.png" alt="Current Mirage output for ${e(d.piece)} at preset ${e(d.preset)}" loading="lazy"></div>
        <figcaption class="shot-cap ours"><span class="tag">OURS</span> <code>shots/current/${e(d.piece)}.png</code> <span class="dim">— captured this round at <b>${e(d.preset)}</b>, 1280×720</span></figcaption>
      </figure>
      <figure class="shot-fig">
        <div class="shot"><img src="reference/gtav/${e(primary)}" alt="GTA V reference plate ${e(primary)}" loading="lazy"></div>
        <figcaption class="shot-cap bar"><span class="tag">THE BAR</span> <code>reference/gtav/${e(primary)}</code> <span class="dim">— GTA V, the fidelity target</span></figcaption>
      </figure>
    </div>
    <p class="pair-note">Both boxes are the same size and the same 16:9 frame; plates that are not 16:9 letterbox rather than crop, so nothing in the comparison is trimmed away. Primary plate is <code>${e(primary)}</code> — ${e(BAR_ROLE[primary] || '')}.</p>

    <div class="verdict">
      <h3 class="verdict-h">Biggest gap <span class="dim">— round ${ROUND_NO}, the one thing to fix next</span></h3>
      <p class="gap">${e(d.round2.biggestGap)}</p>
      <h4 class="why-h">Why it looks fake</h4>
      <p class="why">${e(d.round2.whyItLooksFake)}</p>
    </div>

${movementBlock(d)}

    <div class="rounds">
      <div class="round r1">
        <h4>Round 1</h4>
        <p class="na">Verdict text not archived in this repo — the round-1 critic reports were not written to disk, and this page will not reconstruct them. <b>Score: not recorded.</b></p>
        <p class="rec">What is on the record is the remediation the builder landed in response to round 1:</p>
        <ul class="commits">
          <li class="fixline"><code>${e(r1.fix[0])}</code> ${e(d.piece)}: ${e(r1.fix[1])}</li>
        </ul>
        <details>
          <summary>Round-1 build commits (${r1.build.length})</summary>
          <ul class="commits">
${r1.build.map(([h, m]) => `            <li><code>${e(h)}</code> ${e(m)}</li>`).join('\n')}
          </ul>
        </details>
      </div>
      <div class="round r2">
        <h4>Round ${ROUND_NO} <span class="score-inline ${scoreClass(d.round2.score)}">${d.round2.score}</span></h4>
        <p class="rec">Critic ran the game at <b>${e(d.preset)}</b>, screenshotted it, and compared against the plates below. Verdict: <b class="${d.round2.barStillWins ? 'wins' : 'passed'}">${d.round2.barStillWins ? 'the bar still wins' : 'ours wins'}</b>, so the piece goes back for round ${ROUND_NO + 1}.</p>
        <p class="rec dim">Also judged against:</p>
        <div class="thumbs">
${secondary.map((f) => `          <figure class="thumb"><div class="thumb-box"><img src="reference/gtav/${e(f)}" alt="Reference plate ${e(f)}" loading="lazy"></div><figcaption><code>${e(f)}</code><span>${e(BAR_ROLE[f] || '')}</span></figcaption></figure>`).join('\n')}
        </div>
      </div>
    </div>

    <details class="goal">
      <summary>Piece brief (what this module is contracted to own)</summary>
      <p>${e(d.goal)}</p>
    </details>
  </section>`;
}).join('\n\n');

// ---- whole-frame section -------------------------------------------------
// Same .pair/.shot classes as the per-piece comparison, so "identical box size"
// is structural here rather than re-specified and re-drifted.
const framePairs = WHOLE_FRAME.map((f) => `    <section class="frame">
      <header class="frame-head">
        <span class="preset">${e(f.preset)}</span>
        <span class="frame-vs dim">vs</span>
        <code class="frame-plate">${e(f.plate)}</code>
        <span class="frame-tag ${e(f.verdict)}">${
          f.verdict === 'weakest' ? 'weakest of the four'
          : f.verdict === 'closest' ? 'closest to the bar'
          : f.verdict === 'seam' ? 'material seam'
          : 'no whole-frame measurement on record'}</span>
      </header>
      <div class="pair">
        <figure class="shot-fig">
          <div class="shot"><img src="shots/final/${e(f.preset)}.png" alt="Mirage final frame at preset ${e(f.preset)}" loading="lazy"></div>
          <figcaption class="shot-cap ours"><span class="tag">OURS</span> <code>shots/final/${e(f.preset)}.png</code> <span class="dim">— the reviewed frame at <code>7214c3d</code>, 1280×720</span></figcaption>
        </figure>
        <figure class="shot-fig">
          <div class="shot"><img src="reference/gtav/${e(f.plate)}" alt="GTA V reference plate ${e(f.plate)}" loading="lazy"></div>
          <figcaption class="shot-cap bar"><span class="tag">THE BAR</span> <code>reference/gtav/${e(f.plate)}</code> <span class="dim">— ${e(BAR_ROLE[f.plate] || '')}</span></figcaption>
        </figure>
      </div>
      <p class="frame-line">${raw(f.line)}</p>
    </section>`).join('\n\n');

const arbiterCards = ARBITERS.map((a) => `      <div class="arb">
        <h4>${e(a.lens)}</h4>
        <div class="arb-score">—</div>
        <p class="arb-na">No verdict and no score on record for round ${ROUND_NO}.</p>
        <p class="arb-role">${e(a.role)}</p>
      </div>`).join('\n');

const rankedItems = FRAME_PROBLEMS.map((p) => `      <li class="rk">
        <div class="rk-n">${p.n}</div>
        <div class="rk-body">
          <h4>${raw(p.head)}</h4>
          <p class="rk-owner">owner: <code>${e(p.owner)}</code></p>
          <p class="rk-text">${raw(p.body)}</p>
${p.table ? `          <div class="tablewrap tight"><table class="mini">
            <thead><tr><th scope="col">measure — <code>onfoot-day</code></th><th scope="col">ours</th><th scope="col">bar, plate 01</th></tr></thead>
            <tbody>
${p.table.map(([k, a, b]) => `              <tr><th scope="row">${raw(k)}</th><td class="num ours-n">${raw(a)}</td><td class="num bar-n">${raw(b)}</td></tr>`).join('\n')}
            </tbody>
          </table></div>` : ''}
${p.caveats.map((c) => `          <p class="rk-caveat">${raw(c)}</p>`).join('\n')}
        </div>
      </li>`).join('\n');

const wholeFrameSection = `  <h2 class="sec-h" id="whole-frame">Whole frame — the four presets against the plates they answer to</h2>
  <p class="sec-lede">
    The six cards above each judge one module through one preset. This section judges the four finished frames
    <em>as frames</em>: everything in them at once, lit together, by whoever is looking. The frames are
    <code>shots/final/*.png</code> at commit <code>7214c3d</code> and are shown unretouched and un-reshot — they are
    the exact images every number below was measured from.
  </p>

${framePairs}

  <section class="notes arbitration">
    <h3>The three whole-frame arbiters</h3>
    <p class="arb-lede">
      Round ${ROUND_NO} was to be arbitrated a second time, whole-frame, through three independent lenses.
      <b>None of the three filed a verdict or a score.</b> The slots below are printed empty on purpose: this page is
      the run's record, and the record is that the arbitration did not land. Reconstructing three plausible numbers
      from the per-piece scores would make the page look complete and make it a lie — and they would not even be
      measuring the same artefact, since the arbiters judge whole frames and the per-piece critics judge modules.
    </p>
    <div class="arbs">
${arbiterCards}
    </div>
    <p class="arb-foot">
      <b>Overall score, all three lenses: not recorded.</b> What follows is therefore not a merge of three arbiter
      lists. It is the one whole-frame assessment that <em>does</em> exist on the record — the round-2 integration
      verification pass at <code>7214c3d</code> — whose findings are whole-frame, measured, and attributed per module.
      It is labelled as what it is.
    </p>
  </section>

  <section class="notes ranked-sec">
    <h3>Merged ranked problem list <span class="src-note">— source: integration verification at <code>7214c3d</code>, ranked by how much of the frame the defect governs</span></h3>
    <ol class="ranked">
${rankedItems}
    </ol>
    <p class="ranked-foot">
      Two probes were built during verification and are on disk for round 3: <code>tools/light.mjs</code>
      (sky-masked percentiles and key-light chroma — how #1 was measured) and <code>tools/grain.mjs</code>
      (surface grain, clip fraction, A/B pixel diff — how #3 and #4 were measured). Round 3 does not have to
      re-derive any of this by eye.
    </p>
  </section>
`;

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<!-- Live page: re-reads itself every 15s so it stays current as later rounds
     overwrite shots/current/*.png and regenerate this file. -->
<meta http-equiv="refresh" content="15">
<title>Mirage — Gauntlet Loop progress</title>
<style>
  :root{
    color-scheme: dark;
    --bg:#0a0c10; --panel:#11141b; --panel2:#161a23; --line:#252b37;
    --ink:#e2e7f0; --dim:#8b96ab; --dimmer:#606b7e;
    --amber:#ffb454; --red:#ff6b6b; --lime:#a3d977; --cyan:#63c6d8;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  *{box-sizing:border-box}
  body{
    margin:0; background:var(--bg); color:var(--ink);
    font:16px/1.6 var(--sans);
    -webkit-font-smoothing:antialiased;
    padding:0 0 6rem;
  }
  .wrap{max-width:1500px; margin:0 auto; padding:0 clamp(12px,3vw,40px)}
  code{font-family:var(--mono); font-size:.86em}
  .dim{color:var(--dim)} .dimmer{color:var(--dimmer)}

  /* ---------- masthead ---------- */
  .mast{border-bottom:1px solid var(--line); padding:2.6rem 0 1.6rem; margin-bottom:2rem}
  .kicker{font-family:var(--mono); font-size:.72rem; letter-spacing:.22em; text-transform:uppercase; color:var(--dimmer); margin:0 0 .7rem}
  h1{font-size:clamp(1.7rem,3.6vw,2.7rem); line-height:1.1; margin:0 0 .5rem; letter-spacing:-.02em; font-weight:650}
  h1 span{color:var(--dim); font-weight:400}
  .sub{margin:0; max-width:78ch; color:var(--dim); font-size:.98rem}

  .status{
    display:flex; flex-wrap:wrap; align-items:center; gap:.55rem 1.4rem;
    margin-top:1.5rem; padding:1rem 1.2rem;
    background:linear-gradient(90deg, rgba(255,180,84,.10), rgba(255,180,84,.02));
    border:1px solid rgba(255,180,84,.32); border-left:4px solid var(--amber);
    border-radius:4px;
  }
  .status b{font-family:var(--mono); font-size:.88rem; letter-spacing:.06em; text-transform:uppercase; color:var(--amber)}
  .status .sep{color:var(--dimmer)}
  .status span{font-size:.92rem; color:var(--dim)}
  .status .paused{color:var(--ink)}

  .meta-strip{display:flex; flex-wrap:wrap; gap:.4rem 1.6rem; margin-top:.9rem; font-family:var(--mono); font-size:.74rem; color:var(--dimmer); letter-spacing:.04em}
  .baked{margin:.9rem 0 0; font-size:.82rem; color:var(--dimmer); max-width:100ch; line-height:1.6}
  .baked b{color:var(--dim); font-weight:600}

  /* ---------- summary table ---------- */
  .board{margin:0 0 3.4rem}
  .board h2, .sec-h{
    font-family:var(--mono); font-size:.74rem; letter-spacing:.2em; text-transform:uppercase;
    color:var(--dimmer); margin:0 0 .8rem; font-weight:500;
  }
  .tablewrap{overflow-x:auto; border:1px solid var(--line); border-radius:5px; background:var(--panel)}
  table{border-collapse:collapse; width:100%; min-width:820px; font-size:.9rem}
  thead th{
    text-align:left; font-family:var(--mono); font-size:.68rem; letter-spacing:.14em; text-transform:uppercase;
    color:var(--dimmer); font-weight:500; padding:.75rem 1rem; border-bottom:1px solid var(--line); white-space:nowrap;
  }
  tbody td, tbody th{padding:.7rem 1rem; border-bottom:1px solid rgba(37,43,55,.6); text-align:left; font-weight:400; vertical-align:middle}
  tbody tr:last-child td, tbody tr:last-child th{border-bottom:0}
  tbody th code{color:var(--ink)}
  .cell-na{color:var(--dimmer); font-style:italic; font-size:.85rem}
  .wins{color:var(--amber); font-family:var(--mono); font-size:.8rem}
  .passed{color:var(--lime); font-family:var(--mono); font-size:.8rem}
  .preset{font-family:var(--mono); font-size:.76rem; color:var(--cyan); background:rgba(99,198,216,.09); border:1px solid rgba(99,198,216,.24); padding:.15rem .5rem; border-radius:3px; white-space:nowrap}
  .score-pill{
    display:inline-grid; place-items:center; width:1.9rem; height:1.9rem; border-radius:4px;
    font-family:var(--mono); font-weight:700; font-size:.95rem;
  }
  .score-pill.bad,.score-block.bad b,.score-inline.bad{color:var(--red)}
  .score-pill.mid,.score-block.mid b,.score-inline.mid{color:var(--amber)}
  .score-pill.ok,.score-block.ok b,.score-inline.ok{color:var(--lime)}
  .score-pill.bad{background:rgba(255,107,107,.11); border:1px solid rgba(255,107,107,.32)}
  .score-pill.mid{background:rgba(255,180,84,.11); border:1px solid rgba(255,180,84,.32)}
  .score-pill.ok{background:rgba(163,217,119,.11); border:1px solid rgba(163,217,119,.32)}
  .scale-note{margin:.7rem 0 0; font-size:.82rem; color:var(--dimmer); max-width:90ch}

  /* ---------- piece card ---------- */
  .piece{
    border:1px solid var(--line); border-radius:6px; background:var(--panel);
    padding:clamp(14px,2.2vw,26px); margin:0 0 2.2rem;
  }
  .piece-head{display:flex; flex-wrap:wrap; gap:1rem; align-items:flex-start; justify-content:space-between; margin-bottom:1.3rem}
  .piece-id{display:flex; flex-wrap:wrap; align-items:baseline; gap:.6rem}
  .idx{font-family:var(--mono); font-size:.78rem; color:var(--dimmer)}
  .piece-id h2{font-family:var(--mono); font-size:1.18rem; margin:0; letter-spacing:-.01em; font-weight:600}
  .owns{color:var(--dim); font-size:.88rem}
  .piece-flags{display:flex; flex-wrap:wrap; align-items:center; gap:.5rem}
  .round-chip{font-family:var(--mono); font-size:.72rem; color:var(--dim); border:1px solid var(--line); padding:.18rem .5rem; border-radius:3px}
  .flag-wins{font-family:var(--mono); font-size:.7rem; letter-spacing:.1em; color:var(--amber); background:rgba(255,180,84,.1); border:1px solid rgba(255,180,84,.35); padding:.2rem .55rem; border-radius:3px}
  .flag-passed{font-family:var(--mono); font-size:.7rem; letter-spacing:.1em; color:var(--lime); background:rgba(163,217,119,.1); border:1px solid rgba(163,217,119,.35); padding:.2rem .55rem; border-radius:3px}
  .score-block{display:flex; align-items:center; gap:.5rem; padding:.25rem .7rem .25rem .55rem; border-radius:4px; border:1px solid var(--line); background:var(--panel2)}
  .score-block b{font-family:var(--mono); font-size:1.5rem; line-height:1}
  .score-block i{font-style:normal; font-size:.68rem; font-family:var(--mono); color:var(--dimmer); letter-spacing:.05em; max-width:6.5rem; line-height:1.25}

  .pair{display:grid; grid-template-columns:1fr 1fr; gap:14px}
  .shot-fig{margin:0; min-width:0}
  .shot{aspect-ratio:16/9; background:#000; border:1px solid var(--line); border-radius:4px; overflow:hidden}
  .shot img{width:100%; height:100%; object-fit:contain; display:block}
  /* Caption sits BELOW the frame so the two images are always top-aligned no
     matter how many lines each caption wraps to — a side-by-side that starts at
     two different heights is not a comparison. */
  .shot-cap{font-size:.78rem; color:var(--dim); margin:.5rem 0 0; display:flex; flex-wrap:wrap; align-items:center; gap:.4rem}
  .tag{font-family:var(--mono); font-size:.66rem; letter-spacing:.16em; padding:.16rem .45rem; border-radius:3px}
  .ours .tag{color:#0a0c10; background:var(--ink)}
  .bar .tag{color:#0a0c10; background:var(--amber)}
  .pair-note{font-size:.8rem; color:var(--dimmer); margin:.6rem 0 0; max-width:110ch}

  /* ---------- the point of the page ---------- */
  .verdict{
    margin:1.6rem 0 0; padding:1.15rem 1.3rem;
    background:var(--panel2); border:1px solid var(--line); border-left:4px solid var(--amber); border-radius:4px;
  }
  .verdict-h{
    font-family:var(--mono); font-size:.72rem; letter-spacing:.18em; text-transform:uppercase;
    color:var(--amber); margin:0 0 .7rem; font-weight:600;
  }
  .verdict-h .dim{letter-spacing:.06em; text-transform:none; font-weight:400}
  .gap{
    margin:0; font-size:clamp(1.02rem,1.25vw,1.19rem); line-height:1.58; color:#f2f5fa;
    letter-spacing:-.005em; max-width:105ch;
  }
  .why-h{
    font-family:var(--mono); font-size:.7rem; letter-spacing:.16em; text-transform:uppercase;
    color:var(--dimmer); margin:1.3rem 0 .5rem; font-weight:500;
    padding-top:1rem; border-top:1px solid var(--line);
  }
  .why{margin:0; font-size:.93rem; line-height:1.68; color:var(--dim); max-width:105ch}

  /* ---------- round history ---------- */
  .rounds{display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-top:1.5rem}
  .round{border:1px solid var(--line); border-radius:4px; padding:1rem 1.1rem; background:var(--panel2); min-width:0}
  .round h4{margin:0 0 .7rem; font-family:var(--mono); font-size:.76rem; letter-spacing:.14em; text-transform:uppercase; color:var(--dim); font-weight:600; display:flex; align-items:center; gap:.5rem}
  .r1 h4{color:var(--dimmer)}
  .score-inline{font-family:var(--mono); font-size:1rem; letter-spacing:0}
  .round p{margin:0 0 .6rem; font-size:.86rem; line-height:1.6}
  .round .na{color:var(--dimmer); border-left:2px solid var(--line); padding-left:.7rem}
  .round .na b{color:var(--dim)}
  .round .rec{color:var(--dim)}
  ul.commits{list-style:none; margin:.3rem 0 .6rem; padding:0; font-size:.82rem}
  ul.commits li{padding:.28rem 0; color:var(--dim); border-bottom:1px solid rgba(37,43,55,.5); line-height:1.45}
  ul.commits li:last-child{border-bottom:0}
  ul.commits code{color:var(--cyan); margin-right:.45rem}
  .fixline{color:var(--ink) !important}

  .thumbs{display:flex; flex-wrap:wrap; gap:10px; margin-top:.4rem}
  .thumb{margin:0; width:min(220px,100%)}
  .thumb-box{aspect-ratio:16/9; background:#000; border:1px solid var(--line); border-radius:3px; overflow:hidden}
  .thumb img{width:100%; height:100%; object-fit:contain; display:block}
  .thumb figcaption{font-size:.68rem; color:var(--dimmer); margin-top:.3rem; line-height:1.4}
  .thumb figcaption code{display:block; color:var(--dim)}
  .thumb figcaption span{display:block; margin-top:.15rem}

  details{margin-top:.4rem}
  summary{cursor:pointer; font-family:var(--mono); font-size:.74rem; color:var(--dimmer); letter-spacing:.05em; padding:.3rem 0}
  summary:hover{color:var(--dim)}
  details.goal{margin-top:1.4rem; border-top:1px solid var(--line); padding-top:.6rem}
  details.goal p{margin:.5rem 0 0; font-size:.85rem; color:var(--dim); line-height:1.65; max-width:110ch}

  /* ---------- round 1 → round 2 movement ---------- */
  .move{font-family:var(--mono); font-size:.82rem; color:var(--ink); white-space:nowrap}
  .move i{font-style:italic; color:var(--dimmer); font-size:.76rem}
  .move b{color:var(--dimmer); font-weight:400; margin:0 .2rem}
  .move.up{color:var(--lime)} .move.down{color:var(--red)} .move.flat{color:var(--dim)}
  .chip{font-family:var(--mono); font-size:.68rem; letter-spacing:.06em; padding:.15rem .45rem; border-radius:3px; white-space:nowrap; display:inline-block; margin:.1rem .15rem .1rem 0}
  .chip.up{color:var(--lime); background:rgba(163,217,119,.1); border:1px solid rgba(163,217,119,.32)}
  .chip.down{color:var(--red); background:rgba(255,107,107,.1); border:1px solid rgba(255,107,107,.32)}
  .chip.na{color:var(--dimmer); background:transparent; border:1px solid var(--line)}
  tbody tr.row-reg th[scope="row"]{box-shadow:inset 3px 0 0 var(--red)}
  .flag-reg{font-family:var(--mono); font-size:.7rem; letter-spacing:.1em; color:var(--red); background:rgba(255,107,107,.1); border:1px solid rgba(255,107,107,.4); padding:.2rem .55rem; border-radius:3px}

  .mv{margin:1.4rem 0 0; padding:1.05rem 1.2rem; border:1px solid var(--line); border-left:4px solid var(--line); border-radius:4px; background:var(--panel2)}
  .mv-reg{border-left-color:var(--red)}
  .mv-h{font-family:var(--mono); font-size:.72rem; letter-spacing:.18em; text-transform:uppercase; color:var(--dim); margin:0 0 .8rem; font-weight:600}
  .mv-h .dim{letter-spacing:.06em; text-transform:none; font-weight:400}
  .mv-score{display:flex; flex-wrap:wrap; align-items:baseline; gap:.5rem .8rem; margin:0 0 .9rem; padding-bottom:.9rem; border-bottom:1px solid var(--line)}
  .mv-label{font-family:var(--mono); font-size:.7rem; letter-spacing:.12em; text-transform:uppercase; color:var(--dimmer)}
  .mv-why{font-size:.8rem; color:var(--dimmer); line-height:1.55; flex:1 1 34ch; min-width:24ch}
  .mv-why b{color:var(--dim)}
  ul.mv-list{list-style:none; margin:0; padding:0}
  ul.mv-list li{display:flex; gap:.6rem; padding:.4rem 0; font-size:.87rem; line-height:1.6; color:var(--dim); border-bottom:1px solid rgba(37,43,55,.5)}
  ul.mv-list li:last-child{border-bottom:0}
  ul.mv-list li b{color:var(--ink); font-weight:600}
  ul.mv-list .mk{font-family:var(--mono); font-size:.7rem; line-height:1.9; flex:0 0 1rem}
  ul.mv-list li.up .mk{color:var(--lime)}
  ul.mv-list li.down .mk{color:var(--red)}
  ul.mv-list li.flat .mk{color:var(--dimmer)}
  .mv-none, .mv-src{margin:.7rem 0 0; font-size:.8rem; color:var(--dimmer); line-height:1.6; max-width:105ch}
  .mv-none b{color:var(--dim)}
  .mv-note{margin:.8rem 0 0; padding:.6rem .8rem; font-size:.83rem; line-height:1.62; color:var(--dim);
           background:rgba(255,180,84,.055); border-left:2px solid var(--amber); border-radius:0 3px 3px 0; max-width:105ch}
  .mv-note b{color:var(--ink)}

  /* ---------- whole frame ---------- */
  .sec-lede{margin:-.3rem 0 1.6rem; font-size:.9rem; color:var(--dim); max-width:100ch; line-height:1.65}
  .frame{border:1px solid var(--line); border-radius:6px; background:var(--panel); padding:clamp(14px,2.2vw,26px); margin:0 0 1.6rem}
  .frame-head{display:flex; flex-wrap:wrap; align-items:center; gap:.55rem .8rem; margin-bottom:1rem}
  .frame-plate{color:var(--dim)}
  .frame-vs{font-size:.8rem}
  .frame-tag{font-family:var(--mono); font-size:.68rem; letter-spacing:.1em; padding:.18rem .5rem; border-radius:3px; border:1px solid var(--line); color:var(--dim)}
  .frame-tag.weakest{color:var(--red); border-color:rgba(255,107,107,.4); background:rgba(255,107,107,.09)}
  .frame-tag.closest{color:var(--lime); border-color:rgba(163,217,119,.4); background:rgba(163,217,119,.09)}
  .frame-tag.seam{color:var(--amber); border-color:rgba(255,180,84,.4); background:rgba(255,180,84,.09)}
  .frame-tag.unmeasured{color:var(--dimmer); font-style:italic}
  .frame-line{margin:1rem 0 0; font-size:.92rem; line-height:1.68; color:var(--dim); max-width:110ch}
  .frame-line b{color:var(--ink); font-weight:600}

  .arbitration .arb-lede{margin:0 0 1.2rem; font-size:.9rem; color:var(--dim); line-height:1.65; max-width:105ch}
  .arbitration .arb-lede b{color:var(--ink)}
  .arbs{display:grid; grid-template-columns:repeat(3,1fr); gap:12px}
  .arb{border:1px dashed var(--line); border-radius:4px; background:var(--panel2); padding:1rem 1.1rem; text-align:center}
  .arb h4{margin:0 0 .5rem; font-family:var(--mono); font-size:.72rem; letter-spacing:.14em; text-transform:uppercase; color:var(--dim); font-weight:600}
  .arb-score{font-family:var(--mono); font-size:2rem; line-height:1; color:var(--dimmer); margin:.2rem 0 .5rem}
  .arb-na{margin:0 0 .5rem; font-size:.78rem; color:var(--dimmer); font-style:italic; line-height:1.5}
  .arb-role{margin:0; font-size:.72rem; color:#4a5364; line-height:1.45}
  .arb-foot{margin:1.2rem 0 0; font-size:.84rem; color:var(--dimmer); line-height:1.65; max-width:105ch; border-top:1px solid var(--line); padding-top:1rem}
  .arb-foot b{color:var(--dim)}

  .ranked-sec h3 .src-note{font-family:var(--mono); font-size:.7rem; letter-spacing:.04em; color:var(--dimmer); font-weight:400; display:block; margin-top:.3rem}
  ol.ranked{list-style:none; margin:0; padding:0}
  li.rk{display:flex; gap:1rem; padding:1.1rem 0; border-bottom:1px solid rgba(37,43,55,.6)}
  li.rk:last-child{border-bottom:0; padding-bottom:0}
  .rk-n{font-family:var(--mono); font-size:1.4rem; color:var(--amber); flex:0 0 1.6rem; line-height:1.2}
  .rk-body{min-width:0; flex:1}
  .rk-body h4{margin:0 0 .35rem; font-size:1rem; font-weight:600; line-height:1.45; color:#f2f5fa}
  .rk-owner{margin:0 0 .6rem; font-family:var(--mono); font-size:.72rem; letter-spacing:.06em; color:var(--dimmer)}
  .rk-owner code{color:var(--cyan)}
  .rk-text{margin:0; font-size:.9rem; line-height:1.68; color:var(--dim); max-width:105ch}
  .rk-text b{color:var(--ink); font-weight:600}
  .rk-caveat{margin:.7rem 0 0; font-size:.82rem; color:var(--dimmer); line-height:1.6; max-width:105ch; border-left:2px solid var(--line); padding-left:.75rem}
  .rk-caveat b{color:var(--dim)}
  .tablewrap.tight{margin:.9rem 0 .2rem; max-width:820px}
  table.mini{min-width:520px; font-size:.85rem}
  table.mini tbody th{color:var(--dim); font-weight:400}
  table.mini .num{font-family:var(--mono); font-size:.82rem; white-space:nowrap}
  table.mini .ours-n{color:var(--red)}
  table.mini .bar-n{color:var(--amber)}

  /* ---------- integration + footer ---------- */
  .notes{border:1px solid var(--line); border-radius:6px; background:var(--panel); padding:clamp(14px,2.2vw,26px); margin:0 0 2.2rem}
  .notes h3{margin:0 0 .9rem; font-size:1.05rem; font-weight:600}
  .notes ol{margin:0; padding-left:1.3rem; font-size:.9rem; color:var(--dim); line-height:1.65}
  .notes ol li{margin-bottom:.5rem}
  .notes ol li b{color:var(--ink); font-weight:600}
  .notes .good{list-style:none; padding:0; margin:0 0 1.4rem; font-size:.9rem; color:var(--dim); line-height:1.65}
  .notes .good li{padding-left:1.3rem; position:relative; margin-bottom:.4rem}
  .notes .good li::before{content:"+"; position:absolute; left:0; color:var(--lime); font-family:var(--mono)}
  .notes .good li b{color:var(--ink); font-weight:600}
  .supersede-lede{margin:0 0 1rem; font-size:.84rem; color:var(--dimmer); line-height:1.6; max-width:100ch}
  .supersede-lede b{color:var(--dim)}
  .notes ol li.dead > s{color:var(--dimmer); text-decoration-color:rgba(255,107,107,.55)}
  .notes ol li.dead > s b{color:var(--dimmer); font-weight:600}
  .amend{display:block; margin:.55rem 0 .2rem; padding:.6rem .8rem; font-size:.83rem; line-height:1.6;
         color:var(--dim); background:rgba(255,180,84,.055); border-left:2px solid var(--amber); border-radius:0 3px 3px 0}
  .amend b{color:var(--ink)}

  footer{border-top:1px solid var(--line); margin-top:3rem; padding-top:1.4rem; font-size:.8rem; color:var(--dimmer); line-height:1.7}
  footer code{color:var(--dim)}

  @media (max-width:980px){
    .pair{grid-template-columns:1fr}
    .rounds{grid-template-columns:1fr}
    .piece-head{flex-direction:column}
    .arbs{grid-template-columns:1fr}
    li.rk{gap:.7rem}
  }
</style>
</head>
<body>
<div class="wrap">

  <header class="mast">
    <p class="kicker">Mirage · GTA V fidelity gauntlet · San Francisco</p>
    <h1>Round ${ROUND_NO} <span>— six pieces, judged blind against the bar</span></h1>
    <p class="sub">
      Each piece is built by one agent and graded by a separate critic with fresh context. The critic runs
      the real game at the piece's preset, screenshots it, puts that frame beside the GTA&nbsp;V plate it is
      accountable to, and names <em>the single biggest reason ours does not look real</em>. Not a list. The
      biggest one. That verdict is the payload of this page. Below the six pieces, a
      <a href="#whole-frame">whole-frame section</a> judges the four finished presets as frames rather than as
      modules — because a set of six locally-correct modules can still add up to a frame nobody would believe,
      and this round it did.
    </p>

    <div class="status">
      <b>Round ${ROUND_NO} complete</b>
      <span class="sep">·</span>
      <span><b class="paused">0 of 6</b> pieces past the bar</span>
      <span class="sep">·</span>
      <span><b class="paused">4 of 6</b> carry a measured regression</span>
      <span class="sep">·</span>
      <span><b class="paused">0 of 3</b> whole-frame arbiters filed a verdict</span>
      <span class="sep">·</span>
      <span class="paused">Loop paused, awaiting round ${ROUND_NO + 1}</span>
    </div>

    <p class="meta-strip">
      <span>per-piece frames: re-shot from the live build this round, 1280×720, 7/7 modules, 0 errors, all non-black</span>
      <span>whole-frame set: <code>shots/final/*.png</code>, unchanged since <code>7214c3d</code> — the frames the numbers were measured from</span>
      <span>playtest: 109/109</span>
      <span>page auto-refreshes every 15s</span>
      <span>measured at: <code>7214c3d</code> — <code>src/</code> unchanged since</span>
    </p>
    <p class="baked">
      <b>What updates and what does not.</b> The refresh re-reads <code>shots/current/*.png</code> from disk, so
      new frames appear here as soon as a later round overwrites them. Everything around those frames — the
      verdicts, the scores, the scoreboard and the round counter above — is baked in when this file is generated
      and changes only when it is regenerated with <code>node tools/progress.mjs</code>. If the frames look newer
      than the text, they are.
    </p>
  </header>

  <section class="board">
    <h2>Scoreboard</h2>
    <div class="tablewrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Piece</th>
            <th scope="col">Owns</th>
            <th scope="col">Preset judged</th>
            <th scope="col">Round 1</th>
            <th scope="col">Round ${ROUND_NO}</th>
            <th scope="col">R1 → R${ROUND_NO}</th>
            <th scope="col">Measured this round</th>
            <th scope="col">Blind A/B</th>
          </tr>
        </thead>
        <tbody>
${summaryRows}
        </tbody>
      </table>
    </div>
    <p class="scale-note">
      Scores are the round-2 critic's own figures. <b>No scale or denominator was recorded with them</b>, so they
      are shown bare rather than as <code>n/5</code> or <code>n/10</code> — they rank the six pieces against each
      other, nothing more. Round-1 scores are blank because the round-1 verdicts were never written to disk;
      this page will not invent them. What round 1 demanded is instead shown per piece as the remediation commit
      that answered it.
    </p>
    <p class="scale-note">
      <b>Two columns, two different things.</b> <code>R1 → R${ROUND_NO}</code> is score movement, and it cannot move,
      because there is no round-1 number to move from — so <b>no piece is marked regressed by a critic this round</b>.
      <code>Measured this round</code> is the other axis: pixel measurements from the integration verification pass at
      <code>7214c3d</code>, each isolated by reverting one module inside a HEAD worktree. Pieces flagged
      <span class="chip down">regressed</span> there are marked <span class="flag-reg">MEASURED REGRESSION</span> on their
      card below, and the specific number that regressed is printed with it. A piece can appear in both columns at once:
      three of the four flagged here also improved on the axis their builder was aiming at, and the page shows both
      rather than netting them into one arrow. <code>not measured</code> means exactly that — it is not a claim of
      "unchanged".
    </p>
  </section>

  <h2 class="sec-h">The six pieces — ours beside the bar</h2>

${cards}

${wholeFrameSection}

  <section class="notes">
    <h3>Integration state at the end of round 2</h3>
    <ul class="good">
      <li><b>All 7 modules install, 0 errors, in all 4 presets.</b> <code>modules=7/7 errors=0</code> on every shot above.</li>
      <li><b>The game is one game now.</b> Before this round it was two disjoint demos selected by URL: <code>onfoot-day</code> could walk but never drive, <code>chase-day</code> could drive with no character in the world. <code>src/modules/70-gameplay.js</code> is the new seam — walk → <b>E</b> → drive → <b>E</b> → walk away, one control scheme, every preset.</li>
      <li><b><code>src/modules/00-placeholder.js</code> deleted.</b> It was still live and still contributing a second shadow-casting light, a hemisphere light, 18 boxes and, at dusk, 7 point lights on top of 40-street-props' real streetlights. Dusk was measurably over-lit by fake lamps.</li>
      <li><b>Verified with real input, not screenshots.</b> <code>tools/playtest.mjs</code> drives the page with actual key events: <b>109/109</b> checks across 5 targets, including <code>index.html</code> with no query string — what a reviewer actually opens. Two earlier runs came back 108/109 on a <i>different</i> check each time (a walk-distance assertion at 0.80 m and 0.72 m against a 0.8 m threshold). Nine isolated reps of that exact enter → drive → exit → walk cycle measured <b>1.26–1.28 m</b> with a worst frame of 11 ms at 120 fps: scheduler noise on a loaded machine, not a broken walk. <b>The threshold was not loosened</b> — a check that cannot be made to fail on purpose does not get relaxed.</li>
      <li><b>No cross-module conflicts of the structural kind.</b> <code>20-sky-atmosphere</code> is still the sole writer of <code>scene.fog</code> / <code>background</code> / <code>environment</code> and the sole claimant of <code>registry.set('render')</code>; <code>10-terrain</code>'s planar mirror is the only second scene pass. No double sky-counting, no double render claim. <code>70-gameplay</code> is a true no-op in every screenshot on this page.</li>
      <li><b>A blown-out white bar on the right kerb</b> in all three wet presets, traced to a <code>normalize()</code> of a degenerate vector in the wet-surface normal blend — NaN normal → NaN irradiance → pure white → bloom. Every <code>normalize()</code> there is now length-guarded.</li>
      <li><b><code>?fixeddt=1</code> now actually reproduces.</b> Two consecutive shots of an unmodified tree used to differ on 93% of their pixels; the world is now frozen at exactly frame 30. Re-measured at <code>7214c3d</code> across the four presets: <b>0.06–0.11% of pixels, mean delta 0.002/765</b> — residual GPU noise, not the scene moving. (An earlier note on this page quoted 0.04% at mean delta 1.8 from a single preset; the four-preset figures supersede it.)</li>
    </ul>
    <h3>Honest problems, ranked — the queue going into round 3</h3>
    <p class="supersede-lede">
      This list was written earlier in round 2. Two of its items have since been measured and did not survive contact
      with the numbers. They are struck through rather than deleted: <b>the correction is the record</b>. The live
      ranking going into round 3 is the merged whole-frame list above.
    </p>
    <ol>
      <li class="amended"><b>The asphalt in <code>onfoot-day</code> reads as dirt, not road.</b> Rust-brown aggregate speckle where bar plate 01 has grey worn bitumen with patch seams. The single biggest fidelity gap in the set and the first thing that says "not real" — and the round-2 critic for 10-terrain-streets independently charged exactly this. <b>Round 3's #1.</b>
        <span class="amend"><b>Amended by measurement (<code>7214c3d</code>).</b> Half of this held and half did not. The brightness and hue charges do not survive: near-field road is now lum <b>57.2</b> against plate 01's 51.6 and R−B <b>+27.1</b> against the plate's +26.1 — the warm cast the eye is objecting to is the cast the bar has. What does survive, and what both records agree on, is the grain: hp <b>32.2</b> against the bar's 22.6, and it does not fall off with distance (ratio <b>0.75</b> vs <b>0.56</b>). The road is not the wrong colour. It is too grainy, everywhere at once. Now #3 on the merged list, not #1.</span>
      </li>
      <li><b>The cable-car track bed is in the wrong place and the wrong material.</b> It runs down the exact street centre as a raised pale-concrete median the player stands on top of, and in full sun the rails render as flat blue-violet painted lines rather than polished steel. SF-correct element, wrong placement, wrong response to light.</li>
      <li class="dead"><s><b>Dusk is dimmer than plate 06 wants.</b> Removing the placeholder's fake point lights was correct, but 40-street-props' real streetlights do not produce ref 06's pools on the wet road — most of the foreground light in the shot is one van's headlights.</s>
        <span class="amend"><b>Wrong, and now measured backwards (<code>7214c3d</code>).</b> Dusk is <i>over</i>-lit, not under-lit. The lamp pool reads <b>78.4</b> against a bar of <b>37.6</b> — 108% over, not 27% under — after 40-street-props' round-2 commit moved it from 27.6, and the frame's highlight chroma is R−B <b>+87.2</b> against the plate's +29.1. This item is left standing struck through because deleting it would hide that the page once claimed the opposite. It is now <b>#2 on the merged whole-frame list</b>, inverted.</span>
      </li>
      <li><b>Exiting a vehicle pops the camera</b> in on-foot presets. 60-actors' rig is handed a sane yaw/pitch with banked mouse deltas cleared, but there is no blend, so the cut is visible. Cosmetic.</li>
      <li><b><code>?fixeddt=1</code> makes the world unplayable by design</b> — dt is 0 after frame 30. Documented in <code>main.js</code> and <code>AGENTS.md</code>. Play without it. Not a bug; do not file it as one.</li>
      <li><b><code>chase-day</code> at 62° FOV puts almost nothing of plate 04's terrain rise at the horizon</b> — the street just fogs out. Nobody owns the distant-hill silhouette.</li>
    </ol>
  </section>

  <footer>
    <p>
      <b>How to reproduce any frame on this page:</b>
      <code>node tools/shot.mjs --preset &lt;preset&gt; --out shots/current/&lt;piece&gt;.png</code>.
      Play it with <code>node tools/serve.mjs</code>, then <code>http://127.0.0.1:5173/index.html</code> —
      WASD move, Shift sprint, <b>E</b> enter/exit the hero car, click to capture the mouse.
    </p>
    <p>
      Everything in the left-hand column is generated programmatically — no imported art assets. Textures are
      drawn to <code>&lt;canvas&gt;</code> or made in shaders, meshes are built from geometry. The right-hand
      column is GTA V, and it is the fidelity target only: the city itself must read as San Francisco, not
      Los Santos. A critic that asks for palm trees has confused the two.
    </p>
    <p class="dimmer">
      Static page — plain HTML and CSS, relative paths only, no external requests, no scripts. It reloads itself
      every 15 seconds, so leaving it open across round 3 will show new frames as they land in
      <code>shots/current/</code>. The surrounding text is a snapshot: regenerate it with
      <code>node tools/progress.mjs</code> after each round of verdicts, having first re-shot the six frames.
    </p>
  </footer>

</div>
</body>
</html>
`;

fs.writeFileSync(path.join(ROOT, 'progress.html'), html);
console.log('wrote progress.html', html.length, 'bytes');

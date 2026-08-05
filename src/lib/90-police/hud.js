/**
 * 90-police / hud.js — the two things the player has to be told.
 *
 * A pursuit that has a consequence and a way out is worth nothing if neither is
 * legible. Both of the events this draws are INSTANTANEOUS and both change the
 * state of the run, which is exactly the case a HUD exists for:
 *
 *   BUSTED   a banner: the arrest, what it cost, and — the part that stops it
 *            reading as a game over — that the package is still in the boot and
 *            the run is still going. Twenty seconds is invisible on a clock that
 *            was already running; being told is the difference between a penalty
 *            and a mystery.
 *
 *   LOSING   a strip with a filling bar. Getting away is a skill the chase is
 *   THEM     asking for, and without a readout the player cannot tell "they have
 *            lost me" from "they are about to come round that corner". The bar
 *            is the six seconds it takes, drawn honestly: it empties the moment
 *            a unit gets back inside the radius, which is the feedback that
 *            teaches what breaking line of sight is worth.
 *
 * SAME COMPOSITOR RULE AS 70-gameplay's control hint AND 80-mission's panel, for
 * the same measured reason: every element is created and laid out at install
 * time at `opacity: 0`, with `will-change: opacity` and an identity 3D
 * transform, so it is already on its own layer before anything is shown.
 * Flipping `display` on a full-screen WebGL canvas cost 45-56 ms in one frame
 * when 70-gameplay measured it. Revealing is an opacity write and nothing else.
 *
 * A fully transparent element contributes no pixels, so the five preset
 * screenshots are unchanged with this file loaded — the police HUD has the same
 * dormancy contract as the module that owns it.
 *
 * THE BAR IS A TRANSFORM, NOT A WIDTH. It is written every frame while the
 * escape window is open; `scaleX` on a promoted layer is a compositor job,
 * `width` is a layout pass on an element sitting over the canvas.
 */

/** How long each announcement stays up, seconds. */
export const FLASH_SECONDS = { busted: 3.4, shed: 2.0, lost: 2.6 };

const MONO = 'ui-monospace,SFMono-Regular,Menlo,monospace';

export function makePoliceHud(container) {
  const host = container || document.body;

  /* The wanted stripe belongs to 80-mission, which draws it from registry heat
     and knows nothing about an escape in progress. Rather than duplicate five
     stars two rows lower, this pulses the row that is already there — garnish,
     applied only if that HUD is in the build, and nothing depends on it. */
  const style = document.createElement('style');
  /* Not all the way to nothing: at 0.22 the unlit slots vanished with the lit
     ones and the stripe stopped being countable mid-flash — the flash has to
     say "this is coming down", not "this is gone". */
  style.textContent = '@keyframes police-losing{0%,100%{opacity:1}52%{opacity:.4}}';
  host.appendChild(style);

  /* ------------------------------------------------------------- the strip */
  const strip = document.createElement('div');
  strip.id = 'police-hud';
  strip.style.cssText = [
    'position:fixed', 'left:50%', 'top:150px', 'z-index:11',
    'opacity:0', 'will-change:opacity', 'transform:translate3d(-50%,0,0)',
    'transition:opacity 160ms linear', 'pointer-events:none',
    'text-align:center', 'white-space:nowrap',
    `font:12px/1.4 ${MONO}`, 'letter-spacing:.16em',
    'color:#ffd36a', 'text-shadow:0 1px 4px rgba(0,0,0,.9)',
    'padding:7px 34px 8px',
    // Same scrim as the mission panel, and 50% radii for the same reason: a
    // wider ellipse is guillotined at the element edge and draws a visible box.
    'background:radial-gradient(ellipse 50% 50% at 50% 50%,'
      + 'rgba(4,8,14,.72) 0%,rgba(4,8,14,.44) 48%,rgba(4,8,14,0) 100%)',
  ].join(';');
  strip.innerHTML = `
    <div id="ph-text"></div>
    <div id="ph-track" style="margin:5px auto 0;width:168px;height:4px;
         background:rgba(255,255,255,.22);border-radius:2px;overflow:hidden">
      <i id="ph-bar" style="display:block;width:100%;height:100%;
         background:currentColor;transform:scaleX(0);transform-origin:0 50%;
         will-change:transform"></i></div>`;
  host.appendChild(strip);

  /* UNDER THE MISSION PANEL, MEASURED AT THE MOMENT IT IS SHOWN.
   *
   * Two versions of this were wrong and the second is the instructive one. A
   * literal 128 px printed the strip straight through 80-mission's WANTED row
   * — photographed, unreadable, hiding the one readout the escape is about.
   * Measuring the panel ONCE at install was worse: at boot its objective row is
   * `display:none` and the panel is 40 px shorter than it is during a run, so
   * the strip landed on the BEST line instead. The height is only knowable when
   * there is something to sit under.
   *
   * So it is measured on the transition from hidden to shown — a handful of
   * layout reads per pursuit, not one per frame, which is the thing that must
   * not happen over a full-screen canvas — and floored at 150 px so a build
   * with no mission HUD still puts it somewhere sane. */
  let top = 0;
  const place = () => {
    const anchor = document.querySelector('#mission-hud');
    const box = anchor && anchor.getBoundingClientRect();
    const want = Math.max(150, box ? Math.round(box.bottom + 8) : 0);
    if (want !== top) { top = want; strip.style.top = `${want}px`; }
  };
  place();
  window.addEventListener('resize', place);
  const stripText = strip.querySelector('#ph-text');
  const stripTrack = strip.querySelector('#ph-track');
  const stripBar = strip.querySelector('#ph-bar');

  /* ------------------------------------------------------------ the banner */
  const banner = document.createElement('div');
  banner.id = 'police-busted';
  banner.style.cssText = [
    'position:fixed', 'left:50%', 'top:33%', 'z-index:13',
    'opacity:0', 'will-change:opacity', 'transform:translate3d(-50%,-50%,0)',
    'transition:opacity 120ms linear', 'pointer-events:none',
    'padding:16px 40px 15px', 'text-align:center',
    'background:rgba(26,6,6,.76)', 'border:1px solid rgba(255,106,85,.55)',
    'border-radius:3px', 'box-shadow:0 6px 34px rgba(0,0,0,.6)',
    'color:#ffe9e4', 'text-shadow:0 1px 4px rgba(0,0,0,.9)',
    `font:12px/1.5 ${MONO}`, 'letter-spacing:.16em',
  ].join(';');
  banner.innerHTML = `
    <div id="pb-head" style="font-size:30px;line-height:1.05;letter-spacing:.22em;
         color:#ff6a55">BUSTED</div>
    <div id="pb-cost" style="font-size:15px;margin-top:7px;
         font-variant-numeric:tabular-nums"></div>
    <div id="pb-note" style="font-size:10px;margin-top:6px;opacity:.72"></div>`;
  host.appendChild(banner);
  const bHead = banner.querySelector('#pb-head');
  const bCost = banner.querySelector('#pb-cost');
  const bNote = banner.querySelector('#pb-note');

  const last = {
    text: '', fill: -1, stripOn: null, bannerOn: null,
    head: 'BUSTED', cost: '', note: '', colour: '',
    /* FALSE, NOT NULL. Seeded null, the first dormant frame of a screenshot run
       fell through the "already off" guard below, went looking for another
       module's element and wrote `animation: ''` onto it — one DOM write in a
       run that is supposed to make none, on a node this file does not own. */
    starsPulsing: false,
  };

  /** The mission module's wanted row, looked up lazily — it may not exist. */
  let starRow;
  function pulseStars(on) {
    if (on === last.starsPulsing) return;
    last.starsPulsing = on;
    if (starRow === undefined) starRow = document.querySelector('#mh-wanted') || null;
    if (!starRow) return;
    starRow.style.animation = on ? 'police-losing .62s steps(1,end) infinite' : '';
  }

  function showStrip(text, fill, colour) {
    if (text !== last.text) { stripText.textContent = text; last.text = text; }
    if (colour !== last.colour) { strip.style.color = colour; last.colour = colour; }
    const f = Math.max(0, Math.min(1, fill));
    // Two decimals: a transform written at float precision every frame is a
    // compositor job for a change nobody can see.
    const q = Math.round(f * 100) / 100;
    if (q !== last.fill) { stripBar.style.transform = `scaleX(${q})`; last.fill = q; }
    stripTrack.style.visibility = fill < 0 ? 'hidden' : 'visible';
    if (last.stripOn !== true) {
      place();                                   // see the note on `place`
      strip.style.opacity = '0.96';
      last.stripOn = true;
    }
  }

  function hideStrip() {
    if (last.stripOn !== false) { strip.style.opacity = '0'; last.stripOn = false; }
  }

  return {
    strip,
    banner,
    get stripShown() { return Number(getComputedStyle(strip).opacity) > 0.01; },
    get bannerShown() { return Number(getComputedStyle(banner).opacity) > 0.01; },
    /** What the banner is currently saying, for a probe that cannot see pixels. */
    get bannerText() { return `${bHead.textContent} ${bCost.textContent} ${bNote.textContent}`; },
    get stripText() { return stripText.textContent; },

    /**
     * One call per frame.
     *
     * @param {object} v
     *   losing   is the evade window open
     *   held     seconds of it so far
     *   needs    seconds it takes to shed a star
     *   gap      metres to the nearest pursuing unit
     *   flash    { kind: 'busted'|'shed'|'lost', at, penalty, carrying, stars }
     *   elapsed  ctx.time.elapsed
     */
    set(v) {
      const f = v.flash;
      const age = f ? v.elapsed - f.at : Infinity;
      const live = f && age >= 0 && age < (FLASH_SECONDS[f.kind] || 2);

      if (live && f.kind === 'busted') {
        const cost = Number.isFinite(f.penalty) && f.penalty > 0
          ? `+${f.penalty.toFixed(0)} s PENALTY` : 'NO TIME PENALTY';
        const note = f.carrying
          ? 'PACKAGE KEPT · THE RUN CONTINUES' : 'THE RUN CONTINUES';
        if (cost !== last.cost) { bCost.textContent = cost; last.cost = cost; }
        if (note !== last.note) { bNote.textContent = note; last.note = note; }
        if (last.bannerOn !== true) { banner.style.opacity = '1'; last.bannerOn = true; }
      } else if (last.bannerOn !== false) {
        banner.style.opacity = '0'; last.bannerOn = false;
      }

      if (live && f.kind === 'lost') {
        showStrip('YOU LOST THEM', -1, '#8affa0');
        pulseStars(false);
        return;
      }
      if (live && f.kind === 'shed') {
        showStrip(`WANTED DOWN — ${f.stars} STAR${f.stars === 1 ? '' : 'S'}`, -1, '#8affa0');
        pulseStars(v.losing);
        return;
      }
      if (v.losing) {
        const m = Number.isFinite(v.gap) ? `  ${v.gap.toFixed(0)} m` : '';
        showStrip(`LOSING THEM${m}`, v.held / v.needs, '#ffd36a');
        pulseStars(true);
        return;
      }
      hideStrip();
      pulseStars(false);
    },
  };
}

export default makePoliceHud;

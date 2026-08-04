/**
 * 80-mission / hud.js — the clock, the objective, the edge arrow and the
 * completion panel.
 *
 * Without this file the run is unplayable: three deliveries against a clock, and
 * no way to see the clock, the score, how many are left or which way the drop
 * is. Everything a player needs to make a decision is in ONE block at the top
 * of the screen, in the same small mono type as 70-gameplay's control hint, and
 * an arrow at the screen edge for the target the beacon cannot show you because
 * it is behind you or behind a building.
 *
 * SAME COMPOSITOR RULE AS 70-gameplay's control hint, for the same measured
 * reason: every element here is created and laid out at install time at
 * `opacity: 0` with `will-change: opacity` and an identity 3D transform, so it
 * is already on its own layer. The first input only animates opacity, which
 * never touches layout — flipping `display` on a full-screen WebGL canvas cost
 * 45-56 ms in one frame when 70-gameplay measured it. That includes the
 * completion panel and the edge arrow, which are laid out at boot and never
 * created mid-run.
 *
 * A transparent element contributes no pixels, so the five preset screenshots
 * are unchanged with this module loaded.
 *
 * WRITE RATES. Two of them, on purpose:
 *   - the panel goes through `set()` at 12 Hz and writes only fields that
 *     actually changed. Its finest reading is a tenth of a second, its distance
 *     is whole metres, so five frames in six were rebuilding identical strings.
 *   - the edge arrow goes through `setEdge()` EVERY frame, because it tracks
 *     the camera and a 12 Hz arrow visibly staircases when you turn. It is two
 *     rounded numbers and one transform — a compositor-only write, and it is
 *     skipped entirely while the arrow is hidden.
 *
 * NO GLYPH ROULETTE. The progress pips and the wanted-level markers are CSS
 * boxes, not `★`/`●` — a monospace stack that has no star renders a tofu box,
 * and this is the one HUD element that must not be ambiguous.
 */

/** mm:ss.t — the format a time attack is read in. */
export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--.-';
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, '0')}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

/** Wanted level, so a HUD stripe of five reads at a glance. */
export const WANTED_MAX = 5;

const PIP = 'display:inline-block;width:7px;height:7px;margin-right:4px;'
  + 'border:1px solid currentColor;border-radius:2px;vertical-align:middle';
const STAR = 'display:inline-block;width:6px;height:6px;margin-right:5px;'
  + 'border:1px solid currentColor;transform:rotate(45deg);vertical-align:middle';

export function makeMissionHud(container) {
  const host = container || document.body;

  /* ------------------------------------------------------------ the panel -- */
  const el = document.createElement('div');
  el.id = 'mission-hud';
  el.style.cssText = [
    'position:fixed', 'left:50%', 'top:12px', 'z-index:11',
    'opacity:0', 'will-change:opacity', 'transform:translate3d(-50%,0,0)',
    'transition:opacity 220ms ease-out',
    'pointer-events:none', 'text-align:center',
    'color:#eef3fa', 'text-shadow:0 1px 4px rgba(0,0,0,.9)',
    'font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace',
    'letter-spacing:.09em', 'min-width:250px',
    /* A SCRIM, not a box. This thing has to be read against a white noon sky,
       against a sunlit facade and against black wet asphalt, and a text shadow
       alone does not carry the 11 px rows over a backlit tree — measured on
       onfoot-day, where the BEST line sat on foliage and disappeared.
       The radii are 50% BECAUSE A BACKGROUND DOES NOT PAINT OUTSIDE ITS BOX: a
       wider ellipse is still at a third of its alpha when it reaches the
       element edge and is guillotined there, which drew a visible dark
       rectangle on a clear noon sky — exactly the panel outline a scrim is
       meant to avoid. At 50% it reaches zero ON the box edge, so the padding
       is what decides how far the shading spreads and there is nothing in the
       frame but darkening under the type. */
    'padding:12px 56px 14px',
    'background:radial-gradient(ellipse 50% 50% at 50% 50%,'
      + 'rgba(4,8,14,.74) 0%,rgba(4,8,14,.48) 46%,rgba(4,8,14,0) 100%)',
  ].join(';');

  el.innerHTML = `
    <div id="mh-prog" style="font-size:11px;opacity:.9">
      <span id="mh-pips" style="color:#8affa0"></span>
      <span id="mh-count" style="margin-left:3px"></span>
    </div>
    <div id="mh-clock" style="font-size:32px;line-height:1.05;letter-spacing:.04em;
         font-variant-numeric:tabular-nums;margin:1px 0 2px"></div>
    <div id="mh-obj" style="font-size:13px;display:flex;gap:8px;
         align-items:center;justify-content:center">
      <span id="mh-arrow" style="display:inline-block;width:0;height:0;
            border-left:6px solid transparent;border-right:6px solid transparent;
            border-bottom:11px solid currentColor;transform:rotate(0deg);
            will-change:transform"></span>
      <span id="mh-objtext"></span>
    </div>
    <div id="mh-best" style="font-size:11px;opacity:.72;margin-top:4px"></div>
    <div id="mh-wanted" style="font-size:10px;margin-top:3px;opacity:.75">
      <span style="opacity:.7">WANTED</span>
      <span id="mh-stars" style="margin-left:5px"></span>
    </div>`;
  host.appendChild(el);

  const clock = el.querySelector('#mh-clock');
  const obj = el.querySelector('#mh-obj');
  const inlineArrow = el.querySelector('#mh-arrow');
  const objText = el.querySelector('#mh-objtext');
  const best = el.querySelector('#mh-best');
  const count = el.querySelector('#mh-count');
  const pipBox = el.querySelector('#mh-pips');
  const starBox = el.querySelector('#mh-stars');

  /* ------------------------------------------------------- the edge arrow -- */
  /* Off-screen indicator. The beacon answers "where is it" whenever it is in
     frame; this answers it when it is not — behind you, off the side of the
     frame, or hidden by the block you are driving past. */
  const edge = document.createElement('div');
  edge.id = 'mission-edge';
  edge.style.cssText = [
    'position:fixed', 'left:0', 'top:0', 'z-index:11',
    'opacity:0', 'will-change:transform,opacity', 'transform:translate3d(0,0,0)',
    'transition:opacity 140ms linear', 'pointer-events:none',
    'color:#46e6ff', 'text-align:center',
    'font:10px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace', 'letter-spacing:.08em',
    'text-shadow:0 1px 4px rgba(0,0,0,.9)',
  ].join(';');
  edge.innerHTML = `
    <div id="me-tri" style="width:0;height:0;margin:0 auto;
         border-left:11px solid transparent;border-right:11px solid transparent;
         border-bottom:18px solid currentColor;
         filter:drop-shadow(0 1px 3px rgba(0,0,0,.9));
         will-change:transform"></div>
    <div id="me-dist" style="margin-top:3px;white-space:nowrap"></div>`;
  host.appendChild(edge);
  const edgeTri = edge.querySelector('#me-tri');
  const edgeDist = edge.querySelector('#me-dist');

  /* --------------------------------------------------- the completion panel */
  const panel = document.createElement('div');
  panel.id = 'mission-done';
  panel.style.cssText = [
    'position:fixed', 'left:50%', 'top:46%', 'z-index:12',
    'opacity:0', 'will-change:opacity', 'transform:translate3d(-50%,-50%,0)',
    'transition:opacity 320ms ease-out', 'pointer-events:none',
    'padding:20px 34px 18px', 'text-align:center',
    'background:rgba(8,12,18,.72)', 'border:1px solid rgba(160,200,230,.28)',
    'border-radius:3px', 'box-shadow:0 6px 34px rgba(0,0,0,.55)',
    'color:#eef3fa', 'text-shadow:0 1px 4px rgba(0,0,0,.9)',
    'font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace', 'letter-spacing:.12em',
  ].join(';');
  panel.innerHTML = `
    <div id="md-head" style="font-size:12px;opacity:.8">RUN COMPLETE</div>
    <div id="md-time" style="font-size:42px;line-height:1.1;letter-spacing:.04em;
         font-variant-numeric:tabular-nums;margin:6px 0 2px"></div>
    <div id="md-best" style="font-size:12px;margin-bottom:10px"></div>
    <div id="md-note" style="font-size:10px;opacity:.6;margin-bottom:12px"></div>
    <div style="font-size:11px;opacity:.85">
      <b style="border:1px solid rgba(200,225,245,.5);border-radius:2px;
         padding:1px 6px;margin-right:8px">R</b>RUN IT AGAIN</div>`;
  const mdHead = panel.querySelector('#md-head');
  const mdTime = panel.querySelector('#md-time');
  const mdBest = panel.querySelector('#md-best');
  const mdNote = panel.querySelector('#md-note');
  host.appendChild(panel);

  const last = {
    clock: '', obj: '', best: '', arrow: 1e9, colour: '',
    delivered: -1, total: 0, wanted: -1, count: '',
    edgeShown: null, ex: 1e9, ey: 1e9, ea: 1e9, edist: '', ecol: '',
    panelShown: null, ptime: '', pbest: '', pnote: '',
  };

  /* Unlit markers are drawn in a fixed pale grey rather than a dimmed copy of
     the lit colour: at wanted 2 of 5, three unlit stars in 40%-opacity red are
     invisible, and a stripe you cannot count the empty slots in does not tell
     you how much worse this can get. */
  const OFF = 'border-color:rgba(214,228,242,.5);background:none';

  /**
   * Repaint the package pips: one per delivery, filled = delivered.
   *
   * HOW MANY THERE ARE IS THE CALLER'S BUSINESS, ALWAYS. This used to be drawn
   * five-up here and again on every `set` with a `v.total || 5` fallback, so
   * the row was a literal that happened to agree with the run — and when the
   * run became three deliveries the pips went on promising five. There is no
   * default any more: nothing is drawn until a `set()` says how many.
   */
  function paintPips(n, total) {
    let s = '';
    for (let i = 0; i < total; i++) {
      s += `<i style="${PIP};${i < n ? 'background:currentColor' : OFF}"></i>`;
    }
    pipBox.innerHTML = s;
  }

  /** The wanted stripe. Hollow at zero — the mechanic is visible, and off. */
  function paintStars(level) {
    let s = '';
    for (let i = 0; i < WANTED_MAX; i++) {
      s += `<i style="${STAR};${i < level ? 'background:currentColor' : OFF}"></i>`;
    }
    starBox.innerHTML = s;
    starBox.parentElement.style.color = level > 0 ? '#ff6a55' : '#cfd8e4';
    starBox.parentElement.style.opacity = level > 0 ? '1' : '.6';
  }

  paintPips(0, 0);
  paintStars(0);

  return {
    el,
    edge,
    panel,
    reveal() { el.style.opacity = '0.94'; },
    get shown() { return Number(getComputedStyle(el).opacity) > 0.01; },
    get edgeShown() { return Number(getComputedStyle(edge).opacity) > 0.01; },
    get panelShown() { return Number(getComputedStyle(panel).opacity) > 0.01; },

    /**
     * The panel. Called at 12 Hz.
     *
     * @param {object} v
     *   clock      seconds
     *   delivered  packages dropped off, 0..total
     *   total      deliveries in a run — 80-mission's DELIVERIES, never a
     *              literal here: it is what decides how many pips are drawn
     *   objective  'COLLECT · 142 m'  (null hides the row)
     *   bearing    degrees clockwise from straight ahead, or null
     *   colour     css colour for the objective row + inline arrow
     *   best       html for the best-time line
     *   wanted     0..5
     */
    set(v) {
      const t = formatTime(v.clock);
      if (t !== last.clock) { clock.textContent = t; last.clock = t; }
      const total = Number.isFinite(v.total) ? v.total : last.total;
      if (v.delivered !== last.delivered || total !== last.total) {
        paintPips(v.delivered, total);
        last.delivered = v.delivered;
        last.total = total;
      }
      const c = `${v.delivered} / ${total} DELIVERED`;
      if (c !== last.count) { count.textContent = c; last.count = c; }
      if (v.objective !== last.obj) {
        objText.textContent = v.objective || '';
        obj.style.display = v.objective ? 'flex' : 'none';
        last.obj = v.objective;
      }
      if (v.colour && v.colour !== last.colour) { obj.style.color = v.colour; last.colour = v.colour; }
      if (Number.isFinite(v.bearing)) {
        // Whole degrees: a transform written 60x/s at float precision is a
        // compositor job per frame for a change nobody can see.
        const b = Math.round(v.bearing);
        if (b !== last.arrow) { inlineArrow.style.transform = `rotate(${b}deg)`; last.arrow = b; }
        inlineArrow.style.visibility = 'visible';
      } else {
        inlineArrow.style.visibility = 'hidden';
      }
      if (v.best !== last.best) { best.innerHTML = v.best; last.best = v.best; }
      const w = Math.max(0, Math.min(WANTED_MAX, Math.round(v.wanted || 0)));
      if (w !== last.wanted) { paintStars(w); last.wanted = w; }
    },

    /**
     * The edge arrow. Called EVERY frame while awake.
     *
     * @param {object|null} e  null or {x, y, angle, distance, colour} in CSS px
     *   from the top-left of the viewport. `angle` is degrees clockwise, 0 = the
     *   arrow points up the screen.
     */
    setEdge(e) {
      if (!e) {
        if (last.edgeShown !== false) { edge.style.opacity = '0'; last.edgeShown = false; }
        return;
      }
      const x = Math.round(e.x);
      const y = Math.round(e.y);
      if (x !== last.ex || y !== last.ey) {
        edge.style.transform = `translate3d(${x - 16}px,${y - 18}px,0)`;
        last.ex = x; last.ey = y;
      }
      const a = Math.round(e.angle);
      if (a !== last.ea) { edgeTri.style.transform = `rotate(${a}deg)`; last.ea = a; }
      if (e.distance !== last.edist) { edgeDist.textContent = e.distance; last.edist = e.distance; }
      if (e.colour && e.colour !== last.ecol) { edge.style.color = e.colour; last.ecol = e.colour; }
      if (last.edgeShown !== true) { edge.style.opacity = '0.95'; last.edgeShown = true; }
    },

    /**
     * The completion panel. `null` hides it.
     *
     * @param {object|null} p  {time, best, beaten, note}
     */
    setPanel(p) {
      if (!p) {
        if (last.panelShown !== false) { panel.style.opacity = '0'; last.panelShown = false; }
        return;
      }
      const t = formatTime(p.time);
      if (t !== last.ptime) { mdTime.textContent = t; last.ptime = t; }
      if (p.best !== last.pbest) {
        mdBest.innerHTML = p.best;
        mdBest.style.color = p.beaten ? '#8affa0' : '#cfd8e4';
        mdHead.textContent = p.beaten ? 'RUN COMPLETE — NEW BEST' : 'RUN COMPLETE';
        last.pbest = p.best;
      }
      if (p.note !== last.pnote) { mdNote.textContent = p.note || ''; last.pnote = p.note; }
      if (last.panelShown !== true) { panel.style.opacity = '1'; last.panelShown = true; }
    },
  };
}

export default makeMissionHud;

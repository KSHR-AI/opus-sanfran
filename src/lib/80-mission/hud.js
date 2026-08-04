/**
 * 80-mission / hud.js — the clock, the objective and the arrow.
 *
 * SAME COMPOSITOR RULE AS 70-gameplay's control hint, for the same measured
 * reason: the element is created and laid out at install time at `opacity: 0`
 * with `will-change: opacity` and an identity 3D transform, so it is already on
 * its own layer. The first input only animates opacity, which never touches
 * layout — flipping `display` on a full-screen WebGL canvas cost 45-56 ms in
 * one frame when 70-gameplay measured it.
 *
 * A transparent element contributes no pixels, so the four preset screenshots
 * are unchanged with this module loaded.
 *
 * Per-frame updates go through `set()`, which writes only the fields that
 * actually changed — the timer text changes 10x/s at the tenth-second
 * resolution it is displayed at, and everything else changes on an event.
 */

/** mm:ss.t — the format a time attack is read in. */
export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--.-';
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, '0')}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

export function makeMissionHud(container) {
  const el = document.createElement('div');
  el.id = 'mission-hud';
  el.style.cssText = [
    'position:fixed', 'left:50%', 'top:14px', 'z-index:11',
    'opacity:0', 'will-change:opacity', 'transform:translate3d(-50%,0,0)',
    'transition:opacity 220ms ease-out',
    'pointer-events:none', 'text-align:center',
    'color:#eef3fa', 'text-shadow:0 1px 4px rgba(0,0,0,.9)',
    'font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace',
    'letter-spacing:.09em', 'min-width:230px',
  ].join(';');

  el.innerHTML = `
    <div id="mh-head" style="font-size:11px;opacity:.85"></div>
    <div id="mh-clock" style="font-size:30px;line-height:1.05;letter-spacing:.04em;
         font-variant-numeric:tabular-nums;margin:2px 0 1px"></div>
    <div id="mh-obj" style="font-size:12px;display:flex;gap:8px;
         align-items:center;justify-content:center">
      <span id="mh-arrow" style="display:inline-block;width:0;height:0;
            border-left:6px solid transparent;border-right:6px solid transparent;
            border-bottom:11px solid currentColor;transform:rotate(0deg);
            will-change:transform"></span>
      <span id="mh-objtext"></span>
    </div>
    <div id="mh-best" style="font-size:11px;opacity:.7;margin-top:3px"></div>`;

  (container || document.body).appendChild(el);

  const head = el.querySelector('#mh-head');
  const clock = el.querySelector('#mh-clock');
  const obj = el.querySelector('#mh-obj');
  const arrow = el.querySelector('#mh-arrow');
  const objText = el.querySelector('#mh-objtext');
  const best = el.querySelector('#mh-best');
  const last = { head: '', clock: '', obj: '', best: '', arrow: 1e9, colour: '' };

  return {
    el,
    reveal() { el.style.opacity = '0.94'; },
    get shown() { return Number(getComputedStyle(el).opacity) > 0.01; },

    /**
     * @param {object} v
     *   headline   'DELIVERY 2 / 5'
     *   clock      seconds
     *   objective  'PICKUP · 142 m'  (null hides the arrow row)
     *   bearing    degrees clockwise from screen-up, or null
     *   best       'BEST 02:03.4' etc
     *   colour     css colour for the objective row + arrow
     */
    set(v) {
      if (v.headline !== last.head) { head.textContent = v.headline; last.head = v.headline; }
      const t = formatTime(v.clock);
      if (t !== last.clock) { clock.textContent = t; last.clock = t; }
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
        if (b !== last.arrow) { arrow.style.transform = `rotate(${b}deg)`; last.arrow = b; }
        arrow.style.visibility = 'visible';
      } else {
        arrow.style.visibility = 'hidden';
      }
      if (v.best !== last.best) { best.innerHTML = v.best; last.best = v.best; }
    },
  };
}

export default makeMissionHud;

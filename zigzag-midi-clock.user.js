// ==UserScript==
// @name         zig~zag MIDI clock
// @namespace    karomm
// @version      1.1.5
// @description  A Tampermonkey userscript for zig-zag.fm (https://www.zig-zag.fm/) that sends a MIDI clock to external instruments, along with the root note of the track currently playing.
// @match        https://zig-zag.fm/*
// @match        https://www.zig-zag.fm/*
// @grant        none
// @run-at       document-idle
// @noframes
// @updateURL    https://raw.githubusercontent.com/arthurquet/zig-zag-midi-clock-mod/main/zigzag-midi-clock.user.js
// @downloadURL  https://raw.githubusercontent.com/arthurquet/zig-zag-midi-clock-mod/main/zigzag-midi-clock.user.js
// ==/UserScript==

(() => {
  'use strict';

  const KEY = 'zzClock';
  const SCRIPT_URL = 'https://raw.githubusercontent.com/arthurquet/zig-zag-midi-clock-mod/main/zigzag-midi-clock.user.js';
  const VERSION = typeof GM_info === 'object' ? GM_info.script.version : '?';
  const cfg = { port: '', latency: 0, channel: 1, octave: 2, transpose: 0, lock: false, open: true, noteOpen: true, advOpen: false };
  try { Object.assign(cfg, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (e) {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) {} };

  const CLOCK = 0xF8, START = 0xFA, CONTINUE = 0xFB, STOP = 0xFC;
  const NOTE_ON = 0x90, NOTE_OFF = 0x80, VELOCITY = 90;
  const CYCLE = 24 * 4 * 4;
  const LOOKAHEAD = 150;
  const MIN = 40, MAX = 666;

  let midi = null, out = null;
  let bpm = 120, running = false, nextTick = 0, pendingStart = false;
  let auto = true, mult = 1, detected = null;
  let sendNote = false, keyAuto = true, root = null;
  let beats = [];
  let paused = false, queued = [];
  let tick = 0, held = null;
  let guessing = false, guessed = null, capture = null;
  const SAMPLE_MS = 12000;

  const toNum = s => parseFloat(String(s).replace(',', '.'));
  const valid = n => n >= MIN && n <= MAX;
  const SOURCES = [
    ['BPM zig-zag', 'button[aria-label^="Filter to bpm around"]'],
    ['BPM communauté', '[data-testid^="bpm-"][data-testid$="-pill"]:not([data-testid="bpm-delete-pill"]):not([data-testid="bpm-your-pill"])'],
    ['ton BPM', '[data-testid="bpm-your-pill"]'],
  ];

  function pillValue(el) {
    const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join(' ');
    for (const text of [el.getAttribute('aria-label') || '', own]) {
      const m = text.match(/(?<!\d)\d{2,3}(?:[.,]\d+)?(?!\d)/);
      if (m && valid(toNum(m[0]))) return toNum(m[0]);
    }
    return null;
  }

  function readBpm() {
    for (const [source, selector] of SOURCES) {
      for (const el of document.querySelectorAll(selector)) {
        if (!el.getClientRects().length) continue;
        const value = pillValue(el);
        if (value !== null) return { value, source };
      }
    }
    return null;
  }

  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const PITCH = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const CAMELOT = { A: [8, 3, 10, 5, 0, 7, 2, 9, 4, 11, 6, 1], B: [11, 6, 1, 8, 3, 10, 5, 0, 7, 2, 9, 4] };

  function parseKey(text) {
    const t = String(text).trim();
    const c = t.match(/^(1[0-2]|[1-9])\s*([ABab])U?$/);
    if (c) return CAMELOT[c[2].toUpperCase()][c[1] - 1];
    const m = t.match(/^([A-Ga-g])\s*(#|♯|♭|b|[Ss]harp|[Ff]lat)?\s*(?:$|\/|\(|(?:m|[Mm]in|[Mm]inor|[Mm]aj|[Mm]ajor|[Dd]orian|[Hh]armo)(?![A-Za-z]))/);
    if (!m) return null;
    const shift = !m[2] ? 0 : /^(#|♯|sharp)$/i.test(m[2]) ? 1 : -1;
    return (PITCH[m[1].toUpperCase()] + shift + 12) % 12;
  }

  const KEY_SOURCES = [
    el => el.matches('button[class~="group/reaction"][aria-label]')
      && el.getAttribute('aria-label').trim() === el.textContent.trim(),
    el => el.matches('[data-testid^="key-"][data-testid$="-pill"]:not([data-testid="key-delete-pill"]):not([data-testid="key-your-pill"])'),
    el => el.matches('[data-testid="key-your-pill"]'),
  ];

  function readKey() {
    const pills = [...document.querySelectorAll('button[aria-label], [data-testid^="key-"]')]
      .filter(el => el.getClientRects().length && !el.closest('#zz-clock'));
    for (const isSource of KEY_SOURCES) {
      for (const el of pills.filter(isSource)) {
        const value = parseKey((el.getAttribute('aria-label') || el.textContent).replace(/^.*key\s*:\s*/i, ''));
        if (value !== null) return value;
      }
    }
    return null;
  }

  async function diag() {
    const own = el => [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join('').trim();
    const looksLikeKey = t => /^([A-G][#♯b♭]?\s?(m|min|maj|minor|major)?|(1[0-2]|[1-9])[AB])$/.test(t);
    const all = [...document.querySelectorAll('body *')].filter(el => !el.closest('#zz-clock'));
    const bpms = all.filter(el => el.matches('[data-testid*="bpm" i], [aria-label*="bpm" i]:not(input)'));
    const keys = all.filter(el => el.matches('[data-testid*="key" i], [aria-label*="key" i]:not(input)')
      || (el.getClientRects().length && looksLikeKey(own(el))));
    const dump = (title, list) => `=== ${title} (${list.length}) ===\n`
      + list.slice(0, 12).map(el => el.outerHTML.slice(0, 800)).join('\n\n');
    const players = all.filter(el => el.matches('audio, video, iframe, [aria-label*="play" i], [aria-label*="pause" i], [aria-label*="next" i]'));
    const report = [location.href, `Lecteur détecté : ${playerSeen ? 'oui' : 'non'}`,
      dump('BPM', bpms), dump('KEY', keys), dump('LECTEUR', players)].join('\n\n');
    const count = `${bpms.length} BPM, ${keys.length} key`;
    try { await navigator.clipboard.writeText(report); flash('diag', `copié (${count})`); }
    catch (e) { console.log(report); flash('diag', 'voir console (F12)'); }
  }

  const effective = () => Math.min(MAX, Math.max(MIN / 2, bpm * mult));

  function wantedNote() {
    if (!sendNote || root === null) return null;
    const note = 12 * (cfg.octave + 1) + root + cfg.transpose;
    return { note: Math.min(127, Math.max(0, note)), ch: cfg.channel - 1 };
  }

  function release(t = performance.now()) {
    if (!held) return;
    out?.send([NOTE_OFF | held.ch, held.note, 0], Math.max(performance.now(), held.at + 1, t));
    held = null;
  }

  function playNote(t) {
    const want = wantedNote();
    const changed = want?.note !== held?.note || want?.ch !== held?.ch;
    if (tick % CYCLE !== 0 && !(changed && tick % 24 === 0)) return;
    release(t - 2);
    if (!want) return;
    const at = Math.max(performance.now() + 1, t);
    out.send([NOTE_ON | want.ch, want.note, VELOCITY], at);
    held = { ...want, at };
  }

  function pump() {
    if (!running || !out) return;
    const now = performance.now();
    if (nextTick < now - 50) nextTick = now;
    const horizon = now + LOOKAHEAD + Math.max(0, -cfg.latency);
    queued = queued.filter(q => q > now);
    while (nextTick < horizon) {
      const t = nextTick + cfg.latency;
      if (pendingStart) {
        const resume = pendingStart === CONTINUE;
        out.send([pendingStart], Math.max(now, t - 1));
        pendingStart = false;
        if (!resume) tick = 0;
      }
      queued.push(Math.max(now, t));
      if (tick % 24 === 0) beats.push(t);
      out.send([CLOCK], Math.max(now, t));
      playNote(t);
      tick++;
      nextTick += 60000 / (effective() * 24);
    }
  }

  function start(message = START) {
    if (!out) return status('Aucune sortie MIDI sélectionnée');
    running = true;
    paused = false;
    queued = [];
    beats = [];
    pendingStart = message;
    nextTick = performance.now() + 20;
    pump();
    render();
  }

  function stop() {
    paused = false;
    running = false;
    release();
    out?.send([STOP], performance.now() + LOOKAHEAD + Math.max(0, cfg.latency) + 5);
    render();
  }

  function resync() {
    if (!running) return start();
    release();
    out.send([STOP]);
    pendingStart = START;
    nextTick = Math.max(nextTick, performance.now() + 5);
    pump();
  }

  const nudge = ms => { nextTick += ms; };

  function pause() {
    if (!running) return;
    running = false;
    paused = true;
    pendingStart = false;
    const now = performance.now();
    tick -= queued.filter(q => q > now).length;
    release();
    out?.send([STOP]);
    render();
  }

  function startTimer() {
    let fallback = null;
    const useInterval = () => { fallback ??= setInterval(pump, 25); };
    try {
      const url = URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),25)'], { type: 'text/javascript' }));
      const w = new Worker(url);
      w.onmessage = pump;
      w.onerror = useInterval;
    } catch (e) { useInterval(); }
  }

  const panel = document.createElement('div');
  panel.id = 'zz-clock';
  panel.innerHTML = `
    <style>
      #zz-clock{position:fixed;z-index:2147483646;width:224px;
        overflow-x:hidden;overflow-y:auto;box-sizing:border-box;padding:12px;background:#0a1016;color:#dbe6ec;
        border:2px solid #26323a;line-height:1.4;scrollbar-width:thin;scrollbar-color:#2f3e48 #0a1016}
      #zz-clock,#zz-clock *{border-radius:0!important;box-shadow:none!important}
      #zz-clock button,#zz-clock select,#zz-clock input,#zz-clock label{font:inherit;letter-spacing:inherit;color:inherit}
      #zz-clock button,#zz-clock select,#zz-clock input[type=number]{box-sizing:border-box;margin:0;
        background:#121a21;border:2px solid #3a4a55;padding:3px 6px;cursor:pointer}
      #zz-clock select{appearance:none}
      #zz-clock input[type=checkbox]{appearance:none;width:10px;height:10px;flex:0 0 10px;margin:0;padding:0;
        box-sizing:border-box;border:2px solid #dbe6ec;background:transparent center/4px 4px no-repeat;cursor:pointer}
      #zz-clock input[type=checkbox]:checked{background-image:linear-gradient(#dbe6ec,#dbe6ec)}
      #zz-clock :disabled{opacity:.35;cursor:default}
      #zz-clock .row{display:flex;align-items:center;gap:6px;margin:0 0 5px}
      #zz-clock .row.bpmrow>*,#zz-clock .row.adv>input[type=number]{flex:0 0 calc((100% - 12px) / 3);min-width:0}
      #zz-clock .row.adv>span{flex:1}
      #zz-clock #zz-bpmbox{display:flex;align-items:center;gap:4px;box-sizing:border-box;
        background:#121a21;border:2px solid #3a4a55;padding:3px 6px}
      #zz-clock #zz-manual{flex:1;width:0;min-width:0;margin:0;padding:0;border:0;background:transparent;
        text-align:center;cursor:text;appearance:textfield}
      #zz-manual::-webkit-inner-spin-button{appearance:none}
      #zz-clock #zz-manual:focus{outline:0}
      #zz-clock #zz-bpmbox:focus-within{border-color:#dbe6ec}
      #zz-clock #zz-bpmbox:has(:disabled){opacity:.35}
      #zz-clock #zz-bpmbox :disabled{opacity:1}
      #zz-clock .bpmrow label.auto{justify-content:center;white-space:nowrap}
      #zz-guesstext{display:inline-block;width:5ch;text-align:left}
      #zz-clock .row>button,#zz-clock .row>select,#zz-clock .row>input[type=number]{flex:1;min-width:0}
      #zz-clock .row>span{flex:1}
      #zz-clock label.row,#zz-clock label.auto{cursor:pointer}
      #zz-clock label.auto{display:flex;align-items:center;gap:6px}
      #zz-clock button.on{background:#dbe6ec;border-color:#dbe6ec;color:#0a1016}
      #zz-clock button:active,#zz-clock button.press{background:#dbe6ec;border-color:#dbe6ec;color:#0a1016}
      #zz-clock button.on:active,#zz-clock button.on.press{background:#8fa3b0;border-color:#8fa3b0}
      #zz-clock .title,#zz-clock summary{font-size:10px;letter-spacing:.08em;text-transform:uppercase;
        opacity:.55;margin:0 0 4px}
      #zz-clock summary{cursor:pointer;margin:0}
      #zz-clock details[open] summary{margin-bottom:6px}
      #zz-clock [hidden]{display:none!important}
      #zz-clock hr{height:2px;background:#26323a;border:0;margin:8px 0}
      #zz-clock[hidden]{display:none}
      #zz-clock.evil,#zz-clock.evil *{color:#ff0000!important;border-color:#ff0000!important}
      #zz-clock.evil hr,#zz-clock.evil button.on,#zz-clock.evil button:active,#zz-clock.evil button.press{background:#ff0000!important}
      #zz-clock.evil button.on,#zz-clock.evil button:active,#zz-clock.evil button.press{color:#0a1016!important}
      #zz-clock.evil input[type=checkbox]:checked{background-image:linear-gradient(#ff0000,#ff0000)}
      #zz-clock.evil .title,#zz-clock.evil summary{opacity:1}
      #zz-head{width:max-content;margin:5px auto 0;display:flex;justify-content:center;align-items:baseline;gap:18px;font-size:26px}
      #zz-head .off{opacity:.25}
    </style>
    <div id="zz-head"><span id="zz-bpm" title="bpm">120</span><span id="zz-bkey" title="key">—</span></div>
    <hr>
    <div class="title">midi clock</div>
    <div class="row"><select id="zz-port"><option value="">sortie midi…</option></select></div>
    <div class="row"><button id="zz-play" title="P">▶ start</button><button id="zz-sync" title="Alt+↓">resync</button></div>
    <label class="row"><input id="zz-lock" type="checkbox">lock to playbar</label>
    <div class="row"><button id="zz-early" title="Alt+←">◀ −10ms</button><button id="zz-late" title="Alt+→">+10ms ▶</button></div>
    <hr>
    <div class="title">tempo</div>
    <div class="row"><button id="zz-half">÷2</button><button id="zz-double">×2</button><button id="zz-tap">tap</button></div>
    <div class="row bpmrow"><div id="zz-bpmbox"><input id="zz-manual" type="number" min="40" max="666" step="0.1"></div><label class="auto"><input id="zz-auto" type="checkbox">auto</label><label class="auto" title="Guess the BPM from the tab audio when none is listed"><input id="zz-guess" type="checkbox"><span id="zz-guesstext">guess</span></label></div>
    <hr>
    <details id="zz-rootbox"><summary>root note</summary>
    <label class="row"><input id="zz-note" type="checkbox">send note</label>
    <div class="row bpmrow"><span>key</span><select id="zz-key"><option value="">—</option>${NAMES.map((n, i) => `<option value="${i}">${n}</option>`).join('')}</select><label class="auto"><input id="zz-keyauto" type="checkbox">auto</label></div>
    </details>
    <hr>
    <details id="zz-advbox"><summary>advanced</summary>
      <div class="row adv"><span>midi channel</span><input id="zz-channel" type="number" min="1" max="16" step="1"></div>
      <div class="row adv"><span>octave</span><input id="zz-octave" type="number" min="0" max="6" step="1"></div>
      <div class="row adv"><span>transpose</span><input id="zz-transpose" type="number" min="-12" max="12" step="1"></div>
      <div class="row adv"><span>latence ms</span><input id="zz-lat" type="number" step="5"></div>
      <div class="row"><span id="zz-version"></span><button id="zz-update" hidden>update</button></div>
      <div class="row"><button id="zz-diag" title="Copie les infos pour le dépannage">diag</button></div>
    </details>`;
  document.body.appendChild(panel);

  const $ = id => panel.querySelector('#zz-' + id);
  const status = msg => { if (msg) console.log('[midi clock]', msg); };
  const timers = {};
  function flash(id, text) {
    $(id).textContent = text;
    clearTimeout(timers[id]);
    timers[id] = setTimeout(() => { $(id).textContent = id; }, 2000);
  }

  const logo = document.createElement('button');
  logo.id = 'zz-clock-btn';
  logo.type = 'button';
  logo.setAttribute('aria-label', 'midi clock');
  logo.style.cssText = 'position:fixed;z-index:18;width:30px;height:30px;margin:0;padding:0;'
    + 'display:flex;align-items:center;justify-content:center;background:transparent;border:0;cursor:pointer';
  const RING = [[4,0],[5,0],[6,0],[7,1],[8,2],[8,3],[8,4],[8,5],[8,6],[7,7],[6,8],[5,8],
    [4,8],[3,8],[2,8],[1,7],[0,6],[0,5],[0,4],[0,3],[0,2],[1,1],[2,0],[3,0]];
  const PINS = [[2,3],[2,5],[4,6],[6,5],[6,3]];
  const pixel = ([x, y]) => `<rect x="${x}" y="${y}" width="1" height="1"/>`;
  const size = 9 * Math.floor(2 * devicePixelRatio) / devicePixelRatio;
  logo.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 9 9" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">${[...RING, ...PINS].map(pixel).join('')}</svg>`
    + `<span style="position:absolute;right:34px;top:50%;transform:translateY(-50%);white-space:nowrap;max-width:0;margin-right:0;
      overflow:hidden;opacity:0;pointer-events:none;transition:max-width .55s cubic-bezier(.22,1,.36,1),margin-right .55s cubic-bezier(.22,1,.36,1),opacity .55s cubic-bezier(.22,1,.36,1)">midi clock</span>`;
  const icon = logo.querySelector('svg'), label = logo.querySelector('span');
  const dots = [...logo.querySelectorAll('rect')];
  const ring = dots.slice(0, RING.length), pins = dots.slice(RING.length);

  let hovered = false, hoverAt = -1000, restColor = '';
  function paintLogo() {
    const lit = hovered || cfg.open;
    icon.style.opacity = lit ? '1' : '.4';
    logo.style.color = lit ? '#fff' : restColor;
    label.style.color = restColor;
    label.style.maxWidth = hovered ? '200px' : '0px';
    label.style.marginRight = hovered ? '4px' : '0px';
    label.style.opacity = hovered ? '.6' : '0';
  }
  logo.onmouseenter = logo.onfocus = () => { hovered = true; hoverAt = performance.now(); paintLogo(); };
  logo.onmouseleave = logo.onblur = () => { hovered = false; paintLogo(); };

  const show = (dot, on) => { dot.style.visibility = on ? 'visible' : 'hidden'; };
  const GAP = 5;
  let level = 0, phase = 0, lastFrame = 0, holes = 0;
  function paintDots(at, length, lit) {
    holes = length;
    const start = Math.floor(at * ring.length);
    ring.forEach((dot, i) => show(dot, (i - start + ring.length) % ring.length >= length));
    pins.forEach((dot, i) => show(dot, lit(i)));
  }

  function spin(now) {
    const dt = Math.min(50, now - lastFrame);
    lastFrame = now;
    if (running) {
      const played = Math.max(0, tick - (nextTick + cfg.latency - now) / (60000 / (effective() * 24)));
      phase = (played / 96) % 1;
      level = Math.min(1, Math.max(level, holes / GAP) + dt / 250);
      const off = level > 0.5 ? Math.floor(played / 24) % pins.length : -1;
      return paintDots(phase, Math.round(level * GAP), i => i !== off);
    }
    if (level > 0) {
      level = Math.max(0, level - dt / 250);
      phase = (phase + dt * effective() / 240000) % 1;
      return paintDots(phase, Math.round(level * GAP), () => true);
    }
    const t = Math.min(1, (now - hoverAt) / 900);
    const open = Math.min(1, t / 0.3, (1 - t) / 0.3);
    const from = Math.round(Math.max(0, (t - 0.5) / 0.5) * pins.length);
    const to = Math.round(Math.min(1, t / 0.4) * pins.length);
    paintDots(t % 1, Math.round(open * GAP), i => i < from || i >= to);
  }
  document.body.appendChild(logo);

  function bottomLimit() {
    let limit = window.innerHeight;
    for (const el of document.querySelectorAll('button, a, [role="button"]')) {
      if (panel.contains(el)) continue;
      const label = el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent;
      if (!/^\W*next\b/i.test(label.trim())) continue;
      let box = el;
      for (let p = el; p && p !== document.body; p = p.parentElement) {
        if (/fixed|sticky/.test(getComputedStyle(p).position)) box = p;
      }
      let rect = box.getBoundingClientRect();
      if (rect.height > window.innerHeight / 2) rect = el.getBoundingClientRect();
      if (rect.height && rect.top > window.innerHeight / 2) limit = Math.min(limit, rect.top);
    }
    return limit - 8;
  }

  function place() {
    const sea = document.getElementById('zz-sea-btn');
    const bell = document.querySelector('button[aria-label^="Notifications"]');
    const anchor = (sea || bell)?.getBoundingClientRect();
    const header = document.querySelector('header')?.getBoundingClientRect();
    const top = Math.max(8, sea ? anchor.bottom + 10 : (header?.bottom ?? 0) + 14);
    const width = document.documentElement.clientWidth;
    const left = anchor?.width ? anchor.left + anchor.width / 2 - 15 : width - 42;
    Object.assign(logo.style, { top: `${top}px`, left: `${left}px` });
    paintLogo();
    logo.setAttribute('aria-expanded', String(cfg.open));
    const seaMenu = document.getElementById('zz-sea-menu');
    panel.hidden = !cfg.open || Boolean(seaMenu && !seaMenu.hidden);
    Object.assign(panel.style, { top: `${top + 38}px`, right: `${Math.max(8, width - left - 30)}px`,
      maxHeight: `${Math.max(80, bottomLimit() - top - 38)}px` });
  }
  logo.onclick = () => { cfg.open = !cfg.open; save(); place(); };
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, { passive: true });
  setInterval(place, 1000);
  place();

  for (const [id, key] of [['rootbox', 'noteOpen'], ['advbox', 'advOpen']]) {
    $(id).open = cfg[key];
    $(id).ontoggle = () => { cfg[key] = $(id).open; save(); };
  }

  function applyFont() {
    const anchor = document.querySelector('button[aria-label^="Notifications"]');
    const style = getComputedStyle(anchor || document.body);
    for (const prop of ['fontFamily', 'fontSize', 'letterSpacing', 'color']) panel.style[prop] = style[prop];
    for (const prop of ['fontFamily', 'fontSize', 'letterSpacing']) logo.style[prop] = style[prop];
    restColor = style.color;
    paintLogo();
    if (!anchor) setTimeout(applyFont, 1000);
  }
  applyFont();

  function render() {
    panel.classList.toggle('evil', +effective().toFixed(1) === 666);
    $('bpm').textContent = +effective().toFixed(1);
    $('bpm').classList.toggle('off', auto && detected === null && guessed === null);
    $('guess').checked = guessing;
    $('bkey').textContent = root === null ? '—' : NAMES[root];
    $('bkey').classList.toggle('off', root === null);
    $('play').textContent = running ? '■ stop' : '▶ start';
    $('play').classList.toggle('on', running);
    $('auto').checked = auto;
    $('manual').disabled = auto;
    $('keyauto').checked = keyAuto;
    $('key').disabled = keyAuto;
    $('key').value = root ?? '';
    if (auto || document.activeElement !== $('manual')) $('manual').value = +bpm.toFixed(1);
  }

  function listPorts() {
    const sel = $('port');
    sel.length = 1;
    out = null;
    for (const p of midi.outputs.values()) {
      sel.add(new Option(p.name, p.id));
      if (p.id === cfg.port || p.name === cfg.port) { sel.value = p.id; out = p; }
    }
    if (!out && /td-?3/i.test([...midi.outputs.values()].map(p => p.name).join())) {
      out = [...midi.outputs.values()].find(p => /td-?3/i.test(p.name));
      sel.value = out.id;
    }
    if (!out) held = null;
    if (!out && running) { running = false; render(); }
  }

  async function initMidi() {
    if (midi) return;
    if (!navigator.requestMIDIAccess) return status('Web MIDI indisponible (utiliser Chrome, Edge ou Firefox)');
    try {
      midi = await navigator.requestMIDIAccess();
      midi.onstatechange = e => { if (e.port.type === 'output') listPorts(); };
      listPorts();
    } catch (e) { status('Accès MIDI refusé : ' + e.message); }
  }

  let taps = [];
  function tap() {
    const now = performance.now();
    if (taps.length && now - taps[taps.length - 1] > 2000) taps = [];
    taps.push(now);
    if (taps.length > 8) taps.shift();
    if (taps.length < 4) return flash('tap', `${taps.length}/4`);
    const n = 60000 * (taps.length - 1) / (now - taps[0]);
    if (!valid(n)) return;
    auto = false; mult = 1; bpm = Math.round(n * 10) / 10;
    stopGuess();
    flash('tap', 'tap');
    render();
  }

  const guessLabel = (text, ms) => {
    clearTimeout(timers.guess);
    if (text === '…') {
      if (!timers.dots) {
        let n = 0;
        const step = () => { $('guesstext').textContent = '.'.repeat(n++ % 3 + 1); };
        step();
        timers.dots = setInterval(step, 350);
      }
      return;
    }
    clearInterval(timers.dots);
    timers.dots = null;
    $('guesstext').textContent = text;
    if (ms) timers.guess = setTimeout(() => { $('guesstext').textContent = 'guess'; }, ms);
  };

  let library = null;
  const detector = () => (library ??= loadBeatDetector());

  function stopGuess() {
    guessing = false;
    guessed = null;
    capture?.getTracks().forEach(t => t.stop());
    capture = null;
    guessLabel('guess');
    render();
  }

  async function startGuess() {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      stopGuess();
      return guessLabel('no capture', 4000);
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
      });
    } catch (e) {
      stopGuess();
      return status(`Guess: ${e.message}`);
    }
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach(t => t.stop());
      stopGuess();
      return guessLabel('no audio', 4000);
    }
    stopGuess();
    capture = stream;
    guessing = true;
    auto = true;
    stream.getAudioTracks()[0].onended = () => { if (capture === stream) stopGuess(); };
    render();
    guessLoop(stream);
  }

  function record(stream) {
    return new Promise((resolve, reject) => {
      const recorder = new MediaRecorder(new MediaStream(stream.getAudioTracks()));
      const chunks = [];
      recorder.ondataavailable = e => chunks.push(e.data);
      recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
      recorder.onerror = e => reject(e.error);
      recorder.start();
      setTimeout(() => { if (recorder.state !== 'inactive') recorder.stop(); }, SAMPLE_MS);
    });
  }

  async function guessLoop(stream) {
    const context = new AudioContext();
    while (capture === stream) {
      if (detected !== null) {
        guessLabel('guess');
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      try {
        if (guessed === null) guessLabel('…');
        const blob = await record(stream);
        const audio = await context.decodeAudioData(await blob.arrayBuffer());
        const { bpm: found } = await detector().guess(audio);
        if (capture !== stream || detected !== null || !valid(found)) continue;
        if (guessed === null || Math.abs(found - guessed) >= 1) {
          if (guessed === null || Math.abs(found - guessed) > 3) mult = 1;
          guessed = bpm = found;
          render();
        }
        guessLabel('guess');
      } catch (e) {
        status(`Guess: ${e.message ?? e}`);
        await new Promise(r => setTimeout(r, 1000));
      }
    }
    context.close();
  }

  $('port').onmousedown = initMidi;
  $('port').onchange = e => {
    if (running) stop();
    out = midi.outputs.get(e.target.value) || null;
    cfg.port = out ? out.id : '';
    save();
  };
  $('play').onclick = async () => { await initMidi(); running ? stop() : start(); };
  $('sync').onclick = async () => { await initMidi(); resync(); };
  $('early').onclick = () => nudge(-10);
  $('late').onclick = () => nudge(10);
  $('half').onclick = () => { mult /= 2; render(); };
  $('double').onclick = () => { mult *= 2; render(); };
  $('tap').onclick = tap;
  $('auto').onclick = () => {
    auto = !auto;
    detected = null;
    if (!auto) stopGuess();
    render();
  };
  $('guess').onchange = e => { e.target.checked ? startGuess() : stopGuess(); };
  $('diag').onclick = diag;
  $('manual').onchange = e => {
    const n = toNum(e.target.value);
    if (!valid(n)) return status(`BPM entre ${MIN} et ${MAX}`);
    bpm = n; mult = 1;
    render();
  };
  $('note').onchange = e => { sendNote = e.target.checked; };
  $('key').onchange = e => { root = e.target.value === '' ? null : Number(e.target.value); render(); };
  $('keyauto').onclick = () => { keyAuto = !keyAuto; if (keyAuto) root = readKey(); render(); };
  for (const [id, min, max] of [['channel', 1, 16], ['octave', 0, 6], ['transpose', -12, 12]]) {
    const clamp = v => Math.min(max, Math.max(min, Math.round(Number(v)) || 0));
    cfg[id] = clamp(cfg[id]);
    $(id).value = cfg[id];
    $(id).onchange = e => { e.target.value = cfg[id] = clamp(e.target.value); save(); };
  }

  const playing = new Set();
  let playerSeen = false;

  function setPlaying(player, on) {
    playerSeen = true;
    const before = playing.size > 0;
    on ? playing.add(player) : playing.delete(player);
    if (before === playing.size > 0) return;
    if (!on) return pause();
    if (!cfg.lock || running) return;
    initMidi().then(() => { if (!running && playing.size) start(paused ? CONTINUE : START); });
  }

  const watched = new WeakSet();
  function watch(media) {
    if (!(media instanceof HTMLMediaElement) || watched.has(media)) return;
    watched.add(media);
    media.addEventListener('playing', () => { if (!media.muted) setPlaying(media, true); });
    media.addEventListener('pause', () => setPlaying(media, false));
    for (const type of ['ended', 'emptied']) media.addEventListener(type, () => { setPlaying(media, false); paused = false; });
    if (!media.paused && !media.muted) setPlaying(media, true);
  }
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) { watch(this); return play.apply(this, args); };
  document.addEventListener('playing', e => watch(e.target), true);
  document.querySelectorAll('audio, video').forEach(watch);

  window.addEventListener('message', e => {
    if (!/^https:\/\/(www\.youtube(-nocookie)?\.com|w\.soundcloud\.com)$/.test(e.origin)) return;
    let data = e.data;
    try { if (typeof data === 'string') data = JSON.parse(data); } catch (err) { return; }
    const state = data?.event === 'onStateChange' ? data.info : data?.info?.playerState;
    if (state === 1 || data?.method === 'play') setPlaying(e.source, true);
    else if (state === 2 || data?.method === 'pause') setPlaying(e.source, false);
    else if (state === 0 || data?.method === 'finish') { setPlaying(e.source, false); paused = false; }
  });

  setInterval(() => {
    for (const f of document.querySelectorAll('iframe[src*="youtube"][src*="enablejsapi=1"]')) {
      f.contentWindow?.postMessage('{"event":"listening","id":1}', new URL(f.src).origin);
    }
    for (const p of playing) {
      if (p instanceof HTMLMediaElement) continue;
      if (![...document.querySelectorAll('iframe')].some(f => f.contentWindow === p)) setPlaying(p, false);
    }
  }, 1000);

  $('lock').checked = cfg.lock;
  $('lock').onchange = async e => {
    cfg.lock = e.target.checked;
    save();
    if (!cfg.lock) return status('Lock to playbar désactivé');
    await initMidi();
    if (!playerSeen) status('Lock : lance ou relance le son');
    else if (playing.size && !running) start();
  };
  if (cfg.lock) initMidi();

  function beat() {
    const now = performance.now();
    let hit = false;
    while (beats.length && beats[0] <= now) hit = now - beats.shift() < 100;
    if (hit && running && cfg.open) {
      $('head').animate?.([{ transform: 'scale(1.22)' }, { transform: 'scale(1)' }],
        { duration: Math.min(220, 45000 / effective()), easing: 'ease-out' });
    }
    place();
    spin(now);
    requestAnimationFrame(beat);
  }
  window.requestAnimationFrame?.(beat);

  let shaking = false;
  setInterval(() => {
    const evil = cfg.open && panel.classList.contains('evil')
      && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!evil && !shaking) return;
    shaking = evil;
    const jitter = () => (Math.random() * 4 - 2).toFixed(1);
    for (const el of panel.querySelectorAll('button, select, input, .title, summary, .row > span, label.auto, #zz-bpm, #zz-bkey')) {
      el.style.translate = evil ? `${jitter()}px ${jitter()}px` : '';
    }
  }, 50);

  const isNewer = (a, b) => a.localeCompare(b, undefined, { numeric: true }) > 0;
  let installing = false;

  async function checkUpdate() {
    const show = (state, outdated = false) => {
      $('version').textContent = `v${VERSION}${state && ` · ${state}`}`;
      $('update').hidden = !outdated;
    };
    try {
      const res = await fetch(SCRIPT_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error(res.status);
      const latest = (await res.text()).match(/^\/\/\s*@version\s+(\S+)/m)?.[1];
      if (!latest) throw new Error('pas de @version');
      const outdated = isNewer(latest, VERSION);
      show(outdated ? 'old version' : 'up to date', outdated);
    } catch (e) {
      show('');
      status(`Vérification de version impossible : ${e.message}`);
    }
  }

  $('update').onclick = () => {
    if (installing) return location.reload();
    window.open(SCRIPT_URL, '_blank', 'noopener');
    installing = true;
    $('update').textContent = 'reload';
  };
  $('advbox').addEventListener('toggle', () => { if ($('advbox').open) checkUpdate(); });
  setInterval(checkUpdate, 15 * 60 * 1000);
  checkUpdate();

  for (const type of ['keydown', 'keyup', 'keypress']) panel.addEventListener(type, e => e.stopPropagation());
  $('lat').value = cfg.latency;
  $('lat').onchange = e => { cfg.latency = Number(e.target.value) || 0; save(); };

  const typing = el => el?.isContentEditable
    || el?.matches?.('textarea, select, input:not([type=checkbox]):not([type=radio])');

  window.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey) return;
    let id = null;
    if (e.altKey) id = { ArrowDown: 'sync', ArrowLeft: 'early', ArrowRight: 'late' }[e.code];
    else if (e.key.toLowerCase() === 'p' && !e.repeat && !typing(e.composedPath()[0])) id = 'play';
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    const button = $(id);
    button.classList.add('press');
    window.addEventListener('keyup', () => button.classList.remove('press'), { once: true, capture: true });
    button.click();
  }, true);

  setInterval(() => {
    if (!keyAuto) return;
    const value = readKey();
    if (value !== root) { root = value; render(); }
  }, 500);

  setInterval(() => {
    if (!auto) return;
    const read = readBpm();
    const n = read?.value ?? null;
    if (n === null) {
      if (detected !== null) guessed = null;
      detected = null;
      render();
      return;
    }
    if (n !== detected) {
      detected = bpm = n;
      guessed = null;
      paused = false;
      mult = 1;
      render();
    }
  }, 500);

  window.addEventListener('pagehide', () => { release(); if (running) out?.send([STOP]); });

  startTimer();
  render();

  /*!
  web-audio-beat-detector 8.2.39 and dependencies (minified)
  https://github.com/chrisguttandin/web-audio-beat-detector

MIT License

Copyright (c) 2026 Christoph Guttandin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
  */
  function loadBeatDetector() {
var zzBeatDetector=(()=>{var Xs=Object.create;var bt=Object.defineProperty;var Ys=Object.getOwnPropertyDescriptor;var Hs=Object.getOwnPropertyNames;var Ks=Object.getPrototypeOf,Qs=Object.prototype.hasOwnProperty;var ve=(e,r)=>()=>{try{return r||e((r={exports:{}}).exports,r),r.exports}catch(t){throw r=0,t}},$s=(e,r)=>{for(var t in r)bt(e,t,{get:r[t],enumerable:!0})},br=(e,r,t,o)=>{if(r&&typeof r=="object"||typeof r=="function")for(let n of Hs(r))!Qs.call(e,n)&&n!==t&&bt(e,n,{get:()=>r[n],enumerable:!(o=Ys(r,n))||o.enumerable});return e};var $t=(e,r,t)=>(t=e!=null?Xs(Ks(e)):{},br(r||!e||!e.__esModule?bt(t,"default",{value:e,enumerable:!0}):t,e)),Js=e=>br(bt({},"__esModule",{value:!0}),e);var Fr=ve((Pt,Pr)=>{(function(e,r){typeof Pt=="object"&&typeof Pr<"u"?r(Pt):typeof define=="function"&&define.amd?define(["exports"],r):(e=typeof globalThis<"u"?globalThis:e||self,r(e.fastUniqueNumbers={}))})(Pt,(function(e){"use strict";var r=function(m){return function(f){var d=m(f);return f.add(d),d}},t=function(m){return function(f,d){return m.set(f,d),d}},o=Number.MAX_SAFE_INTEGER===void 0?9007199254740991:Number.MAX_SAFE_INTEGER,n=536870912,s=n*2,u=function(m,f){return function(d){var h=f.get(d),x=h===void 0?d.size:h<s?h+1:0;if(!d.has(x))return m(d,x);if(d.size<n){for(;d.has(x);)x=Math.floor(Math.random()*s);return m(d,x)}if(d.size>o)throw new Error("Congratulations, you created a collection of unique numbers which uses all available integers!");for(;d.has(x);)x=Math.floor(Math.random()*o);return m(d,x)}},a=new WeakMap,c=t(a),i=u(c,a),l=r(i);e.addUniqueNumber=l,e.generateUniqueNumber=i}))});var Br=ve((gu,xt)=>{function ei(e,r){var t=e==null?null:typeof Symbol<"u"&&e[Symbol.iterator]||e["@@iterator"];if(Array.isArray(e)&&(t==null||t===(typeof Symbol<"u"&&[][Symbol.iterator])||t===[]["@@iterator"]))return e;if(t!=null){var o,n,s,u,a=[],c=!0,i=!1;try{if(s=(t=t.call(e)).next,r===0){if(Object(t)!==t)return;c=!1}else for(;!(c=(o=s.call(t)).done)&&(a.push(o.value),a.length!==r);c=!0);}catch(l){i=!0,n=l}finally{try{if(!c&&(u=t.return)!=null&&(u=u.call(t),Object(u)!==u))return}finally{if(i)throw n}}return a}}xt.exports=ei,xt.exports.__esModule=!0,xt.exports.default=xt.exports});var Gr=ve((yu,Nt)=>{function ti(e,r){(r==null||r>e.length)&&(r=e.length);for(var t=0,o=Array(r);t<r;t++)o[t]=e[t];return o}Nt.exports=ti,Nt.exports.__esModule=!0,Nt.exports.default=Nt.exports});var Ur=ve((Au,vt)=>{var qr=Gr();function ri(e,r){if(e){if(typeof e=="string")return qr(e,r);var t={}.toString.call(e).slice(8,-1);return t==="Object"&&e.constructor&&(t=e.constructor.name),t==="Map"||t==="Set"?Array.from(e):t==="Arguments"||/^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t)?qr(e,r):void 0}}vt.exports=ri,vt.exports.__esModule=!0,vt.exports.default=vt.exports});var jr=ve((wu,Ct)=>{function oi(){throw new TypeError(`Invalid attempt to destructure non-iterable instance.
In order to be iterable, non-array objects must have a [Symbol.iterator]() method.`)}Ct.exports=oi,Ct.exports.__esModule=!0,Ct.exports.default=Ct.exports});var Zr=ve((_u,gt)=>{var ni=Br(),ai=Ur(),si=jr();function ii(e,r){return ni(e,r)||ai(e,r)||si()}gt.exports=ii,gt.exports.__esModule=!0,gt.exports.default=gt.exports});var zr=ve((Su,yt)=>{function ci(e,r){if(!{}.isPrototypeOf.call(r.prototype,e))throw new TypeError("Cannot call a class as a function")}yt.exports=ci,yt.exports.__esModule=!0,yt.exports.default=yt.exports});var er=ve((Ou,Fe)=>{function Jt(e){"@babel/helpers - typeof";return Fe.exports=Jt=typeof Symbol=="function"&&typeof Symbol.iterator=="symbol"?function(r){return typeof r}:function(r){return r&&typeof Symbol=="function"&&r.constructor===Symbol&&r!==Symbol.prototype?"symbol":typeof r},Fe.exports.__esModule=!0,Fe.exports.default=Fe.exports,Jt(e)}Fe.exports=Jt,Fe.exports.__esModule=!0,Fe.exports.default=Fe.exports});var Hr=ve((Tu,At)=>{var Xr=er().default;function Yr(e,r){if(Xr(e)!="object"&&typeof e!="function"||!e)return e;for(var t,o,n=Yr.call,s=typeof Symbol<"u"&&(t=e[Symbol.toPrimitive])!=null,u=s?1:2;u--;)if((s||typeof(t=r==="string"==!u?e.valueOf:e.toString)=="function")&&(Xr(o=s?n.call(t,e,r||"default"):n.call(t,e))!="object"&&typeof o!="function"||!o))return o;throw new TypeError(s?"@@toPrimitive must return a primitive value.":"Cannot convert object to primitive value")}At.exports=Yr,At.exports.__esModule=!0,At.exports.default=At.exports});var Kr=ve((Iu,wt)=>{var ui=er().default,li=Hr();function pi(e){var r=li(e,"string");return ui(r)=="symbol"?r:r+""}wt.exports=pi,wt.exports.__esModule=!0,wt.exports.default=wt.exports});var $r=ve((Mu,_t)=>{var di=Kr();function Qr(e,r){for(var t=0;t<r.length;t++){var o=r[t];o.enumerable=o.enumerable||!1,o.configurable=!0,"value"in o&&(o.writable=!0),Object.defineProperty(e,di(o.key),o)}}function fi(e,r,t){return r&&Qr(e.prototype,r),t&&Qr(e,t),Object.defineProperty(e,"prototype",{writable:!1}),e}_t.exports=fi,_t.exports.__esModule=!0,_t.exports.default=_t.exports});var tr=ve((Ft,Jr)=>{(function(e,r){typeof Ft=="object"&&typeof Jr<"u"?r(Ft,Zr(),zr(),$r()):typeof define=="function"&&define.amd?define(["exports","@babel/runtime/helpers/slicedToArray","@babel/runtime/helpers/classCallCheck","@babel/runtime/helpers/createClass"],r):(e=typeof globalThis<"u"?globalThis:e||self,r(e.automationEvents={},e._slicedToArray,e._classCallCheck,e._createClass))})(Ft,(function(e,r,t,o){"use strict";var n=function(y,w,O){return{endTime:w,insertTime:O,type:"exponentialRampToValue",value:y}},s=function(y,w,O){return{endTime:w,insertTime:O,type:"linearRampToValue",value:y}},u=function(y,w){return{startTime:w,type:"setValue",value:y}},a=function(y,w,O){return{duration:O,startTime:w,type:"setValueCurve",values:y}},c=function(y,w,O){var E=O.startTime,R=O.target,T=O.timeConstant;return R+(w-R)*Math.exp((E-y)/T)},i=function(y){return y.type==="exponentialRampToValue"},l=function(y){return y.type==="linearRampToValue"},p=function(y){return i(y)||l(y)},m=function(y){return y.type==="setValue"},f=function(y){return y.type==="setValueCurve"},d=function(y,w,O,E){var R=y[w];return R===void 0?E:p(R)||m(R)?R.value:f(R)?R.values[R.values.length-1]:c(O,d(y,w-1,R.startTime,E),R)},h=function(y,w,O,E,R){return O===void 0?[E.insertTime,R]:p(O)?[O.endTime,O.value]:m(O)?[O.startTime,O.value]:f(O)?[O.startTime+O.duration,O.values[O.values.length-1]]:[O.startTime,d(y,w-1,O.startTime,R)]},x=function(y){return y.type==="cancelAndHold"},v=function(y){return y.type==="cancelScheduledValues"},_=function(y){return x(y)||v(y)?y.cancelTime:i(y)||l(y)?y.endTime:y.startTime},S=function(y,w,O,E){var R=E.endTime,T=E.value;return O===T?T:0<O&&0<T||O<0&&T<0?O*Math.pow(T/O,(y-w)/(R-w)):y<R?O:T},M=function(y,w,O,E){var R=E.endTime,T=E.value;return O+(y-w)/(R-w)*(T-O)},N=function(y,w){var O=Math.floor(w);if(O===w)return y[O];var E=Math.ceil(w);return(1-(w-O))*y[O]+(1-(E-w))*y[E]},g=function(y,w){var O=w.duration,E=w.startTime,R=w.values,T=(y-E)/O*(R.length-1);return N(R,T)},A=function(y,w,O){for(var E=y.length,R=Math.max(1,Math.floor(O/w*E))+1,T=y instanceof Float32Array?new Float32Array(R):y.slice(0,R),q=0;q<R;q+=1){var oe=q/(R-1)*O,se=oe/w*(E-1);T[q]=N(y,se)}return T},C=function(y){return y.type==="setTarget"},F=(function(){function k(y){t(this,k),this._automationEvents=[],this._currenTime=0,this._defaultValue=y}return o(k,[{key:Symbol.iterator,value:function(){return this._automationEvents[Symbol.iterator]()}},{key:"add",value:function(w){var O=_(w);if(x(w)||v(w)){var E=this._automationEvents.findIndex(function(de){return v(w)&&f(de)?de.startTime+de.duration>=O:_(de)>=O}),R=this._automationEvents[E];if(E!==-1&&(this._automationEvents=this._automationEvents.slice(0,E)),x(w)){var T=this._automationEvents[this._automationEvents.length-1];if(R!==void 0&&p(R)){if(T!==void 0&&C(T))throw new Error("The internal list is malformed.");var q=T===void 0?R.insertTime:f(T)?T.startTime+T.duration:_(T),oe=T===void 0?this._defaultValue:f(T)?T.values[T.values.length-1]:T.value,se=i(R)?S(O,q,oe,R):M(O,q,oe,R),G=i(R)?n(se,O,this._currenTime):s(se,O,this._currenTime);this._automationEvents.push(G)}if(T!==void 0&&C(T)&&this._automationEvents.push(u(this.getValue(O),O)),T!==void 0&&f(T)&&T.startTime+T.duration>O){var Y=O-T.startTime;this._automationEvents[this._automationEvents.length-1]=a(A(T.values,T.duration,Y),T.startTime,Y)}}}else{var $=this._automationEvents.findIndex(function(de){return _(de)>O}),V=$===-1?this._automationEvents[this._automationEvents.length-1]:this._automationEvents[$-1];if(V!==void 0&&f(V)&&_(V)+V.duration>O)return!1;var xe=i(w)?n(w.value,w.endTime,this._currenTime):l(w)?s(w.value,O,this._currenTime):w;if($===-1)this._automationEvents.push(xe);else{if(f(w)&&O+w.duration>_(this._automationEvents[$]))return!1;this._automationEvents.splice($,0,xe)}}return!0}},{key:"flush",value:function(w){var O=this._automationEvents.findIndex(function(T){return _(T)>w});if(O>1){var E=this._automationEvents.slice(O-1),R=E[0];C(R)&&E.unshift(u(d(this._automationEvents,O-2,R.startTime,this._defaultValue),R.startTime)),this._automationEvents=E}}},{key:"getValue",value:function(w){if(this._automationEvents.length===0)return this._defaultValue;var O=this._automationEvents.findIndex(function(de){return _(de)>w}),E=this._automationEvents[O],R=(O===-1?this._automationEvents.length:O)-1,T=this._automationEvents[R];if(T!==void 0&&C(T)&&(E===void 0||!p(E)||E.insertTime>w))return c(w,d(this._automationEvents,R-1,T.startTime,this._defaultValue),T);if(T!==void 0&&m(T)&&(E===void 0||!p(E)))return T.value;if(T!==void 0&&f(T)&&(E===void 0||!p(E)||T.startTime+T.duration>w))return w<T.startTime+T.duration?g(w,T):T.values[T.values.length-1];if(T!==void 0&&p(T)&&(E===void 0||!p(E)))return T.value;if(E!==void 0&&i(E)){var q=h(this._automationEvents,R,T,E,this._defaultValue),oe=r(q,2),se=oe[0],G=oe[1];return S(w,se,G,E)}if(E!==void 0&&l(E)){var Y=h(this._automationEvents,R,T,E,this._defaultValue),$=r(Y,2),V=$[0],xe=$[1];return M(w,V,xe,E)}return this._defaultValue}}])})(),P=function(y){return{cancelTime:y,type:"cancelAndHold"}},b=function(y){return{cancelTime:y,type:"cancelScheduledValues"}},I=function(y,w){return{endTime:w,type:"exponentialRampToValue",value:y}},W=function(y,w){return{endTime:w,type:"linearRampToValue",value:y}},D=function(y,w,O){return{startTime:w,target:y,timeConstant:O,type:"setTarget"}};e.AutomationEventList=F,e.createCancelAndHoldAutomationEvent=P,e.createCancelScheduledValuesAutomationEvent=b,e.createExponentialRampToValueAutomationEvent=I,e.createLinearRampToValueAutomationEvent=W,e.createSetTargetAutomationEvent=D,e.createSetValueAutomationEvent=u,e.createSetValueCurveAutomationEvent=a}))});var ru={};$s(ru,{guess:()=>qs});var Lr=$t(Fr());var Rr=(e,r,t,o)=>n=>{let s=r(n);return u=>{let a=e(u);u.addEventListener("message",(({data:p})=>{let{id:m}=p;if(m!==null&&a.has(m)){let{reject:f,resolve:d}=a.get(m);a.delete(m),p.error===void 0?d(p.result):f(new Error(p.error.message))}})),o(u)&&u.start();let c=(p,m=null,f=[])=>new Promise((d,h)=>{let x=t(a);a.set(x,{reject:h,resolve:d}),m===null?u.postMessage({id:x,method:p},f):u.postMessage({id:x,method:p,params:m},f)}),i=(p,m,f=[])=>{u.postMessage({id:null,method:p,params:m},f)},l={};for(let[p,m]of Object.entries(s))l={...l,[p]:m({call:c,notify:i})};return{...l}}};var kr=e=>r=>{if(e.has(r))return e.get(r);let t=new Map;return e.set(r,t),t};var Dr=e=>r=>({...r,connect:({call:t})=>async()=>{let{port1:o,port2:n}=new MessageChannel,s=await t("connect",{port:o},[o]);return e.set(n,s),n},disconnect:({call:t})=>async o=>{let n=e.get(o);if(n===void 0)throw new Error("The given port is not connected.");await t("disconnect",{portId:n})},isSupported:({call:t})=>()=>t("isSupported")});var Wr=e=>typeof e.start=="function";var Vr=Rr(kr(new WeakMap),Dr(new WeakMap),Lr.generateUniqueNumber,Wr);var he=$t(tr());var eo=()=>new DOMException("","AbortError");var to=e=>(r,t,[o,n,s],u)=>{e(r[n],[t,o,s],a=>a[0]===t&&a[1]===o,u)};var ro=e=>(r,t,o)=>{let n=[];for(let s=0;s<o.numberOfInputs;s+=1)n.push(new Set);e.set(r,{activeInputs:n,outputs:new Set,passiveInputs:new WeakMap,renderer:t})};var oo=e=>(r,t)=>{e.set(r,{activeInputs:new Set,passiveInputs:new WeakMap,renderer:t})};var Te=new WeakSet,Rt=new WeakMap,Ke=new WeakMap,kt=new WeakMap,St=new WeakMap,Qe=new WeakMap,Dt=new WeakMap,Ot=new WeakMap,Tt=new WeakMap,It=new WeakMap;var no={construct(){return no}},ao=e=>{try{let r=new Proxy(e,no);new r}catch{return!1}return!0};var so=/^import(?:(?:[\s]+[\w]+|(?:[\s]+[\w]+[\s]*,)?[\s]*\{[\s]*[\w]+(?:[\s]+as[\s]+[\w]+)?(?:[\s]*,[\s]*[\w]+(?:[\s]+as[\s]+[\w]+)?)*[\s]*}|(?:[\s]+[\w]+[\s]*,)?[\s]*\*[\s]+as[\s]+[\w]+)[\s]+from)?(?:[\s]*)("([^"\\]|\\.)+"|'([^'\\]|\\.)+')(?:[\s]*);?/,rr=(e,r)=>{let t=[],o=e.replace(/^[\s]+/,""),n=o.match(so);for(;n!==null;){let s=n[1].slice(1,-1),u=n[0].replace(/([\s]+)?;?$/,"").replace(s,new URL(s,r).toString());t.push(u),o=o.slice(n[0].length).replace(/^[\s]+/,""),n=o.match(so)}return[t.join(";"),o]};var io=e=>{if(e!==void 0&&!Array.isArray(e))throw new TypeError("The parameterDescriptors property of given value for processorCtor is not an array.")},co=e=>{if(!ao(e))throw new TypeError("The given value for processorCtor should be a constructor.");if(e.prototype===null||typeof e.prototype!="object")throw new TypeError("The given value for processorCtor should have a prototype.")},uo=(e,r,t,o,n,s,u,a,c,i,l,p,m)=>{let f=0;return(d,h,x={credentials:"omit"})=>{let v=l.get(d);if(v!==void 0&&v.has(h))return Promise.resolve();let _=i.get(d);if(_!==void 0){let N=_.get(h);if(N!==void 0)return N}let S=s(d),M=S.audioWorklet===void 0?n(h).then(([N,g])=>{let[A,C]=rr(N,g),F=`${A};((a,b)=>{(a[b]=a[b]||[]).push((AudioWorkletProcessor,global,registerProcessor,sampleRate,self,window)=>{${C}
})})(window,'_AWGS')`;return t(F)}).then(()=>{let N=m._AWGS.pop();if(N===void 0)throw new SyntaxError;o(S.currentTime,S.sampleRate,()=>N(class{},void 0,(g,A)=>{if(g.trim()==="")throw r();let C=Tt.get(S);if(C!==void 0){if(C.has(g))throw r();co(A),io(A.parameterDescriptors),C.set(g,A)}else co(A),io(A.parameterDescriptors),Tt.set(S,new Map([[g,A]]))},S.sampleRate,void 0,void 0))}):Promise.all([n(h),Promise.resolve(e(p,p))]).then(([[N,g],A])=>{let C=f+1;f=C;let[F,P]=rr(N,g),D=`${F};((AudioWorkletProcessor,registerProcessor)=>{${P}
})(${A?"AudioWorkletProcessor":"class extends AudioWorkletProcessor {__b=new WeakSet();constructor(){super();(p=>p.postMessage=(q=>(m,t)=>q.call(p,m,t?t.filter(u=>!this.__b.has(u)):t))(p.postMessage))(this.port)}}"},(n,p)=>registerProcessor(n,class extends p{${A?"":"__c = (a) => a.forEach(e=>this.__b.add(e.buffer));"}process(i,o,p){${A?"":"i.forEach(this.__c);o.forEach(this.__c);this.__c(Object.values(p));"}return super.process(i.map(j=>j.some(k=>k.length===0)?[]:j),o,p)}}));registerProcessor('__sac${C}',class extends AudioWorkletProcessor{process(){return !1}})`,k=new Blob([D],{type:"application/javascript; charset=utf-8"}),y=URL.createObjectURL(k);return S.audioWorklet.addModule(y,x).then(()=>{if(a(S))return S;let w=u(S);return w.audioWorklet.addModule(y,x).then(()=>w)}).then(w=>{if(c===null)throw new SyntaxError;try{new c(w,`__sac${C}`)}catch{throw new SyntaxError}}).finally(()=>URL.revokeObjectURL(y))});return _===void 0?i.set(d,new Map([[h,M]])):_.set(h,M),M.then(()=>{let N=l.get(d);N===void 0?l.set(d,new Set([h])):N.add(h)}).finally(()=>{let N=i.get(d);N!==void 0&&N.delete(h)}),M}};var ie=(e,r)=>{let t=e.get(r);if(t===void 0)throw new Error("A value with the given key could not be found.");return t};var We=(e,r)=>{let t=Array.from(e).filter(r);if(t.length>1)throw Error("More than one element was found.");if(t.length===0)throw Error("No element was found.");let[o]=t;return e.delete(o),o};var Wt=(e,r,t,o)=>{let n=ie(e,r),s=We(n,u=>u[0]===t&&u[1]===o);return n.size===0&&e.delete(r),s};var Ie=e=>ie(Dt,e);var we=e=>{if(Te.has(e))throw new Error("The AudioNode is already stored.");Te.add(e),Ie(e).forEach(r=>r(!0))};var Lt=e=>"port"in e;var Me=e=>{if(!Te.has(e))throw new Error("The AudioNode is not stored.");Te.delete(e),Ie(e).forEach(r=>r(!1))};var Mt=(e,r)=>{!Lt(e)&&r.every(t=>t.size===0)&&Me(e)};var lo=(e,r,t,o,n,s,u,a,c,i,l,p,m)=>{let f=new WeakMap;return(d,h,x,v,_)=>{let{activeInputs:S,passiveInputs:M}=s(h),{outputs:N}=s(d),g=a(d),A=C=>{let F=c(h),P=c(d);if(C){let b=Wt(M,d,x,v);e(S,d,b,!1),!_&&!p(d)&&t(P,F,x,v),m(h)&&we(h)}else{let b=o(S,d,x,v);r(M,v,b,!1),!_&&!p(d)&&n(P,F,x,v);let I=u(h);if(I===0)l(h)&&Mt(h,S);else{let W=f.get(h);W!==void 0&&clearTimeout(W),f.set(h,setTimeout(()=>{l(h)&&Mt(h,S)},I*1e3))}}};return i(N,[h,x,v],C=>C[0]===h&&C[1]===x&&C[2]===v,!0)?(g.add(A),l(d)?e(S,d,[x,v,A],!0):r(M,v,[d,x,A],!0),!0):!1}};var po=e=>(r,t,[o,n,s],u)=>{let a=r.get(o);a===void 0?r.set(o,new Set([[n,t,s]])):e(a,[n,t,s],c=>c[0]===n&&c[1]===t,u)};var fo=e=>(r,t)=>{let o=e(r,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",gain:0});t.connect(o).connect(r.destination);let n=()=>{t.removeEventListener("ended",n),t.disconnect(o),o.disconnect()};t.addEventListener("ended",n)};var mo=e=>(r,t)=>{e(r).add(t)};var mi={channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",fftSize:2048,maxDecibels:-30,minDecibels:-100,smoothingTimeConstant:.8},ho=(e,r,t,o,n,s)=>class extends e{constructor(a,c){let i=n(a),l={...mi,...c},p=o(i,l),m=s(i)?r():null;super(a,!1,p,m),this._nativeAnalyserNode=p}get fftSize(){return this._nativeAnalyserNode.fftSize}set fftSize(a){this._nativeAnalyserNode.fftSize=a}get frequencyBinCount(){return this._nativeAnalyserNode.frequencyBinCount}get maxDecibels(){return this._nativeAnalyserNode.maxDecibels}set maxDecibels(a){let c=this._nativeAnalyserNode.maxDecibels;if(this._nativeAnalyserNode.maxDecibels=a,!(a>this._nativeAnalyserNode.minDecibels))throw this._nativeAnalyserNode.maxDecibels=c,t()}get minDecibels(){return this._nativeAnalyserNode.minDecibels}set minDecibels(a){let c=this._nativeAnalyserNode.minDecibels;if(this._nativeAnalyserNode.minDecibels=a,!(this._nativeAnalyserNode.maxDecibels>a))throw this._nativeAnalyserNode.minDecibels=c,t()}get smoothingTimeConstant(){return this._nativeAnalyserNode.smoothingTimeConstant}set smoothingTimeConstant(a){this._nativeAnalyserNode.smoothingTimeConstant=a}getByteFrequencyData(a){this._nativeAnalyserNode.getByteFrequencyData(a)}getByteTimeDomainData(a){this._nativeAnalyserNode.getByteTimeDomainData(a)}getFloatFrequencyData(a){this._nativeAnalyserNode.getFloatFrequencyData(a)}getFloatTimeDomainData(a){this._nativeAnalyserNode.getFloatTimeDomainData(a)}};var j=(e,r)=>e.context===r;var xo=(e,r,t)=>()=>{let o=new WeakMap,n=async(s,u)=>{let a=r(s);if(!j(a,u)){let i={channelCount:a.channelCount,channelCountMode:a.channelCountMode,channelInterpretation:a.channelInterpretation,fftSize:a.fftSize,maxDecibels:a.maxDecibels,minDecibels:a.minDecibels,smoothingTimeConstant:a.smoothingTimeConstant};a=e(u,i)}return o.set(u,a),await t(s,u,a),a};return{render(s,u){let a=o.get(u);return a!==void 0?Promise.resolve(a):n(s,u)}}};var $e=e=>{try{e.copyToChannel(new Float32Array(1),0,-1)}catch{return!1}return!0};var Ce=()=>new DOMException("","IndexSizeError");var Je=e=>{e.getChannelData=(r=>t=>{try{return r.call(e,t)}catch(o){throw o.code===12?Ce():o}})(e.getChannelData)};var hi={numberOfChannels:1},No=(e,r,t,o,n,s,u,a)=>{let c=null;return class vo{constructor(l){if(n===null)throw new Error("Missing the native OfflineAudioContext constructor.");let{length:p,numberOfChannels:m,sampleRate:f}={...hi,...l};c===null&&(c=new n(1,1,44100));let d=o!==null&&r(s,s)?new o({length:p,numberOfChannels:m,sampleRate:f}):c.createBuffer(m,p,f);if(d.numberOfChannels===0)throw t();return typeof d.copyFromChannel!="function"?(u(d),Je(d)):r($e,()=>$e(d))||a(d),e.add(d),d}static[Symbol.hasInstance](l){return l!==null&&typeof l=="object"&&Object.getPrototypeOf(l)===vo.prototype||e.has(l)}}};var ne=-34028234663852886e22,re=-ne;var fe=e=>Te.has(e);var xi={buffer:null,channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",loop:!1,loopEnd:0,loopStart:0,playbackRate:1},Co=(e,r,t,o,n,s,u,a)=>class extends e{constructor(i,l){let p=s(i),m={...xi,...l},f=n(p,m),d=u(p),h=d?r():null;super(i,!1,f,h),this._audioBufferSourceNodeRenderer=h,this._isBufferNullified=!1,this._isBufferSet=m.buffer!==null,this._nativeAudioBufferSourceNode=f,this._onended=null,this._playbackRate=t(this,d,f.playbackRate,re,ne)}get buffer(){return this._isBufferNullified?null:this._nativeAudioBufferSourceNode.buffer}set buffer(i){if(this._nativeAudioBufferSourceNode.buffer=i,i!==null){if(this._isBufferSet)throw o();this._isBufferSet=!0}}get loop(){return this._nativeAudioBufferSourceNode.loop}set loop(i){this._nativeAudioBufferSourceNode.loop=i}get loopEnd(){return this._nativeAudioBufferSourceNode.loopEnd}set loopEnd(i){this._nativeAudioBufferSourceNode.loopEnd=i}get loopStart(){return this._nativeAudioBufferSourceNode.loopStart}set loopStart(i){this._nativeAudioBufferSourceNode.loopStart=i}get onended(){return this._onended}set onended(i){let l=typeof i=="function"?a(this,i):null;this._nativeAudioBufferSourceNode.onended=l;let p=this._nativeAudioBufferSourceNode.onended;this._onended=p!==null&&p===l?i:p}get playbackRate(){return this._playbackRate}start(i=0,l=0,p){if(this._nativeAudioBufferSourceNode.start(i,l,p),this._audioBufferSourceNodeRenderer!==null&&(this._audioBufferSourceNodeRenderer.start=p===void 0?[i,l]:[i,l,p]),this.context.state!=="closed"){we(this);let m=()=>{this._nativeAudioBufferSourceNode.removeEventListener("ended",m),fe(this)&&Me(this)};this._nativeAudioBufferSourceNode.addEventListener("ended",m)}}stop(i=0){this._nativeAudioBufferSourceNode.stop(i),this._audioBufferSourceNodeRenderer!==null&&(this._audioBufferSourceNodeRenderer.stop=i)}};var go=(e,r,t,o,n)=>()=>{let s=new WeakMap,u=null,a=null,c=async(i,l)=>{let p=t(i),m=j(p,l);if(!m){let f={buffer:p.buffer,channelCount:p.channelCount,channelCountMode:p.channelCountMode,channelInterpretation:p.channelInterpretation,loop:p.loop,loopEnd:p.loopEnd,loopStart:p.loopStart,playbackRate:p.playbackRate.value};p=r(l,f),u!==null&&p.start(...u),a!==null&&p.stop(a)}return s.set(l,p),m?await e(l,i.playbackRate,p.playbackRate):await o(l,i.playbackRate,p.playbackRate),await n(i,l,p),p};return{set start(i){u=i},set stop(i){a=i},render(i,l){let p=s.get(l);return p!==void 0?Promise.resolve(p):c(i,l)}}};var yo=e=>"playbackRate"in e;var Ao=e=>"frequency"in e&&"gain"in e;var wo=e=>"offset"in e;var _o=e=>!("frequency"in e)&&"gain"in e;var So=e=>"detune"in e&&"frequency"in e&&!("gain"in e);var Oo=e=>"pan"in e;var ue=e=>ie(Rt,e);var Le=e=>ie(kt,e);var Vt=(e,r)=>{let{activeInputs:t}=ue(e);t.forEach(n=>n.forEach(([s])=>{r.includes(e)||Vt(s,[...r,e])}));let o=yo(e)?[e.playbackRate]:Lt(e)?Array.from(e.parameters.values()):Ao(e)?[e.Q,e.detune,e.frequency,e.gain]:wo(e)?[e.offset]:_o(e)?[e.gain]:So(e)?[e.detune,e.frequency]:Oo(e)?[e.pan]:[];for(let n of o){let s=Le(n);s!==void 0&&s.activeInputs.forEach(([u])=>Vt(u,r))}fe(e)&&Me(e)};var Ve=e=>{Vt(e.destination,[])};var Bt=e=>e===void 0||typeof e=="number"||typeof e=="string"&&(e==="balanced"||e==="interactive"||e==="playback");var To=(e,r,t,o,n,s,u,a,c)=>class extends e{constructor(l={}){if(c===null)throw new Error("Missing the native AudioContext constructor.");let p;try{p=new c(l)}catch(d){throw d.code===12&&d.message==="sampleRate is not in range"?t():d}if(p===null)throw o();if(!Bt(l.latencyHint))throw new TypeError(`The provided value '${l.latencyHint}' is not a valid enum value of type AudioContextLatencyCategory.`);if(l.sampleRate!==void 0&&p.sampleRate!==l.sampleRate)throw t();super(p,2);let{latencyHint:m}=l,{sampleRate:f}=p;if(this._baseLatency=typeof p.baseLatency=="number"?p.baseLatency:m==="balanced"?512/f:m==="interactive"||m===void 0?256/f:m==="playback"?1024/f:Math.max(2,Math.min(128,Math.round(m*f/128)))*128/f,this._nativeAudioContext=p,c.name==="webkitAudioContext"?(this._nativeGainNode=p.createGain(),this._nativeOscillatorNode=p.createOscillator(),this._nativeGainNode.gain.value=1e-37,this._nativeOscillatorNode.connect(this._nativeGainNode).connect(p.destination),this._nativeOscillatorNode.start()):(this._nativeGainNode=null,this._nativeOscillatorNode=null),this._state=null,p.state==="running"){this._state="suspended";let d=()=>{this._state==="suspended"&&(this._state=null),p.removeEventListener("statechange",d)};p.addEventListener("statechange",d)}}get baseLatency(){return this._baseLatency}get state(){return this._state!==null?this._state:this._nativeAudioContext.state}close(){return this.state==="closed"?this._nativeAudioContext.close().then(()=>{throw r()}):(this._state==="suspended"&&(this._state=null),this._nativeAudioContext.close().then(()=>{this._nativeGainNode!==null&&this._nativeOscillatorNode!==null&&(this._nativeOscillatorNode.stop(),this._nativeGainNode.disconnect(),this._nativeOscillatorNode.disconnect()),Ve(this)}))}createMediaElementSource(l){return new n(this,{mediaElement:l})}createMediaStreamDestination(){return new s(this)}createMediaStreamSource(l){return new u(this,{mediaStream:l})}createMediaStreamTrackSource(l){return new a(this,{mediaStreamTrack:l})}resume(){return this._state==="suspended"?new Promise((l,p)=>{let m=()=>{this._nativeAudioContext.removeEventListener("statechange",m),this._nativeAudioContext.state==="running"?l():this.resume().then(l,p)};this._nativeAudioContext.addEventListener("statechange",m)}):this._nativeAudioContext.resume().catch(l=>{throw l===void 0||l.code===15?r():l})}suspend(){return this._nativeAudioContext.suspend().catch(l=>{throw l===void 0?r():l})}};var Io=(e,r,t,o,n,s,u,a)=>class extends e{constructor(i,l){let p=s(i),m=u(p),f=n(p,l,m),d=m?r(a):null;super(i,!1,f,d),this._isNodeOfNativeOfflineAudioContext=m,this._nativeAudioDestinationNode=f}get channelCount(){return this._nativeAudioDestinationNode.channelCount}set channelCount(i){if(this._isNodeOfNativeOfflineAudioContext)throw o();if(i>this._nativeAudioDestinationNode.maxChannelCount)throw t();this._nativeAudioDestinationNode.channelCount=i}get channelCountMode(){return this._nativeAudioDestinationNode.channelCountMode}set channelCountMode(i){if(this._isNodeOfNativeOfflineAudioContext)throw o();this._nativeAudioDestinationNode.channelCountMode=i}get maxChannelCount(){return this._nativeAudioDestinationNode.maxChannelCount}};var Mo=e=>{let r=new WeakMap,t=async(o,n)=>{let s=n.destination;return r.set(n,s),await e(o,n,s),s};return{render(o,n){let s=r.get(n);return s!==void 0?Promise.resolve(s):t(o,n)}}};var Eo=(e,r,t,o,n,s,u,a)=>(c,i)=>{let l=i.listener,p=()=>{let N=new Float32Array(1),g=r(i,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"speakers",numberOfInputs:9}),A=u(i),C=!1,F=[0,0,-1,0,1,0],P=[0,0,0],b=()=>{if(C)return;C=!0;let k=o(i,256,9,0);k.onaudioprocess=({inputBuffer:y})=>{let w=[s(y,N,0),s(y,N,1),s(y,N,2),s(y,N,3),s(y,N,4),s(y,N,5)];w.some((E,R)=>E!==F[R])&&(l.setOrientation(...w),F=w);let O=[s(y,N,6),s(y,N,7),s(y,N,8)];O.some((E,R)=>E!==P[R])&&(l.setPosition(...O),P=O)},g.connect(k)},I=k=>y=>{y!==F[k]&&(F[k]=y,l.setOrientation(...F))},W=k=>y=>{y!==P[k]&&(P[k]=y,l.setPosition(...P))},D=(k,y,w)=>{let O=t(i,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",offset:y});O.connect(g,0,k),O.start(),Object.defineProperty(O.offset,"defaultValue",{get(){return y}});let E=e({context:c},A,O.offset,re,ne);return a(E,"value",R=>()=>R.call(E),R=>T=>{try{R.call(E,T)}catch(q){if(q.code!==9)throw q}b(),A&&w(T)}),E.cancelAndHoldAtTime=(R=>A?()=>{throw n()}:(...T)=>{let q=R.apply(E,T);return b(),q})(E.cancelAndHoldAtTime),E.cancelScheduledValues=(R=>A?()=>{throw n()}:(...T)=>{let q=R.apply(E,T);return b(),q})(E.cancelScheduledValues),E.exponentialRampToValueAtTime=(R=>A?()=>{throw n()}:(...T)=>{let q=R.apply(E,T);return b(),q})(E.exponentialRampToValueAtTime),E.linearRampToValueAtTime=(R=>A?()=>{throw n()}:(...T)=>{let q=R.apply(E,T);return b(),q})(E.linearRampToValueAtTime),E.setTargetAtTime=(R=>A?()=>{throw n()}:(...T)=>{let q=R.apply(E,T);return b(),q})(E.setTargetAtTime),E.setValueAtTime=(R=>A?()=>{throw n()}:(...T)=>{let q=R.apply(E,T);return b(),q})(E.setValueAtTime),E.setValueCurveAtTime=(R=>A?()=>{throw n()}:(...T)=>{let q=R.apply(E,T);return b(),q})(E.setValueCurveAtTime),E};return{forwardX:D(0,0,I(0)),forwardY:D(1,0,I(1)),forwardZ:D(2,-1,I(2)),positionX:D(6,0,W(0)),positionY:D(7,0,W(1)),positionZ:D(8,0,W(2)),upX:D(3,0,I(3)),upY:D(4,1,I(4)),upZ:D(5,0,I(5))}},{forwardX:m,forwardY:f,forwardZ:d,positionX:h,positionY:x,positionZ:v,upX:_,upY:S,upZ:M}=l.forwardX===void 0?p():l;return{get forwardX(){return m},get forwardY(){return f},get forwardZ(){return d},get positionX(){return h},get positionY(){return x},get positionZ(){return v},get upX(){return _},get upY(){return S},get upZ(){return M}}};var Ue=e=>"context"in e;var Be=e=>Ue(e[0]);var _e=(e,r,t,o)=>{for(let n of e)if(t(n)){if(o)return!1;throw Error("The set contains at least one similar element.")}return e.add(r),!0};var or=(e,r,[t,o],n)=>{_e(e,[r,t,o],s=>s[0]===r&&s[1]===t,n)};var nr=(e,[r,t,o],n)=>{let s=e.get(r);s===void 0?e.set(r,new Set([[t,o]])):_e(s,[t,o],u=>u[0]===t,n)};var ge=e=>"inputs"in e;var et=(e,r,t,o)=>{if(ge(r)){let n=r.inputs[o];return e.connect(n,t,0),[n,t,0]}return e.connect(r,t,o),[r,t,o]};var ar=(e,r,t)=>{for(let o of e)if(o[0]===r&&o[1]===t)return e.delete(o),o;return null};var bo=(e,r,t)=>We(e,o=>o[0]===r&&o[1]===t);var sr=(e,r)=>{if(!Ie(e).delete(r))throw new Error("Missing the expected event listener.")};var ir=(e,r,t)=>{let o=ie(e,r),n=We(o,s=>s[0]===t);return o.size===0&&e.delete(r),n};var tt=(e,r,t,o)=>{ge(r)?e.disconnect(r.inputs[o],t,0):e.disconnect(r,t,o)};var H=e=>ie(Ke,e);var je=e=>ie(St,e);var Re=e=>Ot.has(e);var rt=e=>!Te.has(e);var cr=(e,r)=>new Promise(t=>{if(r!==null)t(!0);else{let o=e.createScriptProcessor(256,1,1),n=e.createGain(),s=e.createBuffer(1,2,44100),u=s.getChannelData(0);u[0]=1,u[1]=1;let a=e.createBufferSource();a.buffer=s,a.loop=!0,a.connect(o).connect(e.destination),a.connect(n),a.disconnect(n),o.onaudioprocess=c=>{let i=c.inputBuffer.getChannelData(0);Array.prototype.some.call(i,l=>l===1)?t(!0):t(!1),a.stop(),o.onaudioprocess=null,a.disconnect(o),o.disconnect(e.destination)},a.start()}});var Gt=(e,r)=>{let t=new Map;for(let o of e)for(let n of o){let s=t.get(n);t.set(n,s===void 0?1:s+1)}t.forEach((o,n)=>r(n,o))};var Ze=e=>"context"in e;var Po=e=>{let r=new Map;e.connect=(t=>(o,n=0,s=0)=>{let u=Ze(o)?t(o,n,s):t(o,n),a=r.get(o);return a===void 0?r.set(o,[{input:s,output:n}]):a.every(c=>c.input!==s||c.output!==n)&&a.push({input:s,output:n}),u})(e.connect.bind(e)),e.disconnect=(t=>(o,n,s)=>{if(t.apply(e),o===void 0)r.clear();else if(typeof o=="number")for(let[u,a]of r){let c=a.filter(i=>i.output!==o);c.length===0?r.delete(u):r.set(u,c)}else if(r.has(o))if(n===void 0)r.delete(o);else{let u=r.get(o);if(u!==void 0){let a=u.filter(c=>c.output!==n&&(c.input!==s||s===void 0));a.length===0?r.delete(o):r.set(o,a)}}for(let[u,a]of r)a.forEach(c=>{Ze(u)?e.connect(u,c.output,c.input):e.connect(u,c.output)})})(e.disconnect)};var Ni=(e,r,t,o)=>{let{activeInputs:n,passiveInputs:s}=Le(r),{outputs:u}=ue(e),a=Ie(e),c=i=>{let l=H(e),p=je(r);if(i){let m=ir(s,e,t);or(n,e,m,!1),!o&&!Re(e)&&l.connect(p,t)}else{let m=bo(n,e,t);nr(s,m,!1),!o&&!Re(e)&&l.disconnect(p,t)}};return _e(u,[r,t],i=>i[0]===r&&i[1]===t,!0)?(a.add(c),fe(e)?or(n,e,[t,c],!0):nr(s,[e,t,c],!0),!0):!1},vi=(e,r,t,o)=>{let{activeInputs:n,passiveInputs:s}=ue(r),u=ar(n[o],e,t);return u===null?[Wt(s,e,t,o)[2],!1]:[u[2],!0]},Ci=(e,r,t)=>{let{activeInputs:o,passiveInputs:n}=Le(r),s=ar(o,e,t);return s===null?[ir(n,e,t)[1],!1]:[s[2],!0]},ur=(e,r,t,o,n)=>{let[s,u]=vi(e,t,o,n);if(s!==null&&(sr(e,s),u&&!r&&!Re(e)&&tt(H(e),H(t),o,n)),fe(t)){let{activeInputs:a}=ue(t);Mt(t,a)}},lr=(e,r,t,o)=>{let[n,s]=Ci(e,t,o);n!==null&&(sr(e,n),s&&!r&&!Re(e)&&H(e).disconnect(je(t),o))},gi=(e,r)=>{let t=ue(e),o=[];for(let n of t.outputs)Be(n)?ur(e,r,...n):lr(e,r,...n),o.push(n[0]);return t.outputs.clear(),o},yi=(e,r,t)=>{let o=ue(e),n=[];for(let s of o.outputs)s[1]===t&&(Be(s)?ur(e,r,...s):lr(e,r,...s),n.push(s[0]),o.outputs.delete(s));return n},Ai=(e,r,t,o,n)=>{let s=ue(e);return Array.from(s.outputs).filter(u=>u[0]===t&&(o===void 0||u[1]===o)&&(n===void 0||u[2]===n)).map(u=>(Be(u)?ur(e,r,...u):lr(e,r,...u),s.outputs.delete(u),u[0]))},Fo=(e,r,t,o,n,s,u,a,c,i,l,p,m,f,d,h)=>class extends i{constructor(v,_,S,M){super(S),this._context=v,this._nativeAudioNode=S;let N=l(v);p(N)&&t(cr,()=>cr(N,h))!==!0&&Po(S),Ke.set(this,S),Dt.set(this,new Set),v.state!=="closed"&&_&&we(this),e(this,M,S)}get channelCount(){return this._nativeAudioNode.channelCount}set channelCount(v){this._nativeAudioNode.channelCount=v}get channelCountMode(){return this._nativeAudioNode.channelCountMode}set channelCountMode(v){this._nativeAudioNode.channelCountMode=v}get channelInterpretation(){return this._nativeAudioNode.channelInterpretation}set channelInterpretation(v){this._nativeAudioNode.channelInterpretation=v}get context(){return this._context}get numberOfInputs(){return this._nativeAudioNode.numberOfInputs}get numberOfOutputs(){return this._nativeAudioNode.numberOfOutputs}connect(v,_=0,S=0){if(_<0||_>=this._nativeAudioNode.numberOfOutputs)throw n();let M=l(this._context),N=d(M);if(m(v)||f(v))throw s();if(Ue(v)){let C=H(v);try{let P=et(this._nativeAudioNode,C,_,S),b=rt(this);(N||b)&&this._nativeAudioNode.disconnect(...P),this.context.state!=="closed"&&!b&&rt(v)&&we(v)}catch(P){throw P.code===12?s():P}if(r(this,v,_,S,N)){let P=c([this],v);Gt(P,o(N))}return v}let g=je(v);if(g.name==="playbackRate"&&g.maxValue===1024)throw u();try{this._nativeAudioNode.connect(g,_),(N||rt(this))&&this._nativeAudioNode.disconnect(g,_)}catch(C){throw C.code===12?s():C}if(Ni(this,v,_,N)){let C=c([this],v);Gt(C,o(N))}}disconnect(v,_,S){let M,N=l(this._context),g=d(N);if(v===void 0)M=gi(this,g);else if(typeof v=="number"){if(v<0||v>=this.numberOfOutputs)throw n();M=yi(this,g,v)}else{if(_!==void 0&&(_<0||_>=this.numberOfOutputs)||Ue(v)&&S!==void 0&&(S<0||S>=v.numberOfInputs))throw n();if(M=Ai(this,g,v,_,S),M.length===0)throw s()}for(let A of M){let C=c([this],A);Gt(C,a)}}};var Ro=$t(tr()),ko=(e,r,t,o,n,s,u,a,c,i,l,p,m)=>(f,d,h,x=null,v=null)=>{let _=h.value,S=new Ro.AutomationEventList(_),M=d?o(S):null,N={get defaultValue(){return _},get maxValue(){return x===null?h.maxValue:x},get minValue(){return v===null?h.minValue:v},get value(){return h.value},set value(g){h.value=g,N.setValueAtTime(g,f.context.currentTime)},cancelAndHoldAtTime(g){if(typeof h.cancelAndHoldAtTime=="function")M===null&&S.flush(f.context.currentTime),S.add(n(g)),h.cancelAndHoldAtTime(g);else{let A=Array.from(S).pop();M===null&&S.flush(f.context.currentTime),S.add(n(g));let C=Array.from(S).pop();h.cancelScheduledValues(g),A!==C&&C!==void 0&&(C.type==="exponentialRampToValue"?h.exponentialRampToValueAtTime(C.value,C.endTime):C.type==="linearRampToValue"?h.linearRampToValueAtTime(C.value,C.endTime):C.type==="setValue"?h.setValueAtTime(C.value,C.startTime):C.type==="setValueCurve"&&h.setValueCurveAtTime(C.values,C.startTime,C.duration))}return N},cancelScheduledValues(g){return M===null&&S.flush(f.context.currentTime),S.add(s(g)),h.cancelScheduledValues(g),N},exponentialRampToValueAtTime(g,A){if(g===0)throw new RangeError;if(!Number.isFinite(A)||A<0)throw new RangeError;let C=f.context.currentTime;return M===null&&S.flush(C),Array.from(S).length===0&&(S.add(i(_,C)),h.setValueAtTime(_,C)),S.add(u(g,A)),h.exponentialRampToValueAtTime(g,A),N},linearRampToValueAtTime(g,A){let C=f.context.currentTime;return M===null&&S.flush(C),Array.from(S).length===0&&(S.add(i(_,C)),h.setValueAtTime(_,C)),S.add(a(g,A)),h.linearRampToValueAtTime(g,A),N},setTargetAtTime(g,A,C){return M===null&&S.flush(f.context.currentTime),S.add(c(g,A,C)),h.setTargetAtTime(g,A,C),N},setValueAtTime(g,A){return M===null&&S.flush(f.context.currentTime),S.add(i(g,A)),h.setValueAtTime(g,A),N},setValueCurveAtTime(g,A,C){let F=g instanceof Float32Array?g:new Float32Array(g);if(p!==null&&p.name==="webkitAudioContext"){let P=A+C,b=f.context.sampleRate,I=Math.ceil(A*b),W=Math.floor(P*b),D=W-I,k=new Float32Array(D);for(let w=0;w<D;w+=1){let O=(F.length-1)/C*((I+w)/b-A),E=Math.floor(O),R=Math.ceil(O);k[w]=E===R?F[E]:(1-(O-E))*F[E]+(1-(R-O))*F[R]}M===null&&S.flush(f.context.currentTime),S.add(l(k,A,C)),h.setValueCurveAtTime(k,A,C);let y=W/b;y<P&&m(N,k[k.length-1],y),m(N,F[F.length-1],P)}else M===null&&S.flush(f.context.currentTime),S.add(l(F,A,C)),h.setValueCurveAtTime(F,A,C);return N}};return t.set(N,h),r.set(N,f),e(N,M),N};var Do=e=>({replay(r){for(let t of e)if(t.type==="exponentialRampToValue"){let{endTime:o,value:n}=t;r.exponentialRampToValueAtTime(n,o)}else if(t.type==="linearRampToValue"){let{endTime:o,value:n}=t;r.linearRampToValueAtTime(n,o)}else if(t.type==="setTarget"){let{startTime:o,target:n,timeConstant:s}=t;r.setTargetAtTime(n,o,s)}else if(t.type==="setValue"){let{startTime:o,value:n}=t;r.setValueAtTime(n,o)}else if(t.type==="setValueCurve"){let{duration:o,startTime:n,values:s}=t;r.setValueCurveAtTime(s,n,o)}else throw new Error("Can't apply an unknown automation.")}});var ot=class{constructor(r){this._map=new Map(r)}get size(){return this._map.size}entries(){return this._map.entries()}forEach(r,t=null){return this._map.forEach((o,n)=>r.call(t,o,n,this))}get(r){return this._map.get(r)}has(r){return this._map.has(r)}keys(){return this._map.keys()}values(){return this._map.values()}};var wi={channelCount:2,channelCountMode:"explicit",channelInterpretation:"speakers",numberOfInputs:1,numberOfOutputs:1,parameterData:{},processorOptions:{}},Wo=(e,r,t,o,n,s,u,a,c,i,l,p,m,f)=>class extends r{constructor(h,x,v){var _;let S=a(h),M=c(S),N=l({...wi,...v});m(N);let g=Tt.get(S),A=g?.get(x),C=M||S.state!=="closed"?S:(_=u(S))!==null&&_!==void 0?_:S,F=n(C,M?null:h.baseLatency,i,x,A,N),P=M?o(x,N,A):null;super(h,!0,F,P);let b=[];F.parameters.forEach((W,D)=>{let k=t(this,M,W);b.push([D,k])}),this._nativeAudioWorkletNode=F,this._onprocessorerror=null,this._parameters=new ot(b),M&&e(S,this);let{activeInputs:I}=s(this);p(F,I)}get onprocessorerror(){return this._onprocessorerror}set onprocessorerror(h){let x=typeof h=="function"?f(this,h):null;this._nativeAudioWorkletNode.onprocessorerror=x;let v=this._nativeAudioWorkletNode.onprocessorerror;this._onprocessorerror=v!==null&&v===x?h:v}get parameters(){return this._parameters===null?this._nativeAudioWorkletNode.parameters:this._parameters}get port(){return this._nativeAudioWorkletNode.port}};function nt(e,r,t,o,n){if(typeof e.copyFromChannel=="function")r[t].byteLength===0&&(r[t]=new Float32Array(128)),e.copyFromChannel(r[t],o,n);else{let s=e.getChannelData(o);if(r[t].byteLength===0)r[t]=s.slice(n,n+128);else{let u=new Float32Array(s.buffer,n*Float32Array.BYTES_PER_ELEMENT,128);r[t].set(u)}}}var qt=(e,r,t,o,n)=>{typeof e.copyToChannel=="function"?r[t].byteLength!==0&&e.copyToChannel(r[t],o,n):r[t].byteLength!==0&&e.getChannelData(o).set(r[t],n)};var at=(e,r)=>{let t=[];for(let o=0;o<e;o+=1){let n=[],s=typeof r=="number"?r:r[o];for(let u=0;u<s;u+=1)n.push(new Float32Array(128));t.push(n)}return t};var Lo=(e,r)=>{let t=ie(It,e),o=H(r);return ie(t,o)};var _i=async(e,r,t,o,n,s,u)=>{let a=r===null?Math.ceil(e.context.length/128)*128:r.length,c=o.channelCount*o.numberOfInputs,i=n.reduce((x,v)=>x+v,0),l=i===0?null:t.createBuffer(i,a,t.sampleRate);if(s===void 0)throw new Error("Missing the processor constructor.");let p=ue(e),m=await Lo(t,e),f=at(o.numberOfInputs,o.channelCount),d=at(o.numberOfOutputs,n),h=Array.from(e.parameters.keys()).reduce((x,v)=>({...x,[v]:new Float32Array(128)}),{});for(let x=0;x<a;x+=128){if(o.numberOfInputs>0&&r!==null)for(let v=0;v<o.numberOfInputs;v+=1)for(let _=0;_<o.channelCount;_+=1)nt(r,f[v],_,_,x);s.parameterDescriptors!==void 0&&r!==null&&s.parameterDescriptors.forEach(({name:v},_)=>{nt(r,h,v,c+_,x)});for(let v=0;v<o.numberOfInputs;v+=1)for(let _=0;_<n[v];_+=1)d[v][_].byteLength===0&&(d[v][_]=new Float32Array(128));try{let v=f.map((S,M)=>p.activeInputs[M].size===0?[]:S),_=u(x/t.sampleRate,t.sampleRate,()=>m.process(v,d,h));if(l!==null)for(let S=0,M=0;S<o.numberOfOutputs;S+=1){for(let N=0;N<n[S];N+=1)qt(l,d[S],N,M+N,x);M+=n[S]}if(!_)break}catch(v){e.dispatchEvent(new ErrorEvent("processorerror",{colno:v.colno,filename:v.filename,lineno:v.lineno,message:v.message}));break}}return l},Vo=(e,r,t,o,n,s,u,a,c,i,l,p,m,f,d,h)=>(x,v,_)=>{let S=new WeakMap,M=null,N=async(g,A)=>{let C=l(g),F=null,P=j(C,A),b=Array.isArray(v.outputChannelCount)?v.outputChannelCount:Array.from(v.outputChannelCount);if(p===null){let I=b.reduce((y,w)=>y+w,0),W=n(A,{channelCount:Math.max(1,I),channelCountMode:"explicit",channelInterpretation:"discrete",numberOfOutputs:Math.max(1,I)}),D=[];for(let y=0;y<g.numberOfOutputs;y+=1)D.push(o(A,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"speakers",numberOfInputs:b[y]}));let k=u(A,{channelCount:v.channelCount,channelCountMode:v.channelCountMode,channelInterpretation:v.channelInterpretation,gain:1});k.connect=r.bind(null,D),k.disconnect=c.bind(null,D),F=[W,D,k]}else P||(C=new p(A,x));if(S.set(A,F===null?C:F[2]),F!==null){if(M===null){if(_===void 0)throw new Error("Missing the processor constructor.");if(m===null)throw new Error("Missing the native OfflineAudioContext constructor.");let w=g.channelCount*g.numberOfInputs,O=_.parameterDescriptors===void 0?0:_.parameterDescriptors.length,E=w+O;M=_i(g,E===0?null:await(async()=>{let T=new m(E,Math.ceil(g.context.length/128)*128,A.sampleRate),q=[],oe=[];for(let Y=0;Y<v.numberOfInputs;Y+=1)q.push(u(T,{channelCount:v.channelCount,channelCountMode:v.channelCountMode,channelInterpretation:v.channelInterpretation,gain:1})),oe.push(n(T,{channelCount:v.channelCount,channelCountMode:"explicit",channelInterpretation:"discrete",numberOfOutputs:v.channelCount}));let se=await Promise.all(Array.from(g.parameters.values()).map(async Y=>{let $=s(T,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",offset:Y.value});return await f(T,Y,$.offset),$})),G=o(T,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"speakers",numberOfInputs:Math.max(1,w+O)});for(let Y=0;Y<v.numberOfInputs;Y+=1){q[Y].connect(oe[Y]);for(let $=0;$<v.channelCount;$+=1)oe[Y].connect(G,$,Y*v.channelCount+$)}for(let[Y,$]of se.entries())$.connect(G,0,w+Y),$.start(0);return G.connect(T.destination),await Promise.all(q.map(Y=>d(g,T,Y))),h(T)})(),A,v,b,_,i)}let I=await M,W=t(A,{buffer:null,channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",loop:!1,loopEnd:0,loopStart:0,playbackRate:1}),[D,k,y]=F;I!==null&&(W.buffer=I,W.start(0)),W.connect(D);for(let w=0,O=0;w<g.numberOfOutputs;w+=1){let E=k[w];for(let R=0;R<b[w];R+=1)D.connect(E,O+R,R);O+=b[w]}return y}if(P)for(let[I,W]of g.parameters.entries())await e(A,W,C.parameters.get(I));else for(let[I,W]of g.parameters.entries())await f(A,W,C.parameters.get(I));return await d(g,A,C),C};return{render(g,A){a(A,g);let C=S.get(A);return C!==void 0?Promise.resolve(C):N(g,A)}}};var Bo=(e,r,t,o,n,s,u,a,c,i,l,p,m,f,d,h,x,v,_,S)=>class extends d{constructor(N,g){super(N,g),this._nativeContext=N,this._audioWorklet=e===void 0?void 0:{addModule:(A,C)=>e(this,A,C)}}get audioWorklet(){return this._audioWorklet}createAnalyser(){return new r(this)}createBiquadFilter(){return new n(this)}createBuffer(N,g,A){return new t({length:g,numberOfChannels:N,sampleRate:A})}createBufferSource(){return new o(this)}createChannelMerger(N=6){return new s(this,{numberOfInputs:N})}createChannelSplitter(N=6){return new u(this,{numberOfOutputs:N})}createConstantSource(){return new a(this)}createConvolver(){return new c(this)}createDelay(N=1){return new l(this,{maxDelayTime:N})}createDynamicsCompressor(){return new p(this)}createGain(){return new m(this)}createIIRFilter(N,g){return new f(this,{feedback:g,feedforward:N})}createOscillator(){return new h(this)}createPanner(){return new x(this)}createPeriodicWave(N,g,A={disableNormalization:!1}){return new v(this,{...A,imag:g,real:N})}createStereoPanner(){return new _(this)}createWaveShaper(){return new S(this)}decodeAudioData(N,g,A){return i(this._nativeContext,N).then(C=>(typeof g=="function"&&g(C),C),C=>{throw typeof A=="function"&&A(C),C})}};var Si={Q:1,channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",detune:0,frequency:350,gain:0,type:"lowpass"},Go=(e,r,t,o,n,s,u,a)=>class extends e{constructor(i,l){let p=s(i),m={...Si,...l},f=n(p,m),d=u(p),h=d?t():null;super(i,!1,f,h),this._Q=r(this,d,f.Q,re,ne),this._detune=r(this,d,f.detune,1200*Math.log2(re),-1200*Math.log2(re)),this._frequency=r(this,d,f.frequency,i.sampleRate/2,0),this._gain=r(this,d,f.gain,40*Math.log10(re),ne),this._nativeBiquadFilterNode=f,a(this,1)}get detune(){return this._detune}get frequency(){return this._frequency}get gain(){return this._gain}get Q(){return this._Q}get type(){return this._nativeBiquadFilterNode.type}set type(i){this._nativeBiquadFilterNode.type=i}getFrequencyResponse(i,l,p){try{this._nativeBiquadFilterNode.getFrequencyResponse(i,l,p)}catch(m){throw m.code===11?o():m}if(i.length!==l.length||l.length!==p.length)throw o()}};var qo=(e,r,t,o,n)=>()=>{let s=new WeakMap,u=async(a,c)=>{let i=t(a),l=j(i,c);if(!l){let p={Q:i.Q.value,channelCount:i.channelCount,channelCountMode:i.channelCountMode,channelInterpretation:i.channelInterpretation,detune:i.detune.value,frequency:i.frequency.value,gain:i.gain.value,type:i.type};i=r(c,p)}return s.set(c,i),l?(await e(c,a.Q,i.Q),await e(c,a.detune,i.detune),await e(c,a.frequency,i.frequency),await e(c,a.gain,i.gain)):(await o(c,a.Q,i.Q),await o(c,a.detune,i.detune),await o(c,a.frequency,i.frequency),await o(c,a.gain,i.gain)),await n(a,c,i),i};return{render(a,c){let i=s.get(c);return i!==void 0?Promise.resolve(i):u(a,c)}}};var Uo=(e,r)=>(t,o)=>{let n=r.get(t);if(n!==void 0)return n;let s=e.get(t);if(s!==void 0)return s;try{let u=o();return u instanceof Promise?(e.set(t,u),u.catch(()=>!1).then(a=>(e.delete(t),r.set(t,a),a))):(r.set(t,u),u)}catch{return r.set(t,!1),!1}};var Oi={channelCount:1,channelCountMode:"explicit",channelInterpretation:"speakers",numberOfInputs:6},jo=(e,r,t,o,n)=>class extends e{constructor(u,a){let c=o(u),i={...Oi,...a},l=t(c,i),p=n(c)?r():null;super(u,!1,l,p)}};var Zo=(e,r,t)=>()=>{let o=new WeakMap,n=async(s,u)=>{let a=r(s);if(!j(a,u)){let i={channelCount:a.channelCount,channelCountMode:a.channelCountMode,channelInterpretation:a.channelInterpretation,numberOfInputs:a.numberOfInputs};a=e(u,i)}return o.set(u,a),await t(s,u,a),a};return{render(s,u){let a=o.get(u);return a!==void 0?Promise.resolve(a):n(s,u)}}};var Ti={channelCount:6,channelCountMode:"explicit",channelInterpretation:"discrete",numberOfOutputs:6},zo=(e,r,t,o,n,s)=>class extends e{constructor(a,c){let i=o(a),l=s({...Ti,...c}),p=t(i,l),m=n(i)?r():null;super(a,!1,p,m)}};var Xo=(e,r,t)=>()=>{let o=new WeakMap,n=async(s,u)=>{let a=r(s);if(!j(a,u)){let i={channelCount:a.channelCount,channelCountMode:a.channelCountMode,channelInterpretation:a.channelInterpretation,numberOfOutputs:a.numberOfOutputs};a=e(u,i)}return o.set(u,a),await t(s,u,a),a};return{render(s,u){let a=o.get(u);return a!==void 0?Promise.resolve(a):n(s,u)}}};var Yo=e=>(r,t,o)=>e(t,r,o);var Ho=e=>(r,t,o=0,n=0)=>{let s=r[o];if(s===void 0)throw e();return Ze(t)?s.connect(t,0,n):s.connect(t,0)};var Ko=e=>(r,t)=>{let o=e(r,{buffer:null,channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",loop:!1,loopEnd:0,loopStart:0,playbackRate:1}),n=r.createBuffer(1,2,44100);return o.buffer=n,o.loop=!0,o.connect(t),o.start(),()=>{o.stop(),o.disconnect(t)}};var Ii={channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",offset:1},Qo=(e,r,t,o,n,s,u)=>class extends e{constructor(c,i){let l=n(c),p={...Ii,...i},m=o(l,p),f=s(l),d=f?t():null;super(c,!1,m,d),this._constantSourceNodeRenderer=d,this._nativeConstantSourceNode=m,this._offset=r(this,f,m.offset,re,ne),this._onended=null}get offset(){return this._offset}get onended(){return this._onended}set onended(c){let i=typeof c=="function"?u(this,c):null;this._nativeConstantSourceNode.onended=i;let l=this._nativeConstantSourceNode.onended;this._onended=l!==null&&l===i?c:l}start(c=0){if(this._nativeConstantSourceNode.start(c),this._constantSourceNodeRenderer!==null&&(this._constantSourceNodeRenderer.start=c),this.context.state!=="closed"){we(this);let i=()=>{this._nativeConstantSourceNode.removeEventListener("ended",i),fe(this)&&Me(this)};this._nativeConstantSourceNode.addEventListener("ended",i)}}stop(c=0){this._nativeConstantSourceNode.stop(c),this._constantSourceNodeRenderer!==null&&(this._constantSourceNodeRenderer.stop=c)}};var $o=(e,r,t,o,n)=>()=>{let s=new WeakMap,u=null,a=null,c=async(i,l)=>{let p=t(i),m=j(p,l);if(!m){let f={channelCount:p.channelCount,channelCountMode:p.channelCountMode,channelInterpretation:p.channelInterpretation,offset:p.offset.value};p=r(l,f),u!==null&&p.start(u),a!==null&&p.stop(a)}return s.set(l,p),m?await e(l,i.offset,p.offset):await o(l,i.offset,p.offset),await n(i,l,p),p};return{set start(i){u=i},set stop(i){a=i},render(i,l){let p=s.get(l);return p!==void 0?Promise.resolve(p):c(i,l)}}};var Jo=e=>r=>(e[0]=r,e[0]);var Mi={buffer:null,channelCount:2,channelCountMode:"clamped-max",channelInterpretation:"speakers",disableNormalization:!1},en=(e,r,t,o,n,s)=>class extends e{constructor(a,c){let i=o(a),l={...Mi,...c},p=t(i,l),f=n(i)?r():null;super(a,!1,p,f),this._isBufferNullified=!1,this._nativeConvolverNode=p,l.buffer!==null&&s(this,l.buffer.duration)}get buffer(){return this._isBufferNullified?null:this._nativeConvolverNode.buffer}set buffer(a){if(this._nativeConvolverNode.buffer=a,a===null&&this._nativeConvolverNode.buffer!==null){let c=this._nativeConvolverNode.context;this._nativeConvolverNode.buffer=c.createBuffer(1,1,c.sampleRate),this._isBufferNullified=!0,s(this,0)}else this._isBufferNullified=!1,s(this,this._nativeConvolverNode.buffer===null?0:this._nativeConvolverNode.buffer.duration)}get normalize(){return this._nativeConvolverNode.normalize}set normalize(a){this._nativeConvolverNode.normalize=a}};var tn=(e,r,t)=>()=>{let o=new WeakMap,n=async(s,u)=>{let a=r(s);if(!j(a,u)){let i={buffer:a.buffer,channelCount:a.channelCount,channelCountMode:a.channelCountMode,channelInterpretation:a.channelInterpretation,disableNormalization:!a.normalize};a=e(u,i)}return o.set(u,a),ge(a)?await t(s,u,a.inputs[0]):await t(s,u,a),a};return{render(s,u){let a=o.get(u);return a!==void 0?Promise.resolve(a):n(s,u)}}};var rn=(e,r)=>(t,o,n)=>{if(r===null)throw new Error("Missing the native OfflineAudioContext constructor.");try{return new r(t,o,n)}catch(s){throw s.name==="SyntaxError"?e():s}};var on=()=>new DOMException("","DataCloneError");var pr=e=>{let{port1:r,port2:t}=new MessageChannel;return new Promise(o=>{let n=()=>{t.onmessage=null,r.close(),t.close(),o()};t.onmessage=()=>n();try{r.postMessage(e,[e])}catch{}finally{n()}})};var nn=(e,r,t,o,n,s,u,a,c,i,l)=>(p,m)=>{let f=u(p)?p:s(p);if(n.has(m)){let d=t();return Promise.reject(d)}try{n.add(m)}catch{}return r(c,()=>c(f))?f.decodeAudioData(m).then(d=>(pr(m).catch(()=>{}),r(a,()=>a(d))||l(d),e.add(d),d)):new Promise((d,h)=>{let x=async()=>{try{await pr(m)}catch{}},v=_=>{h(_),x()};try{f.decodeAudioData(m,_=>{typeof _.copyFromChannel!="function"&&(i(_),Je(_)),e.add(_),x().then(()=>d(_))},_=>{v(_===null?o():_)})}catch(_){v(_)}})};var an=(e,r,t,o,n,s,u,a)=>(c,i)=>{let l=r.get(c);if(l===void 0)throw new Error("Missing the expected cycle count.");let p=s(c.context),m=a(p);if(l===i){if(r.delete(c),!m&&u(c)){let f=o(c),{outputs:d}=t(c);for(let h of d)if(Be(h)){let x=o(h[0]);e(f,x,h[1],h[2])}else{let x=n(h[0]);f.connect(x,h[1])}}}else r.set(c,l-i)};var Ei={channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",delayTime:0,maxDelayTime:1},sn=(e,r,t,o,n,s,u)=>class extends e{constructor(c,i){let l=n(c),p={...Ei,...i},m=o(l,p),f=s(l),d=f?t(p.maxDelayTime):null;super(c,!1,m,d),this._delayTime=r(this,f,m.delayTime),u(this,p.maxDelayTime)}get delayTime(){return this._delayTime}};var cn=(e,r,t,o,n)=>s=>{let u=new WeakMap,a=async(c,i)=>{let l=t(c),p=j(l,i);if(!p){let m={channelCount:l.channelCount,channelCountMode:l.channelCountMode,channelInterpretation:l.channelInterpretation,delayTime:l.delayTime.value,maxDelayTime:s};l=r(i,m)}return u.set(i,l),p?await e(i,c.delayTime,l.delayTime):await o(i,c.delayTime,l.delayTime),await n(c,i,l),l};return{render(c,i){let l=u.get(i);return l!==void 0?Promise.resolve(l):a(c,i)}}};var un=e=>(r,t,o,n)=>e(r[n],s=>s[0]===t&&s[1]===o);var ln=e=>(r,t)=>{e(r).delete(t)};var pn=e=>"delayTime"in e;var dn=(e,r,t)=>function o(n,s){let u=Ue(s)?s:t(e,s);if(pn(u))return[];if(n[0]===u)return[n];if(n.includes(u))return[];let{outputs:a}=r(u);return Array.from(a).map(c=>o([...n,u],c[0])).reduce((c,i)=>c.concat(i),[])};var Ut=(e,r,t)=>{let o=r[t];if(o===void 0)throw e();return o},fn=e=>(r,t=void 0,o=void 0,n=0)=>t===void 0?r.forEach(s=>s.disconnect()):typeof t=="number"?Ut(e,r,t).disconnect():Ze(t)?o===void 0?r.forEach(s=>s.disconnect(t)):n===void 0?Ut(e,r,o).disconnect(t,0):Ut(e,r,o).disconnect(t,0,n):o===void 0?r.forEach(s=>s.disconnect(t)):Ut(e,r,o).disconnect(t,0);var bi={attack:.003,channelCount:2,channelCountMode:"clamped-max",channelInterpretation:"speakers",knee:30,ratio:12,release:.25,threshold:-24},mn=(e,r,t,o,n,s,u,a)=>class extends e{constructor(i,l){let p=s(i),m={...bi,...l},f=o(p,m),d=u(p),h=d?t():null;super(i,!1,f,h),this._attack=r(this,d,f.attack),this._knee=r(this,d,f.knee),this._nativeDynamicsCompressorNode=f,this._ratio=r(this,d,f.ratio),this._release=r(this,d,f.release),this._threshold=r(this,d,f.threshold),a(this,.006)}get attack(){return this._attack}get channelCount(){return this._nativeDynamicsCompressorNode.channelCount}set channelCount(i){let l=this._nativeDynamicsCompressorNode.channelCount;if(this._nativeDynamicsCompressorNode.channelCount=i,i>2)throw this._nativeDynamicsCompressorNode.channelCount=l,n()}get channelCountMode(){return this._nativeDynamicsCompressorNode.channelCountMode}set channelCountMode(i){let l=this._nativeDynamicsCompressorNode.channelCountMode;if(this._nativeDynamicsCompressorNode.channelCountMode=i,i==="max")throw this._nativeDynamicsCompressorNode.channelCountMode=l,n()}get knee(){return this._knee}get ratio(){return this._ratio}get reduction(){return typeof this._nativeDynamicsCompressorNode.reduction.value=="number"?this._nativeDynamicsCompressorNode.reduction.value:this._nativeDynamicsCompressorNode.reduction}get release(){return this._release}get threshold(){return this._threshold}};var hn=(e,r,t,o,n)=>()=>{let s=new WeakMap,u=async(a,c)=>{let i=t(a),l=j(i,c);if(!l){let p={attack:i.attack.value,channelCount:i.channelCount,channelCountMode:i.channelCountMode,channelInterpretation:i.channelInterpretation,knee:i.knee.value,ratio:i.ratio.value,release:i.release.value,threshold:i.threshold.value};i=r(c,p)}return s.set(c,i),l?(await e(c,a.attack,i.attack),await e(c,a.knee,i.knee),await e(c,a.ratio,i.ratio),await e(c,a.release,i.release),await e(c,a.threshold,i.threshold)):(await o(c,a.attack,i.attack),await o(c,a.knee,i.knee),await o(c,a.ratio,i.ratio),await o(c,a.release,i.release),await o(c,a.threshold,i.threshold)),await n(a,c,i),i};return{render(a,c){let i=s.get(c);return i!==void 0?Promise.resolve(i):u(a,c)}}};var xn=()=>new DOMException("","EncodingError");var Nn=e=>r=>new Promise((t,o)=>{if(e===null){o(new SyntaxError);return}let n=e.document.head;if(n===null)o(new SyntaxError);else{let s=e.document.createElement("script"),u=new Blob([r],{type:"application/javascript"}),a=URL.createObjectURL(u),c=e.onerror,i=()=>{e.onerror=c,URL.revokeObjectURL(a)};e.onerror=(l,p,m,f,d)=>{if(p===a||p===e.location.href&&m===1&&f===1)return i(),o(d),!1;if(c!==null)return c(l,p,m,f,d)},s.onerror=()=>{i(),o(new SyntaxError)},s.onload=()=>{i(),t()},s.src=a,s.type="module",n.appendChild(s)}});var vn=e=>class{constructor(t){this._nativeEventTarget=t,this._listeners=new WeakMap}addEventListener(t,o,n){if(o!==null){let s=this._listeners.get(o);s===void 0&&(s=e(this,o),typeof o=="function"&&this._listeners.set(o,s)),this._nativeEventTarget.addEventListener(t,s,n)}}dispatchEvent(t){return this._nativeEventTarget.dispatchEvent(t)}removeEventListener(t,o,n){let s=o===null?void 0:this._listeners.get(o);this._nativeEventTarget.removeEventListener(t,s===void 0?null:s,n)}};var Cn=e=>(r,t,o)=>{Object.defineProperties(e,{currentFrame:{configurable:!0,get(){return Math.round(r*t)}},currentTime:{configurable:!0,get(){return r}}});try{return o()}finally{e!==null&&(delete e.currentFrame,delete e.currentTime)}};var gn=e=>async r=>{try{let t=await fetch(r);if(t.ok)return[await t.text(),t.url]}catch{}throw e()};var Pi={channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",gain:1},yn=(e,r,t,o,n,s)=>class extends e{constructor(a,c){let i=n(a),l={...Pi,...c},p=o(i,l),m=s(i),f=m?t():null;super(a,!1,p,f),this._gain=r(this,m,p.gain,re,ne)}get gain(){return this._gain}};var An=(e,r,t,o,n)=>()=>{let s=new WeakMap,u=async(a,c)=>{let i=t(a),l=j(i,c);if(!l){let p={channelCount:i.channelCount,channelCountMode:i.channelCountMode,channelInterpretation:i.channelInterpretation,gain:i.gain.value};i=r(c,p)}return s.set(c,i),l?await e(c,a.gain,i.gain):await o(c,a.gain,i.gain),await n(a,c,i),i};return{render(a,c){let i=s.get(c);return i!==void 0?Promise.resolve(i):u(a,c)}}};var wn=(e,r)=>t=>r(e,t);var _n=e=>r=>{let t=e(r);if(t.renderer===null)throw new Error("Missing the renderer of the given AudioNode in the audio graph.");return t.renderer};var Sn=e=>r=>{var t;return(t=e.get(r))!==null&&t!==void 0?t:0};var On=e=>r=>{let t=e(r);if(t.renderer===null)throw new Error("Missing the renderer of the given AudioParam in the audio graph.");return t.renderer};var Tn=e=>r=>e.get(r);var J=()=>new DOMException("","InvalidStateError");var In=e=>r=>{let t=e.get(r);if(t===void 0)throw J();return t};var Mn=(e,r)=>t=>{let o=e.get(t);if(o!==void 0)return o;if(r===null)throw new Error("Missing the native OfflineAudioContext constructor.");return o=new r(1,1,44100),e.set(t,o),o};var En=e=>r=>{let t=e.get(r);if(t===void 0)throw new Error("The context has no set of AudioWorkletNodes.");return t};var st=()=>new DOMException("","InvalidAccessError");var bn=e=>{e.getFrequencyResponse=(r=>(t,o,n)=>{if(t.length!==o.length||o.length!==n.length)throw st();return r.call(e,t,o,n)})(e.getFrequencyResponse)};var Fi={channelCount:2,channelCountMode:"max",channelInterpretation:"speakers"},Pn=(e,r,t,o,n,s)=>class extends e{constructor(a,c){let i=o(a),l=n(i),p={...Fi,...c},m=r(i,l?null:a.baseLatency,p),f=l?t(p.feedback,p.feedforward):null;super(a,!1,m,f),bn(m),this._nativeIIRFilterNode=m,s(this,1)}getFrequencyResponse(a,c,i){return this._nativeIIRFilterNode.getFrequencyResponse(a,c,i)}};var jt=(e,r,t,o,n,s,u,a,c,i,l)=>{let p=i.length,m=a;for(let f=0;f<p;f+=1){let d=t[0]*i[f];for(let h=1;h<n;h+=1){let x=m-h&c-1;d+=t[h]*s[x],d-=e[h]*u[x]}for(let h=n;h<o;h+=1)d+=t[h]*s[m-h&c-1];for(let h=n;h<r;h+=1)d-=e[h]*u[m-h&c-1];s[m]=i[f],u[m]=d,m=m+1&c-1,l[f]=d}return m};var Ri=(e,r,t,o)=>{let n=t instanceof Float64Array?t:new Float64Array(t),s=o instanceof Float64Array?o:new Float64Array(o),u=n.length,a=s.length,c=Math.min(u,a);if(n[0]!==1){for(let d=0;d<u;d+=1)s[d]/=n[0];for(let d=1;d<a;d+=1)n[d]/=n[0]}let i=32,l=new Float32Array(i),p=new Float32Array(i),m=r.createBuffer(e.numberOfChannels,e.length,e.sampleRate),f=e.numberOfChannels;for(let d=0;d<f;d+=1){let h=e.getChannelData(d),x=m.getChannelData(d);l.fill(0),p.fill(0),jt(n,u,s,a,c,l,p,0,i,h,x)}return m},Fn=(e,r,t,o,n)=>(s,u)=>{let a=new WeakMap,c=null,i=async(l,p)=>{let m=null,f=r(l),d=j(f,p);if(p.createIIRFilter===void 0?m=e(p,{buffer:null,channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",loop:!1,loopEnd:0,loopStart:0,playbackRate:1}):d||(f=p.createIIRFilter(u,s)),a.set(p,m===null?f:m),m!==null){if(c===null){if(t===null)throw new Error("Missing the native OfflineAudioContext constructor.");let x=new t(l.context.destination.channelCount,l.context.length,p.sampleRate);c=(async()=>{await o(l,x,x.destination);let v=await n(x);return Ri(v,p,s,u)})()}let h=await c;return m.buffer=h,m.start(0),m}return await o(l,p,f),f};return{render(l,p){let m=a.get(p);return m!==void 0?Promise.resolve(m):i(l,p)}}};var Rn=(e,r,t,o,n,s)=>u=>(a,c)=>{let i=e.get(a);if(i===void 0){if(!u&&s(a)){let l=o(a),{outputs:p}=t(a);for(let m of p)if(Be(m)){let f=o(m[0]);r(l,f,m[1],m[2])}else{let f=n(m[0]);l.disconnect(f,m[1])}}e.set(a,c)}else e.set(a,i+c)};var kn=(e,r)=>t=>{let o=e.get(t);return r(o)||r(t)};var Dn=(e,r)=>t=>e.has(t)||r(t);var Wn=(e,r)=>t=>e.has(t)||r(t);var Ln=(e,r)=>t=>{let o=e.get(t);return r(o)||r(t)};var Vn=e=>r=>e!==null&&r instanceof e;var Bn=e=>r=>e!==null&&typeof e.AudioNode=="function"&&r instanceof e.AudioNode;var Gn=e=>r=>e!==null&&typeof e.AudioParam=="function"&&r instanceof e.AudioParam;var qn=(e,r)=>t=>e(t)||r(t);var Un=e=>r=>e!==null&&r instanceof e;var jn=e=>e!==null&&e.isSecureContext;var Zn=(e,r,t,o)=>class extends e{constructor(s,u){let a=t(s),c=r(a,u);if(o(a))throw TypeError();super(s,!0,c,null),this._nativeMediaElementAudioSourceNode=c}get mediaElement(){return this._nativeMediaElementAudioSourceNode.mediaElement}};var ki={channelCount:2,channelCountMode:"explicit",channelInterpretation:"speakers"},zn=(e,r,t,o)=>class extends e{constructor(s,u){let a=t(s);if(o(a))throw new TypeError;let c={...ki,...u},i=r(a,c);super(s,!1,i,null),this._nativeMediaStreamAudioDestinationNode=i}get stream(){return this._nativeMediaStreamAudioDestinationNode.stream}};var Xn=(e,r,t,o)=>class extends e{constructor(s,u){let a=t(s),c=r(a,u);if(o(a))throw new TypeError;super(s,!0,c,null),this._nativeMediaStreamAudioSourceNode=c}get mediaStream(){return this._nativeMediaStreamAudioSourceNode.mediaStream}};var Yn=(e,r,t)=>class extends e{constructor(n,s){let u=t(n),a=r(u,s);super(n,!0,a,null)}};var Hn=(e,r,t,o,n)=>class extends o{constructor(u={}){if(n===null)throw new Error("Missing the native AudioContext constructor.");let a;try{a=new n(u)}catch(l){throw l.code===12&&l.message==="sampleRate is not in range"?r():l}if(a===null)throw t();if(!Bt(u.latencyHint))throw new TypeError(`The provided value '${u.latencyHint}' is not a valid enum value of type AudioContextLatencyCategory.`);if(u.sampleRate!==void 0&&a.sampleRate!==u.sampleRate)throw r();super(a,2);let{latencyHint:c}=u,{sampleRate:i}=a;if(this._baseLatency=typeof a.baseLatency=="number"?a.baseLatency:c==="balanced"?512/i:c==="interactive"||c===void 0?256/i:c==="playback"?1024/i:Math.max(2,Math.min(128,Math.round(c*i/128)))*128/i,this._nativeAudioContext=a,n.name==="webkitAudioContext"?(this._nativeGainNode=a.createGain(),this._nativeOscillatorNode=a.createOscillator(),this._nativeGainNode.gain.value=1e-37,this._nativeOscillatorNode.connect(this._nativeGainNode).connect(a.destination),this._nativeOscillatorNode.start()):(this._nativeGainNode=null,this._nativeOscillatorNode=null),this._state=null,a.state==="running"){this._state="suspended";let l=()=>{this._state==="suspended"&&(this._state=null),a.removeEventListener("statechange",l)};a.addEventListener("statechange",l)}}get baseLatency(){return this._baseLatency}get state(){return this._state!==null?this._state:this._nativeAudioContext.state}close(){return this.state==="closed"?this._nativeAudioContext.close().then(()=>{throw e()}):(this._state==="suspended"&&(this._state=null),this._nativeAudioContext.close().then(()=>{this._nativeGainNode!==null&&this._nativeOscillatorNode!==null&&(this._nativeOscillatorNode.stop(),this._nativeGainNode.disconnect(),this._nativeOscillatorNode.disconnect()),Ve(this)}))}resume(){return this._state==="suspended"?new Promise((u,a)=>{let c=()=>{this._nativeAudioContext.removeEventListener("statechange",c),this._nativeAudioContext.state==="running"?u():this.resume().then(u,a)};this._nativeAudioContext.addEventListener("statechange",c)}):this._nativeAudioContext.resume().catch(u=>{throw u===void 0||u.code===15?e():u})}suspend(){return this._nativeAudioContext.suspend().catch(u=>{throw u===void 0?e():u})}};var Kn=(e,r,t,o,n,s)=>class extends t{constructor(a,c){super(a),this._nativeContext=a,Qe.set(this,a),o(a)&&n.set(a,new Set),this._destination=new e(this,c),this._listener=r(this,a),this._onstatechange=null}get currentTime(){return this._nativeContext.currentTime}get destination(){return this._destination}get listener(){return this._listener}get onstatechange(){return this._onstatechange}set onstatechange(a){let c=typeof a=="function"?s(this,a):null;this._nativeContext.onstatechange=c;let i=this._nativeContext.onstatechange;this._onstatechange=i!==null&&i===c?a:i}get sampleRate(){return this._nativeContext.sampleRate}get state(){return this._nativeContext.state}};var Se=e=>{let r=new Uint32Array([1179011410,40,1163280727,544501094,16,131073,44100,176400,1048580,1635017060,4,0]);try{let t=e.decodeAudioData(r.buffer,()=>{});return t===void 0?!1:(t.catch(()=>{}),!0)}catch{}return!1};var Di={numberOfChannels:1},Qn=(e,r,t,o,n)=>class extends o{constructor(u){let{length:a,numberOfChannels:c,sampleRate:i}={...Di,...u},l=t(c,a,i);e(Se,()=>Se(l))||l.addEventListener("statechange",(()=>{let p=0,m=f=>{this._state==="running"&&(p>0?(l.removeEventListener("statechange",m),f.stopImmediatePropagation(),this._waitForThePromiseToSettle(f)):p+=1)};return m})()),super(l,c),this._length=a,this._nativeOfflineAudioContext=l,this._state=null}get length(){return this._nativeOfflineAudioContext.length===void 0?this._length:this._nativeOfflineAudioContext.length}get state(){return this._state===null?this._nativeOfflineAudioContext.state:this._state}startRendering(){return this._state==="running"?Promise.reject(r()):(this._state="running",n(this.destination,this._nativeOfflineAudioContext).finally(()=>{this._state=null,Ve(this)}))}_waitForThePromiseToSettle(u){this._state===null?this._nativeOfflineAudioContext.dispatchEvent(u):setTimeout(()=>this._waitForThePromiseToSettle(u))}};var $n=(e,r)=>(t,o,n)=>{let s=new Set;return t.connect=(u=>(a,c=0,i=0)=>{let l=s.size===0;if(r(a))return u.call(t,a,c,i),e(s,[a,c,i],p=>p[0]===a&&p[1]===c&&p[2]===i,!0),l&&o(),a;u.call(t,a,c),e(s,[a,c],p=>p[0]===a&&p[1]===c,!0),l&&o()})(t.connect),t.disconnect=(u=>(a,c,i)=>{let l=s.size>0;if(a===void 0)u.apply(t),s.clear();else if(typeof a=="number"){u.call(t,a);for(let m of s)m[1]===a&&s.delete(m)}else{r(a)?u.call(t,a,c,i):u.call(t,a,c);for(let m of s)m[0]===a&&(c===void 0||m[1]===c)&&(i===void 0||m[2]===i)&&s.delete(m)}let p=s.size===0;l&&p&&n()})(t.disconnect),t};var Z=(e,r,t)=>{let o=r[t];o!==void 0&&o!==e[t]&&(e[t]=o)};var U=(e,r)=>{Z(e,r,"channelCount"),Z(e,r,"channelCountMode"),Z(e,r,"channelInterpretation")};var dr=e=>typeof e.getFloatTimeDomainData=="function";var Jn=e=>{e.getFloatTimeDomainData=r=>{let t=new Uint8Array(r.length);e.getByteTimeDomainData(t);let o=Math.max(t.length,e.fftSize);for(let n=0;n<o;n+=1)r[n]=(t[n]-128)*.0078125;return r}};var ea=(e,r)=>(t,o)=>{let n=t.createAnalyser();if(U(n,o),!(o.maxDecibels>o.minDecibels))throw r();return Z(n,o,"fftSize"),Z(n,o,"maxDecibels"),Z(n,o,"minDecibels"),Z(n,o,"smoothingTimeConstant"),e(dr,()=>dr(n))||Jn(n),n};var ta=e=>e===null?null:e.hasOwnProperty("AudioBuffer")?e.AudioBuffer:null;var X=(e,r,t)=>{let o=r[t];o!==void 0&&o!==e[t].value&&(e[t].value=o)};var ra=e=>{e.start=(r=>{let t=!1;return(o=0,n=0,s)=>{if(t)throw J();r.call(e,o,n,s),t=!0}})(e.start)};var it=e=>{e.start=(r=>(t=0,o=0,n)=>{if(typeof n=="number"&&n<0||o<0||t<0)throw new RangeError("The parameters can't be negative.");r.call(e,t,o,n)})(e.start)};var ct=e=>{e.stop=(r=>(t=0)=>{if(t<0)throw new RangeError("The parameter can't be negative.");r.call(e,t)})(e.stop)};var oa=(e,r,t,o,n,s,u,a,c,i,l)=>(p,m)=>{let f=p.createBufferSource();return U(f,m),X(f,m,"playbackRate"),Z(f,m,"buffer"),Z(f,m,"loop"),Z(f,m,"loopEnd"),Z(f,m,"loopStart"),r(t,()=>t(p))||ra(f),r(o,()=>o(p))||c(f),r(n,()=>n(p))||i(f,p),r(s,()=>s(p))||it(f),r(u,()=>u(p))||l(f,p),r(a,()=>a(p))||ct(f),e(p,f),f};var na=e=>e===null?null:e.hasOwnProperty("AudioContext")?e.AudioContext:e.hasOwnProperty("webkitAudioContext")?e.webkitAudioContext:null;var aa=(e,r)=>(t,o,n)=>{let s=t.destination;if(s.channelCount!==o)try{s.channelCount=o}catch{}n&&s.channelCountMode!=="explicit"&&(s.channelCountMode="explicit"),s.maxChannelCount===0&&Object.defineProperty(s,"maxChannelCount",{value:o});let u=e(t,{channelCount:o,channelCountMode:s.channelCountMode,channelInterpretation:s.channelInterpretation,gain:1});return r(u,"channelCount",a=>()=>a.call(u),a=>c=>{a.call(u,c);try{s.channelCount=c}catch(i){if(c>s.maxChannelCount)throw i}}),r(u,"channelCountMode",a=>()=>a.call(u),a=>c=>{a.call(u,c),s.channelCountMode=c}),r(u,"channelInterpretation",a=>()=>a.call(u),a=>c=>{a.call(u,c),s.channelInterpretation=c}),Object.defineProperty(u,"maxChannelCount",{get:()=>s.maxChannelCount}),u.connect(s),u};var sa=e=>e===null?null:e.hasOwnProperty("AudioWorkletNode")?e.AudioWorkletNode:null;var ia=e=>{let{port1:r}=new MessageChannel;try{r.postMessage(e)}finally{r.close()}};var ca=(e,r,t,o,n)=>(s,u,a,c,i,l)=>{if(a!==null)try{let p=new a(s,c,l),m=new Map,f=null;if(Object.defineProperties(p,{channelCount:{get:()=>l.channelCount,set:()=>{throw e()}},channelCountMode:{get:()=>"explicit",set:()=>{throw e()}},onprocessorerror:{get:()=>f,set:d=>{typeof f=="function"&&p.removeEventListener("processorerror",f),f=typeof d=="function"?d:null,typeof f=="function"&&p.addEventListener("processorerror",f)}}}),p.addEventListener=(d=>(...h)=>{if(h[0]==="processorerror"){let x=typeof h[1]=="function"?h[1]:typeof h[1]=="object"&&h[1]!==null&&typeof h[1].handleEvent=="function"?h[1].handleEvent:null;if(x!==null){let v=m.get(h[1]);v!==void 0?h[1]=v:(h[1]=_=>{_.type==="error"?(Object.defineProperties(_,{type:{value:"processorerror"}}),x(_)):x(new ErrorEvent(h[0],{..._}))},m.set(x,h[1]))}}return d.call(p,"error",h[1],h[2]),d.call(p,...h)})(p.addEventListener),p.removeEventListener=(d=>(...h)=>{if(h[0]==="processorerror"){let x=m.get(h[1]);x!==void 0&&(m.delete(h[1]),h[1]=x)}return d.call(p,"error",h[1],h[2]),d.call(p,h[0],h[1],h[2])})(p.removeEventListener),l.numberOfOutputs!==0){let d=t(s,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",gain:0});return p.connect(d).connect(s.destination),n(p,()=>d.disconnect(),()=>d.connect(s.destination))}return p}catch(p){throw p.code===11?o():p}if(i===void 0)throw o();return ia(l),r(s,u,i,l)};var Zt=(e,r)=>e===null?512:Math.max(512,Math.min(16384,Math.pow(2,Math.round(Math.log2(e*r)))));var ua=e=>new Promise((r,t)=>{let{port1:o,port2:n}=new MessageChannel;o.onmessage=({data:s})=>{o.close(),n.close(),r(s)},o.onmessageerror=({data:s})=>{o.close(),n.close(),t(s)},n.postMessage(e)});var la=async(e,r)=>{let t=await ua(r);return new e(t)};var pa=(e,r,t,o)=>{let n=It.get(e);n===void 0&&(n=new WeakMap,It.set(e,n));let s=la(t,o);return n.set(r,s),s};var da=(e,r,t,o,n,s,u,a,c,i,l,p,m)=>(f,d,h,x)=>{if(x.numberOfInputs===0&&x.numberOfOutputs===0)throw c();let v=Array.isArray(x.outputChannelCount)?x.outputChannelCount:Array.from(x.outputChannelCount);if(v.some(L=>L<1))throw c();if(v.length!==x.numberOfOutputs)throw r();if(x.channelCountMode!=="explicit")throw c();let _=x.channelCount*x.numberOfInputs,S=v.reduce((L,B)=>L+B,0),M=h.parameterDescriptors===void 0?0:h.parameterDescriptors.length;if(_+M>6||S>6)throw c();let N=new MessageChannel,g=[],A=[];for(let L=0;L<x.numberOfInputs;L+=1)g.push(u(f,{channelCount:x.channelCount,channelCountMode:x.channelCountMode,channelInterpretation:x.channelInterpretation,gain:1})),A.push(n(f,{channelCount:x.channelCount,channelCountMode:"explicit",channelInterpretation:"discrete",numberOfOutputs:x.channelCount}));let C=[];if(h.parameterDescriptors!==void 0)for(let{defaultValue:L,maxValue:B,minValue:ce,name:ee}of h.parameterDescriptors){let z=s(f,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",offset:x.parameterData[ee]!==void 0?x.parameterData[ee]:L===void 0?0:L});Object.defineProperties(z.offset,{defaultValue:{get:()=>L===void 0?0:L},maxValue:{get:()=>B===void 0?re:B},minValue:{get:()=>ce===void 0?ne:ce}}),C.push(z)}let F=o(f,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"speakers",numberOfInputs:Math.max(1,_+M)}),P=Zt(d,f.sampleRate),b=a(f,P,_+M,Math.max(1,S)),I=n(f,{channelCount:Math.max(1,S),channelCountMode:"explicit",channelInterpretation:"discrete",numberOfOutputs:Math.max(1,S)}),W=[];for(let L=0;L<x.numberOfOutputs;L+=1)W.push(o(f,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"speakers",numberOfInputs:v[L]}));for(let L=0;L<x.numberOfInputs;L+=1){g[L].connect(A[L]);for(let B=0;B<x.channelCount;B+=1)A[L].connect(F,B,L*x.channelCount+B)}let D=new ot(h.parameterDescriptors===void 0?[]:h.parameterDescriptors.map(({name:L},B)=>{let ce=C[B];return ce.connect(F,0,_+B),ce.start(0),[L,ce.offset]}));F.connect(b);let k=x.channelInterpretation,y=null,w=x.numberOfOutputs===0?[b]:W,O={get bufferSize(){return P},get channelCount(){return x.channelCount},set channelCount(L){throw t()},get channelCountMode(){return x.channelCountMode},set channelCountMode(L){throw t()},get channelInterpretation(){return k},set channelInterpretation(L){for(let B of g)B.channelInterpretation=L;k=L},get context(){return b.context},get inputs(){return g},get numberOfInputs(){return x.numberOfInputs},get numberOfOutputs(){return x.numberOfOutputs},get onprocessorerror(){return y},set onprocessorerror(L){typeof y=="function"&&O.removeEventListener("processorerror",y),y=typeof L=="function"?L:null,typeof y=="function"&&O.addEventListener("processorerror",y)},get parameters(){return D},get port(){return N.port2},addEventListener(...L){return b.addEventListener(L[0],L[1],L[2])},connect:e.bind(null,w),disconnect:i.bind(null,w),dispatchEvent(...L){return b.dispatchEvent(L[0])},removeEventListener(...L){return b.removeEventListener(L[0],L[1],L[2])}},E=new Map;N.port1.addEventListener=(L=>(...B)=>{if(B[0]==="message"){let ce=typeof B[1]=="function"?B[1]:typeof B[1]=="object"&&B[1]!==null&&typeof B[1].handleEvent=="function"?B[1].handleEvent:null;if(ce!==null){let ee=E.get(B[1]);ee!==void 0?B[1]=ee:(B[1]=z=>{l(f.currentTime,f.sampleRate,()=>ce(z))},E.set(ce,B[1]))}}return L.call(N.port1,B[0],B[1],B[2])})(N.port1.addEventListener),N.port1.removeEventListener=(L=>(...B)=>{if(B[0]==="message"){let ce=E.get(B[1]);ce!==void 0&&(E.delete(B[1]),B[1]=ce)}return L.call(N.port1,B[0],B[1],B[2])})(N.port1.removeEventListener);let R=null;Object.defineProperty(N.port1,"onmessage",{get:()=>R,set:L=>{typeof R=="function"&&N.port1.removeEventListener("message",R),R=typeof L=="function"?L:null,typeof R=="function"&&(N.port1.addEventListener("message",R),N.port1.start())}}),h.prototype.port=N.port1;let T=null;pa(f,O,h,x).then(L=>T=L);let oe=at(x.numberOfInputs,x.channelCount),se=at(x.numberOfOutputs,v),G=h.parameterDescriptors===void 0?[]:h.parameterDescriptors.reduce((L,{name:B})=>({...L,[B]:new Float32Array(128)}),{}),Y=!0,$=()=>{x.numberOfOutputs>0&&b.disconnect(I);for(let L=0,B=0;L<x.numberOfOutputs;L+=1){let ce=W[L];for(let ee=0;ee<v[L];ee+=1)I.disconnect(ce,B+ee,ee);B+=v[L]}},V=new Map;b.onaudioprocess=({inputBuffer:L,outputBuffer:B})=>{if(T!==null){let ce=p(O);for(let ee=0;ee<P;ee+=128){for(let z=0;z<x.numberOfInputs;z+=1)for(let te=0;te<x.channelCount;te+=1)nt(L,oe[z],te,te,ee);h.parameterDescriptors!==void 0&&h.parameterDescriptors.forEach(({name:z},te)=>{nt(L,G,z,_+te,ee)});for(let z=0;z<x.numberOfInputs;z+=1)for(let te=0;te<v[z];te+=1)se[z][te].byteLength===0&&(se[z][te]=new Float32Array(128));try{let z=oe.map((Ne,De)=>{if(ce[De].size>0)return V.set(De,P/128),Ne;let Qt=V.get(De);return Qt===void 0?[]:(Ne.every(Zs=>Zs.every(zs=>zs===0))&&(Qt===1?V.delete(De):V.set(De,Qt-1)),Ne)});Y=l(f.currentTime+ee/f.sampleRate,f.sampleRate,()=>T.process(z,se,G));for(let Ne=0,De=0;Ne<x.numberOfOutputs;Ne+=1){for(let ht=0;ht<v[Ne];ht+=1)qt(B,se[Ne],ht,De+ht,ee);De+=v[Ne]}}catch(z){Y=!1,O.dispatchEvent(new ErrorEvent("processorerror",{colno:z.colno,filename:z.filename,lineno:z.lineno,message:z.message}))}if(!Y){for(let z=0;z<x.numberOfInputs;z+=1){g[z].disconnect(A[z]);for(let te=0;te<x.channelCount;te+=1)A[ee].disconnect(F,te,z*x.channelCount+te)}if(h.parameterDescriptors!==void 0){let z=h.parameterDescriptors.length;for(let te=0;te<z;te+=1){let Ne=C[te];Ne.disconnect(F,0,_+te),Ne.stop()}}F.disconnect(b),b.onaudioprocess=null,xe?$():He();break}}}};let xe=!1,de=u(f,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",gain:0}),Ye=()=>b.connect(de).connect(f.destination),He=()=>{b.disconnect(de),de.disconnect()},Us=()=>{if(Y){He(),x.numberOfOutputs>0&&b.connect(I);for(let L=0,B=0;L<x.numberOfOutputs;L+=1){let ce=W[L];for(let ee=0;ee<v[L];ee+=1)I.connect(ce,B+ee,ee);B+=v[L]}}xe=!0},js=()=>{Y&&(Ye(),$()),xe=!1};return Ye(),m(O,Us,js)};var fr=(e,r)=>{let t=e.createBiquadFilter();return U(t,r),X(t,r,"Q"),X(t,r,"detune"),X(t,r,"frequency"),X(t,r,"gain"),Z(t,r,"type"),t};var fa=(e,r)=>(t,o)=>{let n=t.createChannelMerger(o.numberOfInputs);return e!==null&&e.name==="webkitAudioContext"&&r(t,n),U(n,o),n};var ma=e=>{let r=e.numberOfOutputs;Object.defineProperty(e,"channelCount",{get:()=>r,set:t=>{if(t!==r)throw J()}}),Object.defineProperty(e,"channelCountMode",{get:()=>"explicit",set:t=>{if(t!=="explicit")throw J()}}),Object.defineProperty(e,"channelInterpretation",{get:()=>"discrete",set:t=>{if(t!=="discrete")throw J()}})};var ut=(e,r)=>{let t=e.createChannelSplitter(r.numberOfOutputs);return U(t,r),ma(t),t};var ha=(e,r,t,o,n)=>(s,u)=>{if(s.createConstantSource===void 0)return t(s,u);let a=s.createConstantSource();return U(a,u),X(a,u,"offset"),r(o,()=>o(s))||it(a),r(n,()=>n(s))||ct(a),e(s,a),a};var ye=(e,r)=>(e.connect=r.connect.bind(r),e.disconnect=r.disconnect.bind(r),e);var xa=(e,r,t,o)=>(n,{offset:s,...u})=>{let a=n.createBuffer(1,2,44100),c=r(n,{buffer:null,channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",loop:!1,loopEnd:0,loopStart:0,playbackRate:1}),i=t(n,{...u,gain:s}),l=a.getChannelData(0);l[0]=1,l[1]=1,c.buffer=a,c.loop=!0;let p={get bufferSize(){},get channelCount(){return i.channelCount},set channelCount(d){i.channelCount=d},get channelCountMode(){return i.channelCountMode},set channelCountMode(d){i.channelCountMode=d},get channelInterpretation(){return i.channelInterpretation},set channelInterpretation(d){i.channelInterpretation=d},get context(){return i.context},get inputs(){return[]},get numberOfInputs(){return c.numberOfInputs},get numberOfOutputs(){return i.numberOfOutputs},get offset(){return i.gain},get onended(){return c.onended},set onended(d){c.onended=d},addEventListener(...d){return c.addEventListener(d[0],d[1],d[2])},dispatchEvent(...d){return c.dispatchEvent(d[0])},removeEventListener(...d){return c.removeEventListener(d[0],d[1],d[2])},start(d=0){c.start.call(c,d)},stop(d=0){c.stop.call(c,d)}},m=()=>c.connect(i),f=()=>c.disconnect(i);return e(n,c),o(ye(p,i),m,f)};var Na=(e,r)=>(t,o)=>{let n=t.createConvolver();if(U(n,o),o.disableNormalization===n.normalize&&(n.normalize=!o.disableNormalization),Z(n,o,"buffer"),o.channelCount>2||(r(n,"channelCount",s=>()=>s.call(n),s=>u=>{if(u>2)throw e();return s.call(n,u)}),o.channelCountMode==="max"))throw e();return r(n,"channelCountMode",s=>()=>s.call(n),s=>u=>{if(u==="max")throw e();return s.call(n,u)}),n};var mr=(e,r)=>{let t=e.createDelay(r.maxDelayTime);return U(t,r),X(t,r,"delayTime"),t};var va=e=>(r,t)=>{let o=r.createDynamicsCompressor();if(U(o,t),t.channelCount>2||t.channelCountMode==="max")throw e();return X(o,t,"attack"),X(o,t,"knee"),X(o,t,"ratio"),X(o,t,"release"),X(o,t,"threshold"),o};var me=(e,r)=>{let t=e.createGain();return U(t,r),X(t,r,"gain"),t};var Ca=e=>(r,t,o)=>{if(r.createIIRFilter===void 0)return e(r,t,o);let n=r.createIIRFilter(o.feedforward,o.feedback);return U(n,o),n};function Wi(e,r){let t=r[0]*r[0]+r[1]*r[1];return[(e[0]*r[0]+e[1]*r[1])/t,(e[1]*r[0]-e[0]*r[1])/t]}function Li(e,r){return[e[0]*r[0]-e[1]*r[1],e[0]*r[1]+e[1]*r[0]]}function ga(e,r){let t=[0,0];for(let o=e.length-1;o>=0;o-=1)t=Li(t,r),t[0]+=e[o];return t}var ya=(e,r,t,o)=>(n,s,{channelCount:u,channelCountMode:a,channelInterpretation:c,feedback:i,feedforward:l})=>{let p=Zt(s,n.sampleRate),m=i instanceof Float64Array?i:new Float64Array(i),f=l instanceof Float64Array?l:new Float64Array(l),d=m.length,h=f.length,x=Math.min(d,h);if(d===0||d>20)throw o();if(m[0]===0)throw r();if(h===0||h>20)throw o();if(f[0]===0)throw r();if(m[0]!==1){for(let C=0;C<h;C+=1)f[C]/=m[0];for(let C=1;C<d;C+=1)m[C]/=m[0]}let v=t(n,p,u,u);v.channelCount=u,v.channelCountMode=a,v.channelInterpretation=c;let _=32,S=[],M=[],N=[];for(let C=0;C<u;C+=1){S.push(0);let F=new Float32Array(_),P=new Float32Array(_);F.fill(0),P.fill(0),M.push(F),N.push(P)}v.onaudioprocess=C=>{let F=C.inputBuffer,P=C.outputBuffer,b=F.numberOfChannels;for(let I=0;I<b;I+=1){let W=F.getChannelData(I),D=P.getChannelData(I);S[I]=jt(m,d,f,h,x,M[I],N[I],S[I],_,W,D)}};let g=n.sampleRate/2;return ye({get bufferSize(){return p},get channelCount(){return v.channelCount},set channelCount(C){v.channelCount=C},get channelCountMode(){return v.channelCountMode},set channelCountMode(C){v.channelCountMode=C},get channelInterpretation(){return v.channelInterpretation},set channelInterpretation(C){v.channelInterpretation=C},get context(){return v.context},get inputs(){return[v]},get numberOfInputs(){return v.numberOfInputs},get numberOfOutputs(){return v.numberOfOutputs},addEventListener(...C){return v.addEventListener(C[0],C[1],C[2])},dispatchEvent(...C){return v.dispatchEvent(C[0])},getFrequencyResponse(C,F,P){if(C.length!==F.length||F.length!==P.length)throw e();let b=C.length;for(let I=0;I<b;I+=1){let W=-Math.PI*(C[I]/g),D=[Math.cos(W),Math.sin(W)],k=ga(f,D),y=ga(m,D),w=Wi(k,y);F[I]=Math.sqrt(w[0]*w[0]+w[1]*w[1]),P[I]=Math.atan2(w[1],w[0])}},removeEventListener(...C){return v.removeEventListener(C[0],C[1],C[2])}},v)};var Aa=(e,r)=>e.createMediaElementSource(r.mediaElement);var wa=(e,r)=>{let t=e.createMediaStreamDestination();return U(t,r),t.numberOfOutputs===1&&Object.defineProperty(t,"numberOfOutputs",{get:()=>0}),t};var _a=(e,{mediaStream:r})=>{let t=r.getAudioTracks();t.sort((s,u)=>s.id<u.id?-1:s.id>u.id?1:0);let o=t.slice(0,1),n=e.createMediaStreamSource(new MediaStream(o));return Object.defineProperty(n,"mediaStream",{value:r}),n};var Sa=(e,r)=>(t,{mediaStreamTrack:o})=>{if(typeof t.createMediaStreamTrackSource=="function")return t.createMediaStreamTrackSource(o);let n=new MediaStream([o]),s=t.createMediaStreamSource(n);if(o.kind!=="audio")throw e();if(r(t))throw new TypeError;return s};var Oa=e=>e===null?null:e.hasOwnProperty("OfflineAudioContext")?e.OfflineAudioContext:e.hasOwnProperty("webkitOfflineAudioContext")?e.webkitOfflineAudioContext:null;var Ta=(e,r,t,o,n,s)=>(u,a)=>{let c=u.createOscillator();return U(c,a),X(c,a,"detune"),X(c,a,"frequency"),a.periodicWave!==void 0?c.setPeriodicWave(a.periodicWave):Z(c,a,"type"),r(t,()=>t(u))||it(c),r(o,()=>o(u))||s(c,u),r(n,()=>n(u))||ct(c),e(u,c),c};var Ia=e=>(r,t)=>{let o=r.createPanner();return o.orientationX===void 0?e(r,t):(U(o,t),X(o,t,"orientationX"),X(o,t,"orientationY"),X(o,t,"orientationZ"),X(o,t,"positionX"),X(o,t,"positionY"),X(o,t,"positionZ"),Z(o,t,"coneInnerAngle"),Z(o,t,"coneOuterAngle"),Z(o,t,"coneOuterGain"),Z(o,t,"distanceModel"),Z(o,t,"maxDistance"),Z(o,t,"panningModel"),Z(o,t,"refDistance"),Z(o,t,"rolloffFactor"),o)};var Ma=(e,r,t,o,n,s,u,a,c,i)=>(l,{coneInnerAngle:p,coneOuterAngle:m,coneOuterGain:f,distanceModel:d,maxDistance:h,orientationX:x,orientationY:v,orientationZ:_,panningModel:S,positionX:M,positionY:N,positionZ:g,refDistance:A,rolloffFactor:C,...F})=>{let P=l.createPanner();if(F.channelCount>2||F.channelCountMode==="max")throw u();U(P,F);let b={channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete"},I=t(l,{...b,channelInterpretation:"speakers",numberOfInputs:6}),W=o(l,{...F,gain:1}),D=o(l,{...b,gain:1}),k=o(l,{...b,gain:0}),y=o(l,{...b,gain:0}),w=o(l,{...b,gain:0}),O=o(l,{...b,gain:0}),E=o(l,{...b,gain:0}),R=n(l,256,6,1),T=s(l,{...b,curve:new Float32Array([1,1]),oversample:"none"}),q=[x,v,_],oe=[M,N,g],se=new Float32Array(1);R.onaudioprocess=({inputBuffer:V})=>{let xe=[c(V,se,0),c(V,se,1),c(V,se,2)];xe.some((Ye,He)=>Ye!==q[He])&&(P.setOrientation(...xe),q=xe);let de=[c(V,se,3),c(V,se,4),c(V,se,5)];de.some((Ye,He)=>Ye!==oe[He])&&(P.setPosition(...de),oe=de)},Object.defineProperty(k.gain,"defaultValue",{get:()=>0}),Object.defineProperty(y.gain,"defaultValue",{get:()=>0}),Object.defineProperty(w.gain,"defaultValue",{get:()=>0}),Object.defineProperty(O.gain,"defaultValue",{get:()=>0}),Object.defineProperty(E.gain,"defaultValue",{get:()=>0});let G={get bufferSize(){},get channelCount(){return P.channelCount},set channelCount(V){if(V>2)throw u();W.channelCount=V,P.channelCount=V},get channelCountMode(){return P.channelCountMode},set channelCountMode(V){if(V==="max")throw u();W.channelCountMode=V,P.channelCountMode=V},get channelInterpretation(){return P.channelInterpretation},set channelInterpretation(V){W.channelInterpretation=V,P.channelInterpretation=V},get coneInnerAngle(){return P.coneInnerAngle},set coneInnerAngle(V){P.coneInnerAngle=V},get coneOuterAngle(){return P.coneOuterAngle},set coneOuterAngle(V){P.coneOuterAngle=V},get coneOuterGain(){return P.coneOuterGain},set coneOuterGain(V){if(V<0||V>1)throw r();P.coneOuterGain=V},get context(){return P.context},get distanceModel(){return P.distanceModel},set distanceModel(V){P.distanceModel=V},get inputs(){return[W]},get maxDistance(){return P.maxDistance},set maxDistance(V){if(V<0)throw new RangeError;P.maxDistance=V},get numberOfInputs(){return P.numberOfInputs},get numberOfOutputs(){return P.numberOfOutputs},get orientationX(){return D.gain},get orientationY(){return k.gain},get orientationZ(){return y.gain},get panningModel(){return P.panningModel},set panningModel(V){P.panningModel=V},get positionX(){return w.gain},get positionY(){return O.gain},get positionZ(){return E.gain},get refDistance(){return P.refDistance},set refDistance(V){if(V<0)throw new RangeError;P.refDistance=V},get rolloffFactor(){return P.rolloffFactor},set rolloffFactor(V){if(V<0)throw new RangeError;P.rolloffFactor=V},addEventListener(...V){return W.addEventListener(V[0],V[1],V[2])},dispatchEvent(...V){return W.dispatchEvent(V[0])},removeEventListener(...V){return W.removeEventListener(V[0],V[1],V[2])}};p!==G.coneInnerAngle&&(G.coneInnerAngle=p),m!==G.coneOuterAngle&&(G.coneOuterAngle=m),f!==G.coneOuterGain&&(G.coneOuterGain=f),d!==G.distanceModel&&(G.distanceModel=d),h!==G.maxDistance&&(G.maxDistance=h),x!==G.orientationX.value&&(G.orientationX.value=x),v!==G.orientationY.value&&(G.orientationY.value=v),_!==G.orientationZ.value&&(G.orientationZ.value=_),S!==G.panningModel&&(G.panningModel=S),M!==G.positionX.value&&(G.positionX.value=M),N!==G.positionY.value&&(G.positionY.value=N),g!==G.positionZ.value&&(G.positionZ.value=g),A!==G.refDistance&&(G.refDistance=A),C!==G.rolloffFactor&&(G.rolloffFactor=C),(q[0]!==1||q[1]!==0||q[2]!==0)&&P.setOrientation(...q),(oe[0]!==0||oe[1]!==0||oe[2]!==0)&&P.setPosition(...oe);let Y=()=>{W.connect(P),e(W,T,0,0),T.connect(D).connect(I,0,0),T.connect(k).connect(I,0,1),T.connect(y).connect(I,0,2),T.connect(w).connect(I,0,3),T.connect(O).connect(I,0,4),T.connect(E).connect(I,0,5),I.connect(R).connect(l.destination)},$=()=>{W.disconnect(P),a(W,T,0,0),T.disconnect(D),D.disconnect(I),T.disconnect(k),k.disconnect(I),T.disconnect(y),y.disconnect(I),T.disconnect(w),w.disconnect(I),T.disconnect(O),O.disconnect(I),T.disconnect(E),E.disconnect(I),I.disconnect(R),R.disconnect(l.destination)};return i(ye(G,P),Y,$)};var Ea=e=>(r,{disableNormalization:t,imag:o,real:n})=>{let s=o instanceof Float32Array?o:new Float32Array(o),u=n instanceof Float32Array?n:new Float32Array(n),a=r.createPeriodicWave(u,s,{disableNormalization:t});if(Array.from(o).length<2)throw e();return a};var lt=(e,r,t,o)=>e.createScriptProcessor(r,t,o);var ba=(e,r)=>(t,o)=>{let n=o.channelCountMode;if(n==="clamped-max")throw r();if(t.createStereoPanner===void 0)return e(t,o);let s=t.createStereoPanner();return U(s,o),X(s,o,"pan"),Object.defineProperty(s,"channelCountMode",{get:()=>n,set:u=>{if(u!==n)throw r()}}),s};var Pa=(e,r,t,o,n,s)=>{let a=new Float32Array([1,1]),c=Math.PI/2,i={channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete"},l={...i,oversample:"none"},p=(d,h,x,v)=>{let _=new Float32Array(16385),S=new Float32Array(16385);for(let F=0;F<16385;F+=1){let P=F/16384*c;_[F]=Math.cos(P),S[F]=Math.sin(P)}let M=t(d,{...i,gain:0}),N=o(d,{...l,curve:_}),g=o(d,{...l,curve:a}),A=t(d,{...i,gain:0}),C=o(d,{...l,curve:S});return{connectGraph(){h.connect(M),h.connect(g.inputs===void 0?g:g.inputs[0]),h.connect(A),g.connect(x),x.connect(N.inputs===void 0?N:N.inputs[0]),x.connect(C.inputs===void 0?C:C.inputs[0]),N.connect(M.gain),C.connect(A.gain),M.connect(v,0,0),A.connect(v,0,1)},disconnectGraph(){h.disconnect(M),h.disconnect(g.inputs===void 0?g:g.inputs[0]),h.disconnect(A),g.disconnect(x),x.disconnect(N.inputs===void 0?N:N.inputs[0]),x.disconnect(C.inputs===void 0?C:C.inputs[0]),N.disconnect(M.gain),C.disconnect(A.gain),M.disconnect(v,0,0),A.disconnect(v,0,1)}}},m=(d,h,x,v)=>{let _=new Float32Array(16385),S=new Float32Array(16385),M=new Float32Array(16385),N=new Float32Array(16385),g=Math.floor(16385/2);for(let w=0;w<16385;w+=1)if(w>g){let O=(w-g)/(16384-g)*c;_[w]=Math.cos(O),S[w]=Math.sin(O),M[w]=0,N[w]=1}else{let O=w/(16384-g)*c;_[w]=1,S[w]=0,M[w]=Math.cos(O),N[w]=Math.sin(O)}let A=r(d,{channelCount:2,channelCountMode:"explicit",channelInterpretation:"discrete",numberOfOutputs:2}),C=t(d,{...i,gain:0}),F=o(d,{...l,curve:_}),P=t(d,{...i,gain:0}),b=o(d,{...l,curve:S}),I=o(d,{...l,curve:a}),W=t(d,{...i,gain:0}),D=o(d,{...l,curve:M}),k=t(d,{...i,gain:0}),y=o(d,{...l,curve:N});return{connectGraph(){h.connect(A),h.connect(I.inputs===void 0?I:I.inputs[0]),A.connect(C,0),A.connect(P,0),A.connect(W,1),A.connect(k,1),I.connect(x),x.connect(F.inputs===void 0?F:F.inputs[0]),x.connect(b.inputs===void 0?b:b.inputs[0]),x.connect(D.inputs===void 0?D:D.inputs[0]),x.connect(y.inputs===void 0?y:y.inputs[0]),F.connect(C.gain),b.connect(P.gain),D.connect(W.gain),y.connect(k.gain),C.connect(v,0,0),W.connect(v,0,0),P.connect(v,0,1),k.connect(v,0,1)},disconnectGraph(){h.disconnect(A),h.disconnect(I.inputs===void 0?I:I.inputs[0]),A.disconnect(C,0),A.disconnect(P,0),A.disconnect(W,1),A.disconnect(k,1),I.disconnect(x),x.disconnect(F.inputs===void 0?F:F.inputs[0]),x.disconnect(b.inputs===void 0?b:b.inputs[0]),x.disconnect(D.inputs===void 0?D:D.inputs[0]),x.disconnect(y.inputs===void 0?y:y.inputs[0]),F.disconnect(C.gain),b.disconnect(P.gain),D.disconnect(W.gain),y.disconnect(k.gain),C.disconnect(v,0,0),W.disconnect(v,0,0),P.disconnect(v,0,1),k.disconnect(v,0,1)}}},f=(d,h,x,v,_)=>{if(h===1)return p(d,x,v,_);if(h===2)return m(d,x,v,_);throw n()};return(d,{channelCount:h,channelCountMode:x,pan:v,..._})=>{if(x==="max")throw n();let S=e(d,{..._,channelCount:1,channelCountMode:x,numberOfInputs:2}),M=t(d,{..._,channelCount:h,channelCountMode:x,gain:1}),N=t(d,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",gain:v}),{connectGraph:g,disconnectGraph:A}=f(d,h,M,N,S);Object.defineProperty(N.gain,"defaultValue",{get:()=>0}),Object.defineProperty(N.gain,"maxValue",{get:()=>1}),Object.defineProperty(N.gain,"minValue",{get:()=>-1});let C={get bufferSize(){},get channelCount(){return M.channelCount},set channelCount(I){M.channelCount!==I&&(F&&A(),{connectGraph:g,disconnectGraph:A}=f(d,I,M,N,S),F&&g()),M.channelCount=I},get channelCountMode(){return M.channelCountMode},set channelCountMode(I){if(I==="clamped-max"||I==="max")throw n();M.channelCountMode=I},get channelInterpretation(){return M.channelInterpretation},set channelInterpretation(I){M.channelInterpretation=I},get context(){return M.context},get inputs(){return[M]},get numberOfInputs(){return M.numberOfInputs},get numberOfOutputs(){return M.numberOfOutputs},get pan(){return N.gain},addEventListener(...I){return M.addEventListener(I[0],I[1],I[2])},dispatchEvent(...I){return M.dispatchEvent(I[0])},removeEventListener(...I){return M.removeEventListener(I[0],I[1],I[2])}},F=!1,P=()=>{g(),F=!0},b=()=>{A(),F=!1};return s(ye(C,S),P,b)}};var Fa=(e,r,t,o,n,s,u)=>(a,c)=>{let i=a.createWaveShaper();if(s!==null&&s.name==="webkitAudioContext"&&a.createGain().gain.automationRate===void 0)return t(a,c);U(i,c);let l=c.curve===null||c.curve instanceof Float32Array?c.curve:new Float32Array(c.curve);if(l!==null&&l.length<2)throw r();Z(i,{curve:l},"curve"),Z(i,c,"oversample");let p=null,m=!1;return u(i,"curve",h=>()=>h.call(i),h=>x=>(h.call(i,x),m&&(o(x)&&p===null?p=e(a,i):!o(x)&&p!==null&&(p(),p=null)),x)),n(i,()=>{m=!0,o(i.curve)&&(p=e(a,i))},()=>{m=!1,p!==null&&(p(),p=null)})};var Ra=(e,r,t,o,n)=>(s,{curve:u,oversample:a,...c})=>{let i=s.createWaveShaper(),l=s.createWaveShaper();U(i,c),U(l,c);let p=t(s,{...c,gain:1}),m=t(s,{...c,gain:-1}),f=t(s,{...c,gain:1}),d=t(s,{...c,gain:-1}),h=null,x=!1,v=null,_={get bufferSize(){},get channelCount(){return i.channelCount},set channelCount(N){p.channelCount=N,m.channelCount=N,i.channelCount=N,f.channelCount=N,l.channelCount=N,d.channelCount=N},get channelCountMode(){return i.channelCountMode},set channelCountMode(N){p.channelCountMode=N,m.channelCountMode=N,i.channelCountMode=N,f.channelCountMode=N,l.channelCountMode=N,d.channelCountMode=N},get channelInterpretation(){return i.channelInterpretation},set channelInterpretation(N){p.channelInterpretation=N,m.channelInterpretation=N,i.channelInterpretation=N,f.channelInterpretation=N,l.channelInterpretation=N,d.channelInterpretation=N},get context(){return i.context},get curve(){return v},set curve(N){if(N!==null&&N.length<2)throw r();if(N===null)i.curve=N,l.curve=N;else{let g=N.length,A=new Float32Array(g+2-g%2),C=new Float32Array(g+2-g%2);A[0]=N[0],C[0]=-N[g-1];let F=Math.ceil((g+1)/2),P=(g+1)/2-1;for(let b=1;b<F;b+=1){let I=b/F*P,W=Math.floor(I),D=Math.ceil(I);A[b]=W===D?N[W]:(1-(I-W))*N[W]+(1-(D-I))*N[D],C[b]=W===D?-N[g-1-W]:-((1-(I-W))*N[g-1-W])-(1-(D-I))*N[g-1-D]}A[F]=g%2===1?N[F-1]:(N[F-2]+N[F-1])/2,i.curve=A,l.curve=C}v=N,x&&(o(v)&&h===null?h=e(s,p):h!==null&&(h(),h=null))},get inputs(){return[p]},get numberOfInputs(){return i.numberOfInputs},get numberOfOutputs(){return i.numberOfOutputs},get oversample(){return i.oversample},set oversample(N){i.oversample=N,l.oversample=N},addEventListener(...N){return p.addEventListener(N[0],N[1],N[2])},dispatchEvent(...N){return p.dispatchEvent(N[0])},removeEventListener(...N){return p.removeEventListener(N[0],N[1],N[2])}};u!==null&&(_.curve=u instanceof Float32Array?u:new Float32Array(u)),a!==_.oversample&&(_.oversample=a);let S=()=>{p.connect(i).connect(f),p.connect(m).connect(l).connect(d).connect(f),x=!0,o(v)&&(h=e(s,p))},M=()=>{p.disconnect(i),i.disconnect(f),p.disconnect(m),m.disconnect(l),l.disconnect(d),d.disconnect(f),x=!1,h!==null&&(h(),h=null)};return n(ye(_,f),S,M)};var le=()=>new DOMException("","NotSupportedError");var Vi={numberOfChannels:1},ka=(e,r,t,o,n)=>class extends e{constructor(u,a,c){let i;if(typeof u=="number"&&a!==void 0&&c!==void 0)i={length:a,numberOfChannels:u,sampleRate:c};else if(typeof u=="object")i=u;else throw new Error("The given parameters are not valid.");let{length:l,numberOfChannels:p,sampleRate:m}={...Vi,...i},f=o(p,l,m);r(Se,()=>Se(f))||f.addEventListener("statechange",(()=>{let d=0,h=x=>{this._state==="running"&&(d>0?(f.removeEventListener("statechange",h),x.stopImmediatePropagation(),this._waitForThePromiseToSettle(x)):d+=1)};return h})()),super(f,p),this._length=l,this._nativeOfflineAudioContext=f,this._state=null}get length(){return this._nativeOfflineAudioContext.length===void 0?this._length:this._nativeOfflineAudioContext.length}get state(){return this._state===null?this._nativeOfflineAudioContext.state:this._state}startRendering(){return this._state==="running"?Promise.reject(t()):(this._state="running",n(this.destination,this._nativeOfflineAudioContext).finally(()=>{this._state=null,Ve(this)}))}_waitForThePromiseToSettle(u){this._state===null?this._nativeOfflineAudioContext.dispatchEvent(u):setTimeout(()=>this._waitForThePromiseToSettle(u))}};var Bi={channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",detune:0,frequency:440,periodicWave:void 0,type:"sine"},Da=(e,r,t,o,n,s,u)=>class extends e{constructor(c,i){let l=n(c),p={...Bi,...i},m=t(l,p),f=s(l),d=f?o():null,h=c.sampleRate/2;super(c,!1,m,d),this._detune=r(this,f,m.detune,153600,-153600),this._frequency=r(this,f,m.frequency,h,-h),this._nativeOscillatorNode=m,this._onended=null,this._oscillatorNodeRenderer=d,this._oscillatorNodeRenderer!==null&&p.periodicWave!==void 0&&(this._oscillatorNodeRenderer.periodicWave=p.periodicWave)}get detune(){return this._detune}get frequency(){return this._frequency}get onended(){return this._onended}set onended(c){let i=typeof c=="function"?u(this,c):null;this._nativeOscillatorNode.onended=i;let l=this._nativeOscillatorNode.onended;this._onended=l!==null&&l===i?c:l}get type(){return this._nativeOscillatorNode.type}set type(c){this._nativeOscillatorNode.type=c,this._oscillatorNodeRenderer!==null&&(this._oscillatorNodeRenderer.periodicWave=null)}setPeriodicWave(c){this._nativeOscillatorNode.setPeriodicWave(c),this._oscillatorNodeRenderer!==null&&(this._oscillatorNodeRenderer.periodicWave=c)}start(c=0){if(this._nativeOscillatorNode.start(c),this._oscillatorNodeRenderer!==null&&(this._oscillatorNodeRenderer.start=c),this.context.state!=="closed"){we(this);let i=()=>{this._nativeOscillatorNode.removeEventListener("ended",i),fe(this)&&Me(this)};this._nativeOscillatorNode.addEventListener("ended",i)}}stop(c=0){this._nativeOscillatorNode.stop(c),this._oscillatorNodeRenderer!==null&&(this._oscillatorNodeRenderer.stop=c)}};var Wa=(e,r,t,o,n)=>()=>{let s=new WeakMap,u=null,a=null,c=null,i=async(l,p)=>{let m=t(l),f=j(m,p);if(!f){let d={channelCount:m.channelCount,channelCountMode:m.channelCountMode,channelInterpretation:m.channelInterpretation,detune:m.detune.value,frequency:m.frequency.value,periodicWave:u===null?void 0:u,type:m.type};m=r(p,d),a!==null&&m.start(a),c!==null&&m.stop(c)}return s.set(p,m),f?(await e(p,l.detune,m.detune),await e(p,l.frequency,m.frequency)):(await o(p,l.detune,m.detune),await o(p,l.frequency,m.frequency)),await n(l,p,m),m};return{set periodicWave(l){u=l},set start(l){a=l},set stop(l){c=l},render(l,p){let m=s.get(p);return m!==void 0?Promise.resolve(m):i(l,p)}}};var Gi={channelCount:2,channelCountMode:"clamped-max",channelInterpretation:"speakers",coneInnerAngle:360,coneOuterAngle:360,coneOuterGain:0,distanceModel:"inverse",maxDistance:1e4,orientationX:1,orientationY:0,orientationZ:0,panningModel:"equalpower",positionX:0,positionY:0,positionZ:0,refDistance:1,rolloffFactor:1},La=(e,r,t,o,n,s,u)=>class extends e{constructor(c,i){let l=n(c),p={...Gi,...i},m=t(l,p),f=s(l),d=f?o():null;super(c,!1,m,d),this._nativePannerNode=m,this._orientationX=r(this,f,m.orientationX,re,ne),this._orientationY=r(this,f,m.orientationY,re,ne),this._orientationZ=r(this,f,m.orientationZ,re,ne),this._positionX=r(this,f,m.positionX,re,ne),this._positionY=r(this,f,m.positionY,re,ne),this._positionZ=r(this,f,m.positionZ,re,ne),u(this,1)}get coneInnerAngle(){return this._nativePannerNode.coneInnerAngle}set coneInnerAngle(c){this._nativePannerNode.coneInnerAngle=c}get coneOuterAngle(){return this._nativePannerNode.coneOuterAngle}set coneOuterAngle(c){this._nativePannerNode.coneOuterAngle=c}get coneOuterGain(){return this._nativePannerNode.coneOuterGain}set coneOuterGain(c){this._nativePannerNode.coneOuterGain=c}get distanceModel(){return this._nativePannerNode.distanceModel}set distanceModel(c){this._nativePannerNode.distanceModel=c}get maxDistance(){return this._nativePannerNode.maxDistance}set maxDistance(c){this._nativePannerNode.maxDistance=c}get orientationX(){return this._orientationX}get orientationY(){return this._orientationY}get orientationZ(){return this._orientationZ}get panningModel(){return this._nativePannerNode.panningModel}set panningModel(c){this._nativePannerNode.panningModel=c}get positionX(){return this._positionX}get positionY(){return this._positionY}get positionZ(){return this._positionZ}get refDistance(){return this._nativePannerNode.refDistance}set refDistance(c){this._nativePannerNode.refDistance=c}get rolloffFactor(){return this._nativePannerNode.rolloffFactor}set rolloffFactor(c){this._nativePannerNode.rolloffFactor=c}};var Va=(e,r,t,o,n,s,u,a,c,i)=>()=>{let l=new WeakMap,p=null,m=async(f,d)=>{let h=null,x=s(f),v={channelCount:x.channelCount,channelCountMode:x.channelCountMode,channelInterpretation:x.channelInterpretation},_={...v,coneInnerAngle:x.coneInnerAngle,coneOuterAngle:x.coneOuterAngle,coneOuterGain:x.coneOuterGain,distanceModel:x.distanceModel,maxDistance:x.maxDistance,panningModel:x.panningModel,refDistance:x.refDistance,rolloffFactor:x.rolloffFactor},S=j(x,d);if("bufferSize"in x)h=o(d,{...v,gain:1});else if(!S){let M={..._,orientationX:x.orientationX.value,orientationY:x.orientationY.value,orientationZ:x.orientationZ.value,positionX:x.positionX.value,positionY:x.positionY.value,positionZ:x.positionZ.value};x=n(d,M)}if(l.set(d,h===null?x:h),h!==null){if(p===null){if(u===null)throw new Error("Missing the native OfflineAudioContext constructor.");let b=new u(6,f.context.length,d.sampleRate),I=r(b,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"speakers",numberOfInputs:6});I.connect(b.destination),p=(async()=>{let W=await Promise.all([f.orientationX,f.orientationY,f.orientationZ,f.positionX,f.positionY,f.positionZ].map(async(D,k)=>{let y=t(b,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",offset:k===0?1:0});return await a(b,D,y.offset),y}));for(let D=0;D<6;D+=1)W[D].connect(I,0,D),W[D].start(0);return i(b)})()}let M=await p,N=o(d,{...v,gain:1});await c(f,d,N);let g=[];for(let b=0;b<M.numberOfChannels;b+=1)g.push(M.getChannelData(b));let A=[g[0][0],g[1][0],g[2][0]],C=[g[3][0],g[4][0],g[5][0]],F=o(d,{...v,gain:1}),P=n(d,{..._,orientationX:A[0],orientationY:A[1],orientationZ:A[2],positionX:C[0],positionY:C[1],positionZ:C[2]});N.connect(F).connect(P.inputs[0]),P.connect(h);for(let b=128;b<M.length;b+=128){let I=[g[0][b],g[1][b],g[2][b]],W=[g[3][b],g[4][b],g[5][b]];if(I.some((D,k)=>D!==A[k])||W.some((D,k)=>D!==C[k])){A=I,C=W;let D=b/d.sampleRate;F.gain.setValueAtTime(0,D),F=o(d,{...v,gain:0}),P=n(d,{..._,orientationX:A[0],orientationY:A[1],orientationZ:A[2],positionX:C[0],positionY:C[1],positionZ:C[2]}),F.gain.setValueAtTime(1,D),N.connect(F).connect(P.inputs[0]),P.connect(h)}}return h}return S?(await e(d,f.orientationX,x.orientationX),await e(d,f.orientationY,x.orientationY),await e(d,f.orientationZ,x.orientationZ),await e(d,f.positionX,x.positionX),await e(d,f.positionY,x.positionY),await e(d,f.positionZ,x.positionZ)):(await a(d,f.orientationX,x.orientationX),await a(d,f.orientationY,x.orientationY),await a(d,f.orientationZ,x.orientationZ),await a(d,f.positionX,x.positionX),await a(d,f.positionY,x.positionY),await a(d,f.positionZ,x.positionZ)),ge(x)?await c(f,d,x.inputs[0]):await c(f,d,x),x};return{render(f,d){let h=l.get(d);return h!==void 0?Promise.resolve(h):m(f,d)}}};var qi={disableNormalization:!1},Ba=(e,r,t,o)=>class Ga{constructor(s,u){let a=r(s),c=o({...qi,...u}),i=e(a,c);return t.add(i),i}static[Symbol.hasInstance](s){return s!==null&&typeof s=="object"&&Object.getPrototypeOf(s)===Ga.prototype||t.has(s)}};var qa=(e,r)=>(t,o,n)=>(e(o).replay(n),r(o,t,n));var Ua=(e,r,t)=>async(o,n,s)=>{let u=e(o);await Promise.all(u.activeInputs.map((a,c)=>Array.from(a).map(async([i,l])=>{let m=await r(i).render(i,n),f=o.context.destination;!t(i)&&(o!==f||!t(o))&&m.connect(s,l,c)})).reduce((a,c)=>[...a,...c],[]))};var ja=(e,r,t)=>async(o,n,s)=>{let u=r(o);await Promise.all(Array.from(u.activeInputs).map(async([a,c])=>{let l=await e(a).render(a,n);t(a)||l.connect(s,c)}))};var Za=(e,r,t,o)=>n=>e(Se,()=>Se(n))?Promise.resolve(e(o,o)).then(s=>{if(!s){let u=t(n,512,0,1);n.oncomplete=()=>{u.onaudioprocess=null,u.disconnect()},u.onaudioprocess=()=>n.currentTime,u.connect(n.destination)}return n.startRendering()}):new Promise(s=>{let u=r(n,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",gain:0});n.oncomplete=a=>{u.disconnect(),s(a.renderedBuffer)},u.connect(n.destination),n.startRendering()});var za=e=>(r,t)=>{e.set(r,t)};var Xa=e=>(r,t)=>e.set(r,t);var Ya=(e,r,t,o,n,s,u,a)=>(c,i)=>t(c).render(c,i).then(()=>Promise.all(Array.from(o(i)).map(l=>t(l).render(l,i)))).then(()=>n(i)).then(l=>(typeof l.copyFromChannel!="function"?(u(l),Je(l)):r(s,()=>s(l))||a(l),e.add(l),l));var Ui={channelCount:2,channelCountMode:"explicit",channelInterpretation:"speakers",pan:0},Ha=(e,r,t,o,n,s)=>class extends e{constructor(a,c){let i=n(a),l={...Ui,...c},p=t(i,l),m=s(i),f=m?o():null;super(a,!1,p,f),this._pan=r(this,m,p.pan)}get pan(){return this._pan}};var Ka=(e,r,t,o,n)=>()=>{let s=new WeakMap,u=async(a,c)=>{let i=t(a),l=j(i,c);if(!l){let p={channelCount:i.channelCount,channelCountMode:i.channelCountMode,channelInterpretation:i.channelInterpretation,pan:i.pan.value};i=r(c,p)}return s.set(c,i),l?await e(c,a.pan,i.pan):await o(c,a.pan,i.pan),ge(i)?await n(a,c,i.inputs[0]):await n(a,c,i),i};return{render(a,c){let i=s.get(c);return i!==void 0?Promise.resolve(i):u(a,c)}}};var Qa=e=>()=>{if(e===null)return!1;try{new e({length:1,sampleRate:44100})}catch{return!1}return!0};var $a=(e,r)=>async()=>{if(e===null)return!0;if(r===null)return!1;let t=new Blob(['class A extends AudioWorkletProcessor{process(i){this.port.postMessage(i,[i[0][0].buffer])}}registerProcessor("a",A)'],{type:"application/javascript; charset=utf-8"}),o=new r(1,128,44100),n=URL.createObjectURL(t),s=!1,u=!1;try{await o.audioWorklet.addModule(n);let a=new e(o,"a",{numberOfOutputs:0}),c=o.createOscillator();a.port.onmessage=()=>s=!0,a.onprocessorerror=()=>u=!0,c.connect(a),c.start(0),await o.startRendering(),await new Promise(i=>setTimeout(i))}catch{}finally{URL.revokeObjectURL(n)}return s&&!u};var Ja=(e,r)=>()=>{if(r===null)return Promise.resolve(!1);let t=new r(1,1,44100),o=e(t,{channelCount:1,channelCountMode:"explicit",channelInterpretation:"discrete",gain:0});return new Promise(n=>{t.oncomplete=()=>{o.disconnect(),n(t.currentTime!==0)},t.startRendering()})};var hr=()=>new DOMException("","UnknownError");var ji={channelCount:2,channelCountMode:"max",channelInterpretation:"speakers",curve:null,oversample:"none"},es=(e,r,t,o,n,s,u)=>class extends e{constructor(c,i){let l=n(c),p={...ji,...i},m=t(l,p),d=s(l)?o():null;super(c,!0,m,d),this._isCurveNullified=!1,this._nativeWaveShaperNode=m,u(this,1)}get curve(){return this._isCurveNullified?null:this._nativeWaveShaperNode.curve}set curve(c){if(c===null)this._isCurveNullified=!0,this._nativeWaveShaperNode.curve=new Float32Array([0,0]);else{if(c.length<2)throw r();this._isCurveNullified=!1,this._nativeWaveShaperNode.curve=c}}get oversample(){return this._nativeWaveShaperNode.oversample}set oversample(c){this._nativeWaveShaperNode.oversample=c}};var ts=(e,r,t)=>()=>{let o=new WeakMap,n=async(s,u)=>{let a=r(s);if(!j(a,u)){let i={channelCount:a.channelCount,channelCountMode:a.channelCountMode,channelInterpretation:a.channelInterpretation,curve:a.curve,oversample:a.oversample};a=e(u,i)}return o.set(u,a),ge(a)?await t(s,u,a.inputs[0]):await t(s,u,a),a};return{render(s,u){let a=o.get(u);return a!==void 0?Promise.resolve(a):n(s,u)}}};var rs=()=>typeof window>"u"?null:window;var os=(e,r)=>t=>{t.copyFromChannel=(o,n,s=0)=>{let u=e(s),a=e(n);if(a>=t.numberOfChannels)throw r();let c=t.length,i=t.getChannelData(a),l=o.length;for(let p=u<0?-u:0;p+u<c&&p<l;p+=1)o[p]=i[p+u]},t.copyToChannel=(o,n,s=0)=>{let u=e(s),a=e(n);if(a>=t.numberOfChannels)throw r();let c=t.length,i=t.getChannelData(a),l=o.length;for(let p=u<0?-u:0;p+u<c&&p<l;p+=1)i[p+u]=o[p]}};var ns=e=>r=>{r.copyFromChannel=(t=>(o,n,s=0)=>{let u=e(s),a=e(n);if(u<r.length)return t.call(r,o,a,u)})(r.copyFromChannel),r.copyToChannel=(t=>(o,n,s=0)=>{let u=e(s),a=e(n);if(u<r.length)return t.call(r,o,a,u)})(r.copyToChannel)};var as=e=>(r,t)=>{let o=t.createBuffer(1,1,44100);r.buffer===null&&(r.buffer=o),e(r,"buffer",n=>()=>{let s=n.call(r);return s===o?null:s},n=>s=>n.call(r,s===null?o:s))};var ss=(e,r)=>(t,o)=>{o.channelCount=1,o.channelCountMode="explicit",Object.defineProperty(o,"channelCount",{get:()=>1,set:()=>{throw e()}}),Object.defineProperty(o,"channelCountMode",{get:()=>"explicit",set:()=>{throw e()}});let n=t.createBufferSource();r(o,()=>{let a=o.numberOfInputs;for(let c=0;c<a;c+=1)n.connect(o,0,c)},()=>n.disconnect(o))};var xr=(e,r,t)=>e.copyFromChannel===void 0?e.getChannelData(t)[0]:(e.copyFromChannel(r,t),r[0]);var Nr=e=>{if(e===null)return!1;let r=e.length;return r%2!==0?e[Math.floor(r/2)]!==0:e[r/2-1]+e[r/2]!==0};var pt=(e,r,t,o)=>{let n=e;for(;!n.hasOwnProperty(r);)n=Object.getPrototypeOf(n);let{get:s,set:u}=Object.getOwnPropertyDescriptor(n,r);Object.defineProperty(e,r,{get:t(s),set:o(u)})};var is=e=>({...e,outputChannelCount:e.outputChannelCount!==void 0?e.outputChannelCount:e.numberOfInputs===1&&e.numberOfOutputs===1?[e.channelCount]:Array.from({length:e.numberOfOutputs},()=>1)});var cs=e=>({...e,channelCount:e.numberOfOutputs});var us=e=>{let{imag:r,real:t}=e;return r===void 0?t===void 0?{...e,imag:[0,0],real:[0,0]}:{...e,imag:Array.from(t,()=>0),real:t}:t===void 0?{...e,imag:r,real:Array.from(r,()=>0)}:{...e,imag:r,real:t}};var vr=(e,r,t)=>{try{e.setValueAtTime(r,t)}catch(o){if(o.code!==9)throw o;vr(e,r,t+1e-7)}};var ls=e=>{let r=e.createBufferSource();r.start();try{r.start()}catch{return!0}return!1};var ps=e=>{let r=e.createBufferSource(),t=e.createBuffer(1,1,44100);r.buffer=t;try{r.start(0,1)}catch{return!1}return!0};var ds=e=>{let r=e.createBufferSource();r.start();try{r.stop()}catch{return!1}return!0};var zt=e=>{let r=e.createOscillator();try{r.start(-1)}catch(t){return t instanceof RangeError}return!1};var Cr=e=>{let r=e.createBuffer(1,1,44100),t=e.createBufferSource();t.buffer=r,t.start(),t.stop();try{return t.stop(),!0}catch{return!1}};var Xt=e=>{let r=e.createOscillator();try{r.stop(-1)}catch(t){return t instanceof RangeError}return!1};var fs=e=>{let{port1:r,port2:t}=new MessageChannel;try{r.postMessage(e)}finally{r.close(),t.close()}};var ms=e=>{e.start=(r=>(t=0,o=0,n)=>{let s=e.buffer,u=s===null?o:Math.min(s.duration,o);s!==null&&u>s.duration-.5/e.context.sampleRate?r.call(e,t,0,0):r.call(e,t,u,n)})(e.start)};var gr=(e,r)=>{let t=r.createGain();e.connect(t);let o=(n=>()=>{n.call(e,t),e.removeEventListener("ended",o)})(e.disconnect);e.addEventListener("ended",o),ye(e,t),e.stop=(n=>{let s=!1;return(u=0)=>{if(s)try{n.call(e,u)}catch{t.gain.setValueAtTime(0,u)}else n.call(e,u),s=!0}})(e.stop)};var ze=(e,r)=>t=>{let o={value:e};return Object.defineProperties(t,{currentTarget:o,target:o}),typeof r=="function"?r.call(e,t):r.handleEvent.call(e,t)};var Zi=to(_e),zi=po(_e),Xi=un(We),xs=new WeakMap,Yi=Sn(xs),Ae=Uo(new Map,new WeakMap),Ee=rs(),Ns=ea(Ae,Ce),yr=_n(ue),pe=Ua(ue,yr,Re),Hi=xo(Ns,H,pe),Q=In(Qe),ke=Oa(Ee),K=Un(ke),vs=new WeakMap,Cs=vn(ze),dt=na(Ee),Ar=Vn(dt),wr=Bn(Ee),gs=Gn(Ee),Et=sa(Ee),ae=Fo(ro(Rt),lo(Zi,zi,et,Xi,tt,ue,Yi,Ie,H,_e,fe,Re,rt),Ae,Rn(Ot,tt,ue,H,je,fe),Ce,st,le,an(et,Ot,ue,H,je,Q,fe,K),dn(vs,ue,ie),Cs,Q,Ar,wr,gs,K,Et),Ki=ho(ae,Hi,Ce,Ns,Q,K);var _r=new WeakSet,hs=ta(Ee),ys=Jo(new Uint32Array(1)),Sr=os(ys,Ce),Or=ns(ys),Qi=No(_r,Ae,le,hs,ke,Qa(hs),Sr,Or);var Yt=fo(me),As=ja(yr,Le,Re),be=Yo(As),ft=oa(Yt,Ae,ls,ps,ds,zt,Cr,Xt,ms,as(pt),gr),Pe=qa(On(Le),As),$i=go(be,ft,H,Pe,pe),Oe=ko(oo(kt),vs,St,Do,he.createCancelAndHoldAutomationEvent,he.createCancelScheduledValuesAutomationEvent,he.createExponentialRampToValueAutomationEvent,he.createLinearRampToValueAutomationEvent,he.createSetTargetAutomationEvent,he.createSetValueAutomationEvent,he.createSetValueCurveAutomationEvent,dt,vr),Ji=Co(ae,$i,Oe,J,ft,Q,K,ze);var ec=Io(ae,Mo,Ce,J,aa(me,pt),Q,K,pe),tc=qo(be,fr,H,Pe,pe),Xe=Xa(xs),rc=Go(ae,Oe,tc,st,fr,Q,K,Xe),Ge=$n(_e,wr),oc=ss(J,Ge),qe=fa(dt,oc),nc=Zo(qe,H,pe),ac=jo(ae,nc,qe,Q,K),sc=Xo(ut,H,pe),ic=zo(ae,sc,ut,Q,K,cs),cc=xa(Yt,ft,me,Ge),mt=ha(Yt,Ae,cc,zt,Xt),uc=$o(be,mt,H,Pe,pe),lc=Qo(ae,Oe,uc,mt,Q,K,ze),ws=Na(le,pt),pc=tn(ws,H,pe),dc=en(ae,pc,ws,Q,K,Xe),fc=cn(be,mr,H,Pe,pe),mc=sn(ae,Oe,fc,mr,Q,K,Xe),_s=va(le),hc=hn(be,_s,H,Pe,pe),xc=mn(ae,Oe,hc,_s,le,Q,K,Xe),Nc=An(be,me,H,Pe,pe),vc=yn(ae,Oe,Nc,me,Q,K),Cc=ya(st,J,lt,le),Ht=Za(Ae,me,lt,Ja(me,ke)),gc=Fn(ft,H,ke,pe,Ht),yc=Ca(Cc),Ac=Pn(ae,yc,gc,Q,K,Xe),wc=Eo(Oe,qe,mt,lt,le,xr,K,pt),Ss=new WeakMap,Tr=Kn(ec,wc,Cs,K,Ss,ze),Os=Ta(Yt,Ae,zt,Cr,Xt,gr),_c=Wa(be,Os,H,Pe,pe),Sc=Da(ae,Oe,Os,_c,Q,K,ze),Ts=Ko(ft),Oc=Ra(Ts,J,me,Nr,Ge),Kt=Fa(Ts,J,Oc,Nr,Ge,dt,pt),Tc=Ma(et,J,qe,me,lt,Kt,le,tt,xr,Ge),Is=Ia(Tc),Ic=Va(be,qe,mt,me,Is,H,ke,Pe,pe,Ht),Mc=La(ae,Oe,Is,Ic,Q,K,Xe),Ec=Ea(Ce),bc=Ba(Ec,Q,new WeakSet,us),Pc=Pa(qe,ut,me,Kt,le,Ge),Ms=ba(Pc,le),Fc=Ka(be,Ms,H,Pe,pe),Rc=Ha(ae,Oe,Ms,Fc,Q,K),kc=ts(Kt,H,pe),Dc=es(ae,J,Kt,kc,Q,K,Xe),Es=jn(Ee),Ir=Cn(Ee),bs=new WeakMap,Wc=Mn(bs,ke),Lc=Es?uo(Ae,le,Nn(Ee),Ir,gn(eo),Q,Wc,K,Et,new WeakMap,new WeakMap,$a(Et,ke),Ee):void 0,Vc=qn(Ar,K),Bc=nn(_r,Ae,on,xn,new WeakSet,Q,Vc,$e,Se,Sr,Or),Ps=Bo(Lc,Ki,Qi,Ji,rc,ac,ic,lc,dc,Bc,mc,xc,vc,Ac,Tr,Sc,Mc,bc,Rc,Dc),Gc=Zn(ae,Aa,Q,K),qc=zn(ae,wa,Q,K),Uc=Xn(ae,_a,Q,K),jc=Sa(J,K),Zc=Yn(ae,jc,Q),RM=To(Ps,J,le,hr,Gc,qc,Uc,Zc,dt);var Mr=En(Ss),zc=mo(Mr),Fs=Ho(Ce),Xc=ln(Mr),Rs=fn(Ce),ks=new WeakMap,Yc=wn(ks,ie),Hc=da(Fs,Ce,J,qe,ut,mt,me,lt,le,Rs,Ir,Yc,Ge),Kc=ca(J,Hc,me,le,Ge),Qc=Vo(be,Fs,ft,qe,ut,mt,me,Xc,Rs,Ir,H,Et,ke,Pe,pe,Ht),$c=Tn(bs),Jc=za(ks),kM=Es?Wo(zc,ae,Oe,Qc,Kc,ue,$c,Q,K,Et,is,Jc,fs,ze):void 0;var DM=Hn(J,le,hr,Tr,dt);var Ds=rn(le,ke),Ws=Ya(_r,Ae,yr,Mr,Ht,$e,Sr,Or),WM=Qn(Ae,J,Ds,Tr,Ws);var Ls=ka(Ps,Ae,J,Ds,Ws);var LM=kn(Qe,Ar),VM=Dn(Ke,wr),BM=Wn(St,gs),GM=Ln(Qe,K);var Er=(e,r,t)=>{let o=new Ls(e.numberOfChannels,Math.round(t*e.sampleRate),e.sampleRate),n=o.createBiquadFilter(),s=o.createBufferSource();return n.frequency.value=240,n.type="lowpass",s.buffer=e,s.connect(n).connect(o.destination),s.start(0,r,t),o.startRendering().then(u=>{let a=u.getChannelData(0),c=u.sampleRate;return{channelData:a,sampleRate:c}})};var eu=Vr({analyze:({call:e})=>async(...r)=>{var t;let[o,n,s]=r,u=typeof n=="number"?n:0,a=typeof s=="number"?s:o.duration-u,{channelData:c,sampleRate:i}=await Er(o,u,a),l=typeof n=="object"?n:typeof s=="object"?s:(t=r[3])!==null&&t!==void 0?t:null;return e("analyze",{channelData:c,sampleRate:i,...l===null?l:{tempoSettings:l}},[c.buffer])},guess:({call:e})=>async(...r)=>{var t;let[o,n,s]=r,u=typeof n=="number"?n:0,a=typeof s=="number"?s:o.duration-u,{channelData:c,sampleRate:i}=await Er(o,u,a),l=typeof n=="object"?n:typeof s=="object"?s:(t=r[3])!==null&&t!==void 0?t:null;return e("guess",{channelData:c,sampleRate:i,...l===null?l:{tempoSettings:l}},[c.buffer])}}),Vs=e=>{let r=new Worker(e);return eu(r)};var Bs=(e,r)=>{let t=null;return()=>{if(t!==null)return t;let o=new Blob([r],{type:"application/javascript; charset=utf-8"}),n=URL.createObjectURL(o);return t=e(n),setTimeout(()=>URL.revokeObjectURL(n)),t}};var Gs=`(()=>{var e={455(e,t){!function(e){"use strict";var t=function(e){return function(t){var r=e(t);return t.add(r),r}},r=function(e){return function(t,r){return e.set(t,r),r}},n=void 0===Number.MAX_SAFE_INTEGER?9007199254740991:Number.MAX_SAFE_INTEGER,o=536870912,s=2*o,a=function(e,t){return function(r){var a=t.get(r),c=void 0===a?r.size:a<s?a+1:0;if(!r.has(c))return e(r,c);if(r.size<o){for(;r.has(c);)c=Math.floor(Math.random()*s);return e(r,c)}if(r.size>n)throw new Error("Congratulations, you created a collection of unique numbers which uses all available integers!");for(;r.has(c);)c=Math.floor(Math.random()*n);return e(r,c)}},c=new WeakMap,i=r(c),u=a(i,c),l=t(u);e.addUniqueNumber=l,e.generateUniqueNumber=u}(t)}};const t={};function r(n){const o=t[n];if(void 0!==o)return o.exports;const s=t[n]={exports:{}};return e[n].call(s.exports,s,s.exports,r),s.exports}(()=>{"use strict";const e=-32603,t=-32602,n=-32601,o=(e,t)=>Object.assign(new Error(e),{status:t}),s=t=>o('The handler of the method called "'.concat(t,'" returned an unexpected result.'),e),a=(t,r)=>async({data:{id:a,method:c,params:i}})=>{const u=r[c];try{if(void 0===u)throw(e=>o('The requested method called "'.concat(e,'" is not supported.'),n))(c);const r=void 0===i?u():u(i);if(void 0===r)throw(t=>o('The handler of the method called "'.concat(t,'" returned no required result.'),e))(c);const l=r instanceof Promise?await r:r;if(null===a){if(void 0!==l.result)throw s(c)}else{if(void 0===l.result)throw s(c);const{result:e,transferables:r=[]}=l;t.postMessage({id:a,result:e},r)}}catch(e){const{message:r,status:n=-32603}=e;t.postMessage({error:{code:n,message:r},id:a})}};var c=r(455);const i=new Map,u=(e,r,n)=>({...r,connect:({port:t})=>{t.start();const n=e(t,r),o=(0,c.generateUniqueNumber)(i);return i.set(o,()=>{n(),t.close(),i.delete(o)}),{result:o}},disconnect:({portId:e})=>{const r=i.get(e);if(void 0===r)throw(e=>o('The specified parameter called "portId" with the given value "'.concat(e,'" does not identify a port connected to this worker.'),t))(e);return r(),{result:null}},isSupported:async()=>{if(await new Promise(e=>{const t=new ArrayBuffer(0),{port1:r,port2:n}=new MessageChannel;r.onmessage=({data:t})=>e(null!==t),n.postMessage(t,[t])})){const e=n();return{result:e instanceof Promise?await e:e}}return{result:!1}}}),l=(e,t,r=()=>!0)=>{const n=u(l,t,r),o=a(e,n);return e.addEventListener("message",o),()=>e.removeEventListener("message",o)},h=(e,t,r)=>{const n=e.length,o=[];let s=!1;for(let a=0;a<n;a+=1)e[a]>t?s=!0:s&&(s=!1,o.push(a-1),a+=r/4-1);return s&&o.push(n-1),o},d=(e,t,r)=>{const n=(e=>{let t=0;const r=e.length;for(let n=0;n<r;n+=1)e[n]>t&&(t=e[n]);return t})(e),o=.3*n;let s=[],a=n-.05*n;if(n>.25)for(;s.length<30&&a>=o;)s=h(e,a,t),a-=.05*n;const c=(e=>{const t=[];return e.forEach((r,n)=>{const o=Math.min(e.length-n,10);for(let s=1;s<o;s+=1){const o=e[n+s]-r;t.some(e=>e.interval===o&&(e.peaks.push(r),!0))||t.push({interval:o,peaks:[r]})}}),t})(s),i=((e,t,r={})=>{var n,o;const s=Math.max(0,null!==(n=r.maxTempo)&&void 0!==n?n:180),a=Math.max(0,null!==(o=r.minTempo)&&void 0!==o?o:90),c=[];return e.forEach(e=>{let r=60/(e.interval/t);for(;r<a;)r*=2;for(;r>s;)r/=2;if(r<a)return;let n=!1,o=e.peaks.length;c.forEach(t=>{if(t.tempo===r&&(t.score+=e.peaks.length,t.peaks=[...t.peaks,...e.peaks],n=!0),t.tempo>r-.5&&t.tempo<r+.5){const n=2*Math.abs(t.tempo-r);o+=(1-n)*t.peaks.length,t.score+=(1-n)*e.peaks.length}}),n||c.push({peaks:e.peaks,score:o,tempo:r})}),c})(c,t,r);return i.sort((e,t)=>t.score-e.score),i},p=(e,t,r)=>{const n=d(e,t,r);if(0===n.length)throw new Error("The given channelData does not contain any detectable beats.");return n[0].tempo},f=(e,t,r)=>{const n=d(e,t,r);if(0===n.length)throw new Error("The given channelData does not contain any detectable beats.");const{peaks:o,tempo:s}=n[0],a=Math.round(s),c=60/a;o.sort((e,t)=>e-t);let i=o[0]/t;for(;i>c;)i-=c;return{bpm:a,offset:i,tempo:s}};l(self,{analyze:({channelData:e,sampleRate:t,tempoSettings:r})=>({result:p(e,t,r)}),guess:({channelData:e,sampleRate:t,tempoSettings:r})=>({result:f(e,t,r)})})})()})();`;var tu=Bs(Vs,Gs);var qs=(...e)=>tu().guess(...e);return Js(ru);})();
    return zzBeatDetector;
  }
})();

// ==UserScript==
// @name         zig~zag MIDI clock
// @namespace    karomm
// @version      1.1.1
// @description  A Tampermonkey userscript for zig-zag.fm (https://www.zig-zag.fm/) that sends a MIDI clock to external instruments, along with the root note of the track currently playing.
// @match        https://zig-zag.fm/*
// @match        https://www.zig-zag.fm/*
// @require      https://raw.githubusercontent.com/arthurquet/zig-zag-midi-clock-mod/main/vendor/web-audio-beat-detector.min.js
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
      #zz-manual~label.auto{gap:4px}
      #zz-manual~label span{min-width:5ch}
      #zz-clock #zz-manual{width:0;padding:3px 4px;appearance:textfield}
      #zz-manual::-webkit-inner-spin-button{appearance:none}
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
    <div class="row"><span>bpm</span><input id="zz-manual" type="number" min="40" max="666" step="0.1"><label class="auto"><input id="zz-auto" type="checkbox">auto</label><label class="auto" title="Guess the BPM from the tab audio when none is listed"><input id="zz-guess" type="checkbox"><span id="zz-guesstext">guess</span></label></div>
    <hr>
    <details id="zz-rootbox"><summary>root note</summary>
    <label class="row"><input id="zz-note" type="checkbox">send note</label>
    <div class="row"><span>key</span><select id="zz-key"><option value="">—</option>${NAMES.map((n, i) => `<option value="${i}">${n}</option>`).join('')}</select><label class="auto"><input id="zz-keyauto" type="checkbox">auto</label></div>
    </details>
    <hr>
    <details id="zz-advbox"><summary>advanced</summary>
      <div class="row"><span>midi channel</span><input id="zz-channel" type="number" min="1" max="16" step="1"></div>
      <div class="row"><span>octave</span><input id="zz-octave" type="number" min="0" max="6" step="1"></div>
      <div class="row"><span>transpose</span><input id="zz-transpose" type="number" min="-12" max="12" step="1"></div>
      <div class="row"><span>latence ms</span><input id="zz-lat" type="number" step="5"></div>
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
    $('guesstext').textContent = text;
    clearTimeout(timers.guess);
    if (ms) timers.guess = setTimeout(() => { $('guesstext').textContent = 'guess'; }, ms);
  };

  const detector = () => (typeof zzBeatDetector === 'object' ? zzBeatDetector : null);

  function stopGuess() {
    guessing = false;
    guessed = null;
    capture?.getTracks().forEach(t => t.stop());
    capture = null;
    guessLabel('guess');
    render();
  }

  async function startGuess() {
    if (!detector() || !navigator.mediaDevices?.getDisplayMedia) {
      stopGuess();
      return guessLabel('n/a', 3000);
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
})();

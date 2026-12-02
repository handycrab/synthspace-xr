const $ = id => document.getElementById(id);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const fmt = v => Math.abs(v) >= 100 ? Math.round(v).toString() : Number(v).toFixed(2);
let ac, master, limiter, midi, THREE, renderer, scene, camera, session;
let panels = [], controllers = [], desktopBindings = [], focusedPanel = null, learnTarget = null;
let route = 'A', split = 60, masterLevel = 0.72;
let xyState = { x: 0.5, y: 0.5, xTarget: null, yTarget: null };
let controllerProfile = 'rockjam';
let routeMap = new Map();
let ccBindings = new Map();
let panelId = 0;

const routeNames = { A: 'A only', B: 'B only', LAYER: 'Layer A+B', SPLIT: 'Split A/B' };
const controllerProfiles = { rockjam: 'RockJam RJMK25', generic: 'Generic MIDI' };
const rockjamDefaults = {
  70: { type: 'volume', inst: 0, label: 'Synth A volume' },
  71: { type: 'volume', inst: 1, label: 'Synth B volume' },
  72: { type: 'param', inst: 0, key: 'depth', label: 'Synth A FM depth' },
  73: { type: 'param', inst: 0, key: 'ratio', label: 'Synth A FM ratio' },
  74: { type: 'param', inst: 0, key: 'attack', label: 'Synth A attack' },
  75: { type: 'param', inst: 0, key: 'release', label: 'Synth A release' },
  76: { type: 'param', inst: 1, key: 'cutoff', label: 'Synth B cutoff' },
  77: { type: 'param', inst: 1, key: 'res', label: 'Synth B resonance' },
};

const specs = {
  fm: [
    ['depth', 'FM depth', 0, 8, 2.2],
    ['ratio', 'Ratio', 0.5, 8, 2],
    ['attack', 'Attack', 0.005, 1, 0.02],
    ['decay', 'Decay', 0.03, 2, 0.35],
    ['sustain', 'Sustain', 0, 1, 0.65],
    ['release', 'Release', 0.03, 2, 0.35],
  ],
  sub: [
    ['cutoff', 'Cutoff', 100, 10000, 2400],
    ['res', 'Resonance', 0.1, 15, 1],
    ['detune', 'Detune', 0, 35, 8],
    ['wave', 'Wave', 0, 2, 0],
    ['attack', 'Attack', 0.005, 1, 0.03],
    ['decay', 'Decay', 0.03, 2, 0.35],
    ['sustain', 'Sustain', 0, 1, 0.7],
    ['release', 'Release', 0.03, 2, 0.3],
  ],
};

const instruments = ['fm', 'sub'].map((type, i) => ({
  type,
  name: i ? 'Synth B / Analogue' : 'Synth A / FM',
  short: i ? 'B' : 'A',
  color: i ? '#ffb86b' : '#50e0d1',
  p: Object.fromEntries(specs[type].map(s => [s[0], s[4]])),
  volume: i ? 0.5 : 0.72,
  pan: 0,
  mute: false,
  solo: false,
  voices: new Map(),
  active: new Set(),
}));

function status(s) { $('status').textContent = s; }

function initAudio() {
  if (!ac) {
    ac = new AudioContext({ latencyHint: 'interactive' });
    master = ac.createGain();
    master.gain.value = masterLevel;
    limiter = ac.createDynamicsCompressor();
    limiter.threshold.value = -4;
    limiter.knee.value = 12;
    limiter.ratio.value = 10;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.08;
    master.connect(limiter).connect(ac.destination);
    for (const s of instruments) {
      s.bus = ac.createGain();
      s.panNode = ac.createStereoPanner();
      s.meter = ac.createAnalyser();
      s.meter.fftSize = 256;
      s.samples = new Float32Array(256);
      s.bus.connect(s.panNode).connect(s.meter).connect(master);
    }
    mix();
  }
  return ac.resume();
}

function mix() {
  if (!ac) return;
  const solo = instruments.some(s => s.solo);
  for (const s of instruments) {
    const gain = s.mute || (solo && !s.solo) ? 0 : s.volume;
    s.bus.gain.setTargetAtTime(gain, ac.currentTime, 0.015);
    s.panNode.pan.setTargetAtTime(s.pan, ac.currentTime, 0.015);
  }
  master.gain.setTargetAtTime(masterLevel, ac.currentTime, 0.015);
}

function release(inst, key, fast = false) {
  const v = inst.voices.get(key);
  if (!v) return;
  inst.voices.delete(key);
  const t = ac.currentTime;
  const r = fast ? 0.02 : inst.p.release;
  if (v.amp.gain.cancelAndHoldAtTime) v.amp.gain.cancelAndHoldAtTime(t);
  else {
    v.amp.gain.cancelScheduledValues(t);
    v.amp.gain.setValueAtTime(v.amp.gain.value, t);
  }
  v.amp.gain.setTargetAtTime(0, t, r / 4);
  for (const o of v.oscs) { try { o.stop(t + r + 0.05); } catch {} }
}

function note(inst, key, n, vel) {
  release(inst, key, true);
  if (inst.active.size >= 16) {
    const old = inst.voices.keys().next().value;
    if (old !== undefined) release(inst, old, true);
  }
  const t = ac.currentTime, f = 440 * 2 ** ((n - 69) / 12), p = inst.p;
  const amp = ac.createGain();
  amp.gain.setValueAtTime(0, t);
  const peak = 0.16 * (vel / 127);
  amp.gain.linearRampToValueAtTime(peak, t + p.attack);
  amp.gain.setTargetAtTime(peak * p.sustain, t + p.attack, p.decay / 4);
  amp.connect(inst.bus);
  const oscs = [];
  const voice = { amp, oscs, f };
  if (inst.type === 'fm') {
    const carrier = ac.createOscillator();
    const mod = ac.createOscillator();
    const modGain = ac.createGain();
    carrier.frequency.value = f;
    mod.frequency.value = f * p.ratio;
    modGain.gain.value = f * p.depth;
    mod.connect(modGain).connect(carrier.frequency);
    carrier.connect(amp);
    oscs.push(carrier, mod);
    voice.mod = mod; voice.modGain = modGain;
  } else {
    const filter = ac.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = p.cutoff;
    filter.Q.value = p.res;
    filter.connect(amp);
    voice.filter = filter;
    for (const dir of [-1, 1]) {
      const o = ac.createOscillator();
      o.type = ['sawtooth', 'square', 'triangle'][Math.round(p.wave)] || 'sawtooth';
      o.frequency.value = f;
      o.detune.value = dir * p.detune;
      o.connect(filter);
      oscs.push(o);
    }
  }
  inst.voices.set(key, voice);
  inst.active.add(voice);
  oscs[0].onended = () => {
    inst.active.delete(voice);
    try { amp.disconnect(); } catch {}
    for (const o of oscs) try { o.disconnect(); } catch {}
    try { voice.modGain?.disconnect(); } catch {}
    try { voice.filter?.disconnect(); } catch {}
  };
  oscs.forEach(o => o.start(t));
}

function noteTargetsFor(n) {
  switch (route) {
    case 'A': return [instruments[0]];
    case 'B': return [instruments[1]];
    case 'LAYER': return instruments;
    case 'SPLIT': return [instruments[n < split ? 0 : 1]];
  }
  return [instruments[0]];
}

function on(key, n, v) {
  if (!ac || ac.state !== 'running') return;
  off(key);
  const targets = noteTargetsFor(n);
  routeMap.set(key, targets);
  for (const inst of targets) note(inst, key, n, v);
}
function off(key) {
  for (const inst of routeMap.get(key) || []) release(inst, key);
  routeMap.delete(key);
}
function panic() {
  if (!ac) return;
  for (const inst of instruments) {
    for (const key of [...inst.voices.keys()]) release(inst, key, true);
    for (const v of inst.active) {
      try {
        v.amp.gain.cancelScheduledValues(ac.currentTime);
        v.amp.gain.setValueAtTime(0, ac.currentTime);
        v.oscs.forEach(o => o.stop(ac.currentTime + 0.01));
      } catch {}
    }
  }
  routeMap.clear();
}

function param(inst, key, value) {
  inst.p[key] = value;
  if (!ac) return;
  const t = ac.currentTime;
  for (const a of inst.voices.values()) {
    if (key === 'depth') a.modGain?.gain.setTargetAtTime(a.f * value, t, 0.015);
    if (key === 'ratio') a.mod?.frequency.setTargetAtTime(a.f * value, t, 0.015);
    if (key === 'cutoff') a.filter?.frequency.setTargetAtTime(value, t, 0.015);
    if (key === 'res') a.filter?.Q.setTargetAtTime(value, t, 0.015);
    if (key === 'detune') a.oscs.forEach((o, i) => o.detune.setTargetAtTime((i ? 1 : -1) * value, t, 0.015));
    if (key === 'wave') a.oscs.forEach(o => o.type = ['sawtooth', 'square', 'triangle'][Math.round(value)] || 'sawtooth');
  }
}

function makeTarget(kind, instIndex, key = null) {
  if (kind === 'param') {
    const inst = instruments[instIndex];
    const spec = specs[inst.type].find(s => s[0] === key);
    return {
      type: 'param', inst: instIndex, key,
      label: `${inst.short} ${spec[1]}`,
      min: spec[2], max: spec[3], step: key === 'wave' ? 1 : 0,
      get: () => instruments[instIndex].p[key],
      set: v => param(instruments[instIndex], key, key === 'wave' ? Math.round(v) : v),
    };
  }
  if (kind === 'volume') {
    return {
      type: 'volume', inst: instIndex, label: `${instruments[instIndex].short} Volume`,
      min: 0, max: 1, step: 0, get: () => instruments[instIndex].volume,
      set: v => { instruments[instIndex].volume = v; mix(); }
    };
  }
  if (kind === 'pan') {
    return {
      type: 'pan', inst: instIndex, label: `${instruments[instIndex].short} Pan`,
      min: -1, max: 1, step: 0, get: () => instruments[instIndex].pan,
      set: v => { instruments[instIndex].pan = v; mix(); }
    };
  }
  if (kind === 'master') {
    return { type: 'master', label: 'Master', min: 0, max: 1, step: 0, get: () => masterLevel, set: v => { masterLevel = v; mix(); } };
  }
  return null;
}

function normaliseTargetDescriptor(desc) {
  if (!desc) return null;
  return makeTarget(desc.type, desc.inst, desc.key);
}

function assignCC(cc, target) {
  ccBindings.set(cc, { type: target.type, inst: target.inst, key: target.key, label: target.label });
  status(`Mapped CC ${cc} → ${target.label}`);
  learnTarget = null;
  syncAll();
}

function applyCC(cc, value) {
  const desc = ccBindings.get(cc);
  if (!desc) return;
  const target = normaliseTargetDescriptor(desc);
  if (!target) return;
  const scaled = target.min + (value / 127) * (target.max - target.min);
  const v = target.step ? Math.round(scaled / target.step) * target.step : scaled;
  target.set(v);
}

function loadProfileDefaults(name = controllerProfile) {
  ccBindings.clear();
  if (name === 'rockjam') {
    for (const [cc, desc] of Object.entries(rockjamDefaults)) ccBindings.set(+cc, { ...desc });
    status('Loaded RockJam defaults. Rightmost two dials control Synth B cutoff and resonance.');
  } else {
    status('Generic MIDI profile selected. Use Learn to assign controls.');
  }
  syncAll();
}

function wireMidi() {
  const select = $('devices');
  const previous = select.value;
  select.replaceChildren(new Option('All MIDI inputs', 'all'));
  for (const input of midi.inputs.values()) {
    select.add(new Option(input.name, input.id));
    input.onmidimessage = e => {
      if (select.value !== 'all' && select.value !== input.id) return;
      const [cmd, d1, d2] = e.data;
      const key = `${input.id}:${cmd & 15}:${d1}`;
      if ((cmd & 240) === 144 && d2) on(key, d1, d2);
      else if ((cmd & 240) === 128 || ((cmd & 240) === 144 && !d2)) off(key);
      else if ((cmd & 240) === 176) {
        if (learnTarget && d1 >= 0 && d1 <= 127) assignCC(d1, learnTarget);
        else if ([120, 123].includes(d1)) panic();
        else applyCC(d1, d2);
      }
      syncAll();
    };
  }
  if ([...select.options].some(o => o.value === previous)) select.value = previous;
  status(`${ac.state} • ${midi.inputs.size} MIDI input(s) • ${routeNames[route]} • profile: ${controllerProfiles[controllerProfile]}`);
}

$('audio').onclick = async () => {
  try {
    await initAudio();
    try {
      midi = await navigator.requestMIDIAccess();
      midi.onstatechange = () => { panic(); wireMidi(); };
      wireMidi();
      if (!ccBindings.size) loadProfileDefaults(controllerProfile);
    } catch (e) {
      status('Audio ready; MIDI unavailable: ' + e.message);
    }
  } catch (e) {
    status(e.message);
  }
};
$('devices').onchange = panic;
$('panic').onclick = panic;

function setRoute(name) { route = name; status(`Routing: ${routeNames[route]}`); syncAll(); }
function armLearn(target) {
  learnTarget = target;
  status(`MIDI Learn armed for ${target.label}. Move a hardware control now.`);
  syncAll();
}
function assignAxis(axis, target) {
  xyState[axis + 'Target'] = target;
  status(`Assigned ${target.label} to XY ${axis.toUpperCase()} axis.`);
  syncAll();
}
function resetXY() {
  xyState.x = 0.5; xyState.y = 0.5; applyXY(); syncAll();
}
function applyXY() {
  for (const axis of ['x', 'y']) {
    const target = xyState[axis + 'Target'];
    if (!target) continue;
    const value = target.min + xyState[axis] * (target.max - target.min);
    target.set(target.step ? Math.round(value / target.step) * target.step : value);
  }
}

function button(label, action, opts = {}) { return { kind: 'button', label, action, ...opts }; }
function slider(label, target, opts = {}) { return { kind: 'slider', label, target, ...opts }; }
function knobSlot(cc) { return { kind: 'knobslot', cc }; }
function xypad() { return { kind: 'xypad' }; }

function getDefs() {
  return [
    {
      id: ++panelId, key: 'mixer', title: 'LIVE MIXER', color: '#92b7ff', width: 0.72,
      controls: [
        slider('Master', makeTarget('master')),
        button(() => `A mute ${instruments[0].mute ? 'ON' : 'off'}`, () => { instruments[0].mute = !instruments[0].mute; mix(); }, { accent: instruments[0].mute }),
        button(() => `A solo ${instruments[0].solo ? 'ON' : 'off'}`, () => { instruments[0].solo = !instruments[0].solo; mix(); }, { accent: instruments[0].solo }),
        slider('A volume', makeTarget('volume', 0)),
        slider('A pan', makeTarget('pan', 0)),
        button(() => `B mute ${instruments[1].mute ? 'ON' : 'off'}`, () => { instruments[1].mute = !instruments[1].mute; mix(); }, { accent: instruments[1].mute }),
        button(() => `B solo ${instruments[1].solo ? 'ON' : 'off'}`, () => { instruments[1].solo = !instruments[1].solo; mix(); }, { accent: instruments[1].solo }),
        slider('B volume', makeTarget('volume', 1)),
        slider('B pan', makeTarget('pan', 1)),
        button(() => `Route: ${routeNames[route]}`, () => {}, { routeRow: true }),
        slider('Split note', { min: 36, max: 84, step: 1, get: () => split, set: v => { split = Math.round(v); } }),
        button(() => 'PANIC', panic),
      ]
    },
    ...instruments.map((inst, i) => ({
      id: ++panelId, key: 'inst' + i, title: inst.name, color: inst.color, width: 0.66,
      controls: specs[inst.type].map(([key, label]) => slider(label, makeTarget('param', i, key), { allowLearn: true, allowXY: true }))
    })),
    {
      id: ++panelId, key: 'xy', title: 'XY PERFORMANCE PAD', color: '#dba8ff', width: 0.72,
      controls: [
        button(() => `X: ${xyState.xTarget ? xyState.xTarget.label : 'unassigned'}`, () => {}, { displayOnly: true }),
        button(() => `Y: ${xyState.yTarget ? xyState.yTarget.label : 'unassigned'}`, () => {}, { displayOnly: true }),
        xypad(),
        button(() => 'Reset XY', resetXY),
      ]
    },
    {
      id: ++panelId, key: 'learn', title: 'MIDI LEARN / CONTROLLER', color: '#ffd166', width: 0.74,
      controls: [
        button(() => `Profile: ${controllerProfiles[controllerProfile]}`, () => {
          controllerProfile = controllerProfile === 'rockjam' ? 'generic' : 'rockjam';
          loadProfileDefaults(controllerProfile);
        }),
        button(() => 'Load profile defaults', () => loadProfileDefaults(controllerProfile)),
        button(() => learnTarget ? `Learn armed: ${learnTarget.label}` : 'Learn idle', () => {}, { displayOnly: true }),
        ...[70,71,72,73,74,75,76,77].map(knobSlot)
      ]
    }
  ];
}

let defs = getDefs();

function renderDesktop() {
  const host = $('panels');
  host.innerHTML = '';
  desktopBindings = [];
  defs = getDefs();
  for (const d of defs) {
    const box = document.createElement('div');
    box.className = 'card';
    const h = document.createElement('h2');
    h.textContent = d.title;
    h.style.color = d.color;
    box.appendChild(h);

    if (d.key === 'mixer') {
      const routeWrap = document.createElement('div');
      routeWrap.className = 'route-buttons';
      for (const r of ['A', 'B', 'LAYER', 'SPLIT']) {
        const b = document.createElement('button');
        b.textContent = routeNames[r];
        b.onclick = () => setRoute(r);
        if (route === r) b.classList.add('active');
        routeWrap.appendChild(b);
      }
      box.appendChild(routeWrap);
    }

    for (const c of d.controls) {
      const row = document.createElement('div');
      row.className = 'row';
      if (c.kind === 'slider') {
        const lab = document.createElement('label');
        lab.textContent = c.label;
        const input = document.createElement('input');
        input.type = 'range';
        input.min = c.target.min; input.max = c.target.max;
        input.step = c.target.step || ((c.target.max - c.target.min) / 200);
        input.value = c.target.get();
        input.oninput = () => { c.target.set(+input.value); syncAll(); };
        const value = document.createElement('span'); value.className = 'value'; value.textContent = fmt(c.target.get());
        row.append(lab, input, value);
        if (c.allowXY) {
          const bx = document.createElement('button'); bx.className = 'assign'; bx.textContent = 'X'; bx.onclick = () => assignAxis('x', c.target);
          const by = document.createElement('button'); by.className = 'assign'; by.textContent = 'Y'; by.onclick = () => assignAxis('y', c.target);
          row.append(bx, by);
        }
        if (c.allowLearn) {
          const bl = document.createElement('button'); bl.className = 'assign'; bl.textContent = 'Learn'; bl.onclick = () => armLearn(c.target);
          row.append(bl);
          desktopBindings.push({ type: 'learnButton', button: bl, target: c.target });
        }
        desktopBindings.push({ type: 'slider', input, value, target: c.target });
      } else if (c.kind === 'button') {
        const b = document.createElement('button');
        b.textContent = c.label();
        if (c.displayOnly) b.disabled = true;
        b.onclick = () => { c.action(); syncAll(); };
        row.appendChild(b);
        desktopBindings.push({ type: 'button', button: b, config: c });
      } else if (c.kind === 'xypad') {
        const wrap = document.createElement('div'); wrap.style.width = '100%';
        const pad = document.createElement('div'); pad.className = 'xy-pad';
        const dot = document.createElement('div'); dot.className = 'xy-dot'; pad.appendChild(dot);
        const setFromEvent = e => {
          const rect = pad.getBoundingClientRect();
          xyState.x = clamp((e.clientX - rect.left) / rect.width, 0, 1);
          xyState.y = 1 - clamp((e.clientY - rect.top) / rect.height, 0, 1);
          applyXY(); syncAll();
        };
        pad.onpointerdown = e => { pad.setPointerCapture(e.pointerId); setFromEvent(e); };
        pad.onpointermove = e => { if (pad.hasPointerCapture(e.pointerId)) setFromEvent(e); };
        wrap.appendChild(pad); row.appendChild(wrap);
        desktopBindings.push({ type: 'xypad', pad, dot });
      } else if (c.kind === 'knobslot') {
        const wrap = document.createElement('div'); wrap.style.width = '100%';
        const grid = box.querySelector('.midi-grid') || (() => {
          const g = document.createElement('div'); g.className = 'midi-grid'; box.appendChild(g); return g;
        })();
        const card = document.createElement('div'); card.className = 'knob-card';
        card.innerHTML = `<div class="knob"></div><div class="cc">CC ${c.cc}</div><div class="bind"></div>`;
        grid.appendChild(card);
        desktopBindings.push({ type: 'knobslot', cc: c.cc, bind: card.querySelector('.bind') });
      }
      if (c.kind !== 'knobslot') box.appendChild(row);
    }
    if (d.key === 'learn') {
      const s = document.createElement('p');
      s.className = 'small';
      s.textContent = 'The RockJam profile auto-maps the far-right dials to cutoff and resonance. Use Learn to override any mapping.';
      box.appendChild(s);
    }
    host.appendChild(box);
  }
  renderKeys();
  syncAll();
}

function renderKeys() {
  const host = $('keys');
  if (host.childElementCount) return;
  for (let n = 60; n < 73; n++) {
    const b = document.createElement('button');
    b.textContent = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][n % 12];
    b.onpointerdown = async e => { b.setPointerCapture(e.pointerId); await initAudio(); if (b.hasPointerCapture(e.pointerId)) on('screen' + n, n, 100); };
    b.onpointerup = b.onpointercancel = b.onlostpointercapture = () => off('screen' + n);
    host.appendChild(b);
  }
}

function syncAll() {
  for (const b of desktopBindings) {
    if (b.type === 'slider') { b.input.value = b.target.get(); b.value.textContent = fmt(b.target.get()); }
    if (b.type === 'button') b.button.textContent = b.config.label();
    if (b.type === 'xypad') {
      b.dot.style.left = (xyState.x * 100) + '%';
      b.dot.style.top = ((1 - xyState.y) * 100) + '%';
    }
    if (b.type === 'learnButton') b.button.classList.toggle('learn-armed', learnTarget && b.target.label === learnTarget.label);
    if (b.type === 'knobslot') b.bind.textContent = ccBindings.get(b.cc)?.label || 'unassigned';
  }
  if (renderer) panels.forEach(p => p.tex.needsUpdate = true);
}

renderDesktop();
loadProfileDefaults('rockjam');

async function setupXR() {
  if (renderer) return;
  THREE = await import('https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js');
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(70, 1, 0.01, 100);
  renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local');
  renderer.setClearColor(0x000000, 0);
  renderer.setSize(1, 1);
  renderer.domElement.className = 'xr';
  document.body.append(renderer.domElement);

  defs = getDefs();
  const starts = [
    [0, -0.05, -1.15, 0], [-0.85, -0.12, -1.18, 0.26], [0.85, -0.12, -1.18, -0.26],
    [-0.62, 0.52, -1.25, 0.18], [0.62, 0.52, -1.25, -0.18]
  ];

  defs.forEach((d, i) => {
    const cv = document.createElement('canvas');
    cv.width = 880;
    cv.height = d.key === 'xy' ? 620 : (d.key === 'learn' ? 730 : 120 + 72 * d.controls.length);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    const w = d.width || 0.68, h = w * cv.height / cv.width;
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide })
    );
    const [x, y, z, ry] = starts[i] || [0, 0, -1.2, 0];
    mesh.position.set(x, y, z); mesh.rotation.y = ry;
    scene.add(mesh);
    const home = { pos: mesh.position.clone(), quat: mesh.quaternion.clone(), scale: mesh.scale.clone() };
    panels.push({ d, cv, tex, mesh, w, h, home, targetPos: mesh.position.clone(), targetQuat: mesh.quaternion.clone(), targetScale: mesh.scale.clone() });
  });

  for (let i = 0; i < 2; i++) {
    const c = renderer.xr.getController(i);
    scene.add(c);
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -2)]),
      new THREE.LineBasicMaterial({ color: 0x9cefff, transparent: true, opacity: 0.7 })
    );
    c.add(line);
    const state = { c, line, drag: null, lastTime: 0, lastPanel: null };
    controllers.push(state);
    c.addEventListener('selectstart', () => startSelect(state));
    c.addEventListener('selectend', () => { state.drag = null; syncAll(); });
    c.addEventListener('disconnected', () => state.drag = null);
  }
}

function drawHeader(x, cv, d) {
  x.fillStyle = 'rgba(12,23,35,.96)'; x.fillRect(0, 0, cv.width, cv.height);
  x.strokeStyle = d.color; x.lineWidth = 5; x.strokeRect(2, 2, cv.width - 4, cv.height - 4);
  x.fillStyle = d.color; x.font = 'bold 32px system-ui'; x.fillText(d.title, 22, 42);
  x.fillStyle = '#c7d8e7'; x.font = '20px system-ui'; x.fillText('Grab header to move • double-trigger to focus', 22, 74);
  ['−', '+'].forEach((s, i) => {
    x.fillStyle = '#33495f'; x.fillRect(720 + i * 70, 12, 58, 58);
    x.fillStyle = '#fff'; x.font = '40px system-ui'; x.fillText(s, 741 + i * 70, 52);
  });
}

function drawSliderRow(x, c, y, color) {
  x.fillStyle = '#dceaff'; x.font = '23px system-ui'; x.fillText(c.label, 22, y + 34);
  const v = c.target.get();
  const p = (v - c.target.min) / (c.target.max - c.target.min);
  x.fillStyle = '#314356'; x.fillRect(250, y + 14, 300, 26);
  x.fillStyle = color; x.fillRect(250, y + 14, 300 * p, 26);
  x.fillStyle = '#fff'; x.fillRect(245 + 300 * p, y + 8, 10, 38);
  x.fillStyle = '#fff'; x.font = '20px system-ui'; x.fillText(fmt(v), 565, y + 33);
  if (c.allowXY) {
    [['X', 635], ['Y', 685]].forEach(([t, left]) => { x.fillStyle = '#2e4358'; x.fillRect(left, y + 8, 38, 38); x.fillStyle = '#fff'; x.fillText(t, left + 12, y + 33); });
  }
  if (c.allowLearn) {
    x.fillStyle = learnTarget && learnTarget.label === c.target.label ? '#6d5914' : '#2e4358';
    x.fillRect(735, y + 8, 110, 38); x.fillStyle = '#fff'; x.fillText('LEARN', 748, y + 33);
  }
}

function drawButtonRow(x, c, y) {
  x.fillStyle = c.displayOnly ? '#31414d' : '#263e51';
  x.fillRect(18, y, 826, 50);
  x.fillStyle = '#fff'; x.font = '22px system-ui'; x.fillText(c.label(), 33, y + 33);
  if (c.routeRow) {
    const buttons = ['A', 'B', 'LAYER', 'SPLIT'];
    buttons.forEach((r, i) => {
      x.fillStyle = route === r ? '#6a5925' : '#33495f';
      x.fillRect(22 + i * 205, y + 58, 190, 44);
      x.fillStyle = '#fff'; x.fillText(routeNames[r], 35 + i * 205, y + 88);
    });
  }
}

function drawXYPad(x, y) {
  const left = 78, top = y + 18, size = 420;
  x.fillStyle = '#1a2937'; x.fillRect(left, top, size, size);
  x.strokeStyle = '#5a7c95'; x.strokeRect(left, top, size, size);
  x.strokeStyle = 'rgba(255,255,255,.12)';
  for (let i = 1; i < 4; i++) {
    const p = left + (size / 4) * i;
    const q = top + (size / 4) * i;
    x.beginPath(); x.moveTo(p, top); x.lineTo(p, top + size); x.stroke();
    x.beginPath(); x.moveTo(left, q); x.lineTo(left + size, q); x.stroke();
  }
  x.strokeStyle = '#92b7ff'; x.strokeRect(left - 1, top - 1, size + 2, size + 2);
  const dotX = left + xyState.x * size;
  const dotY = top + (1 - xyState.y) * size;
  x.fillStyle = '#fff'; x.beginPath(); x.arc(dotX, dotY, 13, 0, Math.PI * 2); x.fill();
  x.strokeStyle = '#7cc5ff'; x.lineWidth = 4; x.stroke(); x.lineWidth = 1;
  x.fillStyle = '#dceaff'; x.font = '22px system-ui';
  x.fillText('Drag the point. X and Y can control parameters from different synths.', 22, y + 478);
  x.fillText(`X target: ${xyState.xTarget ? xyState.xTarget.label : 'unassigned'}`, 535, y + 88);
  x.fillText(`Y target: ${xyState.yTarget ? xyState.yTarget.label : 'unassigned'}`, 535, y + 126);
  x.fillText(`X value: ${(xyState.x * 100).toFixed(0)}%`, 535, y + 196);
  x.fillText(`Y value: ${(xyState.y * 100).toFixed(0)}%`, 535, y + 234);
}

function drawKnobSlot(x, cc, y) {
  const col = (cc - 70) % 4, row = Math.floor((cc - 70) / 4);
  const left = 24 + col * 210, top = y + row * 180;
  x.fillStyle = '#263746'; x.fillRect(left, top, 190, 160);
  x.strokeStyle = '#506b82'; x.strokeRect(left, top, 190, 160);
  x.fillStyle = '#dceaff'; x.font = '22px system-ui'; x.fillText(`CC ${cc}`, left + 18, top + 28);
  x.beginPath(); x.arc(left + 52, top + 74, 26, 0, Math.PI * 2); x.fillStyle = '#93a5b8'; x.fill();
  x.strokeStyle = '#202f3d'; x.lineWidth = 5; x.stroke(); x.lineWidth = 1;
  x.beginPath(); x.moveTo(left + 52, top + 74); x.lineTo(left + 52, top + 50); x.strokeStyle = '#102030'; x.lineWidth = 4; x.stroke(); x.lineWidth = 1;
  const label = ccBindings.get(cc)?.label || 'unassigned';
  x.fillStyle = '#fff'; x.font = '18px system-ui';
  wrapText(x, label, left + 92, top + 60, 84, 20);
}

function wrapText(x, text, left, top, width, lineH) {
  const words = text.split(' '); let line = '', y = top;
  for (const w of words) {
    const test = line ? line + ' ' + w : w;
    if (x.measureText(test).width > width && line) { x.fillText(line, left, y); y += lineH; line = w; }
    else line = test;
  }
  if (line) x.fillText(line, left, y);
}

function paint(panel) {
  const { cv, d, tex } = panel;
  const x = cv.getContext('2d'); x.clearRect(0, 0, cv.width, cv.height);
  drawHeader(x, cv, d);
  if (d.key === 'learn') {
    x.fillStyle = '#cce1ef'; x.font = '22px system-ui';
    x.fillText('The RockJam profile preloads the far-right dials with cutoff and resonance.', 22, 114);
  }
  let y = 106;
  for (const c of d.controls) {
    if (c.kind === 'slider') { drawSliderRow(x, c, y, d.color); y += 72; }
    else if (c.kind === 'button') {
      drawButtonRow(x, c, y); y += c.routeRow ? 116 : 62;
    }
    else if (c.kind === 'xypad') { drawXYPad(x, y); y += 510; }
    else if (c.kind === 'knobslot') {
      if (c.cc === 70) y += 12;
      drawKnobSlot(x, c.cc, y);
      if (c.cc === 73) y += 180;
    }
  }
  tex.needsUpdate = true;
}

function ray(state) {
  const r = new THREE.Raycaster();
  r.ray.origin.setFromMatrixPosition(state.c.matrixWorld);
  r.ray.direction.set(0, 0, -1).transformDirection(state.c.matrixWorld);
  return r;
}
function hit(state) { return ray(state).intersectObjects(panels.map(p => p.mesh), false)[0]; }
function coords(h, p) { return [h.uv.x * p.cv.width, (1 - h.uv.y) * p.cv.height]; }

function toggleFocus(panel) {
  if (!camera) return;
  if (focusedPanel === panel) {
    focusedPanel = null;
    panels.forEach(p => {
      p.targetPos.copy(p.home.pos); p.targetQuat.copy(p.home.quat); p.targetScale.copy(p.home.scale);
    });
    status('Studio layout restored.');
    return;
  }
  focusedPanel = panel;
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).normalize();
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion).normalize();
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).normalize();
  const center = camera.position.clone().add(forward.clone().multiplyScalar(0.7)).add(up.clone().multiplyScalar(-0.02));
  panel.targetPos.copy(center);
  panel.targetQuat.copy(camera.quaternion);
  panel.targetScale.setScalar(1.18);
  const others = panels.filter(p => p !== panel);
  others.forEach((p, i) => {
    const side = i % 2 === 0 ? -1 : 1;
    const depth = 0.95 + Math.floor(i / 2) * 0.18;
    p.targetPos.copy(camera.position).add(forward.clone().multiplyScalar(depth)).add(right.clone().multiplyScalar(side * 0.78)).add(up.clone().multiplyScalar(0.28 - Math.floor(i / 2) * 0.35));
    const lookAt = new THREE.Matrix4().lookAt(p.targetPos, camera.position, new THREE.Vector3(0, 1, 0));
    p.targetQuat.setFromRotationMatrix(lookAt).invert();
    p.targetScale.setScalar(0.78);
  });
  status(`Focused ${panel.d.title}. Double-trigger again to restore.`);
}

function handleControlActivation(panel, x, y) {
  const d = panel.d;
  if (y < 90) {
    if (x >= 720 && x <= 848) {
      const factor = x >= 790 ? 1.12 : 1 / 1.12;
      panel.mesh.scale.multiplyScalar(factor);
      panel.targetScale.copy(panel.mesh.scale);
      panel.home.scale.copy(panel.mesh.scale);
    }
    return { move: x < 700 };
  }

  let rowY = 106;
  for (const c of d.controls) {
    if (c.kind === 'slider') {
      if (y >= rowY && y <= rowY + 58) {
        if (c.allowXY && x >= 635 && x <= 723) {
          if (x < 675) assignAxis('x', c.target); else assignAxis('y', c.target);
          return {};
        }
        if (c.allowLearn && x >= 735 && x <= 845) { armLearn(c.target); return {}; }
        if (x >= 250 && x <= 550) {
          const value = c.target.min + ((x - 250) / 300) * (c.target.max - c.target.min);
          c.target.set(c.target.step ? Math.round(value / c.target.step) * c.target.step : value);
          return { slider: c };
        }
      }
      rowY += 72;
    } else if (c.kind === 'button') {
      if (c.routeRow) {
        if (y >= rowY + 58 && y <= rowY + 102) {
          const idx = Math.floor((x - 22) / 205);
          const arr = ['A', 'B', 'LAYER', 'SPLIT'];
          if (idx >= 0 && idx < 4) setRoute(arr[idx]);
          return {};
        }
      }
      if (y >= rowY && y <= rowY + 50 && !c.displayOnly) { c.action(); return {}; }
      rowY += c.routeRow ? 116 : 62;
    } else if (c.kind === 'xypad') {
      const left = 78, top = rowY + 18, size = 420;
      if (x >= left && x <= left + size && y >= top && y <= top + size) {
        xyState.x = clamp((x - left) / size, 0, 1);
        xyState.y = 1 - clamp((y - top) / size, 0, 1);
        applyXY();
        return { xypad: true };
      }
      rowY += 510;
    } else if (c.kind === 'knobslot') {
      if (c.cc === 70) rowY += 12;
      if (c.cc === 73) rowY += 180;
    }
  }
  return {};
}

function startSelect(state) {
  const h = hit(state);
  if (!h) return;
  const panel = panels.find(p => p.mesh === h.object);
  const [x, y] = coords(h, panel);
  const now = performance.now();
  if (state.lastPanel === panel && now - state.lastTime < 340) {
    toggleFocus(panel);
    state.lastTime = 0; state.lastPanel = null;
    return;
  }
  state.lastTime = now; state.lastPanel = panel;
  const act = handleControlActivation(panel, x, y);
  if (act.move) {
    const inv = new THREE.Matrix4().copy(state.c.matrixWorld).invert();
    state.drag = { move: true, panel, offset: inv.multiply(panel.mesh.matrixWorld.clone()) };
  } else if (act.slider) {
    state.drag = { panel, slider: act.slider };
  } else if (act.xypad) {
    state.drag = { panel, xypad: true };
  }
  syncAll();
}

function updateController(state) {
  const h = hit(state);
  state.line.scale.z = (h ? h.distance : 2) / 2;
  if (!state.drag) return;
  const { panel, move, offset, slider, xypad } = state.drag;
  if (move) {
    const mat = state.c.matrixWorld.clone().multiply(offset);
    mat.decompose(panel.mesh.position, panel.mesh.quaternion, panel.mesh.scale);
    panel.targetPos.copy(panel.mesh.position); panel.targetQuat.copy(panel.mesh.quaternion); panel.targetScale.copy(panel.mesh.scale);
    panel.home.pos.copy(panel.mesh.position); panel.home.quat.copy(panel.mesh.quaternion); panel.home.scale.copy(panel.mesh.scale);
  } else {
    const r = ray(state);
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(panel.mesh.quaternion);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, panel.mesh.position);
    const v = new THREE.Vector3();
    if (r.ray.intersectPlane(plane, v)) {
      panel.mesh.worldToLocal(v);
      const x = (v.x / panel.w + 0.5) * panel.cv.width;
      const y = (0.5 - v.y / panel.h) * panel.cv.height;
      if (slider) {
        const value = slider.target.min + clamp((x - 250) / 300, 0, 1) * (slider.target.max - slider.target.min);
        slider.target.set(slider.target.step ? Math.round(value / slider.target.step) * slider.target.step : value);
      }
      if (xypad) {
        const left = 78, top = 248, size = 420;
        xyState.x = clamp((x - left) / size, 0, 1);
        xyState.y = 1 - clamp((y - top) / size, 0, 1);
        applyXY();
      }
    }
  }
}

function animatePanels() {
  for (const p of panels) {
    p.mesh.position.lerp(p.targetPos, 0.16);
    p.mesh.quaternion.slerp(p.targetQuat, 0.16);
    p.mesh.scale.lerp(p.targetScale, 0.16);
    paint(p);
  }
}

$('ar').onclick = async () => {
  try {
    if (!navigator.xr || !await navigator.xr.isSessionSupported('immersive-ar')) throw Error('Immersive AR unavailable. Use the Quest browser over HTTPS.');
    await initAudio();
    await setupXR();
    session = await navigator.xr.requestSession('immersive-ar', { optionalFeatures: ['local-floor'] });
    session.addEventListener('end', () => { panic(); session = null; renderer.setAnimationLoop(null); focusedPanel = null; status('XR session ended.'); });
    await renderer.xr.setSession(session);
    renderer.setAnimationLoop(() => {
      scene.updateMatrixWorld(true);
      controllers.forEach(updateController);
      animatePanels();
      renderer.render(scene, camera);
    });
  } catch (e) {
    status('XR: ' + e.message + ' (if needed, press Enter mixed reality again)');
  }
};

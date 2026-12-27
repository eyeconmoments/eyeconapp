'use strict';
/* The TikTok buttons from the click to the timeline: the real panel and the real Premiere script, with stand-ins for Premiere and Google. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const talk = require('../panel/js/talk.js');

const SECOND = 254016000000;
const FRAME = 10594584000;   // 23.976 a second
const RATE = 48000;
const frames = (seconds) => Math.round(seconds * SECOND / FRAME) * FRAME;

/* What the camera heard: talking in these stretches, a noisy room in between. */
const TALKING = [[0.5, 3], [4, 6.5], [6.9, 9], [10.2, 13], [13.1, 14], [15, 19.5]];
function sample(t, talking = TALKING) {
  const noise = (Math.sin(t * 91234.567) * 43758.5453) % 1 * 0.006;
  return talking.some(([a, b]) => t >= a && t < b) ? Math.sin(2 * Math.PI * 220 * t) * 0.15 + noise : noise;
}
function wav(at, seconds) {
  const n = Math.round(seconds * RATE), out = Buffer.alloc(44 + n * 4);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 4, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(2, 22);
  out.writeUInt32LE(RATE, 24); out.writeUInt32LE(RATE * 4, 28); out.writeUInt16LE(4, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-32768, Math.min(32767, Math.round(at(i / RATE) * 32767)));
    out.writeInt16LE(v, 44 + i * 4); out.writeInt16LE(v, 46 + i * 4);
  }
  return out;
}

/*
 * A timeline like Rupon's: two cameras over one sound at 100 s, another video after an empty space, and music under
 * the first. linked: moving a picture takes its sound along. history: how many steps can be undone.
 */
function premiere(opts = {}) {
  const time = (t) => ({ ticks: String(t) });
  const coll = (list, count) => { const c = list.slice(); c[count] = list.length; return c; };
  let data = [
    { video: true, clips: [['ora', 100, 120, 7], ['ora2', 130, 140, 0]] }, { video: true, clips: [['red', 100, 120, 3], ['red2', 130, 140, 0]] },
    { video: false, clips: [['ora', 100, 120, 7], ['ora2', 130, 140, 0]] }, { video: false, clips: [['music', 95, 125, 0], ['song', 125, 145, 0]] }
  ].map((t) => ({ ...t, clips: t.clips.map(([node, from, to, inn]) => (opts.close && /2$/.test(node) ? [node, from - 9, to - 9, inn] : [node, from, to, inn])).map(([node, from, to, inn]) => ({ node, start: frames(from), end: frames(to), inn: frames(inn) })) }));
  // A shot on this track that stops two frames into the words at 104 s.
  if (opts.sliver !== undefined) { const c = data[opts.sliver].clips[0]; data[opts.sliver].clips[0] = { ...c, end: frames(104) + 2 * FRAME }; }
  const history = [], muted = {};
  const state = { head: 0, from: opts.marked === false ? -400000 : frames(100) / SECOND, to: frames(120) / SECOND, exported: [], sequences: null };
  const save = () => { history.push(JSON.stringify(data)); };
  // Footage. Like Premiere, putting a picture on a track brings its sound along, for V2 to A2.
  const footage = {}, labels = [];
  const media = (node) => (footage[node] = footage[node] || { nodeId: node, label: 2, in: null, out: null, getMediaPath: () => 'C:\\film\\' + node + '.MOV',
    getInPoint: () => ({ ticks: '0' }), getOutPoint: () => ({ ticks: String(frames(60)) }), getColorLabel() { return this.label; }, setColorLabel(l) { this.label = l; },
    setInPoint(x) { this.in = Number(x); }, setOutPoint(x) { this.out = Number(x); } });
  const put = (t, m, seconds) => {
    const start = Math.round(seconds * SECOND);
    save();
    for (const n of t < 2 ? [t, t + 2] : [t]) { data[n].clips.push({ node: m.nodeId, start, end: start + m.out - m.in + (opts.wrongPiece ? 9 * FRAME : 0), inn: m.in }); labels.push(m.label); }
  };
  const marks = [];
  const markers = {
    getFirstMarker: () => marks[0], getNextMarker: (m) => marks[marks.indexOf(m) + 1], deleteMarker: (m) => { marks.splice(marks.indexOf(m), 1); },
    createMarker: (s) => { const m = { start: s, end: s, setColorByIndex: (c) => { m.colour = c; } }; marks.push(m); return m; }
  };
  const item = (t, i) => {
    const c = data[t].clips[i];
    const find = () => data[t].clips.find((x) => x === c) || c;
    return {
      get inPoint() { return time(find().inn); }, getSpeed: () => 1, components: Object.assign([], { numItems: 0 }),
      get disabled() { return !!find().off; }, set disabled(off) { save(); find().off = off; },
      get start() { return time(find().start); }, get end() { return time(find().end); }, projectItem: media(c.node), name: c.node,
      isSelected: () => false, setSelected() {},
      remove() { if (data[t].clips.includes(c)) { save(); data[t].clips.splice(data[t].clips.indexOf(c), 1); } },
      move(by) {
        if (opts.stuck && c.start > frames(110)) { return; }
        save();
        const all = opts.linked ? data.flatMap((x) => x.clips.filter((d) => d.node === c.node && d.start === c.start && d.end === c.end)) : [c];
        all.forEach((d) => { d.start += Number(by.ticks); d.end += Number(by.ticks); });
        data.forEach((x) => x.clips.sort((d, e) => d.start - e.start));
        data.forEach((x) => { x.clips.forEach((d, n) => { if (n) { assert.ok(d.start >= x.clips[n - 1].end, 'clips overlap'); } }); });
      }
    };
  };
  const track = (t) => ({
    get clips() { return coll(data[t].clips.map((c, i) => item(t, i)), 'numItems'); }, transitions: { numItems: 0 },
    isLocked: () => opts.locked === t, isMuted: () => !!muted[t], setMute: (on) => { muted[t] = !!on; },
    overwriteClip: (m, s) => put(t, m, s),
    razor(tc) {
      assert.strictEqual(tc, 'TC' + state.head);
      const c = data[t].clips.find((x) => x.start < state.head && state.head < x.end);
      if (!c) { return; }
      save();
      data[t].clips.splice(data[t].clips.indexOf(c) + 1, 0, { node: c.node, start: state.head, end: c.end, inn: c.inn + state.head - c.start, off: c.off });
      c.end = state.head;
    }
  });
  const v = [track(0), track(1)], a = [track(2), track(3)];
  const seq = {
    sequenceID: 'one', name: 'all in one', timebase: String(FRAME), get end() { return String(Math.max(...data.flatMap((t) => t.clips.map((c) => c.end)))); },
    videoTracks: coll(v, 'numTracks'), audioTracks: coll(a, 'numTracks'),
    markers, getInPoint: () => String(state.from), getOutPoint: () => String(state.to), setOutPoint: (s) => { state.to = s; },
    getPlayerPosition: () => time(state.head), setPlayerPosition: (t) => { state.head = Number(t); },
    clone() { const copy = { sequenceID: 'copy' + sequences.length, name: 'all in one Copy' }; sequences.push(copy); sequences.numSequences = sequences.length; project.activeSequence = copy; },
    exportAsMediaDirect(file, preset, what) {
      state.exported.push([file, preset, what, Object.keys(muted).filter((m) => muted[m])]);
      const from = what === 1 ? Math.round(state.from * SECOND) : 0, to = what === 1 ? state.to * SECOND : Number(seq.end);
      fs.writeFileSync(file, wav((t) => {
        const at = from + t * SECOND, c = data[2].clips.find((x) => x.start <= at && at < x.end);
        return c ? sample((at - c.start + c.inn) / SECOND - (c.node === 'ora' ? 7 : 0)) : 0;
      }, (to - from) / SECOND));
      return 'No Error';
    }
  };
  const sequences = [seq];
  sequences.numSequences = 1;
  state.sequences = sequences;
  const project = { activeSequence: seq, sequences, openSequence: (id) => { project.activeSequence = sequences.find((s) => s.sequenceID === id); } };
  let lost = 0;
  const qe = { project: {
    undoStackIndex: () => history.length,
    undo: () => { if (lost++ < (opts.history || Infinity)) { data = JSON.parse(history.pop()); } },
    getActiveSequence: () => ({ CTI: { get timecode() { return 'TC' + state.head; } }, getVideoTrackAt: (i) => v[i], getAudioTrackAt: (i) => a[i] })
  } };
  function Time() { this.ticks = '0'; }
  function File(p) { this.fsName = p; }
  const ctx = vm.createContext({ Time, File, app: { enableQE() {}, path: opts.programs, project }, qe });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../panel/jsx/voice.jsx'), 'utf8'), ctx);
  return { ctx, state, seq, opened: () => project.activeSequence.sequenceID, lift: (from, to) => { data.slice(0, 3).forEach((t) => { t.clips = t.clips.flatMap((c) => (c.start < frames(from) && c.end > frames(to) ? [{ ...c, end: frames(from) }, { ...c, start: frames(to), inn: c.inn + frames(to) - c.start }] : [c])); }); }, muted, marks, labels, footage, clips: (t) => data[t].clips.map((c) => [c.node, c.start, c.end, c.inn]), off: (t) => data[t].clips.map((c) => !!c.off),
    drop: (t, node, all) => { data[t].clips = data[t].clips.filter((c) => c.node !== node || !(c.off || all)); } };
}

const VERSION = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../panel/js/version.js'), 'utf8') + 'out.number = window.VoiceVersion.number; out.updated = window.VoiceVersion.updated;', { window: {}, out: VERSION });

/* The panel, with its buttons. google(parts) answers. */
function panel(opts = {}) {
  const programs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'premiere-'));
  const presets = path.join(programs, 'MediaIO', 'systempresets', '3F3F3F3F_57415645');
  fs.mkdirSync(presets, { recursive: true });
  fs.writeFileSync(path.join(presets, 'Waveform Audio 48kHz 16-bit.epr'), '');
  const p = premiere({ ...opts, programs });
  const elements = {}, stored = { where: opts.where || 'marked', grade: String(opts.grade || 1), style: opts.style || 'tiktok' }, asked = [];
  const element = (id) => (elements[id] = elements[id] || { id, value: '', style: {}, kids: [], set textContent(x) { this.text = x; this.kids = []; }, get textContent() { return this.text; }, appendChild(k) { this.kids.push(k); }, setAttribute() {}, on: {}, addEventListener(e, f) { this.on[e] = f; } });
  const nodeRequire = (name) => {
    if (name === 'fs') { return { ...fs, readFileSync: (f, e) => { if (/gemini-key/.test(f)) { if (opts.google) { return 'k'; } throw new Error('none'); } return fs.readFileSync(f, e); } }; }
    if (name === 'https') {
      return { request: (o, done) => ({ on() {}, end: (body) => {
        const parts = JSON.parse(body).contents[0].parts;
        asked.push(parts);
        if (/script/.test(JSON.parse(body).systemInstruction.parts[0].text) && !opts.script) { throw new Error('script asked for'); }
        if ((opts.full || []).some((m) => o.path.includes(m))) {
          const no = JSON.stringify({ error: { message: 'Quota exceeded', details: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] } });
          setTimeout(() => done({ statusCode: 429, setEncoding() {}, on: (e, f) => f(e === 'data' ? no : undefined) }), 5);
          return;
        }
        const text = JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(opts.google(parts)) }] } }] });
        setTimeout(() => done({ statusCode: 200, setEncoding() {}, on: (e, f) => f(e === 'data' ? text : undefined) }), 5);
      } }) };
    }
    if (name === 'child_process') {
      return { spawn: (exe, args) => {
        const node = /(\w+)\.MOV$/.exec(args[args.indexOf('-i') + 1])[1], on = {};
        if (opts.footage) { fs.writeFileSync(args[args.length - 1], wav((t) => sample(t, opts.footage[node] || []), 40)); }
        setTimeout(() => (opts.footage ? on.exit(0) : on.error(new Error('no ffmpeg'))), 5);
        return { on: (e, f) => { on[e] = f; } };
      } };
    }
    return require(name);
  };
  const looks = {};
  class Clock extends Date { static now() { return Date.now() + (looks.later || 0); } }
  const window = { VoiceCommands: require('../panel/js/commands.js'), VoicePlanner: require('../panel/js/planner.js'), VoiceTalk: talk, addEventListener() {}, location: { pathname: path.join(__dirname, '../panel/index.html').replace(/\\/g, '/').replace(/^([A-Z]:)/, '/$1') },
    VoiceVersion: { number: opts.version || VERSION.number, updated: new Date(Date.now() - 600000).toISOString() },
    __adobe_cep__: { evalScript: (script, done) => setTimeout(() => done(vm.runInContext(script, p.ctx)), 0) } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../panel/js/main.js'), 'utf8'), {
    window, require: nodeRequire, setTimeout, clearTimeout, setInterval: (f) => { looks.tick = f; }, Date: Clock, process, localStorage: { getItem: (k) => stored[k] || null, setItem(k, v) { stored[k] = v; } },
    document: { getElementById: element, createElement: () => { const e = { style: {}, kids: [], appendChild(k) { this.kids.push(k); }, on: {}, addEventListener(n, f) { this.on[n] = f; } }; return e; }, hasFocus: () => true }
  });
  elements.script.value = opts.script || '';
  const click = async (id) => {
    elements[id].on.click();
    for (let i = 0; i < 600 && (i < 2 || elements[id].disabled); i++) { await new Promise((r) => { setTimeout(r, 20); }); }
    return elements.status.textContent;
  };
  // What it says under the buttons with the playhead at this time.
  const done = async (at) => { p.state.head = frames(at); await looks.tick(); await looks.tick(); return ['pauses', 'cameras', 'check'].map((id) => elements[id + '-done'].textContent); };
  return { ...p, click, asked, done, version: () => elements.version.textContent, forget: () => { delete stored.done; }, later: (minutes) => { looks.later = (looks.later || 0) + minutes * 60000; }, list: () => elements.findings.kids.map((li) => li.kids[0]) };
}
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a} is not near ${b}`);

/* Picture and sound of the same moment must still meet, and only pauses may be missing. */
function inSync(p) {
  const [low, high, sound] = [0, 1, 2].map((t) => p.clips(t).filter((c) => /^(ora|red)$/.test(c[0])));
  assert.deepStrictEqual(low, sound);
  assert.deepStrictEqual(high.map((c) => [c[1], c[2]]), low.map((c) => [c[1], c[2]]));
  high.forEach((c, i) => assert.strictEqual(low[i][3] - c[3], frames(7) - frames(3), 'cameras out of sync'));
  low.forEach((c, i) => { if (i) { assert.strictEqual(c[1], low[i - 1][2], 'a hole or an overlap'); } });
  return low.map((c) => [(c[3] - frames(7)) / SECOND, (c[3] - frames(7) + c[2] - c[1]) / SECOND]);
}

for (const linked of [false, true]) {
  test('the pauses go, everything stays in sync, and the other video and the music stay put' + (linked ? ' (linked clips move together)' : ''), async () => {
    const p = panel({ linked });
    const before = [0, 1, 2, 3].map(p.clips);
    assert.match(await p.click('pauses'), /^Cut 6 pauses, 4(\.\d)? seconds in all\. The old version is kept as "all in one \(before cuts\)"\.$/);
    const kept = inSync(p);
    const words = [[0.5, 3], [4, 6.5], [6.9, 9], [10.2, 14], [15, 19.5]];
    assert.strictEqual(kept.length, 5);
    kept.forEach((k, i) => { near(k[0], words[i][0], 0.1, 'start'); near(k[1], words[i][1], 0.1, 'end'); assert.ok(k[0] <= words[i][0] && k[1] >= words[i][1] - 0.02, 'a word was clipped'); });
    for (const t of [0, 1, 2]) { assert.deepStrictEqual(p.clips(t).slice(-1), before[t].slice(-1)); }
    assert.deepStrictEqual(p.clips(3), before[3]);
    near(p.state.to, 100 + kept.reduce((s, k) => s + k[1] - k[0], 0), 0.05, 'the Out point');
    assert.strictEqual(p.state.sequences[1].name, 'all in one (before cuts)');
    const [file, preset, what, muted] = p.state.exported[0];
    assert.match(preset, /48kHz 16-bit\.epr$/);
    assert.deepStrictEqual([what, muted], [1, ['3']]);   // In to Out, without the music
    assert.ok(!p.muted[3] && !fs.existsSync(file));
    assert.strictEqual(await p.click('untalk'), 'Back to how it was');
    assert.deepStrictEqual([0, 1, 2, 3].map(p.clips), before);
    near(p.state.to, 120, 0.05, 'the Out point');
  });
}

test('a shot that ends just inside the words loses its last frames, one with nothing under it does not', async () => {
  for (const under of [true, false]) {
    const p = panel({ grade: 1, sliver: under ? 1 : 0 });
    await p.click('pauses');
    const tiny = p.clips(under ? 1 : 0).filter((c) => c[0] === (under ? 'red' : 'ora') && c[2] - c[1] <= 6 * FRAME);
    assert.strictEqual(tiny.length, under ? 0 : 1);
  }
});

test('a higher grade leaves more', async () => {
  const lengths = [];
  for (const grade of [1, 2, 3]) {
    const p = panel({ grade });
    await p.click('pauses');
    lengths.push(inSync(p).reduce((s, k) => s + k[1] - k[0], 0));
  }
  assert.ok(lengths[0] < lengths[1] && lengths[1] < lengths[2], String(lengths));
});

test('the whole video: both are cut and neither slides into the other', async () => {
  const p = panel({ where: 'whole' });
  assert.match(await p.click('pauses'), /^Cut \d+ pauses/);
  inSync(p);
  const second = p.clips(0).filter((c) => c[0] === 'ora2');
  assert.strictEqual(second[0][1], frames(130));
  assert.ok(second.length > 1 && second[second.length - 1][2] < frames(140));
  assert.strictEqual(p.state.exported[0][2], 0);
});

const shownOn = (p) => { const off = p.off(1); return p.clips(1).filter((c, i) => c[0] === 'red' && !off[i]); };

test('the camera changes at every sentence, also once the pauses are gone', async () => {
  // "and then" carries on the sentence; everything else is new.
  const google = (parts) => ({ parts: parts.filter((x) => x.text).map((x) => { const n = Number(/\d+/.exec(x.text)[0]); return { number: n, words: 'words', new_sentence: n !== 3 }; }) });
  for (const cutFirst of [false, true]) {
    const p = panel({ google });
    if (cutFirst) { await p.click('pauses'); }
    const low = p.clips(0), music = p.clips(3);
    assert.match(await p.click('cameras'), cutFirst ? /^Switched cameras: 5 shots\. The old/ : /^Switched cameras: 4 shots\. The old/);   // the pause inside the second sentence is a cut now
    assert.deepStrictEqual([p.clips(0), p.clips(3)], [low, music]);
    assert.strictEqual(p.asked[0].filter((x) => x.inlineData).length, 5);
    const shown = shownOn(p);
    const from = shown.map((c) => (c[3] - frames(3)) / SECOND);
    near(from[0], cutFirst ? 0.46 : 0, 0.1, 'the first shot');
    if (!cutFirst) { assert.ok(from.some((f) => Math.abs(f - 10.2) < 0.1), 'the third sentence is on the second camera: ' + from); }
    assert.ok(cutFirst || !shown.some((c) => (c[3] - frames(3)) / SECOND > 3.6 && (c[3] - frames(3)) / SECOND < 10), 'the second sentence is on the first camera');
    shown.forEach((c) => assert.strictEqual((c[1] - c[3]) - (low.find((l) => l[1] <= c[1] && c[1] < l[2])[1] - low.find((l) => l[1] <= c[1] && c[1] < l[2])[3]), frames(7) - frames(3), 'out of sync'));
  }
});

test('without Google the longer pauses decide', async () => {
  const p = panel();
  assert.match(await p.click('cameras'), /shots\. There is no Gemini key/);
});

/* The camera on screen, moment by moment, as [upper camera?, from, to]; and every cut where something was taken out. */
function screen(p) {
  const top = p.clips(1), off = p.off(1), out = [];
  top.forEach((c, i) => {
    if (c[0] !== 'red') { return; }
    const last = out[out.length - 1];
    if (last && last[0] === !off[i] && last[2] === c[1]) { last[2] = c[2]; } else { out.push([!off[i], c[1], c[2]]); }
  });
  const low = p.clips(0).filter((c) => c[0] === 'ora');
  return { shots: out, jumps: low.filter((c, i) => i && low[i - 1][3] + low[i - 1][2] - low[i - 1][1] !== c[3]).map((c) => c[1]) };
}

test('the cameras take turns at every cut, whichever button comes first, and again if pressed again', async () => {
  const google = (parts) => ({ parts: parts.filter((x) => x.text).map((x) => ({ number: Number(/\d+/.exec(x.text)[0]), words: 'words', new_sentence: false })) });
  for (const grade of [1, 2, 3]) {
    for (const order of [['both'], ['both', 'both'], ['cameras', 'both'], ['pauses', 'cameras'], ['cameras', 'pauses'], ['cameras', 'pauses', 'cameras'], ['pauses', 'cameras', 'cameras']]) {
      const p = panel({ grade, google: order[0] === 'cameras' && order.length === 2 ? undefined : google });
      const texts = [];
      for (const id of order) { texts.push(await p.click(id)); }
      const { shots, jumps } = screen(p), what = grade + ' ' + order;
      assert.ok(jumps.length >= 3, what + ' ' + texts);
      if (order.length === 3 && order[0] === 'cameras') { assert.match(texts[0], /only one sentence/); }
      jumps.forEach((j) => assert.ok(shots.some((s) => s[1] === j), what + ': the same camera on both sides of a cut'));
      shots.forEach((s, i) => {
        assert.ok(s[2] - s[1] >= 6 * FRAME, what + ': a sliver');
        if (i) { assert.ok(s[0] !== shots[i - 1][0] && s[1] === shots[i - 1][2]); }
      });
      assert.strictEqual(shots[0][0], true);
      inTime(p);
    }
  }
});
function inTime(p) {
  p.clips(1).filter((c) => c[0] === 'red').forEach((c) => { const l = p.clips(0).find((x) => x[1] <= c[1] && c[1] < x[2]); assert.strictEqual(c[1] - c[3] - (l[1] - l[3]), frames(7) - frames(3), 'out of sync'); });
}

test('a sequence with many videos and hundreds of clips is read in one go', () => {
  // Every question to Premiere takes time, so their number may only grow with the clips, not with the clips times the videos.
  const asked = (videos) => {
    let calls = 0;
    const clips = (node, at) => {
      const list = [];
      for (let v = 0; v < videos; v++) { for (let c = 0; c < 4; c++) { list.push([v * 50 + c * 10, v * 50 + c * 10 + 10, c * 12 + at, node]); } }
      return new Proxy(Object.assign(list.map(([from, to, inn, id]) => {
        const it = { projectItem: { nodeId: id }, disabled: false };
        for (const [k, s] of [['start', from], ['end', to], ['inPoint', inn]]) { Object.defineProperty(it, k, { get() { calls++; return { ticks: String(frames(s)) }; } }); }
        return it;
      }), { numItems: list.length }), { get(l, k) { calls++; return l[k]; } });
    };
    const track = (node, at) => ({ clips: clips(node, at), isMuted: () => false });
    const p = premiere(), seq = p.ctx.app.project.activeSequence;
    seq.videoTracks = Object.assign([track('a', 0), track('b', 3)], { numTracks: 2 });
    seq.audioTracks = Object.assign([track('a', 0)], { numTracks: 1 });
    Object.defineProperty(seq, 'end', { value: String(frames(videos * 50)) });
    const part = JSON.parse(vm.runInContext('VE.run("talkPart", true)', p.ctx).replace(/^ok\|/, ''));
    assert.deepStrictEqual([part.blocks.length, part.jumps.length, part.switched.some(Boolean)], [videos, videos * 3, false]);
    return calls;
  };
  const few = asked(10), many = asked(100);
  assert.ok(many < few * 12, few + ' questions for 10 videos, ' + many + ' for 100');
});

test('it says what was done to the video under the playhead, and how long ago', async () => {
  const p = panel();
  assert.deepStrictEqual(await p.done(105), ['Not done on this video.', 'Not done on this video.', 'Not checked on this video.']);
  assert.deepStrictEqual(await p.done(127), ['', '', '']);
  await p.click('pauses');
  assert.strictEqual((await p.done(105))[0], 'Done on this video just now.');
  p.later(2);
  await p.click('cameras');
  p.later(8);
  assert.deepStrictEqual(await p.done(105), ['Done on this video 10 minutes ago.', 'Done on this video 8 minutes ago.', 'Not checked on this video.']);
  assert.deepStrictEqual(await p.done(135), ['Not done on this video. Last used 10 minutes ago.', 'Not done on this video. Last used 8 minutes ago.', 'Not checked on this video.']);
  // In the copy made just before the cameras were switched, only the pauses are done.
  const id = p.seq.sequenceID;
  p.seq.sequenceID = p.state.sequences[2].sequenceID;
  assert.match((await p.done(105))[0], /^Done on this video 10/);
  assert.match((await p.done(105))[1], /^(Looks|Not) done on this video/);
  p.seq.sequenceID = id;
  p.later(120);
  await p.click('untalk');
  assert.deepStrictEqual(await p.done(105), ['Done on this video 2 hours ago.', 'Not done on this video.', 'Not checked on this video.']);
});

test('cuts it has no record of are recognised', async () => {
  const p = panel();
  await p.click('cameras');
  await p.click('pauses');
  p.forget();
  assert.deepStrictEqual((await p.done(105)).slice(0, 2), ['Looks done on this video, but I don\'t know when.', 'Looks done on this video, but I don\'t know when.']);
});

test('one button does both, and one undo takes both back', async () => {
  const p = panel({ grade: 2 }), before = [0, 1, 2, 3].map(p.clips);
  assert.match(await p.click('both'), /^Cut \d pauses, [\d.]+ seconds in all\. Switched cameras: \d shots\. .*The old version is kept as "all in one \(before cuts\)"\.$/);
  assert.strictEqual(p.state.sequences.length, 2);
  assert.strictEqual(p.state.exported.length, 1);
  assert.deepStrictEqual((await p.done(105)).slice(0, 2), ['Done on this video just now.', 'Done on this video just now.']);
  assert.strictEqual(await p.click('untalk'), 'Back to how it was');
  assert.deepStrictEqual([0, 1, 2, 3].map(p.clips), before);
  assert.ok(!p.off(1).some(Boolean));
  assert.deepStrictEqual((await p.done(105)).slice(0, 2), ['Not done on this video.', 'Not done on this video.']);
  // The same shots as with one button after the other.
  const google = (parts) => ({ parts: parts.filter((x) => x.text).map((x) => ({ number: Number(/\d+/.exec(x.text)[0]), words: 'words', new_sentence: true })) });
  const one = panel({ grade: 2, google }), two = panel({ grade: 2, google });
  await one.click('both');
  await two.click('pauses');
  await two.click('cameras');
  assert.deepStrictEqual(screen(one), screen(two));
  // With only one camera the pauses are still cut.
  const alone = panel({ grade: 2 });
  await alone.click('cameras');
  alone.drop(1, 'red', true);
  assert.match(await alone.click('both'), /^Cut \d pauses.* I left the cameras\. The second camera has to be/);
});

test('shots of the top camera that an old version took out go back in, and the cameras take turns again', async () => {
  const google = (parts) => ({ parts: parts.filter((x) => x.text).map((x) => ({ number: Number(/\d+/.exec(x.text)[0]), words: 'words', new_sentence: true })) });
  for (const order of [['cameras'], ['pauses', 'cameras']]) {
    for (const button of ['cameras', 'both']) {
      const p = panel({ grade: 1, google }), what = order + ' then ' + button;
      for (const id of order) { await p.click(id); }
      const whole = p.clips(1).length;
      p.drop(1, 'red');
      assert.ok(p.clips(1).length < whole - 1, what);
      const low = p.clips(0), rest = [p.clips(2), p.clips(3)];
      assert.match(await p.click(button), /Switched cameras: \d shots/, what);
      if (button === 'cameras') { assert.deepStrictEqual([p.clips(0), p.clips(2), p.clips(3)], [low, ...rest], what); }
      const { shots, jumps } = screen(p);
      assert.ok(shots.length > 3, what);
      shots.forEach((s, i) => { if (i) { assert.ok(s[0] !== shots[i - 1][0] && s[1] === shots[i - 1][2], what); } });
      jumps.forEach((j) => assert.ok(shots.some((s) => s[1] === j), what));
      const red = p.clips(1).filter((c) => c[0] === 'red');
      red.forEach((c, i) => { if (i) { assert.strictEqual(c[1], red[i - 1][2], what + ': a hole'); } });
      assert.strictEqual(red[red.length - 1][2], p.clips(0).filter((c) => c[0] === 'ora').pop()[2], what);
      inTime(p);
      assert.deepStrictEqual(p.labels.filter((l) => l !== 2), []);
    }
  }
});

test('a picture over the video now and then is not taken for a second camera', async () => {
  const p = panel(), before = () => p.clips(1).filter((c) => c[0] === 'red');
  await p.click('cameras');
  p.drop(1, 'red');
  p.seq.videoTracks[1].clips[0].remove();
  const left = before();
  if (left.length === 1) { await p.click('cameras'); assert.deepStrictEqual(before(), left); }
});

test('the top says which version it is, and when a newer one waits for a restart', () => {
  assert.ok(!isNaN(new Date(VERSION.updated)));
  assert.match(panel().version(), new RegExp('^Version ' + VERSION.number + ', updated 10 minutes ago \\(\\d+ \\w+,? (at )?\\d\\d:\\d\\d\\)$'));
  assert.match(panel({ version: VERSION.number - 1 }).version(), new RegExp('Version ' + VERSION.number + ' is installed: restart Premiere to use it\\.$'));
});

test('holes that cuts left are closed, and the big space before the next video is not', async () => {
  for (const button of ['pauses', 'both']) {
    for (const [from, to] of [[103.1, 103.9], [103.4, 103.6], [109, 110.2], [107, 107.4], [104.5, 108.9]]) {   // as wide as a pause, inside one, and through the words
      const p = panel({ grade: 2 });
      p.lift(from, to);
      assert.match(await p.click(button), /^Cut \d/);
      for (const t of [0, 1, 2]) {
        const clips = p.clips(t).filter((c) => /^(ora|red)$/.test(c[0]));
        clips.forEach((c, i) => { if (i) { assert.strictEqual(c[1], clips[i - 1][2], button + ' ' + from + ': a hole on track ' + t); } });
        assert.strictEqual(p.clips(t).find((c) => /2$/.test(c[0]))[1], frames(130));
      }
      inTime(p);
    }
  }
});

test('taking back a job that went wrong never takes back what the user did meanwhile', () => {
  const p = premiere(), run = (...args) => vm.runInContext('VE.run(' + args.map((a) => JSON.stringify(a)).join() + ')', p.ctx);
  assert.match(run('talkBegin', false, true), /^ok/);
  assert.match(run('talkCut', [[frames(103.2), frames(103.8)]]), /^ok/);
  p.lift(108, 109);   // the user's own edit, before the panel gets round to its undo
  const now = [0, 1, 2, 3].map(p.clips);
  assert.match(run('talkUndo'), /^error\|You have changed the video since\. Use the copy/);
  assert.deepStrictEqual([0, 1, 2, 3].map(p.clips), now);
});

test('undo switches the cameras back too', async () => {
  const p = panel();
  await p.click('cameras');
  assert.ok(p.off(1).some(Boolean));
  assert.strictEqual(await p.click('untalk'), 'Back to how it was');
  assert.ok(!p.off(1).some(Boolean) && p.clips(1).length === 2);
});

/* The phrases of the video are in the order 1, 3, 2, (nothing from the script), 3 again. Line 4 is only in the unused part of the footage; line 5 nowhere. */
const SCRIPT = 'One. Two.\nThree! Four.\nFive.';
// First it writes down the sound of each part, then it compares only the words.
const wrote = (parts) => (/^Part/.test(parts[0].text) ? { parts: parts.filter((x) => x.text).map((x) => ({ number: Number(/\d+/.exec(x.text)[0]), words: 'words ' + /\d+/.exec(x.text)[0] })) } : null);
const partsOf = (parts) => [...parts[1].text.matchAll(/^(\d+): words/gm)].map((m) => Number(m[1]));
const hears = (parts) => {
  if (wrote(parts)) { return wrote(parts); }
  assert.ok(!parts.some((x) => x.inlineData), 'sound sent again');
  const numbers = partsOf(parts);
  assert.match(parts[0].text, /^Script:\n1\. One\.\n2\. Two\.\n3\. Three!\n4\. Four\.\n5\. Five\.$/);
  const says = numbers.length === 5 ? [[1], [3], [2], [], [3]] : numbers.map((n) => (n >= numbers.length - 1 ? [4] : []));
  return { parts: numbers.map((n, i) => ({ number: n, lines: says[i], wrong: n === 1 && numbers.length === 5 ? 'He said Tuesday, not Monday.' : '' })) };
};
// 7 s into the footage is where the video starts, so it ends at 27.
const ORA = TALKING.map(([a, b]) => [a + 7, b + 7]).concat([[29, 31], [31.5, 33]]);
const RED = (c) => (c[3] - frames(3)) / SECOND, LOW = (c) => (c[3] - frames(7)) / SECOND;

for (const linked of [false, true]) {
  test('the script check puts lines in order, gets a missing one back and marks everything' + (linked ? ' (linked clips move together)' : ''), async () => {
    const p = panel({ google: hears, script: SCRIPT, footage: { ora: ORA }, linked });
    const before = [0, 1, 2, 3].map(p.clips);
    assert.match(await p.click('check'), /^Script: 1 missing, 1 found in your footage and put in, \d moved, 1 said twice, 1 said differently\. Click/);
    const [low, high, sound] = [0, 1, 2].map((t) => p.clips(t).filter((c) => /^(ora|red)$/.test(c[0])));
    assert.deepStrictEqual(low, sound);
    assert.deepStrictEqual(low.map((c) => c.slice(1, 3)), high.map((c) => c.slice(1, 3)));
    low.forEach((c, i) => { near(LOW(c), RED(high[i]), 0.001, 'cameras in sync'); if (i) { assert.strictEqual(c[1], low[i - 1][2]); } });
    // One, two (with what follows it), three, three again, four
    const order = [0, 6.86, 3.96, 14.96, 21.96];
    assert.strictEqual(low.length, 5);
    low.forEach((c, i) => near(LOW(c), order[i], 0.06, 'piece ' + i));
    near((low[4][2] - low[4][1]) / SECOND, 4.16, 0.1, 'the line that was missing');
    assert.strictEqual(p.clips(3).length, 2);
    assert.deepStrictEqual(p.clips(3), before[3]);
    const other = p.clips(0).find((c) => c[0] === 'ora2');
    assert.strictEqual(other[1], frames(130));   // there was room
    assert.ok(p.labels.length && p.labels.every((l) => l === 7) && p.footage.ora.label === 2);
    const mark = (name) => p.marks.filter((m) => m.name === 'Script: ' + name);
    assert.deepStrictEqual([mark('missing')[0].colour, mark('missing')[0].comments], [1, 'Five.']);
    near(mark('missing')[0].start, low[4][2] / SECOND, 0.05, 'where line five belongs');
    assert.match(mark('put back')[0].comments, /^Four\. \(from (C:.*)?ora\.MOV at 0:29\)$/);
    near(mark('put back')[0].start, low[4][1] / SECOND, 0.05, 'the marker over line four');
    assert.match(mark('different')[0].comments, /Tuesday/);
    const list = p.list();
    assert.strictEqual(list.length, p.marks.length);
    list[list.length - 1].on.click();
    await new Promise((r) => { setTimeout(r, 50); });
    near(p.state.head / SECOND, low[4][2] / SECOND, 0.05, 'the playhead');
    assert.strictEqual(await p.click('untalk'), 'Back to how it was');
    assert.deepStrictEqual([0, 1, 2, 3].map(p.clips), before);
  });
}

test('a script line that cannot be put back is only marked, and other videos make room when needed', async () => {
  let p = panel({ google: hears, script: SCRIPT });   // no ffmpeg
  assert.match(await p.click('check'), /^Script: 2 missing, \d moved/);
  p = panel({ google: hears, script: SCRIPT, footage: { ora: ORA }, wrongPiece: true });
  assert.match(await p.click('check'), /^Script: 2 missing, \d moved/);
  assert.match(p.marks.map((m) => m.comments).join(), /Four\. \(it is in (C:.*)?ora\.MOV at 0:29\)/);
  assert.ok(p.clips(0).every((c) => c[2] <= frames(140)) && p.clips(3).length === 2, 'nothing left behind');
  p = panel({ google: hears, script: SCRIPT, footage: { ora: ORA }, close: true });
  await p.click('check');
  const video = p.clips(0).filter((c) => c[0] === 'ora'), other = p.clips(0).find((c) => c[0] === 'ora2');
  assert.strictEqual(other[1], video[video.length - 1][2]);
  assert.deepStrictEqual(p.clips(2).find((c) => c[0] === 'ora2').slice(1, 3), other.slice(1, 3));
  p = panel({ google: hears, script: SCRIPT, stuck: true });
  const before = [0, 1, 2, 3].map(p.clips);
  assert.match(await p.click('check'), /in the wrong place.*I put everything back\. So I only marked what I found\.$/);
  assert.deepStrictEqual([0, 1, 2, 3].map(p.clips), before);
  assert.ok(p.marks.length > 2);
  assert.match(await panel({ google: hears }).click('check'), /^Paste your script/);
});

// Two videos: 1 and 2 (the second before the first), then 6. Both scripts end with the same line, which Google takes for the first script's both times.
const TWO = 'Video 1: Fines\nOne. Two.\nThree.\nCall us today.\n\nVideo 2\nFive. Six.\nCall us today!';
const bothVideos = (parts) => {
  if (wrote(parts)) { return wrote(parts); }
  assert.match(parts[0].text, /^Script:\n1\. One\.\n2\. Two\.\n3\. Three\.\n4\. Call us today\.\n5\. Five\.\n6\. Six\.\n7\. Call us today!$/);
  assert.match(parts[1].text, /^Said:\nVideo 1\n1: words 1\n[^V]*\nVideo 2\n6: words 6\n/);
  const says = [[2], [1], [], [], [4], [6], [4], [], []];
  return { parts: partsOf(parts).map((n) => ({ number: n, lines: says[n - 1] || [], wrong: n === 6 ? 'He said ten, not six.' : '' })) };
};

test('several videos against several scripts: all is found, marked and listed, and nothing moves', async () => {
  const p = panel({ google: bothVideos, where: 'whole', script: TWO, footage: { ora: ORA } });
  const before = [0, 1, 2, 3].map(p.clips);
  const text = await p.click('check');
  assert.match(text, /^Checked 2 videos\. 2 missing, 1 in the wrong place, 1 said differently\. Click one/);
  assert.deepStrictEqual([0, 1, 2, 3].map(p.clips), before);
  assert.strictEqual(p.state.sequences.length, 1);
  const missing = p.marks.filter((m) => m.name === 'Script: missing');
  assert.deepStrictEqual(missing.map((m) => m.comments.replace(/ \(.*/, '')), ['Three.', 'Five.']);   // and not "Call us today", which was said in both
  assert.ok(missing[0].start > 100 && missing[0].start < 121 && missing[1].start >= 129.9, 'each at its own video');
  assert.strictEqual(p.list().length, 4);
  // The same videos again: the words are known already.
  const sound = () => p.asked.filter((x) => x.some((y) => y.inlineData)).length, asked = sound();
  await p.click('check');
  assert.strictEqual(sound(), asked);
});

test('a missing line is pointed to in the footage of the video it belongs to', async () => {
  const google = (parts) => {
    if (wrote(parts)) { return wrote(parts); }
    const numbers = partsOf(parts);
    if (/Video 2/.test(parts[1].text)) { return bothVideos(parts); }
    return { parts: numbers.map((n, i) => ({ number: n, lines: i === numbers.length - 1 ? [3] : [], wrong: '' })) };
  };
  const p = panel({ google, where: 'whole', script: TWO, footage: { ora: ORA } });
  assert.match(await p.click('check'), /1 of the missing is in your footage\. To have lines put back, mark just that video/);
  assert.match(p.marks.map((m) => m.comments).join('|'), /Three\. \(it is in (C:.*)?ora\.MOV at 0:\d\d\)/);
});

test('when the free limit for the day runs out it says so, and carries on with the other model while it can', async () => {
  const full = (models) => panel({ google: bothVideos, where: 'whole', script: TWO, full: models });
  assert.match(await full(['gemini-3.8-flash']).click('check'), /^Checked 2 videos/);
  const p = full(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  assert.match(await p.click('check'), /^Google's free limit for today is used up/);
  assert.strictEqual(p.marks.length, 0);
});

test('a long sound is read a piece at a time, at 16 kHz', () => {
  const file = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wav-')), 'a.wav');
  const whole = wav((t) => sample(t), 12);
  fs.writeFileSync(file, whole);
  const long = talk.readLongWav(fs, file, Buffer), short = talk.readWav(whole);
  assert.strictEqual(long.rate, 16000);
  assert.strictEqual(long.samples.length, 12 * 16000);
  for (const i of [0, 70000, 150001]) { near(long.samples[i], (short.samples[i * 3] + short.samples[i * 3 + 1] + short.samples[i * 3 + 2]) / 3, 1e-4, 'sample ' + i); }
  const a = talk.pauses(long, 1, FRAME / SECOND), b = talk.pauses(short, 1, FRAME / SECOND);
  assert.deepStrictEqual(a, b);
});

test('a script is split into its sentences', () => {
  assert.deepStrictEqual(talk.lines('Hi. I am Mr. Khan, it costs 3.5 pounds! "Really?" Yes.\n\nNo end\n...'), ['Hi.', 'I am Mr. Khan, it costs 3.5 pounds!', '"Really?"', 'Yes.', 'No end']);
});

test('when something goes wrong everything is put back', async () => {
  for (const [opts, message] of [
    [{ stuck: true }, /did not move a clip where it should go\. I put everything back\.$/],
    [{ locked: 1 }, /^Unlock V2 first/], [{ marked: false }, /^Mark the part first/], [{ style: 'wedding' }, /^Choose TikTok/]
  ]) {
    const p = panel(opts), before = [0, 1, 2, 3].map(p.clips);
    assert.match(await p.click('pauses'), message);
    assert.deepStrictEqual([0, 1, 2, 3].map(p.clips), before);
  }
  const p = panel({ history: 3 });
  await p.click('pauses');
  assert.match(await p.click('untalk'), /^Back to how it was\. Premiere could not undo that many steps, so this is the safety copy\. You can delete "all in one \(half undone\)"$/);
  assert.deepStrictEqual([p.seq.name, p.state.sequences[1].name, p.opened()], ['all in one (half undone)', 'all in one', p.state.sequences[1].sequenceID]);
});

test('sound with no pauses, or nobody in it, is left alone', () => {
  const sound = (at) => talk.readWav(wav(at, 5));
  assert.throws(() => talk.pauses(sound(() => 0), 1, 1 / 25), /can't hear anybody/);
  assert.throws(() => talk.pauses(sound((t) => sample(1 + t / 5)), 1, 1 / 25), /too noisy, or there are no pauses/);
  assert.throws(() => talk.readWav(Buffer.from('nonsense')), /could not read/);
});

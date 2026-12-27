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
      get start() { return time(find().start); }, get end() { return time(find().end); }, projectItem: media(c.node), name: c.node, disabled: false,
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
      data[t].clips.splice(data[t].clips.indexOf(c) + 1, 0, { node: c.node, start: state.head, end: c.end, inn: c.inn + state.head - c.start });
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
  const project = { activeSequence: seq, sequences, openSequence: () => { project.activeSequence = seq; } };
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
  return { ctx, state, muted, marks, labels, footage, clips: (t) => data[t].clips.map((c) => [c.node, c.start, c.end, c.inn]) };
}

/* The panel, with its buttons. google(parts) answers. */
function panel(opts = {}) {
  const programs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'premiere-'));
  const presets = path.join(programs, 'MediaIO', 'systempresets', '3F3F3F3F_57415645');
  fs.mkdirSync(presets, { recursive: true });
  fs.writeFileSync(path.join(presets, 'Waveform Audio 48kHz 16-bit.epr'), '');
  const p = premiere({ ...opts, programs });
  const elements = {}, stored = { where: opts.where || 'marked', grade: String(opts.grade || 1), style: opts.style || 'tiktok' }, asked = [];
  const element = (id) => (elements[id] = elements[id] || { id, value: '', style: {}, kids: [], appendChild(k) { this.kids.push(k); }, setAttribute() {}, on: {}, addEventListener(e, f) { this.on[e] = f; } });
  const nodeRequire = (name) => {
    if (name === 'fs') { return { ...fs, readFileSync: (f, e) => { if (/gemini-key/.test(f)) { if (opts.google) { return 'k'; } throw new Error('none'); } return fs.readFileSync(f, e); } }; }
    if (name === 'https') {
      return { request: (o, done) => ({ on() {}, end: (body) => {
        const parts = JSON.parse(body).contents[0].parts;
        asked.push(parts);
        if (/script/.test(JSON.parse(body).systemInstruction.parts[0].text) && !opts.script) { throw new Error('script asked for'); }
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
  const window = { VoiceCommands: require('../panel/js/commands.js'), VoicePlanner: require('../panel/js/planner.js'), VoiceTalk: talk, addEventListener() {}, location: { pathname: '/' },
    __adobe_cep__: { evalScript: (script, done) => setTimeout(() => done(vm.runInContext(script, p.ctx)), 0) } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../panel/js/main.js'), 'utf8'), {
    window, require: nodeRequire, setTimeout, clearTimeout, process, localStorage: { getItem: (k) => stored[k] || null, setItem() {} },
    document: { getElementById: element, createElement: () => { const e = { style: {}, kids: [], appendChild(k) { this.kids.push(k); }, on: {}, addEventListener(n, f) { this.on[n] = f; } }; return e; }, hasFocus: () => true }
  });
  elements.script.value = opts.script || '';
  const click = async (id) => {
    elements[id].on.click();
    for (let i = 0; i < 600 && (i < 2 || elements[id].disabled); i++) { await new Promise((r) => { setTimeout(r, 20); }); }
    return elements.status.textContent;
  };
  return { ...p, click, asked, list: () => elements.findings.kids.map((li) => li.kids[0]) };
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

/* Cameras first, then pauses: no frame or two of either camera may be left where the two meet. */
for (const grade of [1, 2, 3]) {
  test('no slivers of the other camera are left, grade ' + grade, async () => {
    const p = panel({ grade });
    assert.match(await p.click('cameras'), /^Switched cameras: [3-9] shots/);
    assert.match(await p.click('pauses'), /^Cut \d pauses/);
    const first = (t) => p.clips(t).filter((c) => /^(ora|red)$/.test(c[0]));
    const low = first(0), high = first(1), end = low[low.length - 1][2];
    low.forEach((c, i) => { if (i) { assert.strictEqual(c[1], low[i - 1][2]); } });
    assert.deepStrictEqual(low, first(2));
    let at = low[0][1];
    high.concat([[, end, end]]).forEach((c) => {
      assert.ok(c[1] === at || c[1] - at > 6 * FRAME, 'a flash of the first camera: ' + (c[1] - at) / FRAME);
      assert.ok(c[1] === c[2] || c[2] - c[1] > 6 * FRAME, 'a sliver of the second camera: ' + (c[2] - c[1]) / FRAME);
      at = c[2];
    });
    const words = [[0.5, 3], [4, 6.5], [6.9, 9], [10.2, 13], [13.1, 14], [15, 19.5]];
    words.forEach(([a, b]) => assert.ok(low.some((c) => { const s = (c[3] - frames(7)) / SECOND; return s <= a && s + (c[2] - c[1]) / SECOND >= b - 0.02; }), 'a word was clipped'));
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

test('the camera changes at every sentence, also once the pauses are gone', async () => {
  // "and then" carries on the sentence; everything else is new.
  const google = (parts) => ({ parts: parts.filter((x) => x.text).map((x) => { const n = Number(/\d+/.exec(x.text)[0]); return { number: n, words: 'words', new_sentence: n !== 3 }; }) });
  for (const cutFirst of [false, true]) {
    const p = panel({ google });
    if (cutFirst) { await p.click('pauses'); }
    const low = p.clips(0), music = p.clips(3);
    assert.match(await p.click('cameras'), /^Switched cameras: 4 shots\. The old/);
    assert.deepStrictEqual([p.clips(0), p.clips(3)], [low, music]);
    assert.strictEqual(p.asked[0].filter((x) => x.inlineData).length, 5);
    const shown = p.clips(1).filter((c) => c[0] === 'red');
    const from = shown.map((c) => (c[3] - frames(3)) / SECOND);
    near(from[0], cutFirst ? 0.46 : 0, 0.1, 'the first shot');
    assert.ok(from.some((f) => Math.abs(f - 10.2) < 0.1), 'the third sentence is on the second camera: ' + from);
    assert.ok(!shown.some((c) => (c[3] - frames(3)) / SECOND > 3.6 && (c[3] - frames(3)) / SECOND < 10), 'the second sentence is on the first camera');
    shown.forEach((c) => assert.strictEqual((c[1] - c[3]) - (low.find((l) => l[1] <= c[1] && c[1] < l[2])[1] - low.find((l) => l[1] <= c[1] && c[1] < l[2])[3]), frames(7) - frames(3), 'out of sync'));
  }
});

test('without Google the longer pauses decide', async () => {
  const p = panel();
  assert.match(await p.click('cameras'), /shots\. There is no Gemini key/);
});

/* The phrases of the video are in the order 1, 3, 2, (nothing from the script), 3 again. Line 4 is only in the unused part of the footage; line 5 nowhere. */
const SCRIPT = 'One. Two.\nThree! Four.\nFive.';
const hears = (parts) => {
  const numbers = parts.filter((x) => /^Part/.test(x.text)).map((x) => Number(/\d+/.exec(x.text)[0]));
  assert.match(parts[0].text, /^Script:\n1\. One\.\n2\. Two\.\n3\. Three!\n4\. Four\.\n5\. Five\.$/);
  const says = numbers.length === 5 ? [[1], [3], [2], [], [3]] : numbers.map((n) => (n >= numbers.length - 1 ? [4] : []));
  return { parts: numbers.map((n, i) => ({ number: n, words: 'words ' + n, lines: says[i], wrong: n === 1 && numbers.length === 5 ? 'He said Tuesday, not Monday.' : '' })) };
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
  assert.match(await panel({ google: hears, where: 'whole', script: SCRIPT }).click('check'), /^Mark just the one video/);
  assert.match(await panel({ google: hears }).click('check'), /^Paste your script/);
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
  assert.match(await p.click('untalk'), /could not undo all of it\. Use the copy called "all in one \(before cuts\)"/);
});

test('sound with no pauses, or nobody in it, is left alone', () => {
  const sound = (at) => talk.readWav(wav(at, 5));
  assert.throws(() => talk.pauses(sound(() => 0), 1, 1 / 25), /can't hear anybody/);
  assert.throws(() => talk.pauses(sound((t) => sample(1 + t / 5)), 1, 1 / 25), /too noisy, or there are no pauses/);
  assert.throws(() => talk.readWav(Buffer.from('nonsense')), /could not read/);
});

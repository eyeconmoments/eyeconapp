'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const commands = require('../panel/js/commands.js');
const planner = require('../panel/js/planner.js');

const SECOND = 254016000000;
const FRAME = SECOND / 25;

/* A small stand-in for Premiere: tracks, clips, Motion, razor and an undo history. */
function premiere(opts = {}) {
  const time = (t) => ({ ticks: String(t), seconds: t / SECOND });
  const coll = (items, count) => { items[count] = items.length; return items; };
  const prop = (displayName, value, keyed) => ({
    displayName, isTimeVarying: () => !!keyed, getValue: () => value,
    setValue: (v) => { value = v; state.undo++; }
  });
  const state = { undo: 10, undone: 0, head: 0 };
  function clip(track, node, start, end, o = {}) {
    const c = {
      projectItem: { nodeId: node }, start: time(start), end: time(end), disabled: false, sel: !!o.selected,
      pos: prop('Position', o.pos || [0.5, 0.5], o.keyed), scale: prop('Scale', 100), level: prop('Level', 0.17782794), opacity: prop('Opacity', 100), name: node + ' "take" é.mp4',
      isSelected: () => c.sel, setSelected: (v) => { c.sel = v; },
      remove: () => { track.list.splice(track.list.indexOf(c), 1); state.undo++; }
    };
    c.components = track.video
      ? coll([{ matchName: 'AE.ADBE Motion', displayName: 'Motion', properties: coll([c.pos, c.scale], 'numItems') },
        { matchName: 'AE.ADBE Opacity', displayName: 'Opacity', properties: coll([c.opacity], 'numItems') }], 'numItems')
      : coll([{ matchName: 'internalVolume', displayName: 'Volume', properties: coll([prop('Bypass', false), c.level], 'numItems') }], 'numItems');
    return c;
  }
  function track(video, o = {}) {
    const t = { video, list: [], isTargeted: () => !!o.targeted, isLocked: () => !!o.locked };
    Object.defineProperty(t, 'clips', { get: () => coll(t.list.slice(), 'numItems') });
    t.razor = (tc) => {
      if (opts.razorFails) { return; }
      assert.strictEqual(tc, 'TC' + state.head);
      const c = t.list.find((x) => +x.start.ticks < state.head && state.head < +x.end.ticks);
      if (!c) { return; }
      const right = clip(t, c.projectItem.nodeId, state.head, +c.end.ticks, { pos: c.pos.getValue() });
      c.end = time(state.head);
      t.list.push(right);
      state.undo++;
    };
    return t;
  }
  const v = [track(true, { targeted: true }), track(true), track(true, { locked: true })];
  const a = [track(false, { targeted: true }), track(false)];
  v[0].list.push(clip(v[0], 'head', 0, 20 * SECOND, opts.head));
  a[0].list.push(clip(a[0], 'head', 0, 20 * SECOND));
  a[1].list.push(clip(a[1], 'music', 0, 60 * SECOND));
  const seq = {
    timebase: String(FRAME), end: String(60 * SECOND),
    videoTracks: coll(v, 'numTracks'), audioTracks: coll(a, 'numTracks'),
    getPlayerPosition: () => time(state.head), setPlayerPosition: (t) => { state.head = Number(t); }
  };
  const qe = { project: {
    undoStackIndex: () => state.undo, undo: () => { state.undone++; state.undo--; },
    getActiveSequence: () => ({ CTI: { get timecode() { return 'TC' + state.head; } }, getVideoTrackAt: (i) => v[i], getAudioTrackAt: (i) => a[i] })
  } };
  const ctx = vm.createContext({ app: { enableQE() {}, project: { activeSequence: opts.closed ? null : seq } }, qe });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../panel/jsx/voice.jsx'), 'utf8'), ctx);
  const run = (name, ...args) => vm.runInContext(`VE.run(${[name, ...args].map((x) => JSON.stringify(x)).join(',')})`, ctx);
  return { run, state, v, a, clip };
}
const y = (c) => Math.round(c.pos.getValue()[1] * 1000) / 1000;

test('split here move up cuts picture and sound, and moves only the part after the cut', () => {
  const p = premiere();
  assert.match(p.run('splitMoveUp', 5 * SECOND + 100, 0.25), /^ok/);
  assert.deepStrictEqual(p.v[0].list.map(y), [0.5, 0.25]);
  assert.strictEqual(Number(p.v[0].list[1].start.ticks), 5 * SECOND);
  assert.strictEqual(p.a[0].list.length, 2);
  assert.strictEqual(p.a[1].list.length, 1, 'music is not cut');
});

test('move back returns to the earlier framing', () => {
  const p = premiere({ head: { pos: [0.4, 0.55] } });
  p.run('splitMoveUp', 5 * SECOND, 0.25);
  assert.match(p.run('splitMoveBack', 9 * SECOND, 0.4), /^ok/);
  assert.deepStrictEqual(p.v[0].list.map(y), [0.55, 0.3, 0.55]);
});

test('undo takes back the whole voice edit, then single steps', () => {
  const p = premiere();
  p.run('splitMoveUp', 5 * SECOND, 0.25);
  p.run('undo');
  assert.strictEqual(p.state.undone, 3);
  p.run('undo');
  assert.strictEqual(p.state.undone, 4);
});

test('on an existing cut, move up moves without cutting again', () => {
  const p = premiere();
  p.run('split', 5 * SECOND, false);
  assert.match(p.run('split', 5 * SECOND, false), /already a cut/);
  assert.match(p.run('splitMoveUp', 5 * SECOND, 0.25), /^ok/);
  assert.deepStrictEqual(p.v[0].list.map(y), [0.5, 0.25]);
});

test('problems are reported and nothing is changed', () => {
  assert.match(premiere({ closed: true }).run('split', 0, false), /^error\|Open a sequence/);
  assert.match(premiere({ razorFails: true }).run('split', SECOND, false), /^error\|Premiere did not make the cut/);
  assert.match(premiere().run('split', 40 * SECOND, false), /^error\|There is no video clip/);
  const keyed = premiere({ head: { keyed: true } });
  assert.match(keyed.run('splitMoveUp', SECOND, 0.25), /^error\|That clip has keyframes/);
  assert.strictEqual(keyed.v[0].list.length, 1);
});

test('the talking head is picked under B-roll unless the B-roll is selected', () => {
  const p = premiere();
  const broll = p.clip(p.v[1], 'broll', 0, 20 * SECOND);
  p.v[1].list.push(broll);
  p.run('splitMoveUp', 5 * SECOND, 0.25);
  assert.strictEqual(p.v[1].list.length, 1);
  broll.sel = true;
  p.run('moveBy', 0, -0.05);
  assert.strictEqual(y(broll), 0.45);
});

test('everyday commands', () => {
  const p = premiere();
  p.run('split', 5 * SECOND, true);
  assert.strictEqual(p.a[1].list.length, 2);
  p.run('jump', -10);
  assert.strictEqual(p.state.head, 0);
  p.run('goToCut', 1);
  assert.strictEqual(p.state.head, 5 * SECOND);
  p.run('stepFrames', -1);
  assert.strictEqual(p.state.head, 5 * SECOND - FRAME);
  p.run('volumeBy', -3);
  assert.ok(Math.abs(p.a[0].list[0].level.getValue() - 0.12589) < 0.0001);
  p.run('muteClip', true);
  assert.strictEqual(p.a[0].list[0].disabled, true);
  p.run('deleteClip');
  assert.deepStrictEqual([p.v[0].list.length, p.a[0].list.length, p.a[1].list.length], [1, 1, 2]);
});

test('every phrase leads to something that exists', () => {
  const src = fs.readFileSync(path.join(__dirname, '../panel/jsx/voice.jsx'), 'utf8');
  const all = commands.phrases(false);
  assert.strictEqual(all.length / 2, commands.GROUPS.flatMap((g) => g.commands.flatMap((c) => c.say)).length, 'no phrase used twice');
  for (const phrase of all) {
    const { command: c } = commands.resolve(phrase, 0.25);
    assert.ok(c.jsx || c.keys || c.helper, phrase);
    if (c.jsx) { assert.match(src, new RegExp(`^    ${c.jsx}: function`, 'm'), phrase); }
  }
  assert.deepStrictEqual(commands.resolve('back fifteen seconds').args, [-15]);
  assert.deepStrictEqual(commands.resolve('split here move up', 0.3).args, [0.3]);
  assert.strictEqual(commands.resolve('hello there'), null);
});

function runPlan(p, steps) {
  p.run('begin');
  for (const s of planner.toCalls(steps)) {
    for (const c of s.calls) { assert.match(p.run(c.jsx, ...c.args), /^ok/, s.name); }
  }
  p.run('finish');
}

test('a sentence of several edits lands on the right clips and is undone in one go', () => {
  const p = premiere();
  const before = p.state.undo;
  // "Split at five, move up 30 percent and scale to 120, then cut out ten to twelve"
  runPlan(p, [
    { do: 'split', at: 5 }, { do: 'move', at: 5, y: -30 }, { do: 'set_scale', at: 5, value: 120 },
    { do: 'split', at: 10 }, { do: 'split', at: 12 }, { do: 'delete', at: 10 }, { do: 'change_volume', at: 12, value: -6 },
    { do: 'set_opacity', at: 12, value: 50 }
  ]);
  const clips = p.v[0].list.slice().sort((a, b) => a.start.ticks - b.start.ticks);
  assert.deepStrictEqual(clips.map((c) => [c.start.seconds, c.end.seconds]), [[0, 5], [5, 10], [12, 20]]);
  assert.deepStrictEqual(clips.map(y), [0.5, 0.2, 0.2]);
  assert.strictEqual(clips[1].scale.getValue(), 120);
  assert.strictEqual(clips[2].opacity.getValue(), 50);
  assert.strictEqual(p.a[0].list.length, 3);
  const made = p.state.undo - before;
  p.run('undo');
  assert.strictEqual(p.state.undone, made);
});

test('a named track is the one that changes', () => {
  const p = premiere();
  const broll = p.clip(p.v[1], 'broll', 0, 20 * SECOND);
  p.v[1].list.push(broll);
  runPlan(p, [{ do: 'move', at: 3, track: 'V2', y: 20 }, { do: 'mute', at: 3, track: 'A2' }]);
  assert.strictEqual(y(broll), 0.7);
  assert.strictEqual(y(p.v[0].list[0]), 0.5);
  assert.strictEqual(p.a[1].list[0].disabled, true);
  assert.strictEqual(p.a[0].list[0].disabled, false);
  assert.match(p.run('focus', 0, 'V9'), /no clip on V9/);
});

test('the timeline description is valid JSON whatever the clip is called', () => {
  const p = premiere();
  const d = JSON.parse(p.run('describe', 5 * SECOND).slice(3));
  assert.strictEqual(d.playhead, 5);
  assert.strictEqual(d.frames_per_second, 25);
  assert.deepStrictEqual(d.clips[0], { track: 'V1', name: 'head "take" é.mp4', start: 0, end: 20, x: 50, y: 50, scale: 100 });
});

test('bad plans are refused before anything runs', () => {
  assert.throws(() => planner.toCalls([{ do: 'format_disk' }]), /do not know/);
  assert.throws(() => planner.toCalls([{ do: 'constructor' }]), /do not know/);
  assert.throws(() => planner.toCalls([{ do: 'split', at: '5' }]), /could not work out the at/);
  assert.throws(() => planner.toCalls([{ do: 'set_scale', value: 9e9 }]), /value/);
  assert.throws(() => planner.toCalls(Array(61).fill({ do: 'play' })), /too many/);
  const src = fs.readFileSync(path.join(__dirname, '../panel/jsx/voice.jsx'), 'utf8');
  for (const name of Object.keys(planner.STEPS)) {
    for (const c of planner.toCalls([{ do: name, at: 1, x: 1, y: 1, value: 5, track: 'V1' }])[0].calls) {
      if (c.jsx) { assert.match(src, new RegExp(`^    ${c.jsx}: function`, 'm'), name); }
    }
  }
});

test('replies from Gemini', () => {
  const reply = (text) => JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hmm', thought: true }, { text }] } }] });
  assert.strictEqual(planner.parse(200, reply('{"heard":"a","steps":[],"say":"b"}')).say, 'b');
  assert.throws(() => planner.parse(200, reply('sorry')), /say it again/);
  assert.throws(() => planner.parse(400, '{"error":{"message":"API key not valid."}}'), /did not accept the key/);
  assert.throws(() => planner.parse(429, ''), /limit/);
});

test('a slow or busy model does not hold up a request', async () => {
  const later = (ms, answer) => new Promise((resolve) => { setTimeout(resolve, ms, answer); });
  const busy = (model) => (/lite/.test(model) ? later(5, model) : Promise.reject(new Error('busy')));
  assert.match(await planner.firstAnswer(busy, 1000, 2000), /lite/);
  const slow = (model) => later(/lite/.test(model) ? 5 : 400, model);
  assert.match(await planner.firstAnswer(slow, 20, 2000), /lite/);
  assert.match(await planner.firstAnswer((model) => later(5, model), 1000, 2000), /3\.8/);
  await assert.rejects(planner.firstAnswer(() => later(300), 10, 50), /too slow/);
  await assert.rejects(planner.firstAnswer(() => Promise.reject(new Error('bad key')), 1000, 2000), /bad key/);
});

/* The panel itself, with stand-ins for the page, the listening helper, Premiere and Google. */
function panel(answers) {
  const elements = {};
  const element = (id) => (elements[id] = elements[id] || { id, value: '', style: {}, appendChild() {}, setAttribute() {}, on: {}, addEventListener(e, f) { this.on[e] = f; } });
  const ran = [], told = [], asked = [];
  let timeline = 1, hear;
  const nodeRequire = (name) => {
    if (name === 'child_process') {
      return { spawn: () => ({ stdout: { on: (e, f) => { hear = (m) => f(Buffer.from(JSON.stringify(m) + '\n')); } }, stderr: { on() {} }, stdin: { on() {}, end() {}, write: (t) => told.push(t.trim()) }, on() {} }) };
    }
    if (name === 'fs') {
      return { readFileSync: (f) => { if (/key/.test(f)) { return 'k'; } throw new Error('none'); }, writeFileSync() {}, unlinkSync() {} };
    }
    if (name === 'https') {
      return { request: (o, done) => ({ on() {}, end: (body) => {
        asked.push(JSON.parse(body).contents[0].parts.map((p) => p.text).join('\n'));
        const text = JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answers.shift()) }] } }] });
        setTimeout(() => done({ statusCode: 200, setEncoding() {}, on: (e, f) => f(e === 'data' ? text : undefined) }), 300);
      } }) };
    }
    return require(name);
  };
  const evalScript = (script, done) => {
    const name = /VE\.run\("(\w+)"/.exec(script)[1];
    ran.push(name);
    if (name === 'moveBy') { timeline++; }
    setTimeout(done, 1, 'ok|' + ({ position: '5', describe: 'timeline ' + timeline }[name] || ''));
  };
  const window = { VoiceCommands: commands, VoicePlanner: planner, __adobe_cep__: { evalScript }, addEventListener() {}, location: { pathname: '/C:/panel/index.html' } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../panel/js/main.js'), 'utf8'), {
    window, require: nodeRequire, setTimeout, clearTimeout, process, localStorage: { getItem: () => null, setItem() {} },
    document: { getElementById: element, createElement: () => element(Math.random()), hasFocus: () => false }
  });
  elements.mic.on.click();
  return { ran, told, asked, hear: (m) => hear({ ageMs: 0, ...m }), status: () => elements.status.textContent };
}
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const until = async (ok) => { for (let i = 0; i < 100 && !ok(); i++) { await wait(50); } assert.ok(ok()); };
const plan = (o) => ({ for_you: true, heard: '', steps: [], say: '', question: '', ...o });

test('commands are done while the AI is thinking, and it asks again if they changed the timeline', async () => {
  const p = panel([plan({ steps: [{ do: 'mute' }] }), plan({ steps: [{ do: 'mute' }], say: 'Muted it' })]);
  p.hear({ type: 'sentence', text: 'get rid of the sound on this one' });
  await until(() => p.asked.length === 1);
  p.hear({ type: 'heard', text: 'move up' });
  await wait(100);
  assert.ok(p.ran.includes('moveBy') && !p.ran.includes('muteClip'));
  await until(() => p.told.includes('DONE Muted it'));
  assert.strictEqual(p.asked.length, 2);
  assert.match(p.asked[1], /get rid of the sound/);
  assert.strictEqual(p.ran.filter((n) => n === 'muteClip').length, 1);
});

test('it asks out loud when unsure, remembers, and keeps quiet when not spoken to', async () => {
  const p = panel([plan({ question: 'Which clip?' }), plan({ steps: [{ do: 'mute' }], say: 'Muted' }), plan({ for_you: false })]);
  p.hear({ type: 'sentence', text: 'mute that one' });
  await until(() => p.told.includes('ASK Which clip?'));
  p.hear({ type: 'sentence', text: 'the first' });
  await until(() => p.told.includes('DONE Muted'));
  assert.match(p.asked[1], /mute that one[^]*You asked: Which clip\?/);
  p.hear({ type: 'sentence', text: 'what is for dinner' });
  await until(() => p.asked.length === 3 && p.status() === 'Listening.');
  assert.strictEqual(p.told.length, 2);
});

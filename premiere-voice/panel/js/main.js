/*
 * Voice Editor panel. A small Windows helper (listener/listen.ps1) does the listening: Google's Gemini
 * hears each phrase, or engines on this PC without a key or internet. Whole sentences are sent
 * to Gemini to be understood (planner.js). This file runs the resulting edits.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var nodeRequire = (typeof require !== 'undefined') ? require
    : (typeof cep_node !== 'undefined' ? cep_node.require : null);
  var commands = window.VoiceCommands;
  var planner = window.VoicePlanner;
  var talk = window.VoiceTalk;
  var helper = null;
  var keysDone = null;   // called when the helper has tried a shortcut

  function status(text, bad) {
    $('status').textContent = text;
    $('status').className = bad ? 'bad' : '';
  }

  // ---- settings
  $('amount').value = localStorage.getItem('amount') || 25;
  $('wake').checked = localStorage.getItem('wake') === '1';
  ['style', 'where', 'grade'].forEach(function (id) {
    $(id).value = localStorage.getItem(id) || { style: 'tiktok', where: 'marked', grade: '2' }[id];
    $(id).addEventListener('change', function () { localStorage.setItem(id, $(id).value); showStyle(); });
  });
  $('script').value = localStorage.getItem('script') || '';
  $('script').addEventListener('change', function () { localStorage.setItem('script', $('script').value); });
  function amount() {
    var n = Number($('amount').value);
    return Math.min(60, Math.max(5, n || 25)) / 100;
  }
  $('amount').addEventListener('change', function () {
    $('amount').value = Math.round(amount() * 100);
    localStorage.setItem('amount', $('amount').value);
  });
  $('wake').addEventListener('change', function () {
    localStorage.setItem('wake', $('wake').checked ? '1' : '0');
    if (helper) { stop(); start(); }
  });

  // The key lives in a file only this Windows user can read, not in the panel's folder.
  function keyFile() {
    var path = nodeRequire('path');
    return path.join(process.env.APPDATA || '', 'EyeconVoiceEditor', 'gemini-key.txt');
  }
  function readKey() {
    try { return nodeRequire('fs').readFileSync(keyFile(), 'utf8').trim(); } catch (e) { return ''; }
  }
  if (nodeRequire && readKey()) { $('key').placeholder = 'Saved'; }
  $('key').addEventListener('change', function () {
    var key = $('key').value.trim();
    if (!key) { return; }
    try {
      nodeRequire('fs').mkdirSync(nodeRequire('path').dirname(keyFile()), { recursive: true });
      nodeRequire('fs').writeFileSync(keyFile(), key);
      $('key').value = '';
      $('key').placeholder = 'Saved';
      status('Key saved.');
    } catch (e) { status('Could not save the key: ' + e.message, true); }
  });

  // ---- the list of things to say
  var onlyTiktok = [$('tiktok')];
  function showStyle() { onlyTiktok.forEach(function (e) { e.hidden = $('style').value !== 'tiktok'; }); }
  commands.GROUPS.forEach(function (g) {
    var h = document.createElement('h2');
    h.textContent = g.title;
    var ul = document.createElement('ul');
    g.commands.forEach(function (c) {
      var li = document.createElement('li');
      li.textContent = c.show || c.say[0];
      ul.appendChild(li);
    });
    $('list').appendChild(h);
    $('list').appendChild(ul);
    if (g.tiktok) { onlyTiktok.push(h, ul); }
  });
  showStyle();

  // ---- talking to Premiere
  function premiere(name, args, wait) {
    var busy = name === 'talkSound' ? ' while saving the sound' : name === 'talkPart' ? ' while reading the timeline' : '';
    var list = ['"' + name + '"'].concat(args.map(function (a) { return JSON.stringify(a); }));
    return new Promise(function (resolve, reject) {
      // It answers nothing while one of its own windows is waiting for a click, which would hold up everything after.
      var timer = setTimeout(function () { reject(new Error('Premiere is not answering' + busy + '. Close any window it has open, then try again.')); }, wait || 20000);
      window.__adobe_cep__.evalScript('VE.run(' + list.join(',') + ')', function (raw) {
        clearTimeout(timer);
        var text = String(raw);
        var bar = text.indexOf('|');
        if (text.slice(0, bar) === 'ok') { resolve(text.slice(bar + 1)); }
        else { reject(new Error(bar > 0 ? text.slice(bar + 1) : 'Premiere could not run that.')); }
      });
    });
  }

  /*
   * Where the playhead was when you started speaking. If the video is playing it has moved on since,
   * so measure how fast it is moving and wind back by how long ago you started.
   */
  var lastHead = -1;   // where it was a moment ago
  function playheadWhenSpoken(startedAt) {
    var TICKS_PER_MS = 254016000;
    var t1, p1;
    return premiere('position', []).then(function (p) {
      p1 = Number(p);
      t1 = Date.now();
      return new Promise(function (r) { setTimeout(r, 150); });
    }).then(function () { return premiere('position', []); }).then(function (p2) {
      lastHead = Number(p2);
      var speed = Math.round((Number(p2) - p1) / ((Date.now() - t1) * TICKS_PER_MS));
      return speed === 0 ? p1 : Math.max(0, p1 - speed * (t1 - startedAt) * TICKS_PER_MS);
    });
  }

  /* Presses a Premiere shortcut. Rejects if Premiere's timeline isn't what would receive it. */
  function press(keys) {
    var clickFirst = new Error('Click your timeline once, then say it again.');
    if (document.hasFocus() || !helper) { return Promise.reject(clickFirst); }
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { keysDone = null; reject(clickFirst); }, 3000);
      keysDone = function (ok) {
        clearTimeout(timer);
        keysDone = null;
        // Give Premiere a moment to finish before the next step reads the timeline.
        if (ok) { setTimeout(resolve, 400); } else { reject(clickFirst); }
      };
      helper.stdin.write('KEYS ' + keys + '\n');
    });
  }

  function askGemini(said, timeline, picture) {
    var key = readKey();
    if (!key) { return Promise.reject(new Error('Paste your Gemini key in the panel first.')); }
    var before = history.filter(function (h) { return Date.now() - h.at < 600000; }).map(function (h) { return h.text; }).join('\n');
    timeline += '\nSaved looks: ' + (JSON.stringify(lookNames()));
    return planner.firstAnswer(function (model) {
      return ask(planner.request(model, said, timeline, picture, before, amount()), key);
    }, 2500, 10000);
  }

  // ---- saved looks, kept for every project
  function looksFile() { return nodeRequire('path').join(nodeRequire('path').dirname(keyFile()), 'looks.json'); }
  function readLooks() {
    var fs = nodeRequire('fs');
    if (!fs.existsSync(looksFile())) { return []; }
    try { return JSON.parse(fs.readFileSync(looksFile(), 'utf8')); }
    catch (e) { throw new Error('The file with your saved looks could not be read, so I left it alone.'); }
  }
  function lookNames() {
    try { return readLooks().map(function (l) { return l.name; }); } catch (e) { return []; }
  }

  /* Saves or pastes a look. Gives what to tell them, if anything. */
  function doLook(c) {
    var looks = readLooks();
    var old = looks.filter(function (l) { return l.name.toLowerCase() === c.name.toLowerCase(); })[0];
    if (c.look === 'paste') {
      if (!old) { throw new Error('There is no saved look called ' + c.name + '.'); }
      return premiere('pasteLook', [{ clips: old.clips, sounds: old.sounds }].concat(c.range));
    }
    if (old && !c.replace) { throw new Error('You already have a look called ' + old.name + '. Say "replace it", or give another name.'); }
    return premiere('readLook', c.range).then(function (text) {
      var look = JSON.parse(text);
      var count = look.clips.length;
      looks = looks.filter(function (l) { return l !== old; }).concat({ name: c.name, clips: look.clips, sounds: look.sounds });
      var fs = nodeRequire('fs');
      fs.mkdirSync(nodeRequire('path').dirname(looksFile()), { recursive: true });
      // Written beside it first, so a crash can't lose the looks already there.
      fs.writeFileSync(looksFile() + '.new', JSON.stringify(looks));
      fs.renameSync(looksFile() + '.new', looksFile());
      return 'Saved ' + c.name + ' from ' + count + (count === 1 ? ' clip' : ' clips') + (look.sounds.length ? ' and the sound underneath' : '');
    });
  }

  // So that "a bit more" means something.
  var history = [];
  function remember(text) {
    history.push({ at: Date.now(), text: text });
    history = history.slice(-8);
  }

  // Shown over Premiere, or asked out loud, by the helper.
  function tell(how, text) {
    if (helper) { helper.stdin.write(how + ' ' + text.replace(/\s+/g, ' ') + '\n'); }
  }

  function ask(call, key, read, wait) {
    var body = JSON.stringify(call.body);
    return new Promise(function (resolve, reject) {
      var req = nodeRequire('https').request({
        hostname: 'generativelanguage.googleapis.com', path: call.path, method: 'POST', timeout: wait || 10000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': nodeRequire('buffer').Buffer.byteLength(body), 'x-goog-api-key': key }
      }, function (res) {
        var text = '';
        res.setEncoding('utf8');
        res.on('data', function (d) { text += d; });
        res.on('end', function () {
          try { resolve((read || planner.parse)(res.statusCode, text)); } catch (e) { reject(e); }
        });
      });
      req.on('timeout', function () { req.destroy(new Error('Gemini took too long. Try again.')); });
      req.on('error', function (e) { reject(e.code ? new Error('Could not reach Gemini. Check the internet connection.') : e); });
      req.end(body);
    });
  }

  function runSteps(plan) {
    var steps = planner.toCalls(plan.steps);   // refuses the whole plan if any step is wrong
    var done = 0, notes = [];
    if (!steps.length) { throw new Error(plan.say || 'I could not turn that into edits.'); }
    if (steps[0].calls[0] && steps[0].calls[0].talk) { return doTalk(steps[0].calls[0].talk, steps[0].calls[0].grade); }
    if (document.hasFocus() && steps.some(function (s) { return s.calls.some(function (c) { return c.keys; }); })) {
      throw new Error('Click your timeline once, then say it again.');
    }
    return premiere('begin', []).then(function () {
      return steps.reduce(function (before, step) {
        return before.then(function () {
          return step.calls.reduce(function (p, c) {
            return p.then(function () {
              if (c.look) { return Promise.resolve(doLook(c)).then(function (note) { notes.push(note); }); }
              return c.keys ? press(c.keys) : premiere(c.jsx, c.args);
            });
          }, Promise.resolve());
        }).then(function () { done++; });
      }, Promise.resolve());
    }).then(function () {
      return premiere('finish', []).then(function () { return notes.join('. '); });
    }, function (e) {
      return premiere('finish', []).then(function () {
        throw new Error('Did ' + done + ' of ' + steps.length + ' steps, then stopped at "' + steps[done].name + '": ' + e.message +
          (done ? ' Say "undo that" to take them back.' : ''));
      });
    });
  }

  /* The frame on screen as a jpeg in base64, or '' if Premiere won't give one: the AI can do without. */
  function frameOnScreen() {
    var fs = nodeRequire('fs');
    var file = nodeRequire('path').join(nodeRequire('os').tmpdir(), 'eyecon-voice-frame.jpg');
    var names = [file, file + '.jpg'];   // some versions add their own ending
    function clear() { names.forEach(function (n) { try { fs.unlinkSync(n); } catch (e) { /* not there */ } }); }
    function read(tries) {
      for (var i = 0; i < names.length; i++) {
        try {
          var jpeg = fs.readFileSync(names[i]);
          var n = jpeg.length;
          if (n > 4 && n < 4000000 && jpeg[n - 2] === 0xFF && jpeg[n - 1] === 0xD9) { return jpeg.toString('base64'); }   // all written
        } catch (e) { /* not there yet */ }
      }
      if (!tries) { return ''; }
      return new Promise(function (r) { setTimeout(r, 100); }).then(function () { return read(tries - 1); });
    }
    clear();
    return premiere('frame', [file.replace(/\\/g, '/')]).then(function () { return read(8); }).catch(function () { return ''; })
      .then(function (jpeg) { clear(); return jpeg; });
  }

  /*
   * Works out a request without holding up the commands said meanwhile. If one of those changed the timeline, the
   * answer no longer fits, so it is asked again.
   */
  function workOut(said, at, picture, tries) {
    var seen;
    return inTurn(function () { return premiere('describe', [at]); }).then(function (timeline) {
      seen = timeline;
      return askGemini(said, timeline, picture);
    }).then(function (plan) {
      if (!plan.forYou) { status('Listening.'); return; }
      var heard = '“' + (said.text || plan.heard) + '”: ';
      if (plan.question) {
        remember('They said: ' + (said.text || plan.heard) + '\nYou asked: ' + plan.question);
        status(heard + plan.question);
        tell('ASK', plan.question);
        return;
      }
      return inTurn(function () {
        return premiere('describe', [at]).then(function (now) {
          if (now !== seen) { return false; }
          return Promise.resolve().then(function () { return runSteps(plan); }).then(function (note) {
            if (note) { plan.say = note; }   // what really happened, rather than what it meant to do
            return true;
          });
        });
      }).then(function (done) {
        if (!done) {
          if (!tries) { throw new Error('The timeline changed while I was working that out. Please say it again.'); }
          return workOut(said, at, picture, tries - 1);
        }
        remember('They said: ' + (said.text || plan.heard) + '\nYou did: ' + JSON.stringify(plan.steps) + '\nYou said: ' + plan.say);
        status('Done. ' + heard + plan.say);
        tell('DONE', plan.say || 'Done');
      }, function (e) {
        remember('They said: ' + (said.text || plan.heard) + '\nIt went wrong: ' + e.message);
        throw new Error(heard + e.message);
      });
    });
  }

  var thinking = Promise.resolve();
  function sentence(said, startedAt) {
    // Both as they are now, even if an earlier request is still being worked out.
    var now = playheadWhenSpoken(startedAt).then(function (at) {
      return (at === lastHead ? frameOnScreen() : Promise.resolve('')).then(function (picture) { return { at: at, picture: picture }; });
    });
    now.catch(function () { /* reported below */ });
    thinking = thinking.then(function () {
      status('Working that out…');
      return now;
    }).then(function (n) { return workOut(said, n.at, n.picture, 2); }).catch(function (e) {
      status(e.message, true);
      tell('SORRY', e.message);
    });
  }

  function act(hit, startedAt) {
    var c = hit.command;
    if (c.talk) { return Promise.resolve().then(function () { return doTalk(c.talk); }).then(status); }
    if (c.keys && document.hasFocus()) {
      return Promise.reject(new Error('Click your timeline once, then say it again.'));
    }
    var before = c.at
      ? playheadWhenSpoken(startedAt).then(function (at) { return [at].concat(hit.args); })
      : Promise.resolve(hit.args);
    return before.then(function (args) {
      return c.jsx ? premiere(c.jsx, args) : '';
    }).then(function (message) {
      return c.keys ? press(c.keys).then(function () { return ''; }) : message;
    }).then(function (message) {
      status('“' + hit.phrase + '”' + (message ? ': ' + message : ''));
    });
  }

  // ---- talking videos: cutting the pauses, and changing camera at every sentence
  var TICKS = 254016000000;
  var MINUTES = 60000;

  /* One of Premiere's own presets for wav sound. */
  function wavPreset(folder) {
    var fs = nodeRequire('fs'), path = nodeRequire('path');
    function list(dir) { try { return fs.readdirSync(dir).map(function (n) { return path.join(dir, n); }); } catch (e) { return []; } }
    var programs = [folder.replace(/[^\\\/]*\.exe$/i, '')].concat(list('C:\\Program Files\\Adobe').filter(function (p) { return /Premiere Pro/.test(p); }));
    var found = [];
    programs.forEach(function (p) {
      list(path.join(p, 'MediaIO', 'systempresets')).filter(function (d) { return /_57415645$/i.test(d); }).forEach(function (d) {   // "WAVE"
        found = found.concat(list(d).filter(function (f) { return /\.epr$/i.test(f); }));
      });
    });
    var best = found.filter(function (f) { return /48/.test(path.basename(f)) && /16/.test(path.basename(f)); })[0] || found[0];
    if (!best) { throw new Error('I could not find Premiere\'s preset for saving sound.'); }
    return best.replace(/\\/g, '/');
  }

  /* The sound of the talking, from Premiere itself, so any footage works. */
  function talkSound(part, whole) {
    var fs = nodeRequire('fs'), long = (part.to - part.from) / TICKS > 600;
    var file = nodeRequire('path').join(nodeRequire('os').tmpdir(), 'eyecon-talking-' + Date.now() + '.wav');
    function clear() { try { fs.unlinkSync(file); } catch (e) { /* not there */ } }
    function settled(size, tries) {   // it can still be writing the end
      return new Promise(function (r) { setTimeout(r, 300); }).then(function () {
        var now = fs.existsSync(file) ? fs.statSync(file).size : 0;
        if (now > 44 && now === size) { return long ? talk.readLongWav(fs, file, nodeRequire('buffer').Buffer) : talk.readWav(fs.readFileSync(file)); }
        if (!tries) { throw new Error('Premiere did not save the sound.'); }
        return settled(now, tries - 1);
      });
    }
    return premiere('talkSound', [file.replace(/\\/g, '/'), wavPreset(part.premiere), whole], 30 * MINUTES).then(function () { return settled(-1, 100); })
      .then(function (sound) {
        clear();
        // A second of room, as some presets round it.
        if (Math.abs(sound.samples.length / sound.rate - (part.to - part.from) / TICKS) > 1) { throw new Error('Premiere saved the wrong part of the sound, so I left everything alone.'); }
        return sound;
      }, function (e) { clear(); throw e; });
  }

  /* Whether each phrase begins a sentence. Goes by the length of the pauses if Google can't be asked. */
  function newSentences(sound, list) {
    var isNew = [], key = readKey(), Buffer = nodeRequire('buffer').Buffer;
    if (!key) { return Promise.resolve({ isNew: talk.guess(sound, list), note: ' There is no Gemini key, so I went by the pauses.' }); }
    return talk.batches(list).reduce(function (before, batch) {
      return before.then(function () {
        return planner.firstAnswer(function (model) { return ask(talk.request(model, sound, list, batch, Buffer), key, planner.answerIn, MINUTES); }, 20000, MINUTES);
      }).then(function (answer) { talk.read(answer, batch, isNew); });
    }, Promise.resolve()).then(function () { return { isNew: isNew, note: '' }; }, function () {
      return { isNew: talk.guess(sound, list), note: ' Google didn\'t answer, so I went by the pauses.' };
    });
  }

  /* Runs the cuts. If one goes wrong, everything is put back. */
  function carryOut(whole, work, apart) {
    var copy;
    return premiere('talkBegin', [whole, !apart], MINUTES).then(function (name) { copy = name; return work(); }).then(function (text) {
      return premiere('talkEnd', []).then(function (more) { return text + more + ' The old version is kept as "' + copy + '".'; });
    }).catch(function (e) {
      if (!copy) { throw e; }
      return premiere('talkUndo', [], 5 * MINUTES).then(function () { throw new Error(e.message + ' I put everything back.'); }, function (u) { throw new Error(e.message + ' ' + u.message); });
    });
  }

  /* The pauses, as [from, to] on the timeline. */
  function findPauses(part, sound, grade, needed) {
    var frame = part.frame / TICKS, ranges = [];
    var found = [];
    try {
      found = talk.pauses(sound, grade, frame, part.shots.map(function (s) { return (s - part.from) / TICKS; }));
    } catch (e) {
      // Often they were all cut before. There can still be holes to close, or cameras to switch.
      if (!e.noPauses || (needed && !part.holes.length)) { throw e; }
    }
    found.forEach(function (p) {
      part.blocks.forEach(function (b) {   // the empty space between two videos isn't a pause
        var from = Math.max(part.from + p[0] * part.frame, b[0]), to = Math.min(part.from + p[1] * part.frame, b[1]);
        if (to - from >= 2 * part.frame) { ranges.push([from, to]); }
      });
    });
    // Holes that earlier cuts left are closed as well. Where one meets a pause they go together.
    return ranges.concat(part.holes).sort(function (a, b) { return a[0] - b[0]; }).reduce(function (out, r) {
      var last = out[out.length - 1];
      if (last && r[0] <= last[1]) { last[1] = Math.max(last[1], r[1]); } else { out.push(r.slice()); }
      return out;
    }, []);
  }

  /* Takes them out and closes the holes. Gives what to tell them. */
  function takeOut(ranges) {
    var last = ranges.slice().reverse(), left = [];
    while (last.length) { left.push(last.splice(0, 4)); }
    return left.reduce(function (before, some, i) {
      return before.then(function () {
        status('Cutting pause ' + (i * 4 + 1) + ' of ' + ranges.length + '…');
        return premiere('talkCut', [some], 10 * MINUTES);
      });
    }, Promise.resolve()).then(function () {
      status('Closing the gaps…');
      return premiere('talkClose', [ranges], 10 * MINUTES);
    }).then(function () {
      var seconds = ranges.reduce(function (sum, r) { return sum + r[1] - r[0]; }, 0) / TICKS;
      return 'Cut ' + ranges.length + (ranges.length === 1 ? ' pause' : ' pauses') + ', ' + Math.round(seconds * 10) / 10 + ' seconds in all.';
    });
  }

  function cutPauses(part, sound, grade, whole) {
    var ranges = findPauses(part, sound, grade, true);
    if (!ranges.length) { return Promise.resolve('There are no pauses to cut there.'); }
    return carryOut(whole, function () {
      return takeOut(ranges).then(function (text) {
        // The cuts are good without this, so it is no reason to take them back.
        return changeAgain(whole).then(function () { return text; }, function (e) { return text + ' I could not line the cameras up again: ' + e.message; });
      });
    });
  }

  function shotsIn(part, blocks, starts) { return talk.shots(blocks, part.jumps, starts, 1.2 * TICKS, 0.25 * TICKS); }

  /* After pauses are cut in videos whose cameras were switched before, two shots of one camera can meet. */
  function changeAgain(whole) {
    return premiere('talkPart', [whole, true], 5 * MINUTES).then(function (text) {
      var part = JSON.parse(text), again = part.blocks.filter(function (b, i) { return part.switched[i]; });
      if (!again.length) { return ''; }
      status('Lining the cameras up again…');
      var others = part.blocks.filter(function (b, i) { return !part.switched[i]; }).map(function (b) { return b[0]; });
      return premiere('talkCameras', [shotsIn(part, again, part.changes), others], 10 * MINUTES);
    });
  }

  /* Where the sentences begin on the timeline: {starts, note}. */
  function findSentences(part, sound) {
    var list = talk.phrases(sound, part.cuts.concat(part.blocks.map(function (b) { return b[0]; })).map(function (c) { return (c - part.from) / TICKS; }));
    status('Working out the sentences…');
    return newSentences(sound, list).then(function (found) {
      return { note: found.note, starts: list.filter(function (p, i) { return i && found.isNew[i]; }).map(function (p) { return part.from + Math.round(p[0] * TICKS / part.frame) * part.frame; }) };
    });
  }

  /* Versions before 9 took shots of the upper camera out instead of switching them off. They go back in first. */
  function mend(before) {
    return premiere('talkMend', [], 5 * MINUTES).then(function (left) {
      if (!Number(left)) { return ''; }
      status('Putting back the shots of the top camera: ' + left + ' to go…');
      if (Number(left) === before) { throw new Error('Premiere did not put the other camera back.'); }
      return mend(Number(left));
    });
  }
  function takeTurns(times) {
    status('Switching cameras…');
    return mend(0).then(function () { return premiere('talkCameras', [times, []], 10 * MINUTES).then(function (shots) { return 'Switched cameras: ' + shots + ' shots.'; }); });
  }

  function switchCameras(part, sound, whole) {
    return findSentences(part, sound).then(function (found) {
      var times = shotsIn(part, part.blocks, found.starts);
      if (!times.length) { return 'There is only one sentence there and no cuts, so there is nowhere to switch.' + found.note; }
      return carryOut(whole, function () { return takeTurns(times).then(function (text) { return text + found.note; }); });
    });
  }

  /*
   * The pauses first, then the cameras, as one job with one undo. The sentences are found before anything is cut, while
   * the pauses can still be heard, and then moved along with the cuts.
   */
  function cutAndSwitch(part, sound, grade, whole) {
    var ranges = findPauses(part, sound, grade);
    if (!ranges.length) { return switchCameras(part, sound, whole); }
    function moved(time) {
      var block = part.blocks.filter(function (b) { return time >= b[0] && time < b[1]; })[0];
      return ranges.reduce(function (at, r) { return block && r[0] >= block[0] && r[0] < time ? at - (Math.min(time, r[1]) - r[0]) : at; }, time);
    }
    return findSentences(part, sound).then(function (found) {
      return carryOut(whole, function () {
        return takeOut(ranges).then(function (text) {
          return premiere('talkPart', [whole, true], 5 * MINUTES).then(function (after) {
            after = JSON.parse(after);
            return takeTurns(shotsIn(after, after.blocks, found.starts.map(moved)));
          }).then(function (more) { return text + ' ' + more + found.note; }, function (e) {
            // With only one camera, the pauses are still worth having.
            return text + ' I left the cameras. ' + e.message;
          });
        });
      });
    });
  }

  // ---- checking against the script
  // Premiere's marker colours, and the same in the panel's list.
  var MARKS = { missing: [1, '#d9534f'], found: [0, '#5cb85c'], moved: [7, '#4bc5d9'], twice: [4, '#e0c341'], wrong: [3, '#e08a3c'] };

  function clock(ticks) {
    var s = Math.max(0, Math.round(ticks / TICKS));
    return Math.floor(s / 60) + ':' + ('0' + s % 60).slice(-2);
  }

  /*
   * Asks one model after the other, twice round. A limit per minute is waited out; a model whose limit for today is
   * used up is left alone for a while. make(model) gives the request, read(answer) what it says, or throws.
   */
  var spent = {};
  function askPatiently(models, make, read) {
    var key = readKey(), turns = models.concat(models), busy = false;
    if (!key) { return Promise.reject(new Error('I need Google to understand the talking. Paste your Gemini key in the panel first.')); }
    function go(n, why) {
      if (n === turns.length) { return Promise.reject(why); }
      var model = turns[n];
      if (spent[model] && Date.now() - spent[model].at < 10 * MINUTES) { return go(n + 1, spent[model].why); }
      return new Promise(function (r) { if (n === models.length && busy) { setTimeout(r, 0.6 * MINUTES); } else { r(); } }).then(function () {
        return ask(make(model), key, planner.answerIn, 2 * MINUTES);
      }).then(read).catch(function (e) {
        if (e.limit === 'day') { spent[model] = { at: Date.now(), why: e }; }
        busy = busy || e.limit === 'minute';
        return go(n + 1, e);
      });
    }
    return go(0);
  }

  // The quick model has the bigger free limit by far, so it does the writing down. The better one does the comparing.
  var QUICK = planner.MODELS.slice().reverse();

  /* The words of each phrase. What was written down before is kept while the panel is open, so checking again costs nothing. */
  var written = {};
  function writeDown(sound, list, doing) {
    var words = [], Buffer = nodeRequire('buffer').Buffer, crypto = nodeRequire('crypto'), groups = talk.batches(list);
    return groups.reduce(function (before, batch, n) {
      return before.then(function () {
        var parts = [];
        for (var i = batch[0]; i < batch[1]; i++) {
          var data = talk.piece(sound, list[i][0], list[i][1], Buffer), id = crypto.createHash('md5').update(data).digest('hex');
          if (written[id] === undefined) { parts.push({ number: i + 1, data: data, id: id }); } else { words[i] = written[id]; }
        }
        function hear() {
          return askPatiently(QUICK, function (model) { return talk.wordsRequest(model, parts); }, talk.readWords).then(function (heard) {
            parts = parts.filter(function (p) {
              if (heard[p.number] === undefined) { return true; }
              words[p.number - 1] = written[p.id] = heard[p.number];
              return false;
            });
          });
        }
        if (!parts.length) { return null; }
        status(doing + (groups.length > 1 ? ' (' + (n + 1) + ' of ' + groups.length + ')' : '') + '…');
        return hear().then(function () { return parts.length ? hear() : null; }).then(function () {   // once more for any it left out
          if (parts.length > (batch[1] - batch[0]) / 5) { throw new Error('Google left out some of what was said. Please try again.'); }
          parts.forEach(function (p) { words[p.number - 1] = ''; });
        });
      });
    }, Promise.resolve()).then(function () { return words; });
  }

  /* What each phrase says of the script. video: which video each is in. */
  function askScript(script, sound, list, video, doing, models) {
    return writeDown(sound, list, doing).then(function (words) {
      return talk.rounds(video).reduce(function (before, batch) {
        return before.then(function (said) {
          if (!words.slice(batch[0], batch[1]).some(Boolean)) { return said.concat(talk.readScript(null, batch, words, script.length)); }
          status('Comparing it with your script…');
          return askPatiently(models, function (model) { return talk.scriptRequest(model, script, words, video, batch); }, function (answer) {
            return talk.readScript(answer, batch, words, script.length);
          }).then(function (more) { return said.concat(more); });
        });
      }, Promise.resolve([]));
    }).then(function (said) { talk.settle(said, video, script); return said; });
  }

  /* The sound of some footage, all of it, or null if this PC has no ffmpeg or can't read it. */
  function footageSound(path) {
    var fs = nodeRequire('fs');
    var file = nodeRequire('path').join(nodeRequire('os').tmpdir(), 'eyecon-footage-' + Date.now() + '.wav');
    return new Promise(function (resolve) {
      var child = nodeRequire('child_process').spawn('ffmpeg', ['-v', 'error', '-i', path, '-t', '3600', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-y', file], { windowsHide: true });
      child.on('error', function () { resolve(null); });
      child.on('exit', function () {
        try { resolve(talk.readWav(fs.readFileSync(file))); } catch (e) { resolve(null); }
        try { fs.unlinkSync(file); } catch (e) { /* not there */ }
      });
    });
  }

  /*
   * Looks for lines that aren't in the video in the footage it was made from. Gives {line: {path, from, to, like}}, in
   * ticks. files: everywhere footage is used. near(line, file), if given, says whether to look for a line in a file.
   */
  function findMissing(script, missing, files, near, found) {
    var paths = files.map(function (f) { return f.path; }).filter(function (p, i, all) { return all.indexOf(p) === i; });
    found = found || {};
    return paths.reduce(function (before, path) {
      return before.then(function () {
        var used = files.filter(function (f) { return f.path === path; }), sound, list;
        var left = missing.filter(function (l) { return !found[l] && (!near || used.some(function (f) { return near(l, f); })); });
        if (!left.length) { return null; }
        var doing = 'Looking for what is missing in ' + nodeRequire('path').basename(path);
        status(doing + '…');
        return footageSound(path).then(function (s) {
          if (!s) { return null; }
          sound = s;
          try { list = talk.phrases(sound, []); } catch (e) { return null; }
          list = list.filter(function (p) {   // what is in the video already can't be it
            return !used.some(function (f) { return p[0] >= f['in'] / TICKS - 0.2 && p[1] <= (f['in'] + f.end - f.start) / TICKS + 0.2; });
          });
          return list.length ? askScript(script, sound, list, list.map(function () { return 0; }), doing, QUICK) : null;
        }).then(function (said) {
          if (!said) { return; }
          var takes = talk.takes(sound, list, said, left);
          Object.keys(takes).forEach(function (l) { found[l] = { path: path, from: takes[l][0] * TICKS, to: takes[l][1] * TICKS, like: used[0].start }; });
        });
      });
    }, Promise.resolve()).then(function () { return found; });
  }

  function tally(finds, names) {
    return names.map(function (n) { return [finds.filter(function (f) { return f.kind === n[0]; }).length, n[1]]; })
      .filter(function (p) { return p[0]; }).map(function (p) { return p[0] + ' ' + p[1]; }).join(', ');
  }

  function putMarkers(finds) {
    return premiere('talkMarkers', [finds.map(function (f) { return { at: f.at, length: f.length, name: f.name, note: f.note, colour: MARKS[f.kind][0] }; })], 5 * MINUTES).then(function () { show(finds); });
  }

  /* Several videos at once, against one script or many pasted together. Nothing is moved: it marks and lists what it finds. */
  function checkAll(part, sound, whole) {
    var scripts = talk.scripts($('script').value), script = scripts.lines, found = {}, said, missing, results = [], strangers = 0;
    var videos = part.blocks.map(function (b) { return [(b[0] - part.from) / TICKS, (b[1] - part.from) / TICKS]; });
    var all = talk.phrasesOfAll(sound, videos, part.cuts.map(function (c) { return (c - part.from) / TICKS; })), list = all.list, video = all.video;
    if (!list.length) { throw new Error('I can\'t hear anybody talking there. Check that the sound isn\'t muted.'); }
    function at(seconds) { return part.from + Math.round(seconds * TICKS / part.frame) * part.frame; }
    return askScript(script, sound, list, video, 'Writing down what they say', planner.MODELS).then(function (s) {
      said = s;
      missing = talk.missingFromAll(said, scripts.script);
      if (missing.length === script.length) { throw new Error('Nothing in these videos is from that script. Is it the right one?'); }
      videos.forEach(function (v, n) {
        var own = said.map(function (x, i) { return i; }).filter(function (i) { return video[i] === n; });
        if (!own.length) { return; }
        if (!own.some(function (i) { return said[i].lines.length; })) { strangers++; return; }
        var r = talk.compare(own.map(function (i) { return said[i]; }), script.length);
        results.push({ moved: r.moved.map(function (i) { return own[i]; }), twice: r.twice.map(function (i) { return own[i]; }) });
      });
      return putMarkers(findings());   // these are ready now; looking through the footage can take a while
    }).then(function () {
      if (!missing.length) { return ''; }
      var where = {};
      missing.forEach(function (m) { where[m.line] = part.blocks[video[m.part]]; });
      return premiere('talkFiles', [whole], 5 * MINUTES).then(function (text) {
        return findMissing(script, missing.map(function (m) { return m.line; }), JSON.parse(text), function (l, f) { return f.start < where[l][1] && f.end > where[l][0]; }, found);
      }).then(function () { return ''; }, function (e) { return ' I could not look through all of your footage: ' + e.message; });
    }).then(function (note) {
      return putMarkers(findings()).then(function () {
        var finds = findings(), counts = tally(finds, [['missing', 'missing'], ['moved', 'in the wrong place'], ['twice', 'said twice'], ['wrong', 'said differently']]), lost = Object.keys(found).length;
        return 'Checked ' + videos.length + ' videos. ' + (counts ? counts[0].toUpperCase() + counts.slice(1) + '. Click one in the list to go there.' : 'Every line of the script is there.') +
          (lost ? ' ' + lost + ' of the missing ' + (lost === 1 ? 'is' : 'are') + ' in your footage. To have lines put back, mark just that video and check again.' : '') +
          (strangers ? ' ' + strangers + (strangers === 1 ? ' video says' : ' videos say') + ' nothing from the script.' : '') + note;
      });
    });

    function findings() {
      var out = [];
      function add(kind, i, name, note) { out.push({ kind: kind, at: at(list[i][0]), length: at(list[i][1]) - at(list[i][0]), name: name, note: note }); }
      results.forEach(function (r) {
        r.moved.forEach(function (i) { add('moved', i, 'wrong place', said[i].words); });
        r.twice.forEach(function (i) { add('twice', i, 'said twice', said[i].words); });
      });
      said.forEach(function (s, i) { if (s.wrong && s.lines.length) { add('wrong', i, 'different', s.wrong + ' They said: ' + s.words); } });
      missing.forEach(function (m) {
        var f = found[m.line];
        out.push({ kind: 'missing', at: at(list[m.part][m.after ? 1 : 0]), length: 0, name: 'missing',
          note: script[m.line] + (f ? ' (it is in ' + nodeRequire('path').basename(f.path) + ' at ' + clock(f.from) + ')' : '') });
      });
      return out.sort(function (a, b) { return a.at - b.at; });
    }
  }

  function checkScript(part, sound, whole) {
    var script = talk.lines($('script').value), list, said, result, files, found = {};
    if (part.blocks.length > 1) { return checkAll(part, sound, whole); }
    var video = part.videos[0];
    function round(t) { return Math.round(t / part.frame) * part.frame; }
    list = talk.phrases(sound, part.cuts.map(function (c) { return (c - part.from) / TICKS; }));
    var bounds = list.map(function (p, i) { return i ? part.from + round(p[0] * TICKS) : Math.max(part.from, video[0]); }).concat([Math.min(part.to, video[1])]);
    return askScript(script, sound, list, list.map(function () { return 0; }), 'Writing down what they say', planner.MODELS).then(function (s) {
      said = s;
      result = talk.compare(said, script.length);
      if (result.missing.length === script.length) { throw new Error('Nothing in this video is from that script. Is it the right one?'); }
      return result.missing.length ? premiere('talkFiles', [whole], MINUTES).then(function (text) {
        files = JSON.parse(text);
        return findMissing(script, result.missing, files);
      }).then(function (f) { found = f; }, function () { /* they are only marked, then */ }) : null;
    }).then(function () {
      if (!result.moved.length && !Object.keys(found).length) { return ''; }
      return carryOut(whole, function () { status('Putting it in order…'); return fetchAll().then(arrange); }, true).catch(function (e) {
        found = {};
        result.stuck = true;
        return e.message + ' So I only marked what I found.';
      });
    }).then(function (note) {
      var finds = findings();
      return putMarkers(finds).then(function () {
        if (!finds.length) { return 'Every line of the script is there, in the right order.'; }
        return 'Script: ' + tally(finds, [['missing', 'missing'], ['found', 'found in your footage and put in'], ['moved', result.stuck ? 'in the wrong place' : 'moved'], ['twice', 'said twice'], ['wrong', 'said differently']]) + '. Click one in the list to go there. ' + note;
      });
    });

    /* Leaves each found line after the end of the timeline for now. The ones that don't work are only marked. */
    function fetchAll() {
      var at = round(part.end + 10 * TICKS);
      return Object.keys(found).reduce(function (before, l) {
        return before.then(function () {
          var f = found[l], here = at, length = round(f.to) - round(f.from);
          // The look of the line before it, if that is from the same footage.
          result.order.forEach(function (i) {
            files.forEach(function (c) { if (result.keys[i] < l && c.path === f.path && c.start <= bounds[i] && bounds[i] < c.end) { f.like = bounds[i]; } });
          });
          f.like = Math.max(f.like, bounds[0]);
          return premiere('talkFetch', [{ path: f.path, from: round(f.from), to: round(f.to) }, here, f.like], 2 * MINUTES).then(function () {
            f.now = [here, here + length];
            at += length + 10 * part.frame;
          }, function () { f.failed = true; return premiere('talkForget', [here], MINUTES); });
        });
      }, Promise.resolve());
    }

    /* Everything in its final order: {part} or {line}, with where it is now. */
    function sequence() {
      var out = [], lines = Object.keys(found).map(Number).filter(function (l) { return found[l].now; }).sort(function (a, b) { return a - b; });
      (result.stuck ? said.map(function (s, i) { return i; }) : result.order).forEach(function (i) {
        while (lines.length && lines[0] < result.keys[i]) { out.push({ line: lines[0], now: found[lines.shift()].now }); }
        out.push({ part: i, now: [bounds[i], bounds[i + 1]] });
      });
      return out.concat(lines.map(function (l) { return { line: l, now: found[l].now }; }));
    }

    function arrange() {
      var pieces = [];
      [[video[0], bounds[0]]].concat(sequence().map(function (s) { return s.now; }), [[bounds[bounds.length - 1], video[1]]]).forEach(function (p) {
        var last = pieces[pieces.length - 1];
        if (p[1] <= p[0]) { return; }
        if (last && last[1] === p[0]) { last[1] = p[1]; } else { pieces.push(p.slice()); }
      });
      if (pieces.length < 2) { return 'Everything else was in order.'; }
      return premiere('talkArrange', [pieces], 10 * MINUTES).then(function () { return ''; });
    }

    /* What to mark, where it is now. */
    function findings() {
      var out = [], at = bounds[0], seq = sequence().map(function (s) { s.at = at; at += s.now[1] - s.now[0]; return s; });
      function add(kind, where, length, name, note) { out.push({ kind: kind, at: where, length: length, name: name, note: note }); }
      seq.forEach(function (s) {
        var length = s.now[1] - s.now[0];
        if (s.line !== undefined) {
          add('found', s.at, length, 'put back', script[s.line] + ' (from ' + nodeRequire('path').basename(found[s.line].path) + ' at ' + clock(found[s.line].from) + ')');
          return;
        }
        var words = said[s.part].words;
        if (result.moved.indexOf(s.part) >= 0) { add('moved', s.at, length, result.stuck ? 'wrong place' : 'moved', words + (result.stuck ? '' : ' (was at ' + clock(s.now[0]) + ')')); }
        if (result.twice.indexOf(s.part) >= 0) { add('twice', s.at, length, 'said twice', words); }
        if (said[s.part].wrong) { add('wrong', s.at, length, 'different', said[s.part].wrong + ' They said: ' + words); }
      });
      result.missing.forEach(function (l) {
        var f = found[l];
        if (f && f.now) { return; }
        var next = seq.filter(function (s) { return s.part !== undefined && result.keys[s.part] > l; })[0];
        add('missing', next ? next.at : at, 0, 'missing', script[l] + (f ? ' (it is in ' + nodeRequire('path').basename(f.path) + ' at ' + clock(f.from) + ')' : ''));
      });
      return out.sort(function (a, b) { return a.at - b.at; });
    }
  }

  function show(finds) {
    $('findings').textContent = '';
    finds.forEach(function (f) {
      var li = document.createElement('li'), b = document.createElement('button');
      b.type = 'button';
      b.textContent = clock(f.at) + ' ' + f.name + ': ' + f.note;
      b.style.borderLeftColor = MARKS[f.kind][1];
      b.addEventListener('click', function () { inTurn(function () { return premiere('goToSeconds', [f.at / TICKS]); }).catch(function (e) { status(e.message, true); }); });
      li.appendChild(b);
      $('findings').appendChild(li);
    });
  }

  /* what: 'both', 'pauses', 'cameras' or 'check'. Gives what to tell them. Runs in the queue, like any other edit. */
  function doTalk(what, grade) {
    if ($('style').value !== 'tiktok') { throw new Error('Choose TikTok as the type of video first.'); }
    var whole = $('where').value === 'whole';
    if (!nodeRequire) { throw new Error('This panel was not installed properly. Run the installer again.'); }
    if (what === 'check' && !talk.lines($('script').value).length) { throw new Error('Paste your script in the box first.'); }
    status('Listening to the video…');
    return premiere('talkPart', [whole, what !== 'check'], 5 * MINUTES).then(function (text) {
      var part = JSON.parse(text);
      if (what !== 'check' && (part.to - part.from) / TICKS > 1800) { throw new Error('That is more than half an hour to cut at once. Mark a shorter part and choose In to Out.'); }
      if (part.to - part.from > 600 * TICKS) { status('Listening to the videos… Premiere can be busy for a few minutes.'); }
      return talkSound(part, whole).then(function (sound) {
        if (what === 'check') { return checkScript(part, sound, whole); }
        if (what === 'cameras') { return switchCameras(part, sound, whole); }
        return (what === 'both' ? cutAndSwitch : cutPauses)(part, sound, grade || Number($('grade').value), whole);
      });
    }).then(function (text) {
      return noteDone(what === 'both' ? ['pauses'].concat(/left the cameras/.test(text) ? [] : ['cameras']) : [what], whole).then(function () { return text; });
    });
  }

  var BUTTONS = ['both', 'pauses', 'cameras', 'check', 'untalk'];
  BUTTONS.forEach(function (id) {
    $(id).addEventListener('click', function () {
      var tools = BUTTONS.map($);
      tools.forEach(function (b) { b.disabled = true; });
      inTurn(function () { return id === 'untalk' ? premiere('talkUndo', [], 5 * MINUTES) : doTalk(id); }).then(function (text) {
        remember('They pressed a button. ' + text);
        status(text);
      }, function (e) { status(e.message, true); }).then(function () { tools.forEach(function (b) { b.disabled = false; }); return queue.then(look); });
    });
  });

  // One edit at a time, in the order they were said.
  var queue = Promise.resolve(), waiting = 0;
  function inTurn(work) {
    var result = queue.then(work);
    waiting++;
    queue = result.catch(function () { /* whoever asked for it reports it */ }).then(function () { waiting--; });
    return result;
  }

  // ---- what was done to which video, and when
  /*
   * Each record is {what, when, id, sequences, used}. used: the pieces of footage it was done to, as {path: [from, to, ...]}
   * in seconds, so it still fits after videos are moved or cut further. id: the safety copy made for it, to know it again if it is undone.
   */
  var DONE = { pauses: ['Done', 'Not done'], cameras: ['Done', 'Not done'], check: ['Checked', 'Not checked'] };
  function records() { try { return JSON.parse(localStorage.getItem('done')) || []; } catch (e) { return []; } }
  function keep(list) {
    for (list = list.slice(-60); list.length; list.shift()) {
      try { localStorage.setItem('done', JSON.stringify(list)); return; } catch (e) { /* full: forget the oldest */ }
    }
    localStorage.setItem('done', '[]');
  }

  function noteDone(jobs, whole) {
    return premiere('talkUsed', [whole], MINUTES).then(function (text) {
      var now = JSON.parse(text), list = records();
      // The safety copy was made before this, so it only has what was done earlier.
      if (now.copy && !list.some(function (r) { return r.id === now.copy; })) {
        list.forEach(function (r) { if (r.sequences.indexOf(now.sequence) >= 0) { r.sequences.push(now.copy); } });
      }
      jobs.forEach(function (what) { list.push({ what: what, when: Date.now(), id: now.copy, sequences: [now.sequence], used: now.used }); });
      keep(list);
    }).catch(function () { /* the work itself is done */ });
  }

  function ago(when) {
    var minutes = Math.floor((Date.now() - when) / MINUTES), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
    function many(n, name) { return n + ' ' + name + (n === 1 ? '' : 's') + ' ago'; }
    return minutes < 1 ? 'just now' : minutes < 60 ? many(minutes, 'minute') : hours < 24 ? many(hours, 'hour') : many(days, 'day');
  }

  function showDone(now) {
    var list = records();
    if (now.undone && list.some(function (r) { return r.id === now.undone; })) {
      list = list.filter(function (r) { return r.id !== now.undone; });
      keep(list);
    }
    Object.keys(DONE).forEach(function (what) {
      var all = list.filter(function (r) { return r.what === what && r.sequences.indexOf(now.sequence) >= 0; }), last = all[all.length - 1];
      var here = all.filter(function (r) {
        var used = (now.path && r.used[now.path]) || [];
        for (var i = 0; i < used.length; i += 2) { if (now.at >= used[i] - 0.05 && now.at <= used[i + 1] + 0.05) { return true; } }
        return false;
      }).pop();
      var before = last ? 'Last used ' + ago(last.when) + '.' : '';
      $(what + '-done').textContent = here ? DONE[what][0] + ' on this video ' + ago(here.when) + '.'
        : !now.path ? before
          : now.looks[what] ? 'Looks done on this video, but I don\'t know when.'
            : DONE[what][1] + ' on this video.' + (before ? ' ' + before : '');
    });
  }

  // ---- which version this is
  // A new version is put in the panel's folder while Premiere runs, but this one goes on until the panel is loaded again.
  function newest() {
    try {
      var here = decodeURIComponent(window.location.pathname).replace(/^\/([A-Za-z]:)/, '$1'), path = nodeRequire('path');
      return Number(/number: (\d+)/.exec(nodeRequire('fs').readFileSync(path.join(path.dirname(here), 'js', 'version.js'), 'utf8'))[1]);
    } catch (e) { return 0; }
  }
  function showVersion() {
    var mine = window.VoiceVersion, when = new Date(mine.updated), waits = newest();
    $('version').textContent = 'Version ' + mine.number + ', updated ' + ago(when.getTime()) + ' (' +
      when.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ')' +
      (waits > mine.number ? '. Version ' + waits + ' is installed: restart Premiere to use it.' : '');
    $('version').className = waits > mine.number ? 'old' : '';
  }

  var looking = null;
  function look() {
    showVersion();
    if (looking) { return looking; }
    if (waiting || $('style').value !== 'tiktok' || document.hidden) { return Promise.resolve(); }
    looking = premiere('talkNow', []).then(function (text) { showDone(JSON.parse(text)); }, function () {
      Object.keys(DONE).forEach(function (what) { $(what + '-done').textContent = ''; });
    }).then(function () { looking = null; });
    return looking;
  }
  setInterval(look, 3000);
  showVersion();
  function heard(text, startedAt) {
    var hit = commands.resolve(text, amount());
    if (!hit) { return; }
    inTurn(function () { return act(hit, startedAt); }).then(function () { remember('They used the command "' + hit.phrase + '"'); }).catch(function (e) {
      status('“' + hit.phrase + '”: ' + e.message, true);
    });
  }

  // ---- the listening helper
  function onLine(line) {
    var m;
    try { m = JSON.parse(line); } catch (e) { return; }
    if (m.type === 'ready') { status('Listening. Click your timeline, then speak.'); }
    else if (m.type === 'level') { $('bar').style.width = Math.min(100, m.value) + '%'; }
    else if (m.type === 'heard') { heard(m.text, Date.now() - m.ageMs); }
    else if (m.type === 'sentence') { sentence(m, Date.now() - m.ageMs); }
    else if (m.type === 'keys') { if (keysDone) { keysDone(m.ok); } }
    else if (m.type === 'error') { status(m.message, true); }
  }

  function start() {
    if (!nodeRequire) { status('This panel was not installed properly. Run the installer again.', true); return; }
    var path = nodeRequire('path');
    var fs = nodeRequire('fs');
    var os = nodeRequire('os');
    var here = decodeURIComponent(window.location.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    var script = path.join(path.dirname(here), 'listener', 'listen.ps1');
    var phraseFile = path.join(os.tmpdir(), 'eyecon-voice-phrases.txt');
    var child;
    try {
      fs.writeFileSync(phraseFile, commands.phrases($('wake').checked).join('\r\n'));
      child = nodeRequire('child_process').spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-PhraseFile', phraseFile],
        { windowsHide: true });
    } catch (e) {
      status('Could not start listening: ' + e.message, true);
      return;
    }
    helper = child;
    var failed = false;
    var buffer = '';
    child.stdout.on('data', function (d) {
      if (helper !== child) { return; }
      buffer += d.toString('utf8');
      var lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      lines.forEach(function (l) {
        if (l.indexOf('"type":"error"') >= 0) { failed = true; }
        onLine(l);
      });
    });
    var errors = '';
    child.stderr.on('data', function (d) { errors += d.toString('utf8'); });
    child.stdin.on('error', function () { /* the exit handler below reports it */ });
    child.on('error', function (e) { if (helper === child) { off(); status('Could not start listening: ' + e.message, true); } });
    child.on('exit', function () {
      if (helper !== child) { return; }
      off();
      if (!failed) { status('Listening stopped. ' + errors.trim().split('\n')[0], true); }
    });
    $('mic').textContent = 'Stop listening';
    $('mic').setAttribute('aria-pressed', 'true');
    status('Starting…');
  }

  function off() {
    helper = null;
    $('bar').style.width = '0';
    $('mic').textContent = 'Start listening';
    $('mic').setAttribute('aria-pressed', 'false');
  }

  function stop() {
    var child = helper;
    off();
    if (child) { child.stdin.end(); }   // the helper quits when its input closes
    status('Not listening.');
  }

  $('mic').addEventListener('click', function () { if (helper) { stop(); } else { start(); } });
  $('say').addEventListener('click', function () {
    if (!helper) { status('Click Start listening first.', true); return; }
    helper.stdin.write('SENTENCE\n');
    status('Go ahead, I am listening for a whole sentence.');
  });
  window.addEventListener('unload', function () { if (helper) { helper.stdin.end(); } });
}());

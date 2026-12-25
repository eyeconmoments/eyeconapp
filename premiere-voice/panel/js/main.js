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
  var helper = null;
  var keysDone = null;   // called when the helper has tried a shortcut

  function status(text, bad) {
    $('status').textContent = text;
    $('status').className = bad ? 'bad' : '';
  }

  // ---- settings
  $('amount').value = localStorage.getItem('amount') || 25;
  $('wake').checked = localStorage.getItem('wake') === '1';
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
  });

  // ---- talking to Premiere
  function premiere(name, args) {
    var list = ['"' + name + '"'].concat(args.map(function (a) { return JSON.stringify(a); }));
    return new Promise(function (resolve, reject) {
      // It answers nothing while one of its own windows is waiting for a click, which would hold up everything after.
      setTimeout(function () { reject(new Error('Premiere is not answering. Close any window it has open, then say it again.')); }, 20000);
      window.__adobe_cep__.evalScript('VE.run(' + list.join(',') + ')', function (raw) {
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

  function ask(call, key) {
    var body = JSON.stringify(call.body);
    return new Promise(function (resolve, reject) {
      var req = nodeRequire('https').request({
        hostname: 'generativelanguage.googleapis.com', path: call.path, method: 'POST', timeout: 10000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': nodeRequire('buffer').Buffer.byteLength(body), 'x-goog-api-key': key }
      }, function (res) {
        var text = '';
        res.setEncoding('utf8');
        res.on('data', function (d) { text += d; });
        res.on('end', function () {
          try { resolve(planner.parse(res.statusCode, text)); } catch (e) { reject(e); }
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

  // One edit at a time, in the order they were said.
  var queue = Promise.resolve();
  function inTurn(work) {
    var result = queue.then(work);
    queue = result.catch(function () { /* whoever asked for it reports it */ });
    return result;
  }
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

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
  function playheadWhenSpoken(startedAt) {
    var TICKS_PER_MS = 254016000;
    var t1, p1;
    return premiere('position', []).then(function (p) {
      p1 = Number(p);
      t1 = Date.now();
      return new Promise(function (r) { setTimeout(r, 150); });
    }).then(function () { return premiere('position', []); }).then(function (p2) {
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

  function askGemini(wavBase64, timeline) {
    var key = readKey();
    if (!key) { return Promise.reject(new Error('Paste your Gemini key in the panel first.')); }
    return planner.firstAnswer(function (model) { return ask(planner.request(model, wavBase64, timeline, amount()), key); }, 2500, 10000);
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
    var done = 0;
    if (!steps.length) { throw new Error(plan.say || 'I could not turn that into edits.'); }
    if (document.hasFocus() && steps.some(function (s) { return s.calls.some(function (c) { return c.keys; }); })) {
      throw new Error('Click your timeline once, then say it again.');
    }
    return premiere('begin', []).then(function () {
      return steps.reduce(function (before, step) {
        return before.then(function () {
          return step.calls.reduce(function (p, c) {
            return p.then(function () { return c.keys ? press(c.keys) : premiere(c.jsx, c.args); });
          }, Promise.resolve());
        }).then(function () { done++; });
      }, Promise.resolve());
    }).then(function () { return premiere('finish', []); }, function (e) {
      return premiere('finish', []).then(function () {
        throw new Error('Did ' + done + ' of ' + steps.length + ' steps, then stopped at "' + steps[done].name + '": ' + e.message +
          (done ? ' Say "undo that" to take them back.' : ''));
      });
    });
  }

  function sentence(wavBase64, startedAt) {
    queue = queue.then(function () {
      status('Working that out…');
      return playheadWhenSpoken(startedAt)
        .then(function (at) { return premiere('describe', [at]); })
        .then(function (timeline) { return askGemini(wavBase64, timeline); })
        .then(function (plan) {
          status('“' + plan.heard + '”: ' + plan.say);
          return Promise.resolve().then(function () { return runSteps(plan); }).then(function () {
            status('Done. “' + plan.heard + '”: ' + plan.say);
          }, function (e) { throw new Error('“' + plan.heard + '”: ' + e.message); });
        });
    }).catch(function (e) { status(e.message, true); });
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
  function heard(text, startedAt) {
    var hit = commands.resolve(text, amount());
    if (!hit) { return; }
    queue = queue.then(function () { return act(hit, startedAt); }).catch(function (e) {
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
    else if (m.type === 'sentence') { sentence(m.audio, Date.now() - m.ageMs); }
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

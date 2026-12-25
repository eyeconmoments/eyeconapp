/*
 * Voice Editor panel. A small Windows helper (listener/listen.ps1) does the listening with the speech
 * recognition built into Windows, so no sound leaves this PC. This file turns phrases into edits.
 */
(function () {
  'use strict';

  var MIN_CONFIDENCE = 0.6;
  var $ = function (id) { return document.getElementById(id); };
  var nodeRequire = (typeof require !== 'undefined') ? require
    : (typeof cep_node !== 'undefined' ? cep_node.require : null);
  var commands = window.VoiceCommands;
  var helper = null;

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

  function act(hit, startedAt) {
    var c = hit.command;
    if (c.panel === 'stop') { stop(); return Promise.resolve(); }
    if (c.keys && document.hasFocus()) {
      return Promise.reject(new Error('Click your timeline once, then say it again.'));
    }
    var before = c.at
      ? playheadWhenSpoken(startedAt).then(function (at) { return [at].concat(hit.args); })
      : Promise.resolve(hit.args);
    return before.then(function (args) {
      return c.jsx ? premiere(c.jsx, args) : '';
    }).then(function (message) {
      // The helper reports back if Premiere isn't the window in front.
      if (c.keys && helper) { helper.stdin.write('KEYS ' + c.keys + '\n'); }
      status('“' + hit.phrase + '”' + (message && !c.keys ? ': ' + message : ''));
    });
  }

  // One edit at a time, in the order they were said.
  var queue = Promise.resolve();
  function heard(text, confidence, startedAt) {
    var hit = commands.resolve(text, amount());
    if (!hit) { return; }
    if (confidence < MIN_CONFIDENCE) {
      status('Did you say “' + hit.phrase + '”? Please say it again.', true);
      return;
    }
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
    else if (m.type === 'heard') { heard(m.text, m.confidence, Date.now() - m.ageMs); }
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
  window.addEventListener('unload', function () { if (helper) { helper.stdin.end(); } });
}());

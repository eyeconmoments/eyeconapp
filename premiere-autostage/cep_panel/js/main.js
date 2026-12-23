/*
 * Autostage Bridge - runs inside Premiere Pro as a CEP panel.
 *
 * It starts a tiny HTTP server on 127.0.0.1 (this PC only) so the Autostage
 * desktop tool can ask Premiere to run ExtendScript. Safety:
 *   - listens on the loopback address only, on a random free port;
 *   - every request must carry a random token that is regenerated each time
 *     the panel starts and written to %APPDATA%\PremiereAutostage\bridge.json,
 *     which only your Windows user can read;
 *   - the Host header must be 127.0.0.1:<port> (blocks web pages that try to
 *     reach local servers through DNS tricks), and a custom header is required,
 *     so a browser cannot send a request without a CORS preflight, which we
 *     never approve.
 */
(function () {
  'use strict';

  var PANEL_VERSION = '0.1.0';
  var nodeRequire = (typeof require !== 'undefined') ? require
    : (typeof cep_node !== 'undefined' ? cep_node.require : null);

  var stateEl = document.getElementById('state');
  var lastEl = document.getElementById('last');
  document.getElementById('ver').textContent = 'v' + PANEL_VERSION;

  function setState(text, ok) {
    stateEl.textContent = text;
    stateEl.className = ok ? 'ok' : 'bad';
  }

  if (!nodeRequire) {
    setState('Node.js is not enabled for this panel - reinstall it from the Autostage tool.', false);
    return;
  }

  var http = nodeRequire('http');
  var fs = nodeRequire('fs');
  var path = nodeRequire('path');
  var crypto = nodeRequire('crypto');

  var token = crypto.randomBytes(24).toString('hex');
  var infoDir = path.join(process.env.APPDATA || '', 'PremiereAutostage');
  var infoFile = path.join(infoDir, 'bridge.json');
  var MAX_BODY = 8 * 1024 * 1024;

  // ExtendScript runs one script at a time; queue requests so they never overlap.
  var queue = Promise.resolve();
  function evalJsx(script) {
    var run = function () {
      return new Promise(function (resolve) {
        window.__adobe_cep__.evalScript(script, function (result) { resolve(result); });
      });
    };
    var p = queue.then(run, run);
    queue = p.then(function () {}, function () {});
    return p;
  }

  function send(res, code, body) {
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  var server = http.createServer(function (req, res) {
    var port = server.address().port;
    if ((req.headers.host || '') !== '127.0.0.1:' + port) { return send(res, 403, 'bad host'); }
    if (req.headers['x-autostage-token'] !== token) { return send(res, 403, 'bad token'); }

    if (req.method === 'GET' && req.url === '/hello') {
      return send(res, 200, JSON.stringify({ panel: PANEL_VERSION, ok: true }));
    }
    if (req.method !== 'POST' || req.url !== '/eval') { return send(res, 404, 'not found'); }

    var chunks = [];
    var size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > MAX_BODY) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      var script = Buffer.concat(chunks).toString('utf8');
      var started = Date.now();
      evalJsx(script).then(function (result) {
        lastEl.textContent = 'Last command: ' + (Date.now() - started) + ' ms at ' + new Date().toLocaleTimeString();
        send(res, 200, result === undefined || result === null ? '' : String(result));
      });
    });
  });

  server.on('error', function (e) { setState('Bridge error: ' + e.message, false); });

  server.listen(0, '127.0.0.1', function () {
    var port = server.address().port;
    try {
      if (!fs.existsSync(infoDir)) { fs.mkdirSync(infoDir, { recursive: true }); }
      fs.writeFileSync(infoFile, JSON.stringify({
        port: port, token: token, panel: PANEL_VERSION, started: new Date().toISOString()
      }));
      setState('Ready (port ' + port + ')', true);
    } catch (e) {
      setState('Could not write ' + infoFile + ': ' + e.message, false);
    }
  });

  window.addEventListener('unload', function () {
    try { server.close(); } catch (e) { /* ignore */ }
  });
}());

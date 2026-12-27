// Pretends to be Google for recognition.ps1: the live line hears three phrases, and the closer listen explains one.
'use strict';
const http = require('http');
const crypto = require('crypto');

// Each connection starts from the top. The steady hum of the timing check is always the first one.
const LIVE = ['Cull these images.', 'Make it a bit warmer.', ''];
// What the real one wrote once instead of what it heard.
const MADE_UP = ['* **The "Why":** Explain the "why" behind the current state.\n * **The "How":** Explain how to'];
const PLAN = {
  for_you: true, question: '', say: 'Warmed it up',
  steps: [{ do: 'adjust', on: 'current', settings: [{ name: 'Temperature', how: 'change', value: 300 }, { name: 'Exposure', how: 'set', value: -0.25 }] }],
};
const CLOSER = { words: 'Make it all a bit warmer', kind: 'request', command: '' };

const server = http.createServer((request, response) => {
  let asked = '';
  request.on('data', (d) => { asked += d; });
  request.on('end', () => {
    if (request.url.includes('gemini-3.8-flash')) { response.statusCode = 503; response.end('{}'); return; }   // busy
    const answer = asked.includes('photo editor') ? PLAN : CLOSER;
    response.end(request.method === 'GET' ? '{}' : JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }));
  });
});

server.on('upgrade', (request, socket) => {
  const accept = crypto.createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('error', () => {});
  const send = (message) => {
    const body = Buffer.from(JSON.stringify(message));
    socket.write(Buffer.concat([body.length < 126 ? Buffer.from([0x82, body.length]) : Buffer.from([0x82, 126, body.length >> 8, body.length & 255]), body]));
  };
  let waiting = Buffer.alloc(0), heard = 0, sound = 0, hinted = false, hum = false, answer = null, live = LIVE;
  socket.on('data', (data) => {
    waiting = Buffer.concat([waiting, data]);
    while (waiting.length >= 6) {
      let length = waiting[1] & 127, at = 2;
      if (length === 126) { length = waiting.readUInt16BE(2); at = 4; }
      if (length === 127) { length = Number(waiting.readBigUInt64BE(2)); at = 10; }
      if (waiting.length < at + 4 + length) { return; }
      const mask = waiting.subarray(at, at + 4);
      const body = Buffer.from(waiting.subarray(at + 4, at + 4 + length)).map((b, i) => b ^ mask[i % 4]);
      const kind = waiting[0] & 15;
      waiting = waiting.subarray(at + 4 + length);
      if (kind !== 1) { continue; }
      const message = JSON.parse(body.toString());
      if (message.setup) {
        if (JSON.stringify(message.setup).includes('made up')) { live = MADE_UP; }
        send({ setupComplete: {} });
      }
      const input = message.realtimeInput || {};
      if (input.activityStart) { clearTimeout(answer); sound = 0; hinted = false; hum = false; }
      if (input.audio) {
        const part = Buffer.from(input.audio.data, 'base64');
        sound += part.length;
        hum = part.every((b) => b === 40);
      }
      // Not finished, but already right.
      if (hum && sound > 48000 && !hinted) { hinted = true; send({ serverContent: { interimInputTranscription: { text: LIVE[0] } } }); }
      if (input.activityEnd) {
        const text = hum ? LIVE[0] : sound > 16000 ? live[heard++] || '' : 'not enough sound arrived';
        // Like Google, takes a moment, and never answers if the next phrase begins first.
        answer = setTimeout(() => {
          if (text) { send({ serverContent: { interimInputTranscription: { text: live === MADE_UP ? text : text.slice(0, 4) } } }); send({ serverContent: { inputTranscription: { text } } }); }
          if (text) { send({ serverContent: { generationComplete: true } }); }   // and nothing at all for a noise
        }, 300);
      }
    }
  });
});

server.listen(18999, '127.0.0.1');

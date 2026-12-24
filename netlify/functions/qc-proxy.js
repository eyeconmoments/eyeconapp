// qc-proxy.js — HTTP proxy for the Eyecon QC app.
//
// The phone opens the QC app's index.html from /qc/ on this site. That page's
// JavaScript calls /api/* endpoints, which Netlify serves from this function.
// This function:
//   1. Authenticates the caller via their QC session token.
//   2. Queues the request in Supabase (qc_proxy_queue table).
//   3. Long-polls until the PC helper picks it up and responds (via proxy_respond).
//   4. Returns the response to the phone.
//
// The PC helper polls qc-pc.js?action=proxy_poll every 2 seconds, executes
// each request against localhost:5000 (which bypasses the Flask app's own
// auth because local requests are always allowed), and posts responses back
// via qc-pc.js?action=proxy_respond.
//
// Dangerous endpoints (restart, update, mobile settings) are blocked here.
//
// Netlify env vars required:
//   SUPABASE_URL               (already set)
//   SUPABASE_SERVICE_ROLE_KEY  (already set)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-QC-PC',
  'Content-Type': 'application/json',
};

const BLOCKED = ['/api/restart', '/api/update', '/api/mobile', '/api/settings', '/api/voice'];
const MAX_WAIT_MS = 8000;
const POLL_INTERVAL_MS = 400;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB — Netlify cap is 6 MB

function sb() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  return { url, key, headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'return=representation' } };
}

async function sbFetch(path, options = {}) {
  const { url, headers } = sb();
  const res = await fetch(`${url}/rest/v1${path}`, { ...options, headers: { ...headers, ...(options.headers || {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

function ok(body, extra = {}) {
  return { statusCode: 200, headers: { ...CORS, ...extra }, body: typeof body === 'string' ? body : JSON.stringify(body) };
}
function err(msg, code = 400) {
  return { statusCode: code, headers: CORS, body: JSON.stringify({ error: msg }) };
}

async function verifyToken(token) {
  if (!token) return false;
  const rows = await sbFetch(`/qc_sessions?token=eq.${encodeURIComponent(token)}&select=expires_at&limit=1`);
  if (!Array.isArray(rows) || rows.length === 0) return false;
  return new Date(rows[0].expires_at) > new Date();
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS };

  const token = (event.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  const valid = await verifyToken(token).catch(() => false);
  if (!valid) return err('Not signed in to QC Review', 401);

  const pcName = (event.headers['x-qc-pc'] || '').trim();
  if (!pcName) return err('X-QC-PC header required');

  const path = (event.queryStringParameters || {}).path || '/';
  if (BLOCKED.some(b => path.startsWith(b))) {
    return err('Not available from phone', 403);
  }

  // Piggyback cleanup of old done rows
  sbFetch(
    `/qc_proxy_queue?status=in.(done,error)&created_at=lt.${new Date(Date.now() - 120000).toISOString()}`,
    { method: 'DELETE', headers: { Prefer: '' } }
  ).catch(() => {});

  // Queue the request
  const rows = await sbFetch('/qc_proxy_queue', {
    method: 'POST',
    body: JSON.stringify({
      pc_name: pcName,
      path,
      method: event.httpMethod,
      body: event.body || null,
      status: 'pending',
    }),
  }).catch(() => null);

  const reqId = Array.isArray(rows) && rows.length ? rows[0].id : null;
  if (!reqId) return err('Failed to queue request', 500);

  // Poll for response
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    const result = await sbFetch(
      `/qc_proxy_queue?id=eq.${encodeURIComponent(reqId)}&select=status,response_status,response_body,response_headers,response_encoding&limit=1`
    ).catch(() => null);

    if (!Array.isArray(result) || result.length === 0) break;
    const row = result[0];

    if (row.status === 'done') {
      // Delete immediately now that it's delivered
      sbFetch(`/qc_proxy_queue?id=eq.${encodeURIComponent(reqId)}`, { method: 'DELETE', headers: { Prefer: '' } }).catch(() => {});

      const body = row.response_body || '';
      if (body.length > MAX_RESPONSE_BYTES) {
        return err('Response too large to proxy', 413);
      }
      const resHeaders = typeof row.response_headers === 'object' && row.response_headers
        ? row.response_headers
        : {};
      const isBase64 = row.response_encoding === 'base64';
      return {
        statusCode: row.response_status || 200,
        headers: { 'Access-Control-Allow-Origin': '*', ...resHeaders },
        body,
        isBase64Encoded: isBase64,
      };
    }
    if (row.status === 'error') {
      return err('PC returned an error', 502);
    }
  }

  // Timed out — clean up
  sbFetch(`/qc_proxy_queue?id=eq.${encodeURIComponent(reqId)}`, { method: 'DELETE', headers: { Prefer: '' } }).catch(() => {});
  return err('PC did not respond — is it switched on?', 504);
};

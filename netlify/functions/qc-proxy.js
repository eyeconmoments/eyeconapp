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
// Only paths on the allowlist (ALLOWED_API) are forwarded; everything else is
// blocked. Paths are normalized first to prevent bypass via encoding or ..
//
// Netlify env vars required:
//   SUPABASE_URL               (already set)
//   SUPABASE_SERVICE_ROLE_KEY  (already set)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-QC-PC',
  'Content-Type': 'application/json',
};

// Normalize a path: URL-decode, collapse //, resolve .., keep leading slash.
function normalizePath(raw) {
  let p;
  try { p = decodeURIComponent(String(raw || '/')); } catch (_) { p = '/'; }
  p = p.replace(/\/+/g, '/');
  const parts = p.split('/').filter(Boolean);
  const clean = [];
  for (const seg of parts) {
    if (seg === '..') clean.pop();
    else if (seg !== '.') clean.push(seg);
  }
  return '/' + clean.join('/');
}

// Allowlist of paths the phone may reach — anything not listed is blocked.
const ALLOWED_API = /^\/api\/(alive|state|version|config|spend|browse|drives|sections|suggest-couple|plan|run|estimate|stop|load|recheck|undo|outliers|regroup|dayparts|parked|resolve|resolve-many|times|times\/scan|all|relabel|recolour|build|build-all|build-all\/stop|build-state|events|stage2|stage2-preview|stage3|stage3\/read-timeline|stage3\/timeline|stage3\/ranges|stage4|stage4\/try|stage4\/frame\.jpg|stage4\/progress|stage0\/backup-info|stage0\/whoami|stage0\/scan|stage0\/stop|stage0\/name|stage0\/state|stage0\/log(\/[^\/]+)?|face\/enrolled|face\/scan|face\/results|colour\/analyse|colour\/jsx|audio\/clean|audio\/progress|highlight\/build|highlight\/progress|reel\/build|reel\/progress|edit\/describe|clip\/transcribe|clip\/transcript|job\/itinerary|job\/link|jobs|jobs\/forget|jobs\/diary|jobs\/known|lessons|learn|thumb\/.+|live\.jpg)$/;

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

  const rawPath = (event.queryStringParameters || {}).path || '/';
  const path = normalizePath(rawPath);

  // pick-folder opens a native Windows dialog on the PC's own screen — useless
  // from a phone. Return the same {ok:false,remote:true} shape the Flask app
  // would return for a remote caller, so the QC HTML falls back to the inline
  // subfolder browser automatically.
  if (path === '/api/pick-folder') {
    return ok({ ok: false, remote: true, error: 'The folder picker only works at the machine itself. Use Browse to navigate folders from your phone.' });
  }

  if (!ALLOWED_API.test(path)) {
    return err('Not available from phone', 403);
  }

  // Piggyback cleanup of old finished rows
  sbFetch(
    `/qc_proxy_queue?status=in.(done,error,cancelled)&created_at=lt.${new Date(Date.now() - 120000).toISOString()}`,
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

  // Timed out — mark cancelled so the PC helper skips it if still in flight
  sbFetch(`/qc_proxy_queue?id=eq.${encodeURIComponent(reqId)}&status=eq.pending`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ status: 'cancelled' }),
  }).catch(() => {});
  return err('PC did not respond — is it switched on?', 504);
};

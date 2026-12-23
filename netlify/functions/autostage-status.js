// Live Autostage run status — POST from the Windows app, GET from the web app.
//
// Security:
//   POST  requires  Authorization: Bearer <AUTOSTAGE_WRITE_TOKEN>  (Netlify env var).
//         The token is stored only in the user's local settings.json and in Netlify env vars —
//         it is never in the public app download.
//   GET   is open — the app does not use Supabase Auth or server-side sessions, so there
//         is no JWT to verify server-side.  The admin-only restriction is enforced on the
//         frontend, and the Windows app strips client names from the sequence name before
//         pushing (stores "Stage 6" not "Stage 6 CLIENT NAME"), so the endpoint never
//         exposes identifying data.
//
// One-time Supabase setup — run once in your Supabase SQL editor:
//
//   create table if not exists autostage_status (
//     id integer primary key default 1 check (id = 1),
//     payload jsonb not null,
//     updated_at timestamptz not null default now()
//   );
//   alter table autostage_status enable row level security;
//   -- No RLS policies needed; this function uses the service role key.

const SUPABASE = () => {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { url, headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } };
};

exports.handler = async (event) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Content-Type': 'application/json',
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors };

  const { url: sbUrl, headers: sbHeaders } = SUPABASE();
  if (!sbUrl || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'Supabase env vars missing' }) };
  }

  // ── GET ──────────────────────────────────────────────────────────────────
  if (event.httpMethod === 'GET') {
    try {
      const res = await fetch(`${sbUrl}/rest/v1/autostage_status?id=eq.1&select=payload,updated_at`, {
        headers: sbHeaders,
      });
      if (res.status === 404 || res.status === 406) {
        return { statusCode: 200, headers: cors, body: JSON.stringify({ status: null }) };
      }
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) {
        return { statusCode: 200, headers: cors, body: JSON.stringify({ status: null }) };
      }
      return {
        statusCode: 200,
        headers: cors,
        body: JSON.stringify({ status: rows[0].payload, updated_at: rows[0].updated_at }),
      };
    } catch (e) {
      return { statusCode: 500, headers: cors, body: JSON.stringify({ error: e.message }) };
    }
  }

  // ── POST ─────────────────────────────────────────────────────────────────
  if (event.httpMethod === 'POST') {
    const writeToken = process.env.AUTOSTAGE_WRITE_TOKEN;
    if (!writeToken) {
      return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'AUTOSTAGE_WRITE_TOKEN not set' }) };
    }
    const authHeader = event.headers['authorization'] || event.headers['Authorization'] || '';
    const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!provided || provided !== writeToken) {
      return { statusCode: 401, headers: cors, body: JSON.stringify({ error: 'Unauthorized' }) };
    }

    let body;
    try { body = JSON.parse(event.body || '{}'); } catch (_) {
      return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Invalid JSON' }) };
    }

    try {
      const res = await fetch(`${sbUrl}/rest/v1/autostage_status`, {
        method: 'POST',
        headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ id: 1, payload: body, updated_at: new Date().toISOString() }),
      });
      if (!res.ok) {
        const text = await res.text();
        return { statusCode: 500, headers: cors, body: JSON.stringify({ error: text }) };
      }
      return { statusCode: 200, headers: cors, body: JSON.stringify({ ok: true }) };
    } catch (e) {
      return { statusCode: 500, headers: cors, body: JSON.stringify({ error: e.message }) };
    }
  }

  return { statusCode: 405, headers: cors, body: JSON.stringify({ error: 'Method not allowed' }) };
};

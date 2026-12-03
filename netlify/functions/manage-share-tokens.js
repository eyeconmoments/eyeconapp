// Netlify function: manage share tokens for the student log report.
// All operations require the caller to be an admin employee (verified server-side).
// share_tokens has no anon RLS policies — only the service role key (here) can touch it.
//
// POST body: { action: 'list'|'create'|'revoke', employee_id: <int>, token_id: <int> (revoke only) }

const SUPABASE_URL = 'https://wgqamqzlfnjcqyprphkw.supabase.co';

async function sbFetch(path, serviceKey, opts = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: opts.prefer || '',
    },
    method: opts.method || 'GET',
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

exports.handler = async (event) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: cors, body: '{"error":"Method not allowed"}' };

  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return { statusCode: 500, headers: cors, body: '{"error":"Server not configured"}' };

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return { statusCode: 400, headers: cors, body: '{"error":"Invalid JSON"}' }; }

  const { action, employee_id, token_id } = body;

  // Verify admin
  if (!employee_id) return { statusCode: 403, headers: cors, body: '{"error":"employee_id required"}' };
  const emps = await sbFetch(`employees?id=eq.${encodeURIComponent(employee_id)}&role=eq.admin&select=id`, key).catch(() => null);
  if (!emps || !emps.length) return { statusCode: 403, headers: cors, body: '{"error":"Not authorised"}' };

  if (action === 'list') {
    const tokens = await sbFetch('share_tokens?order=created_at.desc&select=id,token,label,revoked,created_at', key);
    return { statusCode: 200, headers: cors, body: JSON.stringify(tokens) };
  }

  if (action === 'create') {
    const result = await sbFetch('share_tokens?select=id,token,label,revoked,created_at', key, {
      method: 'POST', prefer: 'return=representation', body: { label: 'College report' },
    });
    return { statusCode: 200, headers: cors, body: JSON.stringify(result[0]) };
  }

  if (action === 'revoke') {
    if (!token_id) return { statusCode: 400, headers: cors, body: '{"error":"token_id required"}' };
    await sbFetch(`share_tokens?id=eq.${encodeURIComponent(token_id)}`, key, { method: 'PATCH', body: { revoked: true } });
    return { statusCode: 200, headers: cors, body: '{"ok":true}' };
  }

  return { statusCode: 400, headers: cors, body: '{"error":"Unknown action"}' };
};

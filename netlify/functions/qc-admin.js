// QC Review — admin-facing API.
//
// Every action except "login" requires a session token issued by this endpoint.
// Tokens are stored in the qc_sessions table (service role only; RLS on, no policies).
//
// Security model:
//   - POST ?action=login  verifies username + PIN server-side using the service role key.
//     If QC_ADMIN_PIN env var is set, the PIN is checked against it (never from the DB).
//     Otherwise falls back to checking employees.pin via the service role key.
//     Wildcard characters (%_\) in usernames are rejected.
//     Rate-limited to 5 failed attempts per username per 10 minutes (requires
//     qc_login_attempts table — see SQL below; falls back gracefully if missing).
//   - All other actions require  Authorization: Bearer <token>  and check qc_sessions.
//   - All Supabase access uses the service role key — the anon key never reaches QC tables.
//   - The qc-previews bucket is private; thumbnail URLs are signed here (10-min expiry).
//
// Netlify env vars required:
//   SUPABASE_URL               (already set)
//   SUPABASE_SERVICE_ROLE_KEY  (already set)
//   QC_ADMIN_PIN               (optional but recommended — set a secret PIN for QC access
//                               that is different from the main app PIN)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

function sb() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation',
  };
  return { url, key, headers };
}

async function sbFetch(path, options = {}) {
  const { url, headers } = sb();
  const res = await fetch(`${url}${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

function ok(body) {
  return { statusCode: 200, headers: CORS, body: JSON.stringify(body) };
}
function err(msg, code = 400) {
  return { statusCode: code, headers: CORS, body: JSON.stringify({ error: msg }) };
}

// ── Session helpers ──────────────────────────────────────────────────────────

function randomToken() {
  const bytes = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    const { randomBytes } = require('crypto');
    const buf = randomBytes(32);
    bytes.set(buf);
  }
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyToken(token) {
  if (!token) return null;
  const rows = await sbFetch(
    `/rest/v1/qc_sessions?token=eq.${encodeURIComponent(token)}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=employee_id,role`
  );
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

function getToken(event) {
  const h = event.headers['authorization'] || event.headers['Authorization'] || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

// ── Signed thumbnail URL ────────────────────────────────────────────────────

async function signedThumbUrl(storagePath) {
  if (!storagePath) return '';
  const { url, headers } = sb();
  try {
    const res = await fetch(`${url}/storage/v1/object/sign/qc-previews/${storagePath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ expiresIn: 600 }),
    });
    if (!res.ok) return '';
    const data = await res.json();
    return data.signedURL ? `${url}${data.signedURL}` : '';
  } catch {
    return '';
  }
}

// ── Handler ──────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS };

  const { url: sbUrl, key: sbKey } = sb();
  if (!sbUrl || !sbKey) return err('Supabase env vars missing', 500);

  const params = new URLSearchParams(event.queryStringParameters || {});
  const action = params.get('action') || '';
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (_) {}

  // ── LOGIN ──────────────────────────────────────────────────────────────────
  if (action === 'login') {
    const { username, pin } = body;
    if (!username || !pin) return err('username and pin required');

    // Block SQL wildcard injection — valid names never contain these characters
    if (/[%_\\]/.test(username)) return err('Invalid credentials', 401);

    const usernameLc = username.toLowerCase().trim();
    const now2 = new Date().toISOString();
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    // Rate limit: max 5 failed attempts per username per 10 minutes
    // (requires qc_login_attempts table — skipped gracefully if not yet created)
    let attemptCount = 0;
    try {
      const attempts = await sbFetch(
        `/rest/v1/qc_login_attempts?username_lc=eq.${encodeURIComponent(usernameLc)}&attempted_at=gt.${encodeURIComponent(tenMinAgo)}&select=id`
      );
      attemptCount = Array.isArray(attempts) ? attempts.length : 0;
    } catch {}
    if (attemptCount >= 5) return err('Too many attempts — wait 10 minutes', 429);

    const recordFailure = () => sbFetch('/rest/v1/qc_login_attempts', {
      method: 'POST',
      body: JSON.stringify({ username_lc: usernameLc }),
      headers: { Prefer: 'return=minimal' },
    }).catch(() => {});

    // Verify credentials
    const qcAdminPin = process.env.QC_ADMIN_PIN || '';
    let emp = null;

    if (qcAdminPin) {
      // QC_ADMIN_PIN is set — PIN is checked against env var, never read from DB
      if (pin !== qcAdminPin) {
        recordFailure();
        return err('Invalid credentials or not an admin', 401);
      }
      // Verify username belongs to a real admin/manager (service role, no wildcard)
      try {
        const rows = await sbFetch(
          `/rest/v1/employees?username=ilike.${encodeURIComponent(username)}&select=id,name,role`
        );
        emp = Array.isArray(rows) ? rows.find(r => r.role === 'admin' || r.role === 'manager') : null;
      } catch (e) {
        return err(`Login check failed: ${e.message}`, 500);
      }
    } else {
      // Fallback: check PIN in employees table using service role key
      try {
        const rows = await sbFetch(
          `/rest/v1/employees?username=ilike.${encodeURIComponent(username)}&pin=eq.${encodeURIComponent(pin)}&select=id,name,role`
        );
        emp = Array.isArray(rows) ? rows.find(r => r.role === 'admin' || r.role === 'manager') : null;
      } catch (e) {
        return err(`Login check failed: ${e.message}`, 500);
      }
    }

    if (!emp) {
      recordFailure();
      return err('Invalid credentials or not an admin', 401);
    }

    // Clear attempts on success
    sbFetch(`/rest/v1/qc_login_attempts?username_lc=eq.${encodeURIComponent(usernameLc)}`, {
      method: 'DELETE', headers: { Prefer: 'return=minimal' },
    }).catch(() => {});

    const token = randomToken();
    const expires = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    try {
      await sbFetch('/rest/v1/qc_sessions', {
        method: 'POST',
        body: JSON.stringify({ token, employee_id: emp.id, role: emp.role, expires_at: expires }),
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Could not create session: ${e.message}`, 500);
    }

    // Clean up expired sessions opportunistically
    sbFetch(`/rest/v1/qc_sessions?expires_at=lt.${encodeURIComponent(now2)}`, {
      method: 'DELETE', headers: { Prefer: 'return=minimal' },
    }).catch(() => {});

    return ok({ token, expires_at: expires, name: emp.name });
  }

  // ── All other actions: require session token ───────────────────────────────
  const session = await verifyToken(getToken(event));
  if (!session) return err('Invalid or expired session', 401);

  // ── JOBS ──────────────────────────────────────────────────────────────────
  if (action === 'jobs') {
    const rows = await sbFetch('/rest/v1/qc_jobs?select=*&order=updated_at.desc');
    return ok({ jobs: rows || [] });
  }

  // ── PC STATUS ─────────────────────────────────────────────────────────────
  if (action === 'pc_status') {
    const rows = await sbFetch('/rest/v1/pc_status?select=pc_name,last_seen_at,footage_roots,folder_tree');
    return ok({ pcs: rows || [] });
  }

  // ── CLIPS ─────────────────────────────────────────────────────────────────
  if (action === 'clips') {
    const jobId = params.get('job_id') || body.job_id || '';
    if (!jobId) return err('job_id required');
    const rows = await sbFetch(
      `/rest/v1/qc_clips?qc_job_id=eq.${encodeURIComponent(jobId)}&order=order_idx.asc&select=*`
    );
    // Sign thumbnail URLs in parallel (10 at a time)
    const clips = rows || [];
    for (let i = 0; i < clips.length; i += 10) {
      await Promise.all(
        clips.slice(i, i + 10).map(async (c) => {
          c.thumbnail_url = await signedThumbUrl(c.thumbnail_path);
        })
      );
    }
    return ok({ clips });
  }

  // ── CORRECT ───────────────────────────────────────────────────────────────
  if (action === 'correct') {
    const { clip_id, label, job_id } = body;
    if (!clip_id || !job_id) return err('clip_id and job_id required');
    const now = new Date().toISOString();

    await sbFetch(`/rest/v1/qc_clips?id=eq.${encodeURIComponent(clip_id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ corrected_label: label || '', reviewed_at: now, reviewed_by: session.employee_id }),
      headers: { Prefer: 'return=minimal' },
    });

    // Update reviewed_count on the job
    const clips = await sbFetch(
      `/rest/v1/qc_clips?qc_job_id=eq.${encodeURIComponent(job_id)}&select=reviewed_at`
    );
    const reviewedCount = (clips || []).filter(c => c.reviewed_at).length;
    await sbFetch(`/rest/v1/qc_jobs?id=eq.${encodeURIComponent(job_id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ reviewed_count: reviewedCount, updated_at: now }),
      headers: { Prefer: 'return=minimal' },
    });

    return ok({ ok: true, reviewed_count: reviewedCount });
  }

  // ── COMMAND ───────────────────────────────────────────────────────────────
  if (action === 'command') {
    const { pc_name, command, payload } = body;
    if (!pc_name || !command) return err('pc_name and command required');
    const ALLOWED = ['upload_job', 'list_folders', 'heartbeat', 'upload_all', 'sync_corrections'];
    if (!ALLOWED.includes(command)) return err(`Unknown command: ${command}`);
    const row = await sbFetch('/rest/v1/pc_commands', {
      method: 'POST',
      body: JSON.stringify({ pc_name, command, status: 'pending', payload: payload || {} }),
    });
    return ok({ ok: true, id: Array.isArray(row) ? row[0]?.id : row?.id });
  }

  // ── DELETE JOB ───────────────────────────────────────────────────────────
  if (action === 'delete') {
    const { job_id } = body;
    if (!job_id) return err('job_id required');
    const { url } = sb();

    // Collect thumbnail paths before deleting rows
    let paths = [];
    try {
      const clips = await sbFetch(
        `/rest/v1/qc_clips?qc_job_id=eq.${encodeURIComponent(job_id)}&select=thumbnail_path`
      );
      paths = (clips || []).map(c => c.thumbnail_path).filter(Boolean);
    } catch {}

    // Delete thumbnails from storage in batches of 50
    for (let i = 0; i < paths.length; i += 50) {
      const batch = paths.slice(i, i + 50);
      try {
        await fetch(`${url}/storage/v1/object/qc-previews`, {
          method: 'DELETE',
          headers: { ...sb().headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prefixes: batch }),
        });
      } catch {}
    }

    // Delete job row (CASCADE removes qc_clips)
    await sbFetch(`/rest/v1/qc_jobs?id=eq.${encodeURIComponent(job_id)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    });

    return ok({ ok: true, deleted_thumbs: paths.length });
  }

  // ── FOLDER TREE ───────────────────────────────────────────────────────────
  if (action === 'folder_tree') {
    const pc = params.get('pc') || body.pc || '';
    if (!pc) return err('pc required');
    const rows = await sbFetch(
      `/rest/v1/pc_status?pc_name=eq.${encodeURIComponent(pc)}&select=folder_tree,footage_roots`
    );
    const data = Array.isArray(rows) && rows.length ? rows[0] : {};
    return ok({ folder_tree: data.folder_tree || {}, footage_roots: data.footage_roots || [] });
  }

  return err(`Unknown action: ${action}`);
};

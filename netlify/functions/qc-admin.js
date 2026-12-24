// QC Review — admin-facing API.
//
// Every action except "login" requires a session token issued by this endpoint.
// Tokens are stored in the qc_sessions table (service role only; RLS on, no policies).
//
// Security model:
//   - POST ?action=login  verifies username + PIN server-side using the service role key.
//     QC_ADMIN_PIN is REQUIRED — the app's publishable anon key can read employees.pin,
//     so the QC login never falls back to that column.
//     Wildcard characters (%_\) in usernames are rejected before any DB query.
//     Rate-limited to 5 failed attempts per username per 10 minutes (requires
//     qc_login_attempts table — login refuses with 503 if the table is missing).
//   - All other actions require  Authorization: Bearer <token>  and check qc_sessions.
//   - All Supabase access uses the service role key — the anon key never reaches QC tables.
//   - The qc-previews bucket is private; thumbnail URLs are signed here (10-min expiry).
//
// Netlify env vars required:
//   SUPABASE_URL               (already set)
//   SUPABASE_SERVICE_ROLE_KEY  (already set)
//   QC_ADMIN_PIN               (REQUIRED — secret PIN for QC access, min 6 chars;
//                               must differ from the main app PIN which is publicly readable)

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
    // QC_ADMIN_PIN must be set — the app PIN is readable by anyone with the
    // publishable key, so we never fall back to employees.pin here.
    const qcAdminPin = (process.env.QC_ADMIN_PIN || '').trim();
    if (!qcAdminPin || qcAdminPin.length < 6) {
      return err('QC login is not configured — ask your administrator to set QC_ADMIN_PIN in Netlify', 503);
    }

    const { username, pin } = body;
    if (!username || !pin) return err('username and pin required');

    // Block SQL wildcard injection — valid names never contain these characters
    if (/[%_\\]/.test(username)) return err('Invalid credentials', 401);

    const usernameLc = username.toLowerCase().trim();
    const now2 = new Date().toISOString();
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    // Rate limit: max 5 failed attempts per username AND max 30 overall, per 10 minutes.
    // qc_login_attempts table must exist — refuse with setup error if missing.
    let attemptCount = 0;
    let globalCount = 0;
    try {
      const [perUser, global] = await Promise.all([
        sbFetch(`/rest/v1/qc_login_attempts?username_lc=eq.${encodeURIComponent(usernameLc)}&attempted_at=gt.${encodeURIComponent(tenMinAgo)}&select=id`),
        sbFetch(`/rest/v1/qc_login_attempts?attempted_at=gt.${encodeURIComponent(tenMinAgo)}&select=id`),
      ]);
      attemptCount = Array.isArray(perUser) ? perUser.length : 0;
      globalCount = Array.isArray(global) ? global.length : 0;
    } catch (e) {
      // Table missing or unreachable — refuse rather than skip the rate limit
      return err('QC login is not configured — run the setup SQL in Supabase', 503);
    }
    if (attemptCount >= 5 || globalCount >= 30) return err('Too many attempts — wait 10 minutes', 429);

    const recordFailure = () => sbFetch('/rest/v1/qc_login_attempts', {
      method: 'POST',
      body: JSON.stringify({ username_lc: usernameLc }),
      headers: { Prefer: 'return=minimal' },
    }).catch(() => {});

    // PIN is always checked against QC_ADMIN_PIN — never against employees.pin
    if (pin !== qcAdminPin) {
      recordFailure();
      return err('Invalid credentials or not an admin', 401);
    }

    // Verify username belongs to a real admin/manager via service role key
    let emp = null;
    try {
      const rows = await sbFetch(
        `/rest/v1/employees?username=ilike.${encodeURIComponent(username)}&select=id,name,role`
      );
      emp = Array.isArray(rows) ? rows.find(r => r.role === 'admin' || r.role === 'manager') : null;
    } catch (e) {
      return err(`Login check failed: ${e.message}`, 500);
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

  // ── PAIR REQUESTS ─────────────────────────────────────────────────────────
  if (action === 'pair_requests') {
    // Expire stale pending requests before returning
    const stale = await sbFetch(
      `/rest/v1/pc_commands?command=eq.pair_request&status=eq.pending&select=id,payload`
    );
    if (Array.isArray(stale) && stale.length > 0) {
      const expiredIds = stale
        .filter(r => r.payload && r.payload.expires_at && new Date(r.payload.expires_at) < new Date())
        .map(r => r.id);
      if (expiredIds.length > 0) {
        await sbFetch(`/rest/v1/pc_commands?id=in.(${expiredIds.map(id => encodeURIComponent(id)).join(',')})`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'expired', completed_at: new Date().toISOString() }),
          headers: { Prefer: 'return=minimal' },
        });
      }
    }
    const rows = await sbFetch(
      `/rest/v1/pc_commands?command=eq.pair_request&status=eq.pending&order=created_at.asc&select=id,pc_name,payload,created_at`
    );
    return ok({ pair_requests: (rows || []).map(r => ({
      id: r.id,
      pc_name: r.pc_name,
      short_code: r.payload && r.payload.short_code,
      expires_at: r.payload && r.payload.expires_at,
      created_at: r.created_at,
    })) });
  }

  // ── APPROVE PC ────────────────────────────────────────────────────────────
  if (action === 'approve_pc') {
    const { id } = body;
    if (!id) return err('id required');
    const rows = await sbFetch(
      `/rest/v1/pc_commands?id=eq.${encodeURIComponent(id)}&command=eq.pair_request&status=eq.pending&select=id,pc_name,payload`
    );
    if (!Array.isArray(rows) || rows.length === 0) return err('Pair request not found or already handled', 404);
    const row = rows[0];
    // Check not expired
    const expiresAt = row.payload && row.payload.expires_at;
    if (expiresAt && new Date(expiresAt) < new Date()) {
      await sbFetch(`/rest/v1/pc_commands?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'expired', completed_at: new Date().toISOString() }),
        headers: { Prefer: 'return=minimal' },
      });
      return err('Pair request has expired', 410);
    }
    // Approve it
    await sbFetch(`/rest/v1/pc_commands?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'approved', completed_at: new Date().toISOString() }),
      headers: { Prefer: 'return=minimal' },
    });
    return ok({ ok: true, pc_name: row.pc_name });
  }

  // ── REMOVE PC ─────────────────────────────────────────────────────────────
  if (action === 'remove_pc') {
    const { pc_name } = body;
    if (!pc_name) return err('pc_name required');
    // Delete all pair records for this PC (pending or approved)
    await sbFetch(
      `/rest/v1/pc_commands?command=eq.pair_request&pc_name=eq.${encodeURIComponent(pc_name)}`,
      { method: 'DELETE', headers: { Prefer: 'return=minimal' } }
    );
    return ok({ ok: true });
  }

  return err(`Unknown action: ${action}`);
};

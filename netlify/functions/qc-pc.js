// QC Review — PC helper API.
//
// The PC helper (qc_uploader.py) talks only to this endpoint.
// It never holds the Supabase service role key.
//
// Auth: two modes:
//   Static token: Authorization: Bearer <QC_PC_TOKEN>  (Netlify env var)
//   Pair hash:    Authorization: Bearer <SHA-256 hex of QC_PC_SECRET>
//                 — only works after Rupon has approved the PC in QC Review.
//
// Unauthenticated actions: pair_request, pair_status
//   (the PC is trying to get authorised; can't send a valid token yet)
//
// Allowed commands (enforced here):
//   heartbeat      update pc_status.last_seen_at
//   folder_tree    update pc_status.folder_tree and footage_roots
//   job            upsert qc_jobs + qc_clips, return signed upload URLs
//   thumb_done     store thumbnail_path after PC uploaded directly
//   poll           return pending pc_commands for this PC
//   done           mark a command completed
//   get_corrections return corrected labels for a job
//   pair_request   register a new PC (no auth — receives id + short_code)
//   pair_status    poll until approved (no auth)
//
// Netlify env vars required:
//   SUPABASE_URL               (already set)
//   SUPABASE_SERVICE_ROLE_KEY  (already set)
//   QC_PC_TOKEN                (optional if pairing is used instead)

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
  return { url, headers };
}

async function sbFetch(path, options = {}) {
  const { url, headers } = sb();
  const res = await fetch(`${url}${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

function ok(body) {
  return { statusCode: 200, headers: CORS, body: JSON.stringify(body) };
}
function err(msg, code = 400) {
  return { statusCode: code, headers: CORS, body: JSON.stringify({ error: msg }) };
}

async function checkAuth(event) {
  const h = event.headers['authorization'] || event.headers['Authorization'] || '';
  const provided = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!provided) return null;

  // Static QC_PC_TOKEN (existing path)
  const pcToken = (process.env.QC_PC_TOKEN || '').trim();
  if (pcToken.length >= 16 && provided === pcToken) return { type: 'token', pc_name: null };

  // Approved pair hash (SHA-256 hex = exactly 64 lowercase hex chars)
  if (/^[0-9a-f]{64}$/.test(provided)) {
    try {
      const rows = await sbFetch(
        `/rest/v1/pc_commands?command=eq.pair_request&status=eq.approved&payload->>hash=eq.${encodeURIComponent(provided)}&select=pc_name,id&limit=1`
      );
      if (Array.isArray(rows) && rows.length > 0) {
        return { type: 'pair', pc_name: rows[0].pc_name };
      }
    } catch {}
  }

  return null;
}

// ── Bucket management ────────────────────────────────────────────────────────

async function ensureBucket() {
  const { url, headers } = sb();
  // Check if bucket already exists
  const res = await fetch(`${url}/storage/v1/bucket/qc-previews`, { headers });
  if (res.ok) {
    const data = await res.json();
    if (data.public) throw new Error('qc-previews bucket is public — set it to private in Supabase Storage settings');
    return; // exists and private
  }
  if (res.status === 400 || res.status === 404) {
    const create = await fetch(`${url}/storage/v1/bucket`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'qc-previews', name: 'qc-previews', public: false }),
    });
    if (!create.ok) {
      const text = await create.text();
      throw new Error(`Could not create qc-previews bucket: ${text}`);
    }
  }
}

// ── Signed upload URL for private storage ────────────────────────────────────

async function signedUploadUrl(storagePath) {
  const { url, headers } = sb();
  try {
    const res = await fetch(`${url}/storage/v1/object/sign/upload/qc-previews/${storagePath}`, {
      method: 'POST',
      headers,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.token) return null;
    // Build the full upload URL so the PC helper doesn't need SUPABASE_URL
    const uploadPath = data.url || `/storage/v1/object/upload/sign/qc-previews/${storagePath}`;
    return {
      upload_url: `${url}${uploadPath}?token=${encodeURIComponent(data.token)}`,
      storage_path: storagePath,
    };
  } catch {
    return null;
  }
}

// ── Deterministic UUID from a string ─────────────────────────────────────────

async function uuidFromString(str) {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const enc = new TextEncoder();
    const hash = await crypto.subtle.digest('SHA-256', enc.encode(str));
    const hex = Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`;
  }
  const crypto2 = require('crypto');
  const h = crypto2.createHash('sha256').update(str).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;
}

// ── Handler ──────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS };

  const { url: sbUrl } = sb();
  if (!sbUrl || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return err('Supabase env vars missing', 500);
  }
  const params = new URLSearchParams(event.queryStringParameters || {});
  const action = params.get('action') || '';
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (_) {}

  // pair_request and pair_status are unauthenticated — the PC has no token yet
  const unauthActions = ['pair_request', 'pair_status'];
  let authResult = null;
  if (!unauthActions.includes(action)) {
    authResult = await checkAuth(event);
    if (!authResult) return err('Unauthorized', 401);
  }

  const now = new Date().toISOString();

  // ── HEARTBEAT ─────────────────────────────────────────────────────────────
  if (action === 'heartbeat') {
    const { pc_name } = body;
    if (!pc_name) return err('pc_name required');
    await sbFetch('/rest/v1/pc_status', {
      method: 'POST',
      body: JSON.stringify({ pc_name, last_seen_at: now }),
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    });
    return ok({ ok: true });
  }

  // ── FOLDER TREE ───────────────────────────────────────────────────────────
  if (action === 'folder_tree') {
    const { pc_name, footage_roots, folder_tree } = body;
    if (!pc_name) return err('pc_name required');
    await sbFetch('/rest/v1/pc_status', {
      method: 'POST',
      body: JSON.stringify({
        pc_name, last_seen_at: now,
        footage_roots: footage_roots || [],
        folder_tree: folder_tree || {},
      }),
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    });
    return ok({ ok: true });
  }

  // ── JOB UPLOAD ────────────────────────────────────────────────────────────
  if (action === 'job') {
    const { pc_name, folder, job_name, couple, clips } = body;
    if (!pc_name || !folder || !Array.isArray(clips)) return err('pc_name, folder, clips required');

    try { await ensureBucket(); } catch (e) { return err(`Storage setup: ${e.message}`, 500); }

    const jobId = await uuidFromString(folder.toLowerCase());
    const displayName = couple || job_name || folder.split(/[\/\\]/).pop() || 'Unknown Job';

    // Upsert qc_jobs
    await sbFetch('/rest/v1/qc_jobs', {
      method: 'POST',
      body: JSON.stringify({
        id: jobId,
        job_name: displayName,
        pc_name,
        status: 'ready',
        footage_path: folder,
        clip_count: clips.length,
        reviewed_count: clips.filter(c => c.reviewed_at).length,
        updated_at: now,
      }),
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    });

    // Upsert clips in batches of 50, generate upload URLs for thumbnails
    const uploadUrls = {};
    for (let i = 0; i < clips.length; i += 50) {
      const batch = clips.slice(i, i + 50);
      const rows = await Promise.all(batch.map(async (c) => {
        const clipId = await uuidFromString(`${jobId}:${c.name}`);
        const storagePath = `${jobId}/${c.name}.jpg`;

        // Generate a signed upload URL so the PC can upload directly
        const signed = await signedUploadUrl(storagePath);
        if (signed) uploadUrls[c.name] = { ...signed, storage_path: storagePath };

        return {
          id: clipId,
          qc_job_id: jobId,
          clip_name: c.name,
          section: c.section || '',
          ai_label: c.ai_label || '',
          corrected_label: c.corrected_label || '',
          duration_secs: c.duration_secs || 0,
          score: c.score || 0,
          order_idx: c.order_idx || 0,
          reviewed_at: c.reviewed_at || null,
        };
      }));

      await sbFetch('/rest/v1/qc_clips', {
        method: 'POST',
        body: JSON.stringify(rows),
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      });
    }

    // Update pc_status heartbeat
    sbFetch('/rest/v1/pc_status', {
      method: 'POST',
      body: JSON.stringify({ pc_name, last_seen_at: now }),
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    }).catch(() => {});

    return ok({ ok: true, job_id: jobId, upload_urls: uploadUrls });
  }

  // ── THUMB DONE ────────────────────────────────────────────────────────────
  if (action === 'thumb_done') {
    const { job_id, clip_name, storage_path } = body;
    if (!job_id || !clip_name || !storage_path) return err('job_id, clip_name, storage_path required');
    const clipId = await uuidFromString(`${job_id}:${clip_name}`);
    await sbFetch(`/rest/v1/qc_clips?id=eq.${encodeURIComponent(clipId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ thumbnail_path: storage_path }),
      headers: { Prefer: 'return=minimal' },
    });
    return ok({ ok: true });
  }

  // ── POLL ──────────────────────────────────────────────────────────────────
  if (action === 'poll') {
    const pc = params.get('pc') || body.pc_name || '';
    if (!pc) return err('pc required');

    // Update heartbeat while polling
    sbFetch('/rest/v1/pc_status', {
      method: 'POST',
      body: JSON.stringify({ pc_name: pc, last_seen_at: now }),
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    }).catch(() => {});

    const rows = await sbFetch(
      `/rest/v1/pc_commands?pc_name=eq.${encodeURIComponent(pc)}&status=eq.pending&order=created_at.asc&limit=10&select=*`
    );
    return ok({ commands: rows || [] });
  }

  // ── GET CORRECTIONS ──────────────────────────────────────────────────────
  if (action === 'get_corrections') {
    const jobId = params.get('job_id') || body.job_id || '';
    if (!jobId) return err('job_id required');
    const rows = await sbFetch(
      `/rest/v1/qc_clips?qc_job_id=eq.${encodeURIComponent(jobId)}&select=clip_name,corrected_label,reviewed_at`
    );
    const corrections = (rows || []).filter(c => c.corrected_label);
    return ok({ corrections });
  }

  // ── DONE ──────────────────────────────────────────────────────────────────
  if (action === 'done') {
    const { id, error: errMsg } = body;
    if (!id) return err('id required');
    await sbFetch(`/rest/v1/pc_commands?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: errMsg ? 'error' : 'done',
        completed_at: now,
      }),
      headers: { Prefer: 'return=minimal' },
    });
    return ok({ ok: true });
  }

  // ── PAIR REQUEST (no auth) ─────────────────────────────────────────────────
  if (action === 'pair_request') {
    const { pc_name, hash, short_code } = body;
    if (!pc_name || !hash || !short_code) return err('pc_name, hash, short_code required');
    if (!/^[0-9a-f]{64}$/.test(hash)) return err('invalid hash format');
    if (!/^[0-9A-F]{6}$/.test(short_code)) return err('invalid short_code format');

    // Reject if this PC already has an approved pair
    const existing = await sbFetch(
      `/rest/v1/pc_commands?command=eq.pair_request&status=eq.approved&pc_name=eq.${encodeURIComponent(pc_name)}&select=id&limit=1`
    );
    if (Array.isArray(existing) && existing.length > 0) {
      return err('PC already paired — remove it in QC Review first', 409);
    }

    // Rate-limit: no more than 5 pending requests globally
    const pending = await sbFetch(
      `/rest/v1/pc_commands?command=eq.pair_request&status=eq.pending&select=id`
    );
    if (Array.isArray(pending) && pending.length >= 5) {
      return err('Too many pending pair requests', 429);
    }

    // If the same hash is already pending, return the existing request (idempotent restart)
    const dupHash = await sbFetch(
      `/rest/v1/pc_commands?command=eq.pair_request&status=eq.pending&payload->>hash=eq.${encodeURIComponent(hash)}&select=id,payload&limit=1`
    );
    if (Array.isArray(dupHash) && dupHash.length > 0) {
      return ok({ ok: true, id: dupHash[0].id, short_code, exists: true, expires_at: dupHash[0].payload?.expires_at });
    }

    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const rows = await sbFetch('/rest/v1/pc_commands', {
      method: 'POST',
      body: JSON.stringify({
        pc_name,
        command: 'pair_request',
        status: 'pending',
        payload: { hash, short_code, expires_at: expiresAt },
      }),
      headers: { Prefer: 'return=representation' },
    });
    const id = Array.isArray(rows) && rows.length ? rows[0].id : null;
    return ok({ ok: true, id, short_code, expires_at: expiresAt });
  }

  // ── PAIR STATUS (no auth) ──────────────────────────────────────────────────
  if (action === 'pair_status') {
    const id = params.get('id') || body.id || '';
    if (!id) return err('id required');
    const rows = await sbFetch(
      `/rest/v1/pc_commands?id=eq.${encodeURIComponent(id)}&command=eq.pair_request&select=status,payload`
    );
    if (!Array.isArray(rows) || rows.length === 0) return err('Not found', 404);
    const row = rows[0];
    // Check expiry for pending requests
    if (row.status === 'pending') {
      const expiresAt = row.payload && row.payload.expires_at;
      if (expiresAt && new Date(expiresAt) < new Date()) {
        await sbFetch(`/rest/v1/pc_commands?id=eq.${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'expired', completed_at: now }),
          headers: { Prefer: 'return=minimal' },
        });
        return ok({ status: 'expired' });
      }
    }
    return ok({ status: row.status });
  }

  // ── PROXY POLL — PC fetches pending proxy requests ────────────────────────
  if (action === 'proxy_poll') {
    const pcName = params.get('pc_name') || body.pc_name || '';
    if (!pcName) return err('pc_name required');
    const rows = await sbFetch(
      `/rest/v1/qc_proxy_queue?pc_name=eq.${encodeURIComponent(pcName)}&status=eq.pending&order=created_at.asc&limit=5&select=id,path,method,body`
    );
    return ok({ requests: Array.isArray(rows) ? rows : [] });
  }

  // ── COMBINED POLL — returns commands + proxy requests in one call ─────────
  if (action === 'combined_poll') {
    const pcName = params.get('pc_name') || body.pc_name || '';
    if (!pcName) return err('pc_name required');

    // Update heartbeat
    sbFetch('/rest/v1/pc_status', {
      method: 'POST',
      body: JSON.stringify({ pc_name: pcName, last_seen_at: now }),
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    }).catch(() => {});

    const [cmdRows, proxyRows] = await Promise.all([
      sbFetch(
        `/rest/v1/pc_commands?pc_name=eq.${encodeURIComponent(pcName)}&status=eq.pending&order=created_at.asc&limit=10&select=*`
      ).catch(() => []),
      sbFetch(
        `/rest/v1/qc_proxy_queue?pc_name=eq.${encodeURIComponent(pcName)}&status=eq.pending&order=created_at.asc&limit=5&select=id,path,method,body`
      ).catch(() => []),
    ]);

    return ok({ commands: cmdRows || [], requests: proxyRows || [] });
  }

  // ── PROXY RESPOND — PC posts response for a proxy request ─────────────────
  if (action === 'proxy_respond') {
    const { id, response_status, response_body, response_headers, response_encoding } = body;
    if (!id) return err('id required');
    // Conditional: only update rows still pending — skip rows cancelled by timeout
    await sbFetch(`/rest/v1/qc_proxy_queue?id=eq.${encodeURIComponent(id)}&status=eq.pending`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        status: 'done',
        response_status,
        response_body,
        response_headers,
        response_encoding: response_encoding || 'text',
        completed_at: new Date().toISOString(),
      }),
    });
    return ok({ ok: true });
  }

  return err(`Unknown action: ${action}`);
};

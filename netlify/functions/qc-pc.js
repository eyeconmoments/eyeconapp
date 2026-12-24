// QC Review — PC helper API.
//
// The PC helper (qc_uploader.py) talks only to this endpoint.
// It never holds the Supabase service role key.
//
// Auth: every request must carry  Authorization: Bearer <QC_PC_TOKEN>
//       where QC_PC_TOKEN is a Netlify env var Rupon sets once.
//       The same value goes in .env on each PC.
//
// Allowed commands (enforced here):
//   heartbeat      update pc_status.last_seen_at
//   folder_tree    update pc_status.folder_tree and footage_roots
//   job            upsert qc_jobs + qc_clips, return signed upload URLs
//   thumb_done     store thumbnail_path after PC uploaded directly
//   poll           return pending pc_commands for this PC
//   done           mark a command completed
//
// Netlify env vars required:
//   SUPABASE_URL               (already set)
//   SUPABASE_SERVICE_ROLE_KEY  (already set)
//   QC_PC_TOKEN                (new — set a long random string, copy to each PC .env)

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

function checkAuth(event) {
  const pcToken = (process.env.QC_PC_TOKEN || '').trim();
  if (!pcToken || pcToken.length < 16) return false;
  const h = event.headers['authorization'] || event.headers['Authorization'] || '';
  const provided = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  return provided.length > 0 && provided === pcToken;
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
  const configuredToken = (process.env.QC_PC_TOKEN || '').trim();
  if (!configuredToken || configuredToken.length < 16) return err('QC_PC_TOKEN not configured', 500);
  if (!checkAuth(event)) return err('Unauthorized', 401);

  const params = new URLSearchParams(event.queryStringParameters || {});
  const action = params.get('action') || '';
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (_) {}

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

  return err(`Unknown action: ${action}`);
};

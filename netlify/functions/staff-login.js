// Staff login and secure employee operations.
//
// All credential checks (login, add-employee, add-student, change-pin,
// delete-employee, update-role, update-pay-rate) use SUPABASE_SERVICE_ROLE_KEY
// so the browser anon key never reads employees.pin or employees.password.
//
// PIN comparison uses String() equality (Supabase REST returns TEXT columns
// as strings — same as qc-admin.js, which works).
//
// Rate limiting reuses qc_login_attempts if present; skipped (fail-open) if not.

'use strict';
const crypto = require('crypto');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

function sbHeaders() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  return {
    url,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
  };
}

async function sbFetch(path, options = {}) {
  const { url, headers } = sbHeaders();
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

// ── Tokens ───────────────────────────────────────────────────────────────────

function signToken(payload) {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot < 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  if (sig.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch { return null; }
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch { return null; }
}

// ── Rate limiting (fail-open if table missing) ────────────────────────────────

async function checkRateLimit(usernameLc) {
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  try {
    const [perUser, global] = await Promise.all([
      sbFetch(`/rest/v1/qc_login_attempts?username_lc=eq.${encodeURIComponent(usernameLc)}&attempted_at=gt.${encodeURIComponent(tenMinAgo)}&select=id`),
      sbFetch(`/rest/v1/qc_login_attempts?attempted_at=gt.${encodeURIComponent(tenMinAgo)}&username_lc=not.like.gallery:*&select=id`),
    ]);
    const perUserCount = Array.isArray(perUser) ? perUser.length : 0;
    const globalCount = Array.isArray(global) ? global.length : 0;
    if (perUserCount >= 10 || globalCount >= 50) return Infinity;
    return perUserCount;
  } catch {
    console.warn('[staff-login] RATE LIMIT INACTIVE — qc_login_attempts table unreachable');
    return 0;
  }
}

async function recordFailure(usernameLc) {
  try {
    await sbFetch('/rest/v1/qc_login_attempts', {
      method: 'POST',
      body: JSON.stringify({ username_lc: usernameLc }),
      headers: { Prefer: 'return=minimal' },
    });
  } catch { /* ignore */ }
}

// ── Safe employee shape (no pin, no password) ─────────────────────────────────

function safeEmployee(row) {
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    role: row.role,
    hourlyRate: row.hourly_rate,
    phone: row.phone || '',
    emergencyContact: row.emergency_contact || '',
    emergencyPhone: row.emergency_phone || '',
    address: row.address || '',
    canBeAssigned: row.can_be_assigned !== false,
    personalNote: row.personal_note || '',
    feedback: row.feedback || [],
    email: row.email || '',
  };
}

const SAFE_SELECT = 'id,name,username,role,hourly_rate,phone,emergency_contact,emergency_phone,address,can_be_assigned,personal_note,feedback,email';

// ── Handler ───────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS };
  if (event.httpMethod !== 'POST') return err('POST required', 405);

  const { url: sbUrl } = sbHeaders();
  if (!sbUrl || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return err('Supabase env vars missing', 500);
  }

  const params = new URLSearchParams(event.queryStringParameters || {});
  const action = params.get('action') || '';
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (_) {}

  // ── LOGIN ──────────────────────────────────────────────────────────────────
  if (action === 'login') {
    const { username, pin } = body;
    if (!username || pin === undefined || pin === null || pin === '') {
      return err('username and pin required');
    }
    if (/[%_\\]/.test(username)) return err('Invalid credentials', 401);

    const usernameLc = username.toLowerCase().trim();
    const attempts = await checkRateLimit(usernameLc);
    if (attempts === Infinity) return err('Too many attempts — wait 10 minutes', 429);

    let rows;
    try {
      rows = await sbFetch(
        `/rest/v1/employees?username=ilike.${encodeURIComponent(username)}&select=${SAFE_SELECT},pin`
      );
    } catch (e) {
      console.error('[staff-login] login DB error:', e.message);
      return err(`Login check failed: ${e.message}`, 500);
    }

    const row = Array.isArray(rows) ? rows.find(r => r.username?.toLowerCase() === usernameLc) : null;
    // String comparison — Supabase returns TEXT columns as strings
    if (!row || String(row.pin) !== String(pin)) {
      await recordFailure(usernameLc);
      return err('Invalid credentials', 401);
    }

    const emp = safeEmployee(row);
    const isSam = emp.username?.toLowerCase() === 'sam';
    if (isSam && emp.role !== 'admin') {
      try {
        await sbFetch(`/rest/v1/employees?id=eq.${row.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ role: 'admin' }),
          headers: { Prefer: 'return=minimal' },
        });
      } catch { /* non-fatal */ }
      emp.role = 'admin';
    }

    const sessionToken = signToken({ id: emp.id, role: emp.role, exp: Date.now() + 24 * 60 * 60 * 1000 });
    return ok({ employee: emp, sessionToken });
  }

  // ── LOGIN BY NAME (students) ───────────────────────────────────────────────
  if (action === 'login-by-name') {
    const { name, pin } = body;
    if (!name || pin === undefined || pin === null || pin === '') {
      return err('name and pin required');
    }

    const nameLc = name.toLowerCase().trim();
    const attempts = await checkRateLimit(`__name__${nameLc}`);
    if (attempts === Infinity) return err('Too many attempts — wait 10 minutes', 429);

    let rows;
    try {
      rows = await sbFetch(`/rest/v1/employees?role=eq.student&select=${SAFE_SELECT},pin`);
    } catch (e) {
      console.error('[staff-login] login-by-name DB error:', e.message);
      return err(`Login check failed: ${e.message}`, 500);
    }

    const row = Array.isArray(rows)
      ? rows.find(r => r.name?.toLowerCase() === nameLc && String(r.pin) === String(pin))
      : null;
    if (!row) {
      await recordFailure(`__name__${nameLc}`);
      return err('Invalid credentials', 401);
    }

    const sessionToken = signToken({ id: row.id, role: row.role, exp: Date.now() + 24 * 60 * 60 * 1000 });
    return ok({ employee: safeEmployee(row), sessionToken });
  }

  // ── ADD STUDENT ────────────────────────────────────────────────────────────
  if (action === 'add-student') {
    const { name, email, pin } = body;
    if (!name || !pin) return err('name and pin required');

    let data;
    try {
      data = await sbFetch('/rest/v1/employees', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), email: email?.trim() || '', pin: String(pin), role: 'student', username: '', password: '' }),
      });
    } catch (e) {
      return err(`Could not create account: ${e.message}`, 500);
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return err('Could not create account', 500);
    return ok({ employee: safeEmployee(row) });
  }

  // ── Require admin session token for all remaining actions ─────────────────
  const authHeader = event.headers?.authorization || event.headers?.Authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  const session = verifyToken(token);
  if (!session) return err('Unauthorized', 401);
  const isAdmin = session.role === 'admin' || session.role === 'manager';

  // ── ADD EMPLOYEE ───────────────────────────────────────────────────────────
  if (action === 'add-employee') {
    if (!isAdmin) return err('Forbidden', 403);
    const { name, username, password, pin, role, hourlyRate, phone, emergencyContact, emergencyPhone, address, canBeAssigned } = body;
    if (!name || !username || !password || !pin) return err('name, username, password and pin required');

    let data;
    try {
      data = await sbFetch('/rest/v1/employees', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(), username: username.trim(), password, pin: String(pin),
          role: role || 'employee',
          hourly_rate: hourlyRate || 0,
          phone: phone || '', emergency_contact: emergencyContact || '',
          emergency_phone: emergencyPhone || '', address: address || '',
          can_be_assigned: canBeAssigned !== false,
        }),
      });
    } catch (e) {
      return err(`Could not add employee: ${e.message}`, 500);
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return err('Could not add employee', 500);
    return ok({ employee: safeEmployee(row) });
  }

  // ── UPDATE ROLE ────────────────────────────────────────────────────────────
  if (action === 'update-role') {
    if (!isAdmin) return err('Forbidden', 403);
    const { employeeId, role } = body;
    if (!employeeId || !role) return err('employeeId and role required');
    try {
      await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(employeeId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ role }),
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Could not update role: ${e.message}`, 500);
    }
    return ok({ success: true });
  }

  // ── DELETE EMPLOYEE ────────────────────────────────────────────────────────
  if (action === 'delete-employee') {
    if (!isAdmin) return err('Forbidden', 403);
    const { employeeId } = body;
    if (!employeeId) return err('employeeId required');
    try {
      await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(employeeId)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Could not delete: ${e.message}`, 500);
    }
    return ok({ success: true });
  }

  // ── UPDATE PAY RATE ────────────────────────────────────────────────────────
  if (action === 'update-pay-rate') {
    if (!isAdmin) return err('Forbidden', 403);
    const { employeeId, hourlyRate } = body;
    if (!employeeId || hourlyRate === undefined) return err('employeeId and hourlyRate required');
    try {
      await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(employeeId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ hourly_rate: hourlyRate }),
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Could not update pay rate: ${e.message}`, 500);
    }
    return ok({ success: true });
  }

  // ── CHANGE PIN ─────────────────────────────────────────────────────────────
  if (action === 'change-pin') {
    const { targetEmployeeId, currentPin, newPin } = body;
    if (!newPin) return err('newPin required');

    const empId = isAdmin && targetEmployeeId ? targetEmployeeId : session.id;

    if (!isAdmin || empId === session.id) {
      if (!currentPin) return err('Current PIN required');
      let rows;
      try {
        rows = await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(empId)}&select=pin`);
      } catch (e) {
        return err(`PIN check failed: ${e.message}`, 500);
      }
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row || String(row.pin) !== String(currentPin)) return err('Current PIN is incorrect', 401);
    }

    try {
      await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(empId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ pin: String(newPin) }),
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Could not change PIN: ${e.message}`, 500);
    }
    return ok({ success: true });
  }

  // ── HEALTH (admin only) ────────────────────────────────────────────────────
  if (action === 'health') {
    if (!isAdmin) return err('Forbidden', 403);
    let rateLimitActive = false;
    try {
      await sbFetch('/rest/v1/qc_login_attempts?limit=1&select=id');
      rateLimitActive = true;
    } catch { /* table missing */ }
    return ok({ rateLimitActive });
  }

  return err(`Unknown action: ${action}`, 400);
};

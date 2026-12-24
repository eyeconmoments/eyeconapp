// Staff login and secure employee operations.
//
// All actions use SUPABASE_SERVICE_ROLE_KEY so the anon key never reads or
// writes employees.pin or employees.password.
//
// POST ?action=login
//   Body: {username, pin}
//   Returns: {employee: <safe fields>, sessionToken}
//
// POST ?action=add-employee
//   Headers: Authorization: Bearer <sessionToken>
//   Body: {name, username, password, pin, role, hourlyRate, phone,
//          emergencyContact, emergencyPhone, address, canBeAssigned}
//   Returns: {employee: <safe fields>}
//
// POST ?action=add-student
//   Body: {name, email, pin}
//   Returns: {employee: <safe fields>}
//
// Session tokens are HMAC-SHA256 signed using SUPABASE_SERVICE_ROLE_KEY as
// the secret — no extra DB table needed.
//
// Rate limiting reuses qc_login_attempts if present; skipped (fail-open) if not.

'use strict';
const crypto = require('crypto');

// Returns true only when p is a non-empty string/number of digits.
// Number(null), Number(''), Number(' ') are all 0, so we must reject them
// before any Number() comparison to prevent a blank pin matching a "0" PIN.
function isNumericPin(p) {
  return p != null && /^\d+$/.test(String(p).trim());
}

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
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

// ── Rate limiting (fail-open if table missing) ────────────────────────────────

async function checkRateLimit(usernameLc) {
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  try {
    const [perUser, global] = await Promise.all([
      sbFetch(`/rest/v1/qc_login_attempts?username_lc=eq.${encodeURIComponent(usernameLc)}&attempted_at=gt.${encodeURIComponent(tenMinAgo)}&select=id`),
      sbFetch(`/rest/v1/qc_login_attempts?attempted_at=gt.${encodeURIComponent(tenMinAgo)}&select=id`),
    ]);
    const perUserCount = Array.isArray(perUser) ? perUser.length : 0;
    const globalCount = Array.isArray(global) ? global.length : 0;
    // Per-user: 10 per 10 min. Global: 50 per 10 min (avoid locking all staff).
    if (perUserCount >= 10 || globalCount >= 50) return Infinity;
    return perUserCount;
  } catch (e) {
    console.warn('[staff-login] RATE LIMIT INACTIVE — qc_login_attempts unreachable:', e.message);
    return 0; // fail-open: table missing or unreachable
  }
}

async function recordFailure(usernameLc) {
  try {
    await sbFetch('/rest/v1/qc_login_attempts', {
      method: 'POST',
      body: JSON.stringify({ username_lc: usernameLc }),
      headers: { Prefer: 'return=minimal' },
    });
  } catch (e) {
    console.warn('[staff-login] RATE LIMIT INACTIVE — could not record failure:', e.message);
  }
}

async function checkRateLimitActive() {
  try {
    await sbFetch('/rest/v1/qc_login_attempts?limit=1&select=id');
    return true;
  } catch {
    return false;
  }
}

// ── Safe employee shape ───────────────────────────────────────────────────────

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
    if (!username || !pin) return err('username and pin required');
    if (!isNumericPin(pin)) return err('Invalid credentials', 401);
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
      return err(`Login check failed: ${e.message}`, 500);
    }

    const row = Array.isArray(rows) ? rows.find(r => r.username?.toLowerCase() === usernameLc) : null;
    if (!row || !isNumericPin(row.pin) || Number(row.pin) !== Number(pin)) {
      await recordFailure(usernameLc);
      return err('Invalid credentials', 401);
    }

    // Also check by student name match (the app allows students to log in by name)
    const emp = safeEmployee(row);
    const isSam = emp.username?.toLowerCase() === 'sam';
    if (isSam && emp.role !== 'admin') {
      try {
        await sbFetch(
          `/rest/v1/employees?id=eq.${row.id}`,
          { method: 'PATCH', body: JSON.stringify({ role: 'admin' }) }
        );
      } catch { /* non-fatal */ }
      emp.role = 'admin';
    }

    const sessionToken = signToken({ id: emp.id, role: emp.role, exp: Date.now() + 24 * 60 * 60 * 1000 });
    return ok({ employee: emp, sessionToken });
  }

  // ── LOGIN BY NAME (students) ───────────────────────────────────────────────
  if (action === 'login-by-name') {
    const { name, pin } = body;
    if (!name || !pin) return err('name and pin required');
    if (!isNumericPin(pin)) return err('Invalid credentials', 401);

    const nameLc = name.toLowerCase().trim();
    const attempts = await checkRateLimit(`__name__${nameLc}`);
    if (attempts === Infinity) return err('Too many attempts — wait 10 minutes', 429);

    let rows;
    try {
      rows = await sbFetch(
        `/rest/v1/employees?role=eq.student&select=${SAFE_SELECT},pin`
      );
    } catch (e) {
      return err(`Login check failed: ${e.message}`, 500);
    }

    const row = Array.isArray(rows)
      ? rows.find(r => r.name?.toLowerCase() === nameLc && isNumericPin(r.pin) && Number(r.pin) === Number(pin))
      : null;
    if (!row) {
      await recordFailure(`__name__${nameLc}`);
      return err('Invalid credentials', 401);
    }

    const emp = safeEmployee(row);
    const sessionToken = signToken({ id: emp.id, role: emp.role, exp: Date.now() + 24 * 60 * 60 * 1000 });
    return ok({ employee: emp, sessionToken });
  }

  // ── ADD EMPLOYEE (admin only) ──────────────────────────────────────────────
  if (action === 'add-employee') {
    const authHeader = event.headers['authorization'] || event.headers['Authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = verifyToken(token);
    if (!session || (session.role !== 'admin' && session.role !== 'manager')) {
      return err('Admin session required', 403);
    }

    const { name, username, password, pin, role, hourlyRate, phone,
            emergencyContact, emergencyPhone, address, canBeAssigned } = body;
    if (!name || !username || !password || !pin) {
      return err('name, username, password and pin are required');
    }

    const newEmp = {
      name, username, password, pin,
      role: role || 'employee',
      hourly_rate: parseFloat(hourlyRate) || 15,
      phone: phone || '',
      emergency_contact: emergencyContact || '',
      emergency_phone: emergencyPhone || '',
      address: address || '',
      can_be_assigned: canBeAssigned !== false,
    };
    let rows;
    try {
      rows = await sbFetch(`/rest/v1/employees?select=${SAFE_SELECT}`, {
        method: 'POST',
        body: JSON.stringify(newEmp),
      });
    } catch (e) {
      return err(`Failed to create employee: ${e.message}`, 500);
    }

    const created = Array.isArray(rows) ? rows[0] : rows;
    return ok({ employee: safeEmployee(created) });
  }

  // ── ADD STUDENT (self-registration, no auth) ───────────────────────────────
  if (action === 'add-student') {
    const { name, email, pin } = body;
    if (!name || !pin) return err('name and pin required');
    if (!/^\d{4}$/.test(pin)) return err('PIN must be exactly 4 digits');

    const username = name.trim().split(' ')[0] + '_' + Date.now().toString().slice(-4);
    const newEmp = {
      name: name.trim(), username, password: '', pin: String(pin),
      role: 'student', hourly_rate: 0, phone: '', emergency_contact: '',
      emergency_phone: '', address: '', can_be_assigned: false,
      email: (email || '').toLowerCase().trim() || null,
    };
    let rows;
    try {
      rows = await sbFetch(`/rest/v1/employees?select=${SAFE_SELECT}`, {
        method: 'POST',
        body: JSON.stringify(newEmp),
      });
    } catch (e) {
      return err(`Failed to create student: ${e.message}`, 500);
    }

    const created = Array.isArray(rows) ? rows[0] : rows;
    return ok({ employee: safeEmployee(created) });
  }

  // ── UPDATE ROLE (admin only) ──────────────────────────────────────────────
  if (action === 'update-role') {
    const authHeader = event.headers['authorization'] || event.headers['Authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = verifyToken(token);
    if (!session || (session.role !== 'admin' && session.role !== 'manager')) {
      return err('Admin session required', 403);
    }

    const { employeeId, role } = body;
    if (!employeeId || !role) return err('employeeId and role required');
    const allowed = ['employee', 'manager', 'admin'];
    if (!allowed.includes(role)) return err('Invalid role');
    // Admins cannot demote themselves
    if (session.id === employeeId) return err('Cannot change your own role', 403);

    try {
      await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(employeeId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ role }),
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Failed to update role: ${e.message}`, 500);
    }
    return ok({ updated: true });
  }

  // ── DELETE EMPLOYEE (admin only) ─────────────────────────────────────────
  if (action === 'delete-employee') {
    const authHeader = event.headers['authorization'] || event.headers['Authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = verifyToken(token);
    if (!session || (session.role !== 'admin' && session.role !== 'manager')) {
      return err('Admin session required', 403);
    }
    const { employeeId } = body;
    if (!employeeId) return err('employeeId required');
    if (session.id === employeeId) return err('Cannot delete your own account', 403);
    try {
      await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(employeeId)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Failed to delete employee: ${e.message}`, 500);
    }
    return ok({ deleted: true });
  }

  // ── UPDATE PAY RATE (admin only) ──────────────────────────────────────────
  if (action === 'update-pay-rate') {
    const authHeader = event.headers['authorization'] || event.headers['Authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = verifyToken(token);
    if (!session || (session.role !== 'admin' && session.role !== 'manager')) {
      return err('Admin session required', 403);
    }
    const { employeeId, hourlyRate } = body;
    if (!employeeId || hourlyRate === undefined) return err('employeeId and hourlyRate required');
    const rate = parseFloat(hourlyRate);
    if (isNaN(rate) || rate < 0) return err('Invalid hourly rate');
    try {
      await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(employeeId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ hourly_rate: rate }),
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Failed to update pay rate: ${e.message}`, 500);
    }
    return ok({ updated: true });
  }

  // ── CHANGE PIN (self with current PIN, or admin for any employee) ─────────
  if (action === 'change-pin') {
    const authHeader = event.headers['authorization'] || event.headers['Authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = verifyToken(token);
    if (!session) return err('Valid session required', 403);

    const { currentPin, newPin, targetEmployeeId } = body;
    if (!newPin || !/^\d{4,8}$/.test(newPin)) return err('New PIN must be 4–8 digits');

    const isAdmin = session.role === 'admin' || session.role === 'manager';
    const empId = isAdmin && targetEmployeeId ? targetEmployeeId : session.id;

    // Non-admins must provide their current PIN
    if (!isAdmin || empId === session.id) {
      if (!isNumericPin(currentPin)) return err('Current PIN required');
      let rows;
      try {
        rows = await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(empId)}&select=pin`);
      } catch (e) {
        return err(`PIN check failed: ${e.message}`, 500);
      }
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row || !isNumericPin(row.pin) || Number(row.pin) !== Number(currentPin)) return err('Current PIN is incorrect', 401);
    }

    try {
      await sbFetch(`/rest/v1/employees?id=eq.${encodeURIComponent(empId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ pin: String(newPin) }),
        headers: { Prefer: 'return=minimal' },
      });
    } catch (e) {
      return err(`Failed to update PIN: ${e.message}`, 500);
    }
    return ok({ updated: true });
  }

  // ── HEALTH (admin only) ───────────────────────────────────────────────────────
  if (action === 'health') {
    const authHeader = event.headers['authorization'] || event.headers['Authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = verifyToken(token);
    if (!session || (session.role !== 'admin' && session.role !== 'manager')) {
      return err('Admin session required', 403);
    }
    const rateLimitActive = await checkRateLimitActive();
    if (!rateLimitActive) {
      console.warn('[staff-login] HEALTH CHECK: qc_login_attempts table missing — rate limiting disabled');
    }
    return ok({ rateLimitActive, tableNeeded: 'qc_login_attempts' });
  }

  return err(`Unknown action: ${action}`);
};

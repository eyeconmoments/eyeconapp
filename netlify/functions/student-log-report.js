// GET /.netlify/functions/student-log-report?token=<uuid>
// Returns a read-only HTML page of student work logs for the college.
// Token must exist in share_tokens and not be revoked.
// Uses SUPABASE_SERVICE_ROLE_KEY (server-side only — never exposed to the client).

const SUPABASE_URL = 'https://wgqamqzlfnjcqyprphkw.supabase.co';

async function supabase(path, serviceKey) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) throw new Error(`Supabase error ${res.status}: ${await res.text()}`);
  return res.json();
}

exports.handler = async (event) => {
  const token = event.queryStringParameters?.token;

  if (!token || !/^[0-9a-f-]{36}$/.test(token)) {
    return { statusCode: 400, headers: { 'Content-Type': 'text/html' }, body: errorPage('Invalid or missing token.') };
  }

  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) {
    return { statusCode: 500, headers: { 'Content-Type': 'text/html' }, body: errorPage('Server not configured.') };
  }

  try {
    // Validate token
    const tokens = await supabase(`share_tokens?token=eq.${encodeURIComponent(token)}&revoked=eq.false&select=id,label`, key);
    if (!tokens.length) {
      return { statusCode: 403, headers: { 'Content-Type': 'text/html' }, body: errorPage('This link is invalid or has been revoked.') };
    }
    const label = tokens[0].label || 'Student Work Report';

    // Fetch employees (students only)
    const employees = await supabase('employees?role=eq.student&select=id,name', key);
    const empMap = {};
    employees.forEach(e => { empMap[e.id] = e.name; });
    const studentIds = employees.map(e => e.id);

    // Fetch all work logs
    const wlogs = await supabase('student_work_logs?select=id,employee_id,work_date,work_description,hard_drive,created_at&order=work_date.desc,created_at.desc', key);

    // Fetch completed clock shifts for students that have a progress note (pre-dates the work log form)
    let clockRows = [];
    if (studentIds.length) {
      const idList = studentIds.join(',');
      clockRows = await supabase(`time_entries?employee_id=in.(${idList})&clock_out=not.is.null&progress_note=not.is.null&select=id,employee_id,clock_in,clock_out,progress_note&order=clock_in.desc`, key);
    }

    // Combine and sort by date desc
    const wlogItems = wlogs.map(l => ({ date: l.work_date, employeeId: l.employee_id, text: l.work_description, hardDrive: l.hard_drive, source: 'worklog' }));
    const clockItems = clockRows.map(e => ({ date: e.clock_in.split('T')[0], employeeId: e.employee_id, text: e.progress_note, hardDrive: null, source: 'clock', clockOut: e.clock_out }));
    const combined = [...wlogItems, ...clockItems].sort((a, b) => b.date.localeCompare(a.date));

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' },
      body: reportPage(label, combined, empMap),
    };
  } catch (err) {
    console.error('student-log-report error:', err);
    return { statusCode: 500, headers: { 'Content-Type': 'text/html' }, body: errorPage('Could not load report. Please try again.') };
  }
};

function errorPage(msg) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Report Error</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f9fafb}
.box{background:#fff;border-radius:12px;padding:32px;text-align:center;max-width:380px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
h2{color:#111827;margin-top:0}p{color:#6b7280}</style></head>
<body><div class="box"><h2>🔒 Access Denied</h2><p>${msg}</p></div></body></html>`;
}

function reportPage(label, items, empMap) {
  const rows = items.map(item => {
    const name = empMap[item.employeeId] || 'Unknown';
    const work = item.text ? escHtml(item.text) : '<em style="color:#9ca3af">—</em>';
    const drive = item.hardDrive ? `💿 ${escHtml(item.hardDrive)}` : '<em style="color:#9ca3af">—</em>';
    const srcBadge = item.source === 'clock' ? '<span style="font-size:.7rem;background:#f3f4f6;color:#6b7280;padding:1px 5px;border-radius:4px;margin-left:4px">clock-out note</span>' : '';
    return `<tr><td>${escHtml(item.date)}${srcBadge}</td><td>${escHtml(name)}</td><td>${work}</td><td>${drive}</td></tr>`;
  }).join('');

  const empty = rows ? '' : '<tr><td colspan="4" style="text-align:center;color:#9ca3af;padding:24px">No entries yet.</td></tr>';

  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${escHtml(label)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{font-family:system-ui,sans-serif;background:#f9fafb;margin:0;padding:16px}
  .wrap{max-width:860px;margin:0 auto}
  h1{font-size:1.4rem;color:#111827;margin-bottom:4px}
  .sub{color:#6b7280;font-size:.85rem;margin-bottom:24px}
  table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 6px rgba(0,0,0,.07)}
  th{background:#6366f1;color:#fff;text-align:left;padding:10px 14px;font-size:.8rem;text-transform:uppercase;letter-spacing:.05em}
  td{padding:10px 14px;font-size:.9rem;color:#374151;border-bottom:1px solid #f3f4f6;vertical-align:top}
  tr:last-child td{border-bottom:none}
  tr:hover td{background:#f5f3ff}
  @media(max-width:600px){th:nth-child(3),td:nth-child(3){display:none}}
</style></head>
<body><div class="wrap">
  <h1>📝 ${escHtml(label)}</h1>
  <p class="sub">Eyecon Moments · Read-only report · ${items.length} ${items.length === 1 ? 'entry' : 'entries'}</p>
  <table>
    <thead><tr><th>Date</th><th>Student</th><th>What they worked on</th><th>Hard drive</th></tr></thead>
    <tbody>${rows}${empty}</tbody>
  </table>
</div></body></html>`;
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

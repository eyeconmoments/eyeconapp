import { test, expect } from '@playwright/test';

// Injected before the page script runs — patches fetch so Supabase calls
// never hit the network (they'd be blocked by the env proxy in CI anyway).
const FETCH_MOCK_SCRIPT = `
(function() {
  const EMPLOYEES = [
    { id: 1, username: 'Rupon', pin: '1234', name: 'Rupon', role: 'admin', hourlyRate: 25, canBeAssigned: true, phone: '', address: '', emergencyContact: '', emergencyPhone: '' },
    { id: 3, username: 'Bob',   pin: '3333', name: 'Bob',   role: 'employee', hourlyRate: 20, canBeAssigned: true, phone: '', address: '', emergencyContact: '', emergencyPhone: '' }
  ];
  const QC_TOKEN_RESP = JSON.stringify({ token: 'smoke-test-token' });
  // loadQcData calls qcApi('jobs'), qcApi('pc_status'), qcApi('pair_requests') in parallel
  // Each call checks jobsData.jobs, pcData.pcs, pairData.pair_requests respectively
  const mockByAction = {
    jobs:          JSON.stringify({ jobs: [] }),
    pc_status:     JSON.stringify({ pcs: [{ name: 'EYECON-PC2', status: 'pending_pair' }] }),
    pair_requests: JSON.stringify({ pair_requests: [{ id: 'pair1', pc_name: 'EYECON-PC2', code: 'AB1234', created_at: new Date().toISOString() }] }),
  };
  const QC_DATA_RESP = JSON.stringify({ jobs: [], pcs: [], pair_requests: [] }); // fallback

  const _fetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    const url = typeof input === 'string' ? input : input.url;
    // Supabase REST
    if (url.includes('supabase.co')) {
      const method = (init && init.method) || 'GET';
      if (method !== 'GET') (window.__dbWrites = window.__dbWrites || []).push({ method, url, body: init.body ? JSON.parse(init.body) : null });
      const body = url.includes('/employees') ? JSON.stringify(EMPLOYEES)
        : url.includes('/inquiries') && method === 'GET' ? JSON.stringify(window.__INQUIRIES || []) : '[]';
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    // Netlify functions
    if (url.includes('qc-admin')) {
      if (url.includes('action=login')) {
        return Promise.resolve(new Response(QC_TOKEN_RESP, { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      const m = url.match(/action=([a-z_]+)/);
      const action = m ? m[1] : '';
      const body = mockByAction[action] || QC_DATA_RESP;
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    if (url.includes('.netlify/functions/')) {
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return _fetch(input, init);
  };
})();
`;

async function setup(page, { userId, qcToken } = {}) {
  await page.addInitScript(FETCH_MOCK_SCRIPT);
  if (userId !== undefined || qcToken) {
    await page.addInitScript(`
      ${userId !== undefined ? `localStorage.setItem('eyecon_saved_user', '${userId}');` : ''}
      ${qcToken ? `sessionStorage.setItem('eyecon_qc_token', '${qcToken}');` : ''}
      window.prompt = () => '1234';
    `);
  }
}

function collectErrors(page) {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return errors;
}

async function waitForLoad(page) {
  // Wait for the initial loading screen (animate-pulse) to disappear
  await page.waitForFunction(
    () => !document.querySelector('[class*="animate-pulse"]'),
    { timeout: 20000 }
  );
}

async function dismissModal(page) {
  // Dismiss the clock-in prompt if it appears (shown on every auto-login)
  const skipBtn = page.locator('text=Skip for now').first();
  try {
    await skipBtn.waitFor({ state: 'visible', timeout: 5000 });
    await skipBtn.click();
  } catch (_) { /* modal not shown */ }
}

test('start page loads logged out', async ({ page }) => {
  const errors = collectErrors(page);
  await setup(page);
  await page.goto('/');
  await waitForLoad(page);
  expect(errors, `Page errors:\n${errors.join('\n')}`).toHaveLength(0);
  await expect(page.locator('text=Eyecon Moments').first()).toBeVisible();
});

test('admin dashboard loads after auto-login', async ({ page }) => {
  const errors = collectErrors(page);
  await setup(page, { userId: 1 });
  await page.goto('/');
  await waitForLoad(page);
  // Wait for the auto-login to complete — "Welcome back" only appears on the dashboard
  await expect(page.locator('text=Welcome back').first()).toBeVisible({ timeout: 15000 });
  await dismissModal(page);
  expect(errors, `Page errors:\n${errors.join('\n')}`).toHaveLength(0);
  // QC Review button is admin-only
  await expect(page.locator('text=QC Review').first()).toBeVisible({ timeout: 5000 });
});

test('employee dashboard loads after auto-login', async ({ page }) => {
  const errors = collectErrors(page);
  await setup(page, { userId: 3 });
  await page.goto('/');
  await waitForLoad(page);
  expect(errors, `Page errors:\n${errors.join('\n')}`).toHaveLength(0);
  await expect(page.locator('text=Bob').first()).toBeVisible({ timeout: 10000 });
});

test('QC Review opens with pending PC', async ({ page }) => {
  const errors = collectErrors(page);
  await setup(page, { userId: 1, qcToken: 'smoke-test-token' });
  await page.goto('/');
  await waitForLoad(page);
  // Wait for the auto-login to complete — "Welcome back" only appears on the dashboard
  await expect(page.locator('text=Welcome back').first()).toBeVisible({ timeout: 15000 });
  await dismissModal(page);
  await page.click('text=QC Review', { timeout: 10000 });
  await page.waitForTimeout(2000);
  expect(errors, `Page errors:\n${errors.join('\n')}`).toHaveLength(0);
  await expect(page.locator('text=EYECON-PC2').first()).toBeVisible({ timeout: 5000 });
});

test('CRM keeps freshly quoted leads live, newest first, and can reinstate declined ones', async ({ page }) => {
  const errors = collectErrors(page);
  await setup(page, { userId: 1 });
  await page.addInitScript(() => {
    const iso = days => new Date(Date.now() + days * 86400000).toISOString();
    const lead = (id, customer_name, status, event_date, submitted, quoted) => ({
      id, customer_name, status, email: `lead${id}@example.com`, phone: '', event_type: 'nikkah',
      event_date, submitted_date: iso(submitted), quoted_date: quoted === null ? null : iso(quoted), notes: 'Original note',
    });
    window.__INQUIRIES = [
      lead(1, 'Newer Enquiry', 'new', iso(200).slice(0, 10), -3, null),
      lead(2, 'Wrong Year', 'quoted', iso(-330).slice(0, 10), -40, -1),   // quoted after its "event date"
      lead(3, 'Event Gone', 'quoted', iso(-10).slice(0, 10), -90, -60),   // genuinely passed
      lead(4, 'Declined Lead', 'declined', iso(-330).slice(0, 10), -40, -2),
    ];
  });
  await page.goto('/');
  await waitForLoad(page);
  await expect(page.locator('text=Welcome back').first()).toBeVisible({ timeout: 15000 });
  await dismissModal(page);

  const writesFor = id => page.evaluate(i => (window.__dbWrites || []).filter(w => w.url.includes('/inquiries') && w.url.includes(`id=eq.${i}`)).map(w => w.body), id);
  expect(await writesFor(2)).toEqual([]);
  expect(await writesFor(3)).toEqual([{ status: 'declined' }]);

  await page.getByRole('button', { name: /CRM/ }).first().click();
  const names = page.locator('h3', { hasText: /^(Newer Enquiry|Wrong Year|Event Gone|Declined Lead)$/ });
  await expect(names).toHaveText(['Wrong Year', 'Newer Enquiry']);

  await page.getByRole('button', { name: /Archived/ }).click();
  await page.getByRole('button', { name: /Reinstate/ }).first().click();
  const dateInput = page.getByLabel(/What should it be/);
  const newDate = await dateInput.inputValue();
  expect(newDate >= new Date().toISOString().slice(0, 10)).toBe(true);
  await page.getByRole('button', { name: /Reinstate/ }).first().click();
  await expect(names).toHaveText(['Wrong Year', 'Declined Lead', 'Newer Enquiry', 'Event Gone']);
  const [write] = await writesFor(4);
  expect(write.status).toBe('quoted');
  expect(write.event_date).toBe(newDate);
  expect(write.notes.startsWith('Original note')).toBe(true);
  expect(errors, `Page errors:\n${errors.join('\n')}`).toHaveLength(0);
});

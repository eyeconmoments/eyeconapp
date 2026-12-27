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
      if (url.includes('/jobs') && url.includes('select=wage_entries')) {
        const saved = (window.__dbWrites || []).filter(w => w.body && w.body.wage_entries).pop();
        return Promise.resolve(new Response(JSON.stringify({ wage_entries: saved ? saved.body.wage_entries : window.__JOBS[0].wage_entries }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      const body = url.includes('/employees') ? JSON.stringify(EMPLOYEES)
        : url.includes('/inquiries') && method === 'GET' ? JSON.stringify(window.__INQUIRIES || [])
        : url.includes('/jobs') && method === 'GET' ? JSON.stringify(window.__JOBS || []) : '[]';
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
    if (url.includes('client-gallery') && window.__GALLERY) {
      return Promise.resolve(new Response(JSON.stringify(window.__GALLERY), { status: 200, headers: { 'Content-Type': 'application/json' } }));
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

// A 5-minute item is stored as durationMins with no `duration`; the live views used to count it as 30 minutes.
const TODAY_JOB = {
  id: 50, job_name: 'Tonight Wedding', shoot_date: '2027-03-10', stages: [],
  itinerary: {
    startTime: '20:15', endTime: '22:15', venue: '', notes: '', isLive: true,
    scheduleItems: [
      { id: 'food', name: 'Food', color: '#84cc16', duration: 6, groupId: 'g1' },
      { id: 'couple', name: 'Couple Shots', color: '#a855f7', duration: 6, groupId: 'g1' },
      { id: 'cake', name: 'Cake', color: '#14b8a6', durationMins: 5 },
      { id: 'stage', name: 'Stage Shots', color: '#8b5cf6', duration: 4 },
      { id: 'rukhsati', name: 'Rukhsati', color: '#e11d48', duration: 2 },
    ],
  },
};

async function openWithJob(page, userId, job) {
  await setup(page, { userId });
  await page.clock.setFixedTime(new Date('2027-03-10T20:20:00'));
  await page.addInitScript(j => { window.__JOBS = [j]; }, job);
  await page.goto('/');
  await page.waitForTimeout(3000); // the live badge pulses too, so waitForLoad can't be used here
  await dismissModal(page);
}

const row = (page, name) => page.locator('button, div.rounded-xl').filter({ hasText: name }).filter({ hasText: /\d\d:\d\d/ }).last();

test('live itinerary keeps 5-minute items at 5 minutes for staff', async ({ page }) => {
  await openWithJob(page, 3, TODAY_JOB);
  await expect(row(page, 'Cake')).toContainText('21:45');
  await expect(row(page, 'Stage Shots')).toContainText('21:50');
  await expect(row(page, 'Rukhsati')).toContainText('22:50');
});

test('live itinerary keeps 5-minute items at 5 minutes for admin', async ({ page }) => {
  await openWithJob(page, 1, TODAY_JOB);
  await page.getByRole('button', { name: /Upcoming/ }).first().click();
  await expect(page.getByRole('heading', { name: /Itinerary Builder/ })).toBeVisible();
  await expect(row(page, 'Stage Shots')).toContainText('21:50');
  await expect(row(page, 'Rukhsati')).toContainText('22:50');
});

test('itinerary builder warns when the schedule runs past the finish', async ({ page }) => {
  await openWithJob(page, 1, { ...TODAY_JOB, itinerary: { ...TODAY_JOB.itinerary, isLive: false } });
  await page.getByRole('button', { name: /Upcoming/ }).first().click();
  await expect(page.getByRole('heading', { name: /Itinerary Builder/ })).toBeVisible();
  await page.getByRole('button', { name: '▼ Expand' }).click();
  await expect(page.getByText('Runs until 23:20, 65 min past the 22:15 finish')).toBeVisible();
});

test('editing a live itinerary keeps it live, with no share step', async ({ page }) => {
  await openWithJob(page, 1, { ...TODAY_JOB, itinerary: { ...TODAY_JOB.itinerary, shareToken: 'abc' } });
  await page.getByRole('button', { name: /Upcoming/ }).first().click();
  await expect(page.getByRole('button', { name: '👥 Share' })).toHaveCount(0);
  await page.getByRole('button', { name: '▼ Expand' }).click();
  const lastSave = () => page.evaluate(() => window.__dbWrites?.filter(w => w.url.includes('/jobs')).pop()?.body.itinerary);
  await page.getByPlaceholder('Notes...').first().fill('Halal menu');
  await expect.poll(async () => (await lastSave())?.scheduleItems[0].notes).toBe('Halal menu');
  expect(await lastSave()).toMatchObject({ isLive: true, shareToken: 'abc' });

  await page.locator('input[type="time"]').nth(1).fill('23:30');
  await expect.poll(async () => (await lastSave()).endTime).toBe('23:30');
  expect(await lastSave()).toMatchObject({ isLive: true, shareToken: 'abc' });
});

test('staff see upcoming itineraries without being assigned or shared', async ({ page }) => {
  await openWithJob(page, 3, { ...TODAY_JOB, shoot_date: '2027-03-20', itinerary: { ...TODAY_JOB.itinerary, isLive: false } });
  await expect(page.getByRole('heading', { name: 'Tonight Wedding' })).toBeVisible();
});

// Pasted from a phone: uneven gaps, blank lines, missing am/pm, moments with no time
const PASTED = `Sara: mum dad 2 sisters
4:30 10:30 the hall
Nok groom dad:07700900001
Nok bride dad: 07700900002

4:30 - groom home shots - 1 Example close

5:00 - leave for venue

5:35 - arrive at hall -

Couple shoot 

6pm - guest arrival 

6pm/6.30 car arrival  shots. Flares 

6.50\u202fpm -
Family entrance 

Brides mum dad
and siblings 

7pm - couple grand entrance - low fog 

Sparklers 

7.30pm - food 

8.45 - family photos 

10.30 - exit`;

const lastItinerary = (page) => page.evaluate(() => window.__dbWrites?.filter(w => w.url.includes('/jobs')).pop()?.body.itinerary);

async function pasteItinerary(page, text) {
  await page.getByRole('button', { name: /Upcoming/ }).first().click();
  await page.getByRole('button', { name: '▼ Expand' }).click();
  await page.getByRole('button', { name: /Build from screenshot or text/ }).click();
  await page.getByRole('button', { name: /Paste text/ }).click();
  await page.getByPlaceholder(/Paste or type the itinerary/).fill(text);
  await page.getByRole('button', { name: /Extract schedule items/ }).click();
}

test('pasted itinerary keeps every stated time and asks about unclear ones', async ({ page }) => {
  const errors = collectErrors(page);
  await openWithJob(page, 1, { ...TODAY_JOB, itinerary: { ...TODAY_JOB.itinerary, isLive: false, notes: 'Earlier note' } });
  await pasteItinerary(page, PASTED);

  const replace = page.getByRole('button', { name: /Replace schedule/ });
  await expect(page.getByText('3 things to check')).toBeVisible();
  await expect(replace).toBeDisabled();
  await page.locator('[data-question="Couple shoot"]').getByRole('button', { name: /same time as Arrive at hall/ }).click();
  await page.locator('[data-question="Car arrival shots"]').getByRole('button', { name: '18:30' }).click();
  await expect(replace).toBeDisabled();
  await page.locator('[data-question="Sparklers"]').getByRole('button', { name: 'At its own time' }).click();
  await expect(replace).toBeDisabled();
  await page.getByLabel('Time for Sparklers').fill('19:10');
  await replace.click();

  await expect.poll(async () => (await lastItinerary(page))?.startTime).toBe('16:30');
  const saved = await lastItinerary(page);
  expect(saved.endTime).toBe('22:30');
  expect(saved.scheduleItems.map(i => [i.time || saved.startTime, i.name])).toEqual([
    ['16:30', 'Groom home shots'], ['17:00', 'Leave for venue'], ['17:35', 'Arrive at hall'], ['17:35', 'Couple shoot'],
    ['18:00', 'Guest arrival'], ['18:30', 'Car arrival shots'], ['18:50', 'Family entrance'], ['19:00', 'Couple grand entrance'],
    ['19:10', 'Sparklers'], ['19:30', 'Food'], ['20:45', 'Family photos'], ['22:30', 'Exit'],
  ]);
  expect(saved.notes).toBe('Earlier note\nSara: mum dad 2 sisters');
  expect(saved.nextOfKin).toEqual({ name: 'Groom dad - Bride dad', phone: '07700900001 - 07700900002' });
  await expect(page.getByText(/min past the/)).toHaveCount(0);

  // Making one item longer or moving its start must not move the others
  await expect(page.getByLabel('Start time for Arrive at hall')).toHaveValue('17:35');
  await page.locator('select').filter({ has: page.locator('option', { hasText: '35m' }) }).first().selectOption('60');
  await expect.poll(async () => (await lastItinerary(page)).scheduleItems[1].durationMins).toBe(60);
  await expect(page.getByLabel('Start time for Arrive at hall')).toHaveValue('17:35');
  await page.getByLabel('Start time for Food').fill('18:10');
  await page.getByLabel('Start time for Food').blur();
  await expect.poll(async () => (await lastItinerary(page)).scheduleItems[5].name).toBe('Food');
  await expect(page.getByLabel('Start time for Exit')).toHaveValue('22:30');
  expect(errors, `Page errors:\n${errors.join('\n')}`).toHaveLength(0);
});

test('adding a pasted itinerary keeps the times already in the schedule', async ({ page }) => {
  await openWithJob(page, 1, { ...TODAY_JOB, itinerary: { ...TODAY_JOB.itinerary, isLive: false } });
  await pasteItinerary(page, '5:35pm arrive\n9:47pm toast\n12:15am send off');
  await page.getByRole('button', { name: /Add to schedule/ }).click();
  await expect.poll(async () => (await lastItinerary(page))?.startTime).toBe('17:35');
  const saved = await lastItinerary(page);
  expect(saved.scheduleItems.map(i => [i.time || saved.startTime, i.name])).toEqual([
    ['17:35', 'Arrive'], ['20:15', 'Food'], ['20:15', 'Couple Shots'], ['21:45', 'Cake'], ['21:47', 'Toast'],
    ['21:50', 'Stage Shots'], ['22:50', 'Rukhsati'], ['00:15', 'Send off'],
  ]);
});

test('staff see the exact stated times', async ({ page }) => {
  await openWithJob(page, 3, { ...TODAY_JOB, itinerary: { ...TODAY_JOB.itinerary, startTime: '17:00', scheduleItems: [
    { id: 1, name: 'Leave', durationMins: 15 },
    { id: 2, name: 'Arrive', time: '17:35', durationMins: 25, groupId: 'g' },
    { id: 3, name: 'Couple Shoot', time: '17:35', durationMins: 25, groupId: 'g' },
  ] } });
  await expect(row(page, 'Arrive')).toContainText('17:35');
  await expect(row(page, 'Couple Shoot')).toContainText('17:35');
});

// ── Client gallery ───────────────────────────────────────────────────────────

const DRIVE = 'https://drive.google.com/drive/folders/abcdefghij12345';
const GALLERY = { url: `https://eyeconmoments.co.uk/gallery/50-${'a'.repeat(32)}`, code: '2901', names: 'Zain & Aaliyah', files: 12, saveNames: true, needsCover: true, cover: ['p2', 'p1'] };

test('job card separates the customer link from the Drive folder, and emails only the customer link', async ({ page }) => {
  const errors = collectErrors(page);
  const entry = { type: 'delivery_link', url: DRIVE };
  await page.addInitScript(g => { window.__GALLERY = g; }, GALLERY);
  await openWithJob(page, 1, { ...TODAY_JOB, job_name: 'Zain & Aaliyah - Single Videographer', shoot_date: '2027-01-29', wage_entries: [entry], itinerary: null });
  await page.getByRole('button', { name: 'Jobs', exact: true }).click();
  await page.getByRole('button', { name: /List View/ }).click();
  await expect(page.getByText('Google Drive folder (staff only)').first()).toBeVisible();
  await page.getByRole('button', { name: 'Get customer link and code' }).click();
  await expect(page.getByText(GALLERY.url)).toBeVisible();
  await expect(page.getByLabel('Names shown on the gallery')).toHaveValue('Zain & Aaliyah');
  const saved = await page.evaluate(() => window.__dbWrites.filter(w => w.body?.wage_entries).pop().body.wage_entries);
  expect(saved.find(e => e.type === 'delivery_link')).toMatchObject({ url: DRIVE, galleryNames: 'Zain & Aaliyah' });
  await expect.poll(() => page.evaluate(() => window.__dbWrites.some(w => w.body?.wage_entries?.some(e => e.galleryCover?.[0] === 'p2')))).toBe(true);

  await expect(page.getByText('Photos email: not sent yet')).toBeVisible();
  await page.getByTitle('Send gallery / delivery email to client').click();
  const email = page.locator('pre');
  const which = page.getByRole('group', { name: 'Which email' });
  for (const [button, words] of [['Video email', 'Your video is now ready'], ['Photos email', 'Your photos are now ready']]) {
    await which.getByRole('button', { name: button }).click();
    await expect(email).toContainText(words);
    await expect(email).toContainText(GALLERY.url);
    await expect(email).toContainText('Your code: 2901');
    await expect(email).toContainText('backed up your files yourself');
    await expect(email).toContainText('at least 2 months');
    await expect(email).not.toContainText('drive.google');
    if (button === 'Video email') await expect(email).toContainText('docs.google.com/forms');
    else await expect(email).not.toContainText(/amendment|docs\.google/i);
  }
  // Rupon picks the address from Gmail's own list, so an empty one must not block the button
  await page.getByPlaceholder('client@example.com').fill('');
  await page.evaluate(() => { window.open = url => { window.__opened = url; }; });
  await page.getByRole('button', { name: /Open in Gmail/ }).click();
  const gmail = new URL(await page.evaluate(() => window.__opened));
  expect(gmail.host).toBe('mail.google.com');
  expect(gmail.searchParams.get('to')).toBe('');
  expect(gmail.searchParams.get('body')).toContain('Your code: 2901');

  // The job says which email was sent and when, for everyone, and a mistake can be undone
  await expect(page.getByText('Photos email: sent')).toBeVisible();
  await expect(page.getByText(/^Last sent \d+ \w+ \d{4}/)).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__dbWrites.filter(w => 'gallery_sent_at' in (w.body || {})).pop()?.body.gallery_sent_at)).toBeTruthy();
  await page.getByRole('button', { name: 'Undo: Photos email' }).click();
  await expect(page.getByText('Photos email: not sent yet')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__dbWrites.filter(w => 'gallery_sent_at' in (w.body || {})).pop().body.gallery_sent_at)).toBeNull();
  expect(errors, `Page errors:\n${errors.join('\n')}`).toHaveLength(0);
});

test('a gallery email sent before the ticks existed still counts as sent', async ({ page }) => {
  await openWithJob(page, 1, { ...TODAY_JOB, job_name: 'Zain & Aaliyah', shoot_date: '2027-01-29', has_photos: true, has_video: false, gallery_sent_at: '2027-02-27T12:50:00Z', wage_entries: [{ type: 'delivery_link', url: DRIVE }], itinerary: null });
  await page.getByRole('button', { name: 'Jobs', exact: true }).click();
  await page.getByRole('button', { name: /List View/ }).click();
  await expect(page.getByText('Photos email: sent')).toBeVisible();
  await expect(page.getByText(/^Last sent 27 Feb 2027/)).toBeVisible();
  await expect(page.getByText('not sent yet')).toHaveCount(0);
});

for (const archived of [false, true]) {
  test(`a customer's memory stick request shows on the home screen and under RTSO${archived ? ', even on an archived job' : ''}`, async ({ page }) => {
    await openWithJob(page, 1, { ...TODAY_JOB, job_name: 'Zain & Aaliyah', shoot_date: '2027-01-29', archived, rtso: true, client_address: '1 Test Road, Blackburn BB1 1AA', wage_entries: [{ type: 'stick_request', at: '2027-03-10T10:00:00Z' }], itinerary: null });
    const button = page.getByRole('button', { name: /RTSO \(1\)/ });
    await expect(button).toContainText('Zain & Aaliyah requested a memory stick');
    await button.click();
    await expect(page.getByText('1 Test Road, Blackburn BB1 1AA')).toBeVisible();
    const tick = page.getByLabel('Zain & Aaliyah: memory stick sent');
    await tick.click();
    await expect(page.getByText('Already sent')).toBeVisible();
    await expect(tick).toBeChecked();
    const saved = await page.evaluate(() => window.__dbWrites.filter(w => w.body?.job_sent).pop().body.wage_entries);
    expect(saved.find(e => e.type === 'stick_request').sentAt).toBeTruthy();
    await tick.click(); // ticked by mistake: goes back on the list
    await expect(page.getByRole('button', { name: /RTSO \(1\)/ })).toBeVisible();
    await page.getByRole('button', { name: 'Jobs', exact: true }).click();
    await page.getByRole('button', { name: /List View/ }).click();
    await expect(page.getByText('Customer requested this on 10 Mar')).toBeVisible();
  });
}

test('customer gallery needs the code, then shows photos full screen', async ({ page }) => {
  const errors = collectErrors(page);
  const photo = n => ({ id: `p${n}`, name: `Photo ${n}.jpg`, kind: 'photo', size: 9e6, w: 1500, h: 1000, secs: 0, thumb: '' });
  await page.route('**/gallery-api', r => (r.request().postDataJSON().action === 'stick'
    ? r.fulfill({ json: { ok: true } })
    : r.request().postDataJSON().code === '2901'
    ? r.fulfill({ json: { names: 'Zain & Aaliyah', date: '2027-01-29', cover: ['p2'], stickAsked: false, stickDaysLeft: 20, sections: [{ title: 'Nikaah', files: [photo(1), photo(2)] }] } })
    : r.fulfill({ status: 401, json: { error: 'wrong_code' } })));
  const asked = [];
  await page.route(/googleusercontent|drive\.google/, r => { asked.push(r.request().url()); return r.abort(); });
  await page.goto(`http://localhost:4174/gallery.html?t=50-${'a'.repeat(32)}`);
  const code = page.getByLabel('Four-digit code');
  await code.fill('1111');
  await expect(page.getByText('That code isn’t right')).toBeVisible();
  expect(asked, 'no customer picture may load before the right code').toHaveLength(0);
  await code.fill('2901');
  await expect(page.getByRole('heading', { name: 'Zain & Aaliyah' })).toBeVisible();
  await expect(page.locator('.collage img').first()).toHaveAttribute('src', /id=p2/);
  await expect(page.getByText('keep your own backup')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Terms and conditions' })).toHaveAttribute('href', 'https://eyeconmoments.co.uk/terms');
  await expect(page.getByRole('link', { name: 'Leave a review' })).toHaveAttribute('href', 'https://g.page/r/CRBGMTIudDIvEBM/review');
  await expect(page.getByText('20 days left')).toBeVisible();
  await page.getByRole('button', { name: 'Request your memory stick' }).click();
  await page.getByLabel(/postal address/).fill('Zain Ali\n1 Test Road\nBlackburn BB1 1AA');
  await page.getByRole('button', { name: 'Send my request' }).click();
  await expect(page.getByText('We have your request')).toBeVisible();
  await page.getByRole('button', { name: 'View Photo 1' }).click();
  const viewer = page.getByRole('dialog');
  await expect(viewer).toHaveAttribute('aria-label', 'Photo 1');
  const photoOnScreen = viewer.locator('.slide[aria-hidden=false] .photo');
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await expect(photoOnScreen).toHaveAttribute('style', /scale\(1\.6\)/);
  await viewer.getByRole('button', { name: 'Zoom out' }).click();
  await expect(photoOnScreen).toHaveAttribute('style', /scale\(1\)/);
  await expect(viewer.getByRole('button', { name: 'Zoom out' })).toHaveCount(0);
  await photoOnScreen.dblclick();
  await expect(photoOnScreen).toHaveAttribute('style', /scale\(2\.5\)/);
  await page.keyboard.press('ArrowRight');
  await expect(viewer).toHaveAttribute('aria-label', 'Photo 2');
  await expect(viewer.getByRole('button', { name: 'Zoom out' })).toHaveCount(0);
  await page.goBack();
  await expect(viewer).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Zain & Aaliyah' })).toBeVisible();
  expect(errors, `Page errors:\n${errors.join('\n')}`).toHaveLength(0);
});

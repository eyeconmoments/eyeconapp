import { test, expect } from '@playwright/test';
import { createRequire } from 'module';
import { generateKeyPairSync } from 'crypto';

// Runs the client gallery function itself against a pretend database, Drive and Claude.
const require = createRequire(import.meta.url);
const ROOT = 'rootFolder12345';
const FOLDER = 'application/vnd.google-apps.folder';

let world;
function load({ job, ai, folderPage } = {}) {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
  process.env.ANTHROPIC_API_KEY = ai ? 'key' : '';
  delete process.env.GALLERY_LINK_SECRET;
  delete process.env.GALLERY_BASE_URL;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'a@b.c', private_key: privateKey });
  if (folderPage) delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  world = {
    tries: [], asked: 0,
    jobs: { 7: { id: 7, job_name: 'Saf & Farhan Mehndi & Wedding Day', shoot_date: '2026-01-29', wage_entries: [{ type: 'delivery_link', url: `https://drive.google.com/drive/folders/${ROOT}` }], ...job } },
  };
  const json = (body, status = 200) => new Response(body === null ? '' : JSON.stringify(body), { status });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname.endsWith('supabase.co')) {
      const q = url.searchParams;
      if (url.pathname.endsWith('/jobs') && init.method === 'PATCH') { Object.assign(world.jobs[q.get('id').slice(3)], JSON.parse(init.body)); return json(null); }
      if (url.pathname.endsWith('/jobs')) return json([world.jobs[q.get('id').slice(3)]].filter(Boolean));
      if (url.pathname.endsWith('/qc_sessions')) return json(q.get('token') === 'eq.staff' ? [{ role: 'admin' }] : []);
      if (init.method === 'POST') { world.tries.push(JSON.parse(init.body).username_lc); return json(null); }
      const key = q.get('username_lc').slice(3);
      if (init.method === 'DELETE') { world.tries = world.tries.filter(t => t !== key); return json(null); }
      return json(world.tries.filter(t => t === key).map(() => ({ id: 1 })));
    }
    if (url.hostname === 'oauth2.googleapis.com') return json({ access_token: 't' });
    if (url.hostname === 'api.anthropic.com') { world.asked++; return json({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify({ names: ai }) }] }); }
    if (url.hostname === 'drive.google.com') return folderPage(url.searchParams.get('id'));
    const q = url.searchParams.get('q') || '';
    if (q.includes(ROOT)) return json({ files: [
      { id: 'sub', name: 'Nikaah', mimeType: FOLDER },
      { id: 'other', name: 'Someone else', mimeType: 'application/vnd.google-apps.shortcut' },
      { id: 'v', name: 'Film.mp4', mimeType: 'video/mp4', size: '5', videoMediaMetadata: { width: 3840, height: 2160, durationMillis: '61000' } },
    ] });
    if (q.includes('sub')) return json({ files: [{ id: 'p', name: 'A.jpg', mimeType: 'image/jpeg', size: '9', imageMediaMetadata: { width: 6000, height: 4000, rotation: 1 } }] });
    return json({ files: [] });
  };
  const path = require.resolve('../netlify/functions/client-gallery.js');
  delete require.cache[path];
  const { handler } = require(path);
  return async (body, token) => {
    const res = await handler({ httpMethod: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
}

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

test('gallery link is staff only, and opens only with the right code', async () => {
  const call = load();
  expect((await call({ action: 'link', job_id: 7 })).status).toBe(401);
  const link = await call({ action: 'link', job_id: 7 }, 'staff');
  expect(link).toMatchObject({ status: 200, code: '2901', names: 'Saf & Farhan', files: 2 });
  const token = link.url.split('/gallery/')[1];
  expect((await call({ action: 'open', token: token.replace(/^7/, '8'), code: '2901' })).status).toBe(404);
  expect(await call({ action: 'open', token, code: '1111' })).toEqual({ status: 401, error: 'wrong_code' });
  const open = await call({ action: 'open', token, code: '2901' });
  expect(open.names).toBe('Saf & Farhan');
  expect(open.sections.map(s => [s.title, s.files.map(f => f.id)])).toEqual([['', ['v']], ['Nikaah', ['p']]]);
  expect(open.sections[1].files[0]).toMatchObject({ kind: 'photo', w: 4000, h: 6000 });
});

test('memory stick request marks the job RTSO with the address, and keeps earlier notes', async () => {
  delete process.env.VAPID_PUBLIC_KEY;
  const call = load({ job: { notes: 'Call first', client_address: 'Old house, Leeds LS1 1AA' } });
  const token = (await call({ action: 'link', job_id: 7 }, 'staff')).url.split('/').pop();
  const address = 'Saf Khan\n12 High Street\n Blackburn  BB2 1AX\n';
  expect(await call({ action: 'stick', token, code: '0000', address })).toMatchObject({ status: 401 });
  expect(await call({ action: 'stick', token, code: '2901', address: 'x' })).toMatchObject({ status: 400, error: 'address' });
  expect(world.jobs[7].rtso).toBeUndefined();
  expect(await call({ action: 'stick', token, code: '2901', address })).toMatchObject({ status: 200, ok: true });
  await call({ action: 'stick', token, code: '2901', address }); // sent twice: recorded once
  const job = world.jobs[7];
  expect(job).toMatchObject({ rtso: true, client_address: 'Saf Khan, 12 High Street, Blackburn BB2 1AX' });
  expect(job.notes).toMatch(/^Call first\n\[.*requested their memory stick.*address before: Old house, Leeds LS1 1AA\)$/);
  expect(job.wage_entries.map(e => e.type)).toEqual(['delivery_link', 'stick_request']);
  expect(await call({ action: 'open', token, code: '2901' })).toMatchObject({ status: 200, stickAsked: true });
});

test('memory stick can be requested for 30 days after the gallery email', async () => {
  const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString();
  for (const [sent, left] of [[null, null], [0, 30], [10, 20], [29, 1], [31, 0]]) {
    const call = load({ job: { gallery_sent_at: sent === null ? null : daysAgo(sent) } });
    const token = (await call({ action: 'link', job_id: 7 }, 'staff')).url.split('/').pop();
    expect((await call({ action: 'open', token, code: '2901' })).stickDaysLeft).toBe(left);
    const asked = await call({ action: 'stick', token, code: '2901', address: '12 High Street, Blackburn BB2 1AX' });
    expect(asked.status).toBe(left === 0 ? 410 : 200);
  }
});

test('five wrong codes lock a gallery, even for the right code', async () => {
  const call = load();
  const token = (await call({ action: 'link', job_id: 7 }, 'staff')).url.split('/gallery/')[1];
  for (let i = 0; i < 5; i++) expect((await call({ action: 'open', token, code: '0000' })).status).toBe(401);
  expect((await call({ action: 'open', token, code: '2901' })).status).toBe(429);
});

test("couple's names are picked out of the job name", async () => {
  for (const [job_name, names] of [
    ['Anjum Shiraz & Fatima Nikaah Photo Only', 'Anjum Shiraz & Fatima'],
    ['Raees & Fatimah - 13th September, 2026', 'Raees & Fatimah'],
    ['Zain & Aaliyah - Single Videographer', 'Zain & Aaliyah'],
    ['Zain & Aaliyah Dual Photographer Single Videographer', 'Zain & Aaliyah'],
    ['Masuma & Tahmidur Couple Shoot Nikaah', 'Masuma & Tahmidur'],
    ['Sharin and Abdullah Complete', 'Sharin & Abdullah'],
    ['Wedding - Abu-Bakar & Maariya (London)', 'Abu-Bakar & Maariya'],
    ['Mehreen Inzi Baby', 'Mehreen Inzi'],
    ['Rimsha Humzah', 'Rimsha Humzah'],
  ]) {
    const call = load({ job: { job_name } });
    expect((await call({ action: 'link', job_id: 7 }, 'staff')).names, job_name).toBe(names);
  }
});

test('AI names are used and saved once, unless it makes a name up', async () => {
  let call = load({ job: { job_name: 'Rimsha Humzah Birmingham' }, ai: 'Rimsha & Humzah' });
  expect(await call({ action: 'link', job_id: 7 }, 'staff')).toMatchObject({ names: 'Rimsha & Humzah', saveNames: true });
  call = load({ ai: 'Romeo & Juliet' });
  expect(await call({ action: 'link', job_id: 7 }, 'staff')).toMatchObject({ names: 'Saf & Farhan', saveNames: false });
  call = load({ ai: 'Saf & Farhan', job: { wage_entries: [{ type: 'delivery_link', url: `https://drive.google.com/drive/folders/${ROOT}`, galleryNames: 'Safiya & Farhan' }] } });
  expect(await call({ action: 'link', job_id: 7 }, 'staff')).toMatchObject({ names: 'Safiya & Farhan', saveNames: false });
  expect(world.asked).toBe(0);
});

test('works without a Google service account, from the shared folder page', async () => {
  const item = (id, name, type, path = `file/d/${id}/view`) => `<div class="flip-entry" id="entry-${id}" tabindex="0" role="link"><div class="flip-entry-info"><a href="https://drive.google.com/${path}" target="_blank"><div class="flip-entry-visual"><div class="flip-entry-visual-card"><div class="flip-entry-thumb"><img src="https://lh3.googleusercontent.com/drive-storage/${id}=s190" alt=""></div></div></div><div class="flip-entry-list-icon"><img src="https://drive-thirdparty.googleusercontent.com/16/type/${type}" alt=""></div><div class="flip-entry-title">${name}</div></a></div></div>`;
  const pages = {
    [ROOT]: item('sub', 'Photos', FOLDER, 'drive/folders/sub') + item('v', 'Film.mp4', 'video/mp4') + item('short', 'Other job', 'image/jpeg', 'file/d/elsewhere/view'),
    sub: item('p10', 'A &amp; F-10.jpg', 'image/jpeg') + item('p2', 'A &amp; F-2.jpg', 'image/jpeg'),
  };
  let call = load({ folderPage: id => new Response(`<div class="flip-entries">${pages[id]}</div>`) });
  const link = await call({ action: 'link', job_id: 7 }, 'staff');
  expect(link).toMatchObject({ status: 200, files: 3 });
  const open = await call({ action: 'open', token: link.url.split('/gallery/')[1], code: '2901' });
  expect(open.sections.map(s => [s.title, s.files.map(f => [f.kind, f.name])])).toEqual([
    ['', [['video', 'Film.mp4']]], ['Photos', [['photo', 'A & F-2.jpg'], ['photo', 'A & F-10.jpg']]]]);
  expect(open.sections[1].files[0].thumb).toBe('https://lh3.googleusercontent.com/drive-storage/p2');

  call = load({ folderPage: () => new Response('', { status: 302, headers: { location: 'https://accounts.google.com/' } }) });
  expect((await call({ action: 'link', job_id: 7 }, 'staff')).error).toContain('Anyone with the link');
});

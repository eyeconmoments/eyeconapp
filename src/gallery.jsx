// Client gallery page (/gallery/<private link>). Separate from the staff app in main.jsx:
// it holds no database key and only ever talks to the client-gallery function.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './gallery.css';

const TOKEN = (/^\/gallery\/([\w-]+)\/?$/.exec(window.location.pathname) || [])[1]
  || new URLSearchParams(window.location.search).get('t') || '';
const SAVED_CODE = `eyecon_gallery_${TOKEN.slice(-12)}`;
const REVIEW = 'https://g.page/r/CRBGMTIudDIvEBM/review'; // opens the review box on Eyecon Moments' Google page
const SITE = 'https://eyeconmoments.co.uk';
const FROM_GALLERY = '?utm_source=client-gallery';
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const storage = {
  get: () => { try { return localStorage.getItem(SAVED_CODE) || ''; } catch { return ''; } },
  set: v => { try { v ? localStorage.setItem(SAVED_CODE, v) : localStorage.removeItem(SAVED_CODE); } catch {} },
};

const ask = async (request) => {
  const res = await fetch('/gallery-api', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: TOKEN, ...request }),
  });
  return { res, data: await res.json().catch(() => ({})) };
};
const openGallery = async (code) => {
  const { res, data } = await ask({ action: 'open', code });
  return res.ok && data.sections ? { data } : { error: data.error || 'unavailable' };
};

const downloadUrl = f => `https://drive.usercontent.google.com/download?id=${encodeURIComponent(f.id)}&export=download&confirm=t`;
const backupImage = (f, px) => `https://drive.google.com/thumbnail?id=${encodeURIComponent(f.id)}&sz=w${px}`;
const imageUrl = (f, px) => (f.thumb ? `${f.thumb}=s${px}` : backupImage(f, px));
const plainName = n => n.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' ');
const size = b => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : b ? `${Math.max(1, Math.round(b / 1e3))} KB` : '');
const length = s => {
  if (!s) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
};
const count = (n, one, many) => (n ? `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}` : '');
const longDate = d => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

const Icon = ({ d, fill }) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={fill ? 0 : 1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
const DOWN = 'M12 4v11m0 0 4.5-4.5M12 15l-4.5-4.5M5 19.5h14';

// Google's image links can expire or be refused when many load at once: fall back, then retry.
function Picture({ file, px, className = '', onSize, ...rest }) {
  const [tries, setTries] = useState(0);
  const [ready, setReady] = useState(false);
  const timer = useRef();
  useEffect(() => () => clearTimeout(timer.current), []);
  const src = tries === 0 ? imageUrl(file, px) : `${backupImage(file, px)}${tries > 1 ? `&retry=${tries}` : ''}`;
  return <img {...rest} src={src} decoding="async" referrerPolicy="no-referrer" className={`${className} ${ready ? 'in' : ''}`}
    onLoad={e => { setReady(true); onSize?.(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight); }}
    onError={() => { if (tries < 4) timer.current = setTimeout(() => setTries(t => t + 1), tries * 2500 + Math.random() * 800); }} />;
}

// The couple's own pictures, blended into each other and blurred. Only drawn once the code is right.
function Collage({ files }) {
  const panels = files.slice(0, 3).map((f, n) => [f, files[n + 3]].filter(Boolean));
  return <div className="collage" aria-hidden="true">{panels.map((pair, n) => <div key={n} style={{ '--n': n }}>{pair.map(f => <Picture key={f.id} file={f} px={900} alt="" />)}</div>)}</div>;
}

// AI's choice of pictures of the couple, topped up with others from across the day
function coverFiles({ cover = [], sections }) {
  const files = sections.flatMap(s => s.files);
  const chosen = cover.map(id => files.find(f => f.id === id)).filter(Boolean);
  if (chosen.length >= 3) return chosen.slice(0, 6);
  const photos = files.filter(f => f.kind === 'photo' && !chosen.includes(f));
  const rest = photos.length ? photos : files.filter(f => f.kind === 'video' && !chosen.includes(f));
  const need = Math.min(6 - chosen.length, rest.length);
  return [...chosen, ...Array.from({ length: need }, (_, i) => rest[Math.floor((i + .5) * rest.length / need)])];
}

function Stage({ children, cover = [] }) {
  return (
    <header className="stage">
      {cover.length > 0 && <Collage files={cover} />}
      <a className="brand" href={SITE + '/' + FROM_GALLERY} target="_blank" rel="noopener noreferrer">
        <img src="/gallery-files/logo.png" alt="" /> Eyecon Moments
      </a>
      {children}
    </header>
  );
}

const MESSAGES = {
  wrong_code: 'That code isn’t right. Please check the four digits in your email and try again.',
  locked: 'Too many wrong codes. Please wait 15 minutes and try again.',
  unavailable: 'We couldn’t open your gallery just now. Please check your connection and try again.',
};

function Lock({ onOpen, firstError }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(firstError || '');
  const input = useRef();
  const submit = async (value) => {
    setBusy(true); setError('');
    const result = await openGallery(value).catch(() => ({ error: 'unavailable' }));
    setBusy(false);
    if (result.data) { storage.set(value); onOpen(result.data, value); return; }
    setError(result.error); setCode('');
    setTimeout(() => input.current?.focus(), 0);
  };
  const change = e => {
    const v = e.target.value.replace(/\D/g, '').slice(0, 4);
    setCode(v);
    if (v.length === 4 && !busy) submit(v);
  };
  if (error === 'not_found') {
    return <Stage><main className="welcome lock"><h1>We can’t find this gallery</h1><p>Please check you have the whole link from your email, or get in touch and we’ll send it again.</p>
      <a className="btn" href={`${SITE}/contact`} target="_blank" rel="noopener noreferrer">Contact us</a></main></Stage>;
  }
  return (
    <Stage>
      <main className="welcome lock">
        <h1>Your private gallery</h1>
        <p id="code-help">Enter the four-digit code from your email to open it.</p>
        <div className={`code ${error === 'wrong_code' ? 'wrong' : ''}`}>
          {[0, 1, 2, 3].map(i => <span key={i} className={`digit ${i === Math.min(code.length, 3) ? 'next' : ''}`} aria-hidden="true">{code[i] || ''}</span>)}
          <input ref={input} value={code} onChange={change} readOnly={busy} inputMode="numeric" autoComplete="off" maxLength={4} aria-label="Four-digit code" aria-describedby="code-help code-note" />
        </div>
        <p className="note" id="code-note" role="status">{busy ? 'Opening your gallery…' : (error && (MESSAGES[error] || MESSAGES.unavailable))}</p>
      </main>
    </Stage>
  );
}

// Zoom for the photo on screen: pinch or double-tap on phones, wheel, double-click or buttons on
// computers, and drag to look around. Moves the picture directly, so it stays smooth.
function useZoom(strip, i, isPhoto) {
  const [zoom, setZoom] = useState(1);
  const now = useRef({ s: 1, x: 0, y: 0 });
  const dragged = useRef(false); // the click that ends a drag isn't a tap
  const tools = useRef({});
  useEffect(() => {
    const area = strip.current, el = area.children[i].querySelector('.photo');
    const reset = () => { now.current = { s: 1, x: 0, y: 0 }; setZoom(1); if (el) el.style.transform = ''; };
    tools.current = { by: () => {}, toggle: () => {} };
    if (!isPhoto || !el) return reset;

    const move = (s, x, y, smooth) => {
      const { clientWidth: w, clientHeight: h } = area, img = el.querySelector('img');
      const ratio = img.naturalWidth ? img.naturalWidth / img.naturalHeight : w / h;
      s = Math.min(6, Math.max(1, s));
      const roomX = Math.max(0, (Math.min(w, h * ratio) * s - w) / 2), roomY = Math.max(0, (Math.min(h, w / ratio) * s - h) / 2);
      now.current = { s, x: Math.min(roomX, Math.max(-roomX, x)), y: Math.min(roomY, Math.max(-roomY, y)) };
      el.style.transition = smooth ? 'transform .25s' : 'none';
      el.style.transform = `translate(${now.current.x}px,${now.current.y}px) scale(${s})`;
      setZoom(s);
    };
    const middle = () => [area.clientWidth / 2, area.clientHeight / 2];
    // Zooms while keeping the same spot of the picture under the finger or mouse
    const zoomAt = (s, cx, cy, smooth, from = now.current, fx = cx, fy = cy) => {
      const [mx, my] = middle();
      s = Math.min(6, Math.max(1, s));
      move(s, cx - mx - (fx - mx - from.x) * s / from.s, cy - my - (fy - my - from.y) * s / from.s, smooth);
    };
    const toggle = (x, y) => zoomAt(now.current.s > 1 ? 1 : 2.5, x, y, true);
    tools.current = { by: f => zoomAt(now.current.s * f < 1.1 ? 1 : now.current.s * f, ...middle(), true), toggle };

    let hold = null, tap = null, last = null;
    const spot = ts => (ts.length > 1
      ? { x: (ts[0].clientX + ts[1].clientX) / 2, y: (ts[0].clientY + ts[1].clientY) / 2, d: Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY) }
      : { x: ts[0].clientX, y: ts[0].clientY, d: 0 });
    const grip = ts => { hold = ts.length && (ts.length > 1 || now.current.s > 1) ? { ...spot(ts), from: now.current } : null; };
    const touchStart = e => {
      tap = e.touches.length === 1 ? { ...spot(e.touches), at: Date.now() } : null;
      if (e.touches.length > 1) { last = null; e.preventDefault(); }
      grip(e.touches);
    };
    const touchMove = e => {
      if (!hold) return;
      e.preventDefault();
      const p = spot(e.touches);
      zoomAt(hold.d && p.d ? hold.from.s * p.d / hold.d : hold.from.s, p.x, p.y, false, hold.from, hold.x, hold.y);
    };
    const touchEnd = e => {
      if (!e.touches.length && now.current.s < 1.1 && now.current.s > 1) move(1, 0, 0, true);
      grip(e.touches);
      const t = e.changedTouches[0];
      if (!tap || Date.now() - tap.at > 300 || Math.hypot(t.clientX - tap.x, t.clientY - tap.y) > 12) { last = null; return; }
      if (last && Date.now() - last.at < 300 && Math.hypot(t.clientX - last.x, t.clientY - last.y) < 40) {
        last = null; e.preventDefault(); tools.current.cancelTap?.(); toggle(t.clientX, t.clientY);
      } else last = { x: t.clientX, y: t.clientY, at: Date.now() };
    };
    const wheel = e => {
      if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; // sideways still changes photo
      e.preventDefault();
      const d = e.deltaY * (e.deltaMode === 1 ? 30 : 1) * (e.ctrlKey ? 4 : 1);
      zoomAt(now.current.s * Math.exp(-Math.max(-250, Math.min(250, d)) * .002), e.clientX, e.clientY, false);
    };
    let mouse = null;
    const down = e => { dragged.current = false; if (e.button === 0 && now.current.s > 1) { mouse = { x: e.clientX, y: e.clientY, from: now.current }; e.preventDefault(); } };
    const drag = e => {
      if (!mouse) return;
      const dx = e.clientX - mouse.x, dy = e.clientY - mouse.y;
      if (Math.hypot(dx, dy) > 4) dragged.current = true;
      move(mouse.from.s, mouse.from.x + dx, mouse.from.y + dy, false);
    };
    const up = () => { mouse = null; };
    const resized = () => move(1, 0, 0, false);
    const on = [[area, 'touchstart', touchStart], [area, 'touchmove', touchMove], [area, 'touchend', touchEnd], [area, 'touchcancel', touchEnd], [area, 'wheel', wheel],
      [area, 'mousedown', down], [window, 'mousemove', drag], [window, 'mouseup', up], [window, 'resize', resized]];
    on.forEach(([t, name, fn]) => t.addEventListener(name, fn, { passive: false }));
    return () => { on.forEach(([t, name, fn]) => t.removeEventListener(name, fn)); reset(); };
  }, [i]);
  return { zoom, now, dragged, tools };
}

// Full-screen viewer that behaves like a phone's photo app: swipe between photos (native
// scroll snapping), zoom (above), tap to hide the buttons, pull down or press Back to close.
function Viewer({ files, start, onClose }) {
  const [i, setI] = useState(start);
  const [bare, setBare] = useState(false);
  const box = useRef(), strip = useRef(), touch = useRef(null), at = useRef(start);
  const file = files[i];
  const { zoom, now, dragged, tools } = useZoom(strip, i, file.kind === 'photo');
  const zoomed = () => now.current.s > 1 || (window.visualViewport?.scale || 1) > 1.05;
  const tapTimer = useRef();
  tools.current.cancelTap = () => clearTimeout(tapTimer.current);
  useEffect(() => () => clearTimeout(tapTimer.current), []);
  const jump = (n, behavior) => strip.current.scrollTo({ left: n * strip.current.clientWidth, behavior });
  const go = step => {
    const n = Math.min(files.length - 1, Math.max(0, at.current + step));
    if (n !== at.current) jump(n, window.matchMedia('(prefers-reduced-motion:reduce)').matches ? 'auto' : 'smooth');
  };
  const close = () => window.history.back(); // the Back handler below does the closing

  useEffect(() => {
    const opener = document.activeElement;
    jump(start, 'auto');
    box.current.focus();
    document.body.style.overflow = 'hidden';
    window.history.pushState({ viewer: true }, '');
    const back = () => onClose();
    const resized = () => jump(at.current, 'auto');
    // Android can hide the browser bars; iPhone Safari has no such option for photos
    const touchScreen = window.matchMedia('(pointer:coarse)').matches;
    if (touchScreen) document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
    let wasFull = false;
    const full = () => { if (document.fullscreenElement === document.documentElement) wasFull = true; else if (!document.fullscreenElement && wasFull) close(); };
    window.addEventListener('popstate', back);
    window.addEventListener('resize', resized);
    document.addEventListener('fullscreenchange', full);
    return () => {
      window.removeEventListener('popstate', back);
      window.removeEventListener('resize', resized);
      document.removeEventListener('fullscreenchange', full);
      document.body.style.overflow = '';
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      opener?.focus?.({ preventScroll: true });
    };
  }, []);

  return (
    <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={plainName(file.name)} className={`viewer ${bare && file.kind === 'photo' ? 'bare' : ''}`}
      onKeyDown={e => {
        if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
        if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
        if (e.key === '+' || e.key === '=') tools.current.by(1.6);
        if (e.key === '-') tools.current.by(1 / 1.6);
        if (e.key === 'Escape') close();
      }}>
      <div className={`strip ${file.kind === 'photo' ? 'photos' : ''} ${zoom > 1 ? 'zoomed' : ''}`} ref={strip} tabIndex={-1}
        onScroll={e => {
          const n = Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth);
          if (n !== at.current && files[n]) { at.current = n; setI(n); }
        }}
        onTouchStart={e => { touch.current = e.touches.length === 1 && !zoomed() ? [e.touches[0].clientX, e.touches[0].clientY] : null; }}
        onTouchEnd={e => {
          if (!touch.current || zoomed()) return;
          const dx = e.changedTouches[0].clientX - touch.current[0], dy = e.changedTouches[0].clientY - touch.current[1];
          if (dy > 90 && dy > Math.abs(dx) * 1.8) close();
        }}>
        {files.map((f, n) => (
          <div className="slide" key={f.id} aria-hidden={n !== i} 
            onClick={() => {
              if (f.kind !== 'photo' || dragged.current) return;
              clearTimeout(tapTimer.current); // wait a moment: it may be a double tap
              tapTimer.current = setTimeout(() => setBare(b => !b), 280);
            }}
            onDoubleClick={e => { clearTimeout(tapTimer.current); if (!dragged.current) tools.current.toggle(e.clientX, e.clientY); }}>
            {Math.abs(n - i) <= 2 && (f.kind === 'video' && n === i
              // No pop-ups: the player's own "open" button would lead out to Google Drive
              ? <iframe src={`https://drive.google.com/file/d/${encodeURIComponent(f.id)}/preview`} title={plainName(f.name)} allow="autoplay; fullscreen" allowFullScreen sandbox="allow-scripts allow-same-origin allow-presentation" />
              : <div className="photo"><Picture file={f} px={700} alt="" aria-hidden="true" draggable={false} />
                {f.kind === 'photo' && Math.abs(n - i) <= 1 && <Picture file={f} px={2400} alt={plainName(f.name)} draggable={false} />}
                {n === i && zoom > 1.4 && <Picture file={f} px={4800} alt="" aria-hidden="true" draggable={false} />}</div>)}
          </div>
        ))}
      </div>
      <div className="top">
        <span>{plainName(file.name)}</span>
        {file.kind === 'photo' && <>
          {zoom > 1 && <button className="icon" onClick={() => tools.current.by(1 / 1.6)} aria-label="Zoom out"><Icon d="M5 12h14" /></button>}
          <button className="icon" onClick={() => tools.current.by(1.6)} disabled={zoom >= 6} aria-label="Zoom in"><Icon d="M12 5v14M5 12h14" /></button>
        </>}
        <a className="icon" href={downloadUrl(file)} download aria-label="Download"><Icon d={DOWN} /></a>
        <button className="icon" onClick={close} aria-label="Close"><Icon d="M6 6l12 12M18 6 6 18" /></button>
      </div>
      {i > 0 && <button className="icon step prev" onClick={() => go(-1)} aria-label="Previous"><Icon d="M15 5l-7 7 7 7" /></button>}
      {i < files.length - 1 && <button className="icon step nextb" onClick={() => go(1)} aria-label="Next"><Icon d="M9 5l7 7-7 7" /></button>}
    </div>
  );
}

// Starts each file's download in turn, straight from storage in full quality.
function useDownloadAll() {
  const [run, setRun] = useState(null); // { key, done, total }
  const stop = useRef(false);
  const start = async (key, files) => {
    stop.current = false;
    for (let n = 0; n < files.length; n++) {
      if (stop.current) break;
      setRun({ key, done: n + 1, total: files.length });
      const frame = document.createElement('iframe');
      frame.style.display = 'none';
      frame.src = downloadUrl(files[n]);
      document.body.appendChild(frame);
      setTimeout(() => frame.remove(), 120000);
      await new Promise(r => setTimeout(r, 1500));
    }
    setRun(null);
  };
  useEffect(() => {
    if (!run) return;
    const warn = e => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [!!run]);
  return { run, start, cancel: () => { stop.current = true; } };
}

function Shot({ file: f, onView }) {
  const [ratio, setRatio] = useState(f.w && f.h ? f.w / f.h : 0); // not always known until the photo loads
  return (
    <div className="shot" style={{ '--r': Math.min(2.4, Math.max(.5, ratio || 1.5)).toFixed(3) }}>
      <button className="view" onClick={() => onView(f)} aria-label={`View ${plainName(f.name)}`}>
        <Picture file={f} px={700} alt="" loading="lazy" onSize={r => { if (!ratio) setRatio(r); }} />
      </button>
      <a className="icon save" href={downloadUrl(f)} download aria-label={`Download ${plainName(f.name)}`}><Icon d={DOWN} /></a>
    </div>
  );
}

function Section({ section, id, all, onView }) {
  const films = section.files.filter(f => f.kind === 'video');
  const photos = section.files.filter(f => f.kind === 'photo');
  const others = section.files.filter(f => f.kind === 'file');
  const total = section.files.reduce((n, f) => n + f.size, 0);
  const summary = [count(films.length, 'film', 'films'), count(photos.length, 'photo', 'photos'), count(others.length, 'file', 'files'), size(total)].filter(Boolean).join(', ');
  const mine = all.run?.key === id;
  return (
    <section className="section" id={id} aria-label={section.title}>
      <div className="head">
        <div><h2>{section.title}</h2><p>{summary}</p></div>
        {section.files.length > 1 && !IS_IOS && (mine
          ? <button className="btn" onClick={all.cancel}>Stop</button>
          : <button className="btn" disabled={!!all.run} onClick={() => all.start(id, section.files)}><Icon d={DOWN} /> Download all</button>)}
        {mine && <p className="progress" role="status">Downloading {all.run.done} of {all.run.total}. Keep this page open, and choose “Allow” if your browser asks.<i style={{ width: `${all.run.done / all.run.total * 100}%` }} /></p>}
      </div>
      {films.length > 0 && <div className={`films ${films.length === 1 ? 'one' : ''}`}>{films.map(f => (
        <article className="film" key={f.id}>
          <button className="poster" onClick={() => onView(f)} aria-label={`Play ${plainName(f.name)}`}>
            <Picture file={f} px={1200} alt="" loading="lazy" />
            <span className="play"><Icon fill d="M8 5.2v13.6L19 12z" /></span>
          </button>
          <div className="row">
            <div><b>{plainName(f.name)}</b><small>{[length(f.secs), size(f.size)].filter(Boolean).join(', ')}</small></div>
            <a className="btn" href={downloadUrl(f)} download><Icon d={DOWN} /> Download</a>
          </div>
        </article>))}</div>}
      {photos.length > 0 && <div className="grid">{photos.map(f => (
        <Shot key={f.id} file={f} onView={onView} />))}</div>}
      {others.length > 0 && <ul className="others">{others.map(f => (
        <li key={f.id}><span>{f.name} <small>{size(f.size)}</small></span><a className="icon" href={downloadUrl(f)} download aria-label={`Download ${f.name}`}><Icon d={DOWN} /></a></li>))}</ul>}
    </section>
  );
}

// Sends the postal address straight to the team's job list; no email app involved.
function MemoryStick({ code, asked, daysLeft }) {
  const [step, setStep] = useState(asked ? 'sent' : 'start'); // start, form, sending, sent, closed
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  const send = async e => {
    e.preventDefault();
    if (address.trim().length < 10) { setError('Please enter your full postal address, including the postcode.'); return; }
    setStep('sending'); setError('');
    const { res, data } = await ask({ action: 'stick', code, address }).catch(() => ({ res: {}, data: {} }));
    if (res.ok && data.ok) { setStep('sent'); return; }
    if (data.error === 'stick_closed') { setStep('closed'); return; }
    setStep('form');
    setError(data.error === 'address' ? 'Please enter your full postal address, including the postcode.' : 'We couldn’t send your request. Please check your connection and try again.');
  };
  if (step === 'closed' || (daysLeft === 0 && step === 'start')) return null;
  return (
    <section className="stick" aria-labelledby="stick-title">
      <h2 id="stick-title">Your memory stick</h2>
      {step === 'sent' && <p role="status">Thank you. We have your request and your postal address.</p>}
      {step === 'start' && <>
        <p>Happy with everything? Ask us to post your memory stick to you.</p>
        <button className="btn solid" onClick={() => setStep('form')}>Request your memory stick</button>
        {daysLeft > 0 && <p className="left"><b>{daysLeft} {daysLeft === 1 ? 'day' : 'days'} left</b> to request it</p>}
      </>}
      {(step === 'form' || step === 'sending') && (
        <form onSubmit={send} noValidate>
          <label htmlFor="stick-address">Name and postal address, including postcode</label>
          <textarea id="stick-address" rows={5} maxLength={400} autoFocus autoComplete="street-address" value={address} onChange={e => setAddress(e.target.value)} aria-describedby="stick-note" />
          <p className="note" id="stick-note" role="alert">{error}</p>
          <button className="btn solid" disabled={step === 'sending'}>{step === 'sending' ? 'Sending…' : 'Send my request'}</button>
        </form>
      )}
    </section>
  );
}

function Gallery({ data, code }) {
  const [viewing, setViewing] = useState(null);
  const [current, setCurrent] = useState('part-0');
  const all = useDownloadAll();
  const sections = useMemo(() => data.sections.map(s => ({ ...s, title: s.title || (data.sections.length > 1 ? 'Highlights' : 'Your gallery') })), [data]);
  const cover = useMemo(() => coverFiles(data), [data]);
  const viewable = useMemo(() => sections.flatMap(s => [...s.files.filter(f => f.kind === 'video'), ...s.files.filter(f => f.kind === 'photo')]), [sections]);
  useEffect(() => { document.title = `${data.names} | Eyecon Moments`; }, []);
  useEffect(() => {
    const seen = new IntersectionObserver(es => es.forEach(e => e.isIntersecting && setCurrent(e.target.id)), { rootMargin: '-30% 0px -65%' });
    document.querySelectorAll('.section').forEach(s => seen.observe(s));
    return () => seen.disconnect();
  }, [sections]);
  return (
    <>
      <div inert={viewing !== null ? '' : undefined}>
      <Stage cover={cover}>
        <div className="welcome">
          <h1 className="names">{data.names}</h1>
          <p className="when">{longDate(data.date)}</p>
          {sections.length > 0 && <a className="btn solid" href="#files">View your gallery</a>}
        </div>
      </Stage>
      <main id="files">
        {sections.length > 1 && <div className="bar"><nav aria-label="Parts of your gallery">{sections.map((s, i) => <a key={i} href={`#part-${i}`} aria-current={current === `part-${i}` ? 'true' : undefined}>{s.title}</a>)}</nav></div>}
        {sections.length > 0 && <p className="keep"><b>This is not a permanent gallery and it may be deleted soon.</b> We keep it up for at least 2 months, but can’t promise any longer. Please download your files now and keep your own backup.</p>}
        {sections.length === 0 && <p className="empty">Your files are still being added. Please come back to this link soon.</p>}
        {sections.map((s, i) => <Section key={i} id={`part-${i}`} section={s} all={all} onView={f => setViewing(viewable.indexOf(f))} />)}
        {sections.length > 0 && <MemoryStick code={code} asked={data.stickAsked} daysLeft={data.stickDaysLeft} />}
      </main>
      <footer>
        <p>Thank you for letting us be part of your day.</p>
        <div>
          <a className="btn" href={REVIEW} target="_blank" rel="noopener noreferrer">Leave a review</a>
          <a className="btn" href={`${SITE}/${FROM_GALLERY}#portfolio`} target="_blank" rel="noopener noreferrer">See more of our work</a>
          <a className="btn" href="https://www.instagram.com/eyeconmoments/" target="_blank" rel="noopener noreferrer">Instagram</a>
        </div>
        <div className="terms">
          <p>By using our services you accept our terms and conditions.</p>
          <a className="btn solid" href={`${SITE}/terms`} target="_blank" rel="noopener noreferrer">Terms and conditions</a>
        </div>
      </footer>
      </div>
      {viewing !== null && <Viewer files={viewable} start={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}

function App() {
  const [data, setData] = useState(null);
  const [code, setCode] = useState('');
  const [state, setState] = useState(TOKEN ? (storage.get() ? 'returning' : 'lock') : 'not_found');
  useEffect(() => {
    if (state !== 'returning') return;
    openGallery(storage.get()).catch(() => ({ error: 'unavailable' })).then(r => {
      if (r.data) { setCode(storage.get()); setData(r.data); return; }
      if (r.error === 'wrong_code') storage.set('');
      setState(r.error === 'wrong_code' ? 'lock' : r.error);
    });
  }, []);
  if (data) return <Gallery data={data} code={code} />;
  if (state === 'returning') return <Stage><main className="welcome lock"><h1>Opening your gallery</h1></main></Stage>;
  return <Lock onOpen={(d, c) => { setCode(c); setData(d); }} firstError={state === 'lock' ? '' : state} />;
}

createRoot(document.getElementById('gallery')).render(<App />);

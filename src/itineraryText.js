// Reads a pasted itinerary. Times are copied exactly as written, never worked out or rounded.
// Anything that can be read more than one way becomes a question for the user instead of a guess.
// All times here are minutes from midnight on the shoot day, so 00:30 the next morning is 1470.

const DAY = 1440;
const HALF_DAY = 720;

const clean = (text) => (text || '')
  .normalize('NFKC')
  .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u00ad]/g, '')
  .replace(/[\u2236\ua789]/g, ':')
  .replace(/[\u2010-\u2015\u2212]/g, '-')
  .replace(/\r\n?|[\u2028\u2029]/g, '\n')
  .replace(/[*_~`]+/g, '')
  .replace(/\bnoon\b|\bmid-?day\b/gi, '12:00pm')
  .replace(/\bmid-?night\b/gi, '12:00am');

const cleanLine = (line) => line
  .replace(/^\s*\[[^\]]*\d{1,2}:\d{2}[^\]]*\]\s*[^:]{1,40}:\s*/, '')                              // [26/12/2026, 12:20] Name:
  .replace(/^\s*\d{1,2}\/\d{1,2}\/\d{2,4},?\s+\d{1,2}:\d{2}(\s*[ap]m)?\s*-\s*[^:]{1,40}:\s*/i, '') // 26/12/2026, 12:20 - Name:
  .replace(/^[\s\u2022\u25cf\u25aa\u25e6\u00b7>\u2013-]+/, '')
  .replace(/\s+/g, ' ')
  .trim();

// "5:35", "6.50pm", "6 pm", "17h30", "1830hrs"
const CLOCK = String.raw`(?:(\d{1,2})\s?[:.;h]\s?(\d{2})(?!\d|[./]\d)|(\d{2})(\d{2})(?=\s*(?:hrs?|hours?)\b)|(\d{1,2})(?=\s*[ap]\.?\s?m\b))(?:\s*([ap])\.?\s?m\b\.?|\s*(?:hrs?|hours?)\b)?`;
const BARE = String.raw`(\d{1,2})`;

const readClock = (m, at) => {
  const h = Number(m[at] ?? m[at + 2] ?? m[at + 4]);
  const min = Number(m[at + 1] ?? m[at + 3] ?? 0);
  const ap = m[at + 5]?.toLowerCase();
  if (h > 23 || min > 59 || (ap && (h > 12 || h < 1))) return null;
  if (ap) return { mins: (h % 12 + (ap === 'p' ? 12 : 0)) * 60 + min, sure: true };
  const twentyFour = h > 12 || h === 0 || /^0/.test(m[at] ?? m[at + 2] ?? '');
  return { mins: h * 60 + min, sure: twentyFour };
};

// Reads the time, or pair of times, at the very start of some text.
const readTimes = (text) => {
  const pair = text.match(new RegExp(String.raw`^${CLOCK}(\s*(?:-|to|until|till?)\s*|\s*\/\s*|\s*\bor\b\s*|\s+)${CLOCK}`, 'i'));
  if (pair) {
    const a = readClock(pair, 1), b = readClock(pair, 8);
    if (a && b) return { a, b, either: /\/|or/i.test(pair[7]), length: pair[0].length, raw: pair[0] };
  }
  const bareFirst = text.match(new RegExp(String.raw`^${BARE}(\s*(?:-|to)\s*|\s*\/\s*)${CLOCK}`, 'i')); // "5-6pm"
  if (bareFirst) {
    const h = Number(bareFirst[1]), b = readClock(bareFirst, 3);
    if (h >= 1 && h <= 12 && b) return { a: { mins: h * 60, sure: false }, b, either: bareFirst[2].includes('/'), length: bareFirst[0].length, raw: bareFirst[0] };
  }
  const one = text.match(new RegExp(`^${CLOCK}`, 'i'));
  const a = one && readClock(one, 1);
  return a ? { a, b: null, either: false, length: one[0].length, raw: one[0] } : null;
};

const LEAD_IN = /^(?:at|from|approx\.?|around|about|circa|c\.|~|@)\s*/i;

const leadingTime = (line) => {
  const lead = line.match(LEAD_IN)?.[0].length || 0;
  const t = readTimes(line.slice(lead));
  return t && { ...t, rest: line.slice(lead + t.length) };
};

// "Guest arrival 6pm", "Food at 7.30pm - 8.30pm". "Finish by 9pm" is a remark, not a moment at 9pm.
const trailingTime = (line) => {
  for (const m of line.matchAll(/(?:^|[\s(@~-])(?=\d)/g)) {
    const at = m.index + m[0].length;
    const t = readTimes(line.slice(at));
    if (!t || at === 0) continue;
    const before = line.slice(0, at).replace(/[\s(@~:,-]+$/, '').replace(/\s+(?:at|from|around|about|approx\.?)$/i, '');
    const after = line.slice(at + t.length).replace(/^[\s)]+/, '');
    if (!before || before.split(' ').length > 6 || /\b(?:by|before|until|till|after|than)$/i.test(before)) return null;
    return { ...t, rest: `${before}${after ? ` - ${after.replace(/^[-:,\s]+/, '')}` : ''}` };
  }
  return null;
};

// A phone paste can lose its line breaks: "5pm leave, 5:35 arrive, 6pm guests"
const splitRunOn = (line) => {
  const starts = [];
  for (let i = 0; i < line.length; i++) {
    if (!/\d/.test(line[i]) || (i > 0 && !/[\s,;(]/.test(line[i - 1]))) continue;
    const t = readTimes(line.slice(i));
    if (t) { starts.push(i); i += t.length; }
  }
  if (starts.length < 2) return [line];
  if (starts[0] <= (line.match(LEAD_IN)?.[0].length || 0)) {
    return starts.map((s, i) => line.slice(i === 0 ? 0 : s, starts[i + 1])).map(s => s.replace(/[\s,;]+$/, ''));
  }
  const parts = line.split(/\s*[,;]\s*/);
  return parts.length > 1 && parts.every(p => leadingTime(p) || trailingTime(p)) ? parts : [line];
};

const PHONE = /(?:\+|\b0)\d(?:[\s()-]?\d){8,12}\b/g;
const MOMENT = /\b(?:shoots?|shots?|pictures?|photos?|portraits?|entrance|arrivals?|dance|speech(?:es)?|food|dinner|lunch|cake|sparklers?|fireworks|rukhsati|nik+ah?|nikaah|ceremony|vows|rings?|prayers?|exit|send-?off|prep|reception)\b/i;

const tidy = (s) => s.replace(/^[\s:,.;)/-]+/, '').replace(/[\s:,;(/-]+$/, '').replace(/\s+/g, ' ').trim();
const capital = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;
const joinNotes = (...parts) => parts.filter(Boolean).join(' · ');

const splitName = (text) => {
  let duration = null;
  const withoutDuration = text.replace(/\(?\b(?:for\s+)?(\d+(?:\.\d+)?)\s*(mins?|minutes?|hrs?|hours?)\b\)?/i, (_, n, unit) => {
    duration = Math.round(Number(n) * (/^h/i.test(unit) ? 60 : 1));
    return ' ';
  });
  const t = tidy(withoutDuration);
  const cut = t.search(/\s-\s|\.\s|\s\(/);
  return { name: capital(cut < 0 ? t : tidy(t.slice(0, cut))), notes: cut < 0 ? '' : tidy(t.slice(cut).replace(/^\s*\((.*)\)$/, '$1')), duration };
};

// Picks morning or evening for "5:35" by staying as close as possible to the time before it.
const place = (clock, prev) => {
  // A stated "1am" late in the evening means after midnight; nothing else runs into the next day.
  if (clock.sure) return clock.mins < 360 && prev >= 900 ? clock.mins + DAY : clock.mins;
  const options = [0, HALF_DAY, DAY].map(add => clock.mins % HALF_DAY + add).filter(m => m < DAY + 360);
  const cost = (m) => m >= prev ? m - prev : (prev - m) * 4;
  return options.reduce((best, m) => cost(m) < cost(best) ? m : best);
};

const placeFirst = (clock, startHint) => {
  if (clock.sure) return clock.mins;
  const am = clock.mins % HALF_DAY, pm = am + HALF_DAY;
  if (am < 7 * 60) return pm; // nobody starts at 1 to 6 in the morning without saying so
  return Math.abs(am - startHint) <= Math.abs(pm - startHint) ? am : pm;
};

// `answers` holds what the user has settled so far, by item id: { time: 'HH:MM' }, { name } or { untimed: 'with' | 'own' | 'note' }.
// Later times are read again from an answered one, so settling "9:00" as evening also settles the "10:15" after it.
const parseItineraryText = (text, startHint = 600, answers = {}) => {
  const entries = [];
  const intro = [];
  const contacts = [];
  let header = null;
  let current = null;

  const lines = clean(text).split('\n').map(cleanLine).filter(Boolean).flatMap(splitRunOn);
  for (const line of lines) {
    let timed = leadingTime(line);
    const phones = !timed && line.match(PHONE);
    if (phones) {
      const name = tidy(line.replace(PHONE, ' ').replace(/\b(?:nok|next of kin|emergency contact)\b/gi, ' ')).replace(/\s-\s/g, ' ');
      phones.forEach(p => contacts.push({ name: capital(name) || 'Contact', phone: p.trim() }));
      continue;
    }
    timed = timed || trailingTime(line);
    if (timed) {
      if (!header && entries.length === 0 && timed.b && !timed.either) {
        header = { ...timed, venue: tidy(timed.rest) };
        continue;
      }
      current = { clock: timed, ...splitName(timed.rest) };
      entries.push(current);
    } else if (!current) {
      intro.push(line);
    } else if (!current.name) {
      Object.assign(current, splitName(line));
    } else {
      const part = splitName(line);
      if (MOMENT.test(part.name) && part.name.split(' ').length <= 5) {
        current = { ...part, untimed: true };
        entries.push(current);
      } else {
        current.notes = /^(?:and|&)\s/i.test(line) && current.notes ? `${current.notes} ${line}` : joinNotes(current.notes, line);
      }
    }
  }

  // A pair of times at the top is the cover ("4:30 10:30 the palm") only if the schedule then starts inside it.
  let startTime = null, endTime = null, venue = '';
  if (header) {
    const start = placeFirst(header.a, startHint);
    const end = place(header.b, start);
    const next = entries.find(e => e.clock);
    if (end - start >= 180 && (!next || place(next.clock.a, start) < end)) {
      startTime = start; endTime = end; venue = header.venue;
    } else {
      entries.unshift({ clock: header, ...splitName(header.venue) });
    }
  }

  const items = [], questions = [];
  let prev = startTime;
  let parent = null;
  const clockOf = (time) => { const [h, m] = time.split(':').map(Number); return { mins: h * 60 + m, sure: true }; };
  entries.forEach((e, i) => {
    const id = `p${i}`;
    const answer = answers[id] || {};
    if (e.untimed) {
      const mins = answer.untimed === 'with' ? parent.mins
        : answer.untimed === 'own' && answer.time ? place(clockOf(answer.time), parent.mins) : null;
      items.push({ id, name: e.name, notes: e.notes, duration: e.duration, mins, parentId: parent.id });
      questions.push({ itemId: id, type: 'untimed', parentId: parent.id, answered: answer.untimed === 'note' || mins !== null });
      return;
    }
    const { a, b, either, raw } = e.clock;
    const read = prev === null ? placeFirst(a, startHint) : place(a, prev);
    const mins = !answer.time ? read : prev === null ? clockOf(answer.time).mins : place(clockOf(answer.time), prev);
    const item = { id, name: answer.name || e.name || 'Unnamed', notes: e.notes || '', duration: e.duration, mins };
    let options = null;
    if (either && b) {
      item.notes = joinNotes(raw.trim(), item.notes);
      options = [read, place(b, read)];
    } else {
      if (b) item.duration = Math.max(0, place(b, mins) - mins);
      const outOfOrder = prev !== null && read < prev;
      const guessed = !a.sure && (prev === null ? a.mins >= 7 * 60 && a.mins < HALF_DAY : read - prev > 300);
      if (outOfOrder || guessed) options = a.sure ? [read] : [a.mins % HALF_DAY, a.mins % HALF_DAY + HALF_DAY];
    }
    if (options) questions.push({ itemId: id, type: 'time', raw: raw.trim(), options, answered: !!answer.time });
    if (!e.name) questions.push({ itemId: id, type: 'name', raw: raw.trim(), answered: !!answer.name?.trim() });
    items.push(item);
    parent = item;
    prev = Math.max(prev ?? mins, mins);
  });

  return { startTime, endTime, venue, notes: intro.join('\n'), contacts, items, questions };
};

const showMins = (mins) => `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

// Turns the checked result into schedule items. `time` pins an item to its stated start.
// Items at the same time run side by side. Only gaps nobody stated are filled in, up to the next start.
const toScheduleItems = (result) => {
  const timed = result.items.filter(it => it.mins !== null).map(it => ({ ...it }));
  result.items.filter(it => it.mins === null).forEach(it => {
    const parent = timed.find(p => p.id === it.parentId);
    if (parent) parent.notes = joinNotes(parent.notes, it.name, it.notes);
  });
  timed.sort((a, b) => a.mins - b.mins);
  const base = Date.now();
  return timed.map((it, i) => {
    const next = timed.find(o => o.mins > it.mins);
    const isFinish = !next && result.endTime !== null && it.mins >= result.endTime;
    const together = timed.filter(o => o.mins === it.mins).length > 1;
    return {
      id: base + i, name: it.name, notes: it.notes, color: '#6366f1',
      time: showMins(it.mins),
      durationMins: it.duration ?? (next ? next.mins - it.mins : isFinish ? 0 : 30),
      ...(together ? { groupId: `group-${base}-${it.mins}` } : {}),
    };
  });
};

export { parseItineraryText, toScheduleItems };

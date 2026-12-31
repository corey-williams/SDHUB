(() => {
  'use strict';

  // Service Desk Hub — no server. The page reads and writes data.json in a
  // folder the user picks (normally the Teams/OneDrive folder synced to their
  // PC). OneDrive then syncs that file to everyone else.

  const DATA_FILE = 'data.json';
  // The only folder the page will use, so nobody starts a second data.json somewhere else.
  // The admin can change it under Admin → Team folder (saved in data.json); this is the starting name.
  const FOLDER_NAME = 'Team Service Desk - SDHUB';
  const sameFolder = (a, b) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();
  // The name this browser last connected with, for screens shown before data.json can be read.
  const knownFolder = () => localStorage.getItem('sdh-folder-name') || FOLDER_NAME;
  const teamFolder = () => S.data?.settings.folderName || FOLDER_NAME;
  const POLL_MS = 5000;
  const DEFAULT_PIN = '1234';

  // Regions are managed in Admin → Settings and stored in data.json as
  // settings.regions [{ name, color }]. REGIONS and REGION_COLORS are kept in
  // sync with the file by setRegions() (updated in place).
  const DEFAULT_REGIONS = [
    { name: 'Bellin', color: '#0d9488' },
    { name: 'Gundersen', color: '#2563eb' },
    { name: 'Research', color: '#ea580c' },
    { name: 'Emplify', color: '#7c3aed' },
  ];
  const REGION_PALETTE = ['#0d9488', '#2563eb', '#ea580c', '#7c3aed', '#db2777', '#65a30d', '#0891b2', '#ca8a04', '#dc2626', '#4f46e5'];
  const REGIONS = DEFAULT_REGIONS.map((r) => r.name);
  const ROLES = ['IT Support Technician Associate', 'IT Support Technician', 'IT Support Technician Senior'];
  const REGION_COLORS = { '': '#94a3b8' };
  DEFAULT_REGIONS.forEach((r) => (REGION_COLORS[r.name] = r.color));
  function normRegions(list) {
    if (!Array.isArray(list)) return DEFAULT_REGIONS.map((r) => ({ ...r }));
    const seen = new Set();
    return list
      .filter((r) => r && typeof r.name === 'string' && r.name.trim())
      .map((r, i) => ({ name: r.name.trim().slice(0, 30), color: /^#[0-9a-f]{6}$/i.test(r.color || '') ? r.color : REGION_PALETTE[i % REGION_PALETTE.length] }))
      .filter((r) => !seen.has(r.name) && seen.add(r.name));
  }
  function setRegions(list) {
    REGIONS.length = 0;
    for (const k of Object.keys(REGION_COLORS)) if (k) delete REGION_COLORS[k];
    for (const r of list) {
      REGIONS.push(r.name);
      REGION_COLORS[r.name] = r.color;
    }
  }

  // ---------- state ----------
  const S = {
    data: null,
    employees: [],
    pto: [],
    overrides: [],
    meetings: [],
    splits: [],
    admin: false, // set by setRole() at boot
    role: null,
    supId: null,
    adminKey: null,
    dir: null,
    fileHandle: null,
    lastModified: 0,
    conflicts: [],
    saving: false,
    // Home
    homeDate: ymd(new Date()),
    region: localStorage.getItem('sdh-region') || 'all',
    homeView: localStorage.getItem('sdh-home-view') === 'week' ? 'week' : 'day',
    // PTO tab
    view: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
    selected: null,
    ptoFilter: 'pending',
    // Admin
    editingId: null,
    editColor: null,
  };

  const COLORS = ['#6366f1', '#8b5cf6', '#d946ef', '#ec4899', '#ef4444', '#f97316', '#f59e0b', '#eab308', '#92400e', '#84cc16', '#22c55e', '#10b981', '#14b8a6', '#06b6d4', '#0ea5e9', '#3b82f6', '#64748b'];
  const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
  const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- helpers ----------
  function ymd(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function parseYmd(s) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  function addDays(s, n) {
    const d = parseYmd(s);
    return ymd(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n));
  }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function initials(name) {
    return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('');
  }
  function firstName(name) {
    return name.split(/\s+/)[0];
  }
  // "Riley Kim" → "Riley K."
  function shortName(name) {
    const parts = name.trim().split(/\s+/);
    return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.` : parts[0];
  }
  function fmtTime(t) {
    const [h, m] = t.split(':').map(Number);
    const ap = h >= 12 ? 'PM' : 'AM';
    const hh = h % 12 || 12;
    return m ? `${hh}:${String(m).padStart(2, '0')} ${ap}` : `${hh} ${ap}`;
  }
  function toMin(t) {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  }
  function minToTime(min) {
    const m = ((min % 1440) + 1440) % 1440;
    return fmtTime(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  function shiftEndMin(shift) {
    // A shift that ends at or before it starts runs past midnight.
    const s = toMin(shift.start), e = toMin(shift.end);
    return e <= s ? e + 1440 : e;
  }
  function hourLabel(h) {
    const hh = ((h % 24) + 24) % 24;
    return `${hh % 12 || 12} ${hh >= 12 ? 'PM' : 'AM'}`;
  }
  function fmtDate(s, opts = { month: 'short', day: 'numeric' }) {
    return parseYmd(s).toLocaleDateString(undefined, opts);
  }
  function fmtRange(a, b) {
    if (a === b) return fmtDate(a, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const sameYear = a.slice(0, 4) === b.slice(0, 4);
    return `${fmtDate(a, sameYear ? undefined : { month: 'short', day: 'numeric', year: 'numeric' })} – ${fmtDate(b, { month: 'short', day: 'numeric', year: 'numeric' })}`;
  }
  // Like fmtRange, but leaves the year off when both dates are this year.
  function fmtRangeShort(a, b) {
    const y = String(new Date().getFullYear());
    if (a.slice(0, 4) !== y || b.slice(0, 4) !== y) return fmtRange(a, b);
    return a === b ? fmtDate(a, { weekday: 'short', month: 'short', day: 'numeric' }) : `${fmtDate(a)} – ${fmtDate(b)}`;
  }
  function daysBetween(a, b) {
    return Math.round((parseYmd(b) - parseYmd(a)) / 86400000) + 1;
  }
  function emp(id) {
    return id === ADMIN_ID ? adminEmp() : S.employees.find((e) => e.id === id);
  }
  // Admin PTO is kept apart from everyone else's (data.adminPto). It only shows
  // on the PTO calendar and the Events card, and only the admin can add or change it.
  // For drawing, the admin is a stand-in person who works Monday to Friday.
  const ADMIN_ID = '__admin';
  function adminEmp() {
    const day = (on) => ({ on, start: '08:00', end: '17:00' });
    return { id: ADMIN_ID, name: (S.data?.settings.adminName || '').trim() || 'Admin', color: '#64748b', region: '', schedule: [day(false), day(true), day(true), day(true), day(true), day(true), day(false)] };
  }
  // Admin time off shaped like an approved request, for the calendar.
  const adminPtoList = () => (S.data?.adminPto || []).map((a) => ({ ...a, employeeId: ADMIN_ID, status: 'approved', isAdmin: true }));
  function regionOf(e) {
    return REGIONS.includes(e.region) ? e.region : '';
  }
  function regionLabel(r) {
    return r || 'Unassigned';
  }
  function inRegion(e, r) {
    return r === 'all' || regionOf(e) === r;
  }
  function isHidden(r) {
    return (S.data?.settings.hiddenRegions || []).includes(r);
  }
  // People in a hidden region are left off the Home and PTO tabs entirely (they stay in Admin).
  function visibleEmp(e) {
    return !isHidden(regionOf(e));
  }
  function unassigned() {
    return S.employees.some((e) => !regionOf(e)) ? [''] : [];
  }
  // Region buttons and filters: visible regions only, plus "Unassigned" when someone has no region.
  function regionTabs() {
    return [...REGIONS.filter((r) => !isHidden(r)), ...unassigned()];
  }
  // Grouped lists: visible regions, plus any hidden region that still has people in it,
  // so hiding a region never makes anyone disappear.
  function regionGroups() {
    return [...REGIONS.filter((r) => !isHidden(r) || S.employees.some((e) => regionOf(e) === r)), ...unassigned()];
  }
  function regionTag(e) {
    const r = regionOf(e);
    return `<span class="rtag" style="--c:${REGION_COLORS[r]}">${esc(regionLabel(r))}</span>`;
  }
  async function sha256(s) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
    return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  function scheduleSummary(schedule) {
    const on = schedule.map((d, i) => (d.on ? i : -1)).filter((i) => i >= 0);
    if (!on.length) return 'No scheduled days';
    const groups = [];
    for (const i of on) {
      const d = schedule[i];
      const last = groups[groups.length - 1];
      if (last && last.end === i - 1 && last.start_t === d.start && last.end_t === d.end) last.end = i;
      else groups.push({ start: i, end: i, start_t: d.start, end_t: d.end });
    }
    return groups
      .map((g) => `${DAY_SHORT[g.start]}${g.end > g.start ? '–' + DAY_SHORT[g.end] : ''} ${fmtTime(g.start_t)}–${fmtTime(g.end_t)}`)
      .join(', ');
  }

  // A one-off change to someone's hours for a date range. If several cover the
  // same day, the most recent one wins.
  // On a regular day off, only adjustments marked "include days off" count.
  function overrideFor(e, dateStr, offDay = false) {
    let best = null;
    for (const o of S.overrides) {
      if (o.employeeId !== e.id || o.start > dateStr || o.end < dateStr) continue;
      if (offDay && !o.allDays) continue;
      if (!best || (o.createdAt || '') > (best.createdAt || '')) best = o;
    }
    return best;
  }
  // On a full-day holiday nobody works unless an admin adjusted their hours or
  // added a shift for that day. When closing early (saved as kind 'half'), shifts end at closing time.
  function effectiveShift(e, dateStr, dow = parseYmd(dateStr).getDay()) {
    const base = e.schedule[dow];
    const hol = holidayOn(dateStr);
    if (hol) {
      const o = overrideFor(e, dateStr, false);
      if (o) return { on: true, start: o.startTime, end: o.endTime, override: o, extra: !base.on || hol.kind === 'full', holiday: hol };
      if (hol.kind === 'full' || !base.on) return { ...base, on: false, holiday: hol };
      const close = toMin(hol.closesAt || '12:00');
      if (toMin(base.start) >= close) return { ...base, on: false, holiday: hol };
      return { on: true, start: base.start, end: minToHHMM(Math.min(shiftEndMin(base), close)), holiday: hol, halfDay: true };
    }
    const o = overrideFor(e, dateStr, !base.on);
    return o ? { on: true, start: o.startTime, end: o.endTime, override: o, extra: !base.on } : base;
  }

  // ---------- holidays ----------
  // Rules: 'fixed' = same date every year (optionally observed on the nearest
  // weekday when it lands on a weekend), 'nth' = e.g. 4th Thursday of November
  // (n = -1 means the last one), 'date' = one specific date.
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const DEFAULT_HOLIDAYS = [
    { id: 'h-newyear', name: "New Year's Day", rule: { type: 'fixed', month: 1, day: 1, observe: true }, kind: 'full' },
    { id: 'h-memorial', name: 'Memorial Day', rule: { type: 'nth', month: 5, weekday: 1, n: -1 }, kind: 'full' },
    { id: 'h-july4', name: 'Independence Day', rule: { type: 'fixed', month: 7, day: 4, observe: true }, kind: 'full' },
    { id: 'h-labor', name: 'Labor Day', rule: { type: 'nth', month: 9, weekday: 1, n: 1 }, kind: 'full' },
    { id: 'h-thanks', name: 'Thanksgiving', rule: { type: 'nth', month: 11, weekday: 4, n: 4 }, kind: 'full' },
    { id: 'h-xmaseve', name: 'Christmas Eve', rule: { type: 'fixed', month: 12, day: 24, observe: false }, kind: 'half', closesAt: '12:00' },
    { id: 'h-xmas', name: 'Christmas Day', rule: { type: 'fixed', month: 12, day: 25, observe: true }, kind: 'full' },
  ];
  function holidayDate(h, year) {
    const r = h.rule || {};
    if (r.type === 'date') return DATE_RE.test(r.date) && Number(r.date.slice(0, 4)) === year ? r.date : null;
    if (r.type === 'nth') {
      const m = r.month - 1;
      if (r.n === -1) {
        const last = new Date(year, m + 1, 0);
        return ymd(new Date(year, m, last.getDate() - ((last.getDay() - r.weekday + 7) % 7)));
      }
      const first = new Date(year, m, 1);
      const day = 1 + ((r.weekday - first.getDay() + 7) % 7) + (r.n - 1) * 7;
      const d = new Date(year, m, day);
      return d.getMonth() === m ? ymd(d) : null;
    }
    if (r.type === 'fixed') {
      const d = new Date(year, r.month - 1, r.day);
      if (r.observe && d.getDay() === 6) d.setDate(d.getDate() - 1); // Saturday → Friday
      else if (r.observe && d.getDay() === 0) d.setDate(d.getDate() + 1); // Sunday → Monday
      return ymd(d);
    }
    return null;
  }
  // Holidays observed on a date (a Jan 1 on a Saturday is observed Dec 31,
  // so the next year's rules are checked too). Full days come first.
  function holidaysOn(dateStr) {
    const y = Number(dateStr.slice(0, 4));
    const out = [];
    for (const h of S.data?.settings.holidays || []) {
      if (holidayDate(h, y) === dateStr || holidayDate(h, y + 1) === dateStr) out.push(h);
    }
    return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'full' ? -1 : 1));
  }
  function holidayOn(dateStr) {
    return holidaysOn(dateStr)[0] || null;
  }
  function holidayLabel(h) {
    return h.kind === 'half' ? `Closing early at ${fmtTime(h.closesAt || '12:00')}` : 'Office closed';
  }
  function ruleLabel(r) {
    if (r.type === 'fixed') return `Every ${MONTHS[r.month - 1]} ${r.day}${r.observe ? ' (weekday observed)' : ''}`;
    if (r.type === 'nth') return `${r.n === -1 ? 'Last' : ['1st', '2nd', '3rd', '4th', '5th'][r.n - 1]} ${DAY_NAMES[r.weekday]} of ${MONTHS[r.month - 1]}`;
    if (r.type === 'date') return 'One time only';
    return '';
  }
  function normHolidays(list) {
    if (!Array.isArray(list)) return DEFAULT_HOLIDAYS.map((h) => JSON.parse(JSON.stringify(h)));
    return list.filter((h) => h && typeof h.name === 'string' && h.rule && ['fixed', 'nth', 'date'].includes(h.rule.type));
  }
  // ---------- recurring meetings ----------
  // A meeting starts on m.date and may repeat: 'daily', 'weekly', 'biweekly'
  // or 'monthly' (same day of the month), optionally until m.until. Single
  // cancelled days are listed in m.skip.
  const REPEAT_KINDS = ['none', 'daily', 'weekly', 'biweekly', 'monthly'];
  function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }
  function repeatLabel(kind, dateStr) {
    const d = parseYmd(dateStr);
    const wd = DAY_NAMES[d.getDay()];
    return {
      none: "Doesn't repeat",
      daily: 'Every day',
      weekly: `Every week on ${wd}`,
      biweekly: `Every 2 weeks on ${wd}`,
      monthly: `Every month on the ${ordinal(d.getDate())}`,
    }[kind];
  }
  function occursOn(m, dateStr) {
    if (dateStr < m.date) return false;
    const kind = m.repeat || 'none';
    if (kind === 'none') return dateStr === m.date;
    if (m.until && dateStr > m.until) return false;
    if ((m.skip || []).includes(dateStr)) return false;
    const days = daysBetween(m.date, dateStr) - 1;
    if (kind === 'daily') return true;
    if (kind === 'weekly') return days % 7 === 0;
    if (kind === 'biweekly') return days % 14 === 0;
    if (kind === 'monthly') return parseYmd(dateStr).getDate() === parseYmd(m.date).getDate();
    return false;
  }

  // ---------- split shifts ----------
  // A split moves part of someone's shift to another region:
  // { id, employeeId, region, date, startTime, endTime, repeat, until, skip }
  // (repeat/until/skip work like recurring meetings). Only used when the
  // admin has switched split shifts on.
  function splitsEnabled() {
    return !!S.data?.settings.splitShifts;
  }
  function splitSpans(e, dateStr, shift) {
    if (!splitsEnabled() || !shift?.on) return [];
    const s = toMin(shift.start), end = shiftEndMin(shift);
    return S.splits
      .filter((sp) => sp.employeeId === e.id && sp.region !== regionOf(e) && occursOn(sp, dateStr))
      .map((sp) => {
        let a = toMin(sp.startTime), b = toMin(sp.endTime);
        if (a < s && a + 1440 < end) a += 1440;
        while (b <= a) b += 1440;
        return { sp, region: sp.region, from: Math.max(a, s), to: Math.min(b, end) };
      })
      .filter((x) => x.to > x.from)
      .sort((x, y) => x.from - y.from);
  }
  // The part of each split they're actually here for: late, leaving early and
  // partial-day PTO are cut out, so a split can shrink, break in two or drop off.
  function splitHere(e, dateStr, shift) {
    const away = [...lateSpans(e, dateStr, shift), ...ptoSpans(e, dateStr, shift)];
    return splitSpans(e, dateStr, shift).flatMap((x) => {
      let parts = [[x.from, x.to]];
      for (const y of away) parts = parts.flatMap(([a, b]) => [[a, Math.min(b, y.from)], [Math.max(a, y.to), b]]).filter(([a, b]) => b > a);
      return parts.map(([from, to]) => ({ ...x, from, to }));
    });
  }
  // People from other regions covering `region` on a date, for the time they're here: [{ w, spans }].
  function visitorsFor(region, dateStr) {
    if (!splitsEnabled()) return [];
    return dayStatus(dateStr)
      .working.filter((w) => visibleEmp(w.e) && regionOf(w.e) !== region)
      .map((w) => ({ w, spans: splitHere(w.e, dateStr, w.shift).filter((x) => x.region === region) }))
      .filter((v) => v.spans.length);
  }

  // Meetings for one person on one day, as minute spans inside their shift
  // (handles shifts that run past midnight).
  function meetingSpans(e, dateStr, shift) {
    const s = toMin(shift.start), end = shiftEndMin(shift);
    return S.meetings
      .filter((m) => m.employeeId === e.id && occursOn(m, dateStr))
      .map((m) => {
        let ms = toMin(m.startTime), me = toMin(m.endTime);
        if (ms < s && ms + 1440 < end) ms += 1440;
        while (me <= ms) me += 1440;
        return { m, from: Math.max(ms, s), to: Math.min(me, end) };
      })
      .filter((x) => x.to > x.from)
      .sort((a, b) => a.from - b.from);
  }

  // ---------- breaks & lunch ----------
  // Each employee can have up to two breaks and a lunch, the same on every
  // working day: { start: 'HH:MM', mins: 15 }. Shown on Home and counted as
  // "not available" for coverage, like meetings.
  // data.breakDays holds changes for specific dates, set in Adjust Hours. Each one has
  // all the breaks and lunch for its dates. They're separate from hours adjustments.
  const cleanBreak = (b) => (b && TIME_RE.test(b.start || '') && Number.isInteger(b.mins) && b.mins >= 5 && b.mins <= 120 ? { start: b.start, mins: b.mins } : null);
  const breakSet = (x) => ({ breaks: [cleanBreak(x?.breaks?.[0]), cleanBreak(x?.breaks?.[1])], lunch: cleanBreak(x?.lunch) });
  const sameBreaks = (a, b) => JSON.stringify(breakSet(a)) === JSON.stringify(breakSet(b));
  function normBreakDays(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((x) => x && typeof x.id === 'string' && x.employeeId && DATE_RE.test(x.start || '') && DATE_RE.test(x.end || ''))
      .map((x) => ({ ...x, ...breakSet(x) }));
  }
  // The change covering a date, if any. If several do, the most recent one wins.
  function breakDayFor(e, dateStr) {
    let best = null;
    for (const x of S.data?.breakDays || []) {
      if (x.employeeId !== e.id || x.start > dateStr || x.end < dateStr) continue;
      if (!best || (x.createdAt || '') > (best.createdAt || '')) best = x;
    }
    return best;
  }
  // Whether a break falls completely inside a shift (shifts can run past midnight).
  function breakFits(b, shift) {
    const s = toMin(shift.start), end = shiftEndMin(shift);
    let bs = toMin(b.start);
    if (bs < s && bs + 1440 < end) bs += 1440;
    return bs >= s && bs + b.mins <= end;
  }
  // "Break 1 10 AM – 10:15 AM, Lunch 12 PM – 12:30 PM, no Break 2"
  function breaksText(x, e) {
    const now = breakSet(x), usual = breakSet(e);
    const one = (label, b, was) => (b ? `${label} ${fmtBreak(b)}` : was ? `no ${label}` : '');
    return (
      [one('Break 1', now.breaks[0], usual.breaks[0]), one('Lunch', now.lunch, usual.lunch), one('Break 2', now.breaks[1], usual.breaks[1])].filter(Boolean).join(', ') || 'No breaks or lunch'
    );
  }
  function breakList(e) {
    const out = [];
    (e.breaks || []).forEach((b, i) => b && out.push({ kind: 'break', label: 'Break', n: i + 1, ...b }));
    if (e.lunch) out.push({ kind: 'lunch', label: 'Lunch', ...e.lunch });
    return out;
  }
  function breakSpans(e, dateStr, shift) {
    const s = toMin(shift.start), end = shiftEndMin(shift);
    return breakList(breakDayFor(e, dateStr) || e)
      .map((b) => {
        let bs = toMin(b.start);
        if (bs < s && bs + 1440 < end) bs += 1440;
        return { b, from: Math.max(bs, s), to: Math.min(bs + b.mins, end) };
      })
      .filter((x) => x.to > x.from)
      .sort((a, b) => a.from - b.from);
  }
  // Approved partial-day PTO on a date, as minute spans inside their shift.
  function ptoSpans(e, dateStr, shift) {
    if (!shift?.on) return [];
    const s = toMin(shift.start), end = shiftEndMin(shift);
    return S.pto
      .filter((p) => p.employeeId === e.id && p.status === 'approved' && isPartial(p) && p.start <= dateStr && p.end >= dateStr)
      .map((p) => {
        let a = toMin(p.startTime), b = toMin(p.endTime);
        if (a < s && a + 1440 < end) { a += 1440; b += 1440; }
        if (p.leaveAt) b = end; // out for the rest of the shift
        return { p, from: Math.max(a, s), to: Math.min(b, end) };
      })
      .filter((x) => x.to > x.from);
  }
  // Late: from the start of their shift until they arrive.
  // Leaving early: from when they leave until the end of their shift.
  function lateSpans(e, dateStr, shift) {
    if (!shift?.on) return [];
    const abs = absenceFor(e, dateStr);
    if (!isLate(abs)) return [];
    const s = toMin(shift.start), end = shiftEndMin(shift);
    let a = toMin(abs.arriveAt);
    if (a < s && a + 1440 <= end) a += 1440;
    const t = Math.min(Math.max(a, s), end);
    if (abs.reason === LEAVING) return t < end ? [{ a: abs, from: t, to: end, leaving: true }] : [];
    return t > s ? [{ a: abs, from: s, to: t }] : [];
  }
  // "Leaving early" reads "Left early" once the time they leave has passed.
  // Display only: the saved reason stays "Leaving early".
  function hasLeft(a, dateStr = a.start) {
    if (a.reason !== LEAVING || !TIME_RE.test(a.arriveAt || '')) return false;
    const e = emp(a.employeeId);
    const at = parseYmd(dateStr);
    // Uses the same time as their bar, so overnight shifts can leave after midnight.
    const span = e && lateSpans(e, dateStr, effectiveShift(e, dateStr, at.getDay())).find((x) => x.a === a);
    at.setHours(0, span ? span.from : toMin(a.arriveAt));
    return Date.now() >= at.getTime();
  }
  const reasonText = (a, dateStr) => (hasLeft(a, dateStr) ? 'Left early' : a.reason);
  // The pill in Events: "Leaving at 2 PM", then "Left at 2 PM" once that time has passed.
  const absencePill = (a, dateStr) => (a.reason === LEAVING && TIME_RE.test(a.arriveAt || '') ? `${hasLeft(a, dateStr) ? 'Left' : 'Leaving'} at ${fmtTime(a.arriveAt)}` : a.reason);
  // Everything that makes someone unavailable during their shift.
  function busySpans(e, dateStr, shift) {
    return [...meetingSpans(e, dateStr, shift), ...breakSpans(e, dateStr, shift), ...ptoSpans(e, dateStr, shift), ...lateSpans(e, dateStr, shift)];
  }
  const GRIP_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>`;
  const X_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
  // Fork and knife, used for lunch on the shift bars and in the Events feed.
  // Decorations for closed holiday boxes on the PTO calendar, matched by name.
  // Add more entries here (e.g. /christmas/i) to theme other holidays.
  const TURKEY_ART = `<svg class="hol-art" viewBox="0 0 64 64" aria-hidden="true">
    <g transform="translate(32 40)">
      <ellipse rx="7" ry="17" cy="-17" fill="#c2410c" transform="rotate(-64)"/>
      <ellipse rx="7" ry="17" cy="-17" fill="#ea580c" transform="rotate(-32)"/>
      <ellipse rx="7" ry="17" cy="-17" fill="#f59e0b" transform="rotate(0)"/>
      <ellipse rx="7" ry="17" cy="-17" fill="#ea580c" transform="rotate(32)"/>
      <ellipse rx="7" ry="17" cy="-17" fill="#c2410c" transform="rotate(64)"/>
      <ellipse rx="4" ry="10" cy="-12" fill="#fbbf24" transform="rotate(-32)"/>
      <ellipse rx="4" ry="10" cy="-12" fill="#fde68a" transform="rotate(0)"/>
      <ellipse rx="4" ry="10" cy="-12" fill="#fbbf24" transform="rotate(32)"/>
    </g>
    <path d="M28 54v6M26 60h4M36 54v6M34 60h4" stroke="#d97706" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="32" cy="43" rx="13" ry="13.5" fill="#7c4a1e"/>
    <ellipse cx="32" cy="46" rx="8" ry="8.5" fill="#a16207"/>
    <circle cx="32" cy="27" r="7.5" fill="#92561f"/>
    <circle cx="29.3" cy="25.5" r="1.4" fill="#1c1917"/>
    <circle cx="34.7" cy="25.5" r="1.4" fill="#1c1917"/>
    <path d="M30 28.2h4l-2 3.3z" fill="#f59e0b"/>
    <ellipse cx="34" cy="32.3" rx="1.5" ry="2.8" fill="#dc2626"/>
  </svg>`;
  const TREE_ART = `<svg class="hol-art" viewBox="0 0 64 64" aria-hidden="true">
    <rect x="29" y="51" width="6" height="9" rx="1" fill="#78350f"/>
    <path d="M32 30 11 53h42z" fill="#166534"/>
    <path d="M32 20 16 41h32z" fill="#15803d"/>
    <path d="M32 11 22 29h20z" fill="#16a34a"/>
    <circle cx="19" cy="50" r="2.2" fill="#dc2626"/><circle cx="30" cy="47" r="2.2" fill="#facc15"/>
    <circle cx="40" cy="49" r="2.2" fill="#dc2626"/><circle cx="47" cy="50" r="2.2" fill="#60a5fa"/>
    <circle cx="22" cy="38" r="2.2" fill="#facc15"/><circle cx="32" cy="34" r="2.2" fill="#dc2626"/>
    <circle cx="42" cy="38" r="2.2" fill="#60a5fa"/>
    <circle cx="28" cy="25" r="2" fill="#dc2626"/><circle cx="37" cy="26" r="2" fill="#facc15"/>
    <path d="M32 3l1.5 3.9 4.2.2-3.2 2.7 1 4.1-3.5-2.3-3.5 2.3 1-4.1-3.2-2.7 4.2-.2z" fill="#facc15" stroke="#eab308" stroke-width=".6" stroke-linejoin="round"/>
  </svg>`;
  const FLUTE = (x, deg) => `<g transform="translate(${x} 14) rotate(${deg})">
      <path d="M-6 0H6L4.6 20Q0 25.5-4.6 20Z" fill="#fef3c7" stroke="#b45309" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M-5.4 6H5.4L4.6 20Q0 25.5-4.6 20Z" fill="#fbbf24"/>
      <circle cx="-1.5" cy="12" r=".9" fill="#fff"/><circle cx="1.8" cy="16" r=".8" fill="#fff"/><circle cx="0" cy="9" r=".7" fill="#fff"/>
      <path d="M0 23.5V38" stroke="#b45309" stroke-width="1.6"/>
      <ellipse cy="38.5" rx="6" ry="1.6" fill="#b45309"/>
    </g>`;
  const CHEERS_ART = `<svg class="hol-art" viewBox="0 0 64 64" aria-hidden="true">
    ${FLUTE(26, 16)}${FLUTE(38, -16)}
    <path d="M32 1.5l1.3 3.7 3.7 1.3-3.7 1.3L32 11.5l-1.3-3.7-3.7-1.3 3.7-1.3z" fill="#facc15"/>
    <path d="M20 6l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z M45 5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" fill="#a78bfa"/>
    <rect x="10" y="20" width="3" height="1.6" rx=".8" fill="#ec4899" transform="rotate(30 11 21)"/>
    <rect x="51" y="24" width="3" height="1.6" rx=".8" fill="#22c55e" transform="rotate(-25 52 25)"/>
    <rect x="12" y="38" width="3" height="1.6" rx=".8" fill="#3b82f6" transform="rotate(-40 13 39)"/>
    <rect x="50" y="42" width="3" height="1.6" rx=".8" fill="#f59e0b" transform="rotate(35 51 43)"/>
  </svg>`;
  // A five-point star as an SVG path, centered on (cx, cy).
  const starPath = (cx, cy, r) =>
    'M' + Array.from({ length: 10 }, (_, i) => {
      const a = -Math.PI / 2 + (i * Math.PI) / 5, rr = i % 2 ? r * 0.42 : r;
      return `${(cx + rr * Math.cos(a)).toFixed(2)} ${(cy + rr * Math.sin(a)).toFixed(2)}`;
    }).join('L') + 'Z';
  // Memorial Day: a folded flag in a wooden memorial case.
  const MEMORIAL_ART = `<svg class="hol-art" viewBox="0 0 64 64" aria-hidden="true">
    <path d="M32 12 4 50h56z" fill="#7c2d12"/>
    <path d="M32 14.5 6.5 49h51z" fill="#b45309" opacity=".35"/>
    <path d="M32 19.5 12 46.5h40z" fill="#1e3a8a"/>
    <path d="M32 19.5 12 46.5" stroke="#3b5bb5" stroke-width=".8"/>
    <g fill="#fff">
      <path d="${starPath(32, 27.5, 2.3)}"/>
      <path d="${starPath(27.5, 33.5, 2.3)}"/><path d="${starPath(36.5, 33.5, 2.3)}"/>
      <path d="${starPath(23, 40, 2.3)}"/><path d="${starPath(32, 40, 2.3)}"/><path d="${starPath(41, 40, 2.3)}"/>
    </g>
    <rect x="2" y="50" width="60" height="4.5" rx="1.2" fill="#78350f"/>
    <rect x="25" y="51.2" width="14" height="2.1" rx=".6" fill="#facc15"/>
  </svg>`;
  // Independence Day: red, white and blue fireworks bursting over a night sky.
  const burst = (cx, cy, r, color, n, rot = 0) =>
    Array.from({ length: n }, (_, i) => {
      const a = ((i * 360) / n + rot) * (Math.PI / 180), c = Math.cos(a), s = Math.sin(a);
      const p = (k) => `${(cx + c * r * k).toFixed(2)} ${(cy + s * r * k).toFixed(2)}`;
      return `<path d="M${p(0.32)}L${p(0.86)}" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/><circle cx="${(cx + c * r).toFixed(2)}" cy="${(cy + s * r).toFixed(2)}" r="1.15" fill="${color}"/>`;
    }).join('') + `<circle cx="${cx}" cy="${cy}" r="1.6" fill="${color}"/>`;
  const FIREWORKS_ART = `<svg class="hol-art fw-art" viewBox="0 0 64 64" aria-hidden="true">
    <path d="M33 62Q31.5 48 32 30" stroke="#fca5a5" stroke-width="1.1" stroke-dasharray="1.6 2.4" fill="none" stroke-linecap="round" opacity=".7"/>
    ${burst(32, 22, 17, '#ef4444', 14)}
    ${burst(32, 22, 9, '#fecaca', 8, 22.5)}
    ${burst(13, 40, 10, '#60a5fa', 10, 9)}
    ${burst(51, 42, 9, '#f8fafc', 10)}
    <g fill="#fde68a">
      <path d="M8 12l.7 1.8 1.8.7-1.8.7L8 17l-.7-1.8-1.8-.7 1.8-.7z"/>
      <path d="M56 9l.6 1.5 1.5.6-1.5.6L56 13.2l-.6-1.5-1.5-.6 1.5-.6z"/>
      <path d="M57 26l.5 1.2 1.2.5-1.2.5-.5 1.2-.5-1.2-1.2-.5 1.2-.5z"/>
    </g>
  </svg>`;
  // Labor Day: a word-mark badge. "LABOR" (round flag for the O) over "DAY". Replaces
  // the usual picture + name. Text is currentColor so it follows light/dark mode.
  const LABOR_BADGE = (() => {
    const cx = 63.5, cy = 34.5, r = 8.6, n = 9, h = (2 * r) / n;
    let stripes = '';
    for (let i = 0; i < n; i += 2) {
      const y0 = cy - r + i * h, dy = Math.abs(y0 + h / 2 - cy), half = Math.sqrt(Math.max(0, r * r - dy * dy));
      stripes += `<rect x="${(cx - half).toFixed(2)}" y="${y0.toFixed(2)}" width="${(2 * half).toFixed(2)}" height="${h.toFixed(2)}" fill="#c8102e"/>`;
    }
    const dots = [[-5.6, -4.6], [-2.6, -6.4], [-3, -3], [-6.2, -1.6], [-1.4, -1.2]]
      .map(([x, y]) => `<circle cx="${(cx + x).toFixed(2)}" cy="${(cy + y).toFixed(2)}" r=".75" fill="#fff"/>`).join('');
    return `<svg class="lab-badge" viewBox="0 22 100 49" aria-hidden="true">
      <text x="9" y="43" font-size="24" font-weight="800" textLength="43" lengthAdjust="spacingAndGlyphs" fill="currentColor">LAB</text>
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="#fff"/>${stripes}
      <path d="M${cx} ${cy}V${cy - r}A${r} ${r} 0 0 0 ${cx - r} ${cy}Z" fill="#1e3a8a"/>${dots}
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="currentColor" stroke-width="1.3"/>
      <text x="74.5" y="43" font-size="24" font-weight="800" textLength="16" lengthAdjust="spacingAndGlyphs" fill="currentColor">R</text>
      <text x="50" y="68" text-anchor="middle" font-size="24" font-weight="800" fill="currentColor">DAY</text>
    </svg>`;
  })();
  const HOLIDAY_THEMES = [
    { match: /thanksgiving/i, cls: 'hol-thanks', art: TURKEY_ART },
    { match: /christmas/i, cls: 'hol-xmas', art: TREE_ART },
    { match: /new year/i, cls: 'hol-ny', art: CHEERS_ART },
    { match: /memorial/i, cls: 'hol-memorial', art: MEMORIAL_ART },
    { match: /independence|july\s*4|4th of july|fourth of july/i, cls: 'hol-july4', art: FIREWORKS_ART },
    { match: /labou?r day/i, cls: 'hol-labor', badge: LABOR_BADGE },
  ];
  const holidayTheme = (h) => HOLIDAY_THEMES.find((t) => t.match.test(h?.name || '')) || null;

  const LUNCH_ICON = `<svg class="lunch-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 2v6a3 3 0 0 0 6 0V2"/><path d="M8 2v20"/><path d="M19 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3zm0 0v7"/></svg>`;
  // Pause symbol, used for breaks on the shift bars.
  // Two arrows going opposite ways: on a split shift bar (covering another region).
  const SPLIT_ICON = `<svg class="split-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h15"/><path d="m15 4 4 4-4 4"/><path d="M20 16H5"/><path d="m9 12-4 4 4 4"/></svg>`;
  const BREAK_ICON = `<svg class="lunch-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M9 5v14M15 5v14"/></svg>`;
  function fmtBreak(b) {
    return `${fmtTime(b.start)} – ${minToTime(toMin(b.start) + b.mins)}`;
  }

  // ---------- coverage ----------
  // The hours the desk must be staffed, per weekday. Default: Mon–Fri 6 AM – 5 PM.
  function defaultCoverage() {
    return DAY_NAMES.map((_, i) => ({ on: i > 0 && i < 6, start: '06:00', end: '17:00' }));
  }
  function normCoverage(c) {
    if (!Array.isArray(c) || c.length !== 7) return defaultCoverage();
    return c.map((d) => ({ on: !!d?.on, start: TIME_RE.test(d?.start) ? d.start : '06:00', end: TIME_RE.test(d?.end) ? d.end : '17:00' }));
  }
  // Each region has its own coverage: one start/end time and the weekdays it
  // applies. Older files only had one shared weekly schedule; that becomes
  // every region's starting point.
  function normRegionCoverage(rc, legacy) {
    const on = legacy.filter((d) => d.on);
    const fallback = {
      start: on[0]?.start || '06:00',
      end: on[0]?.end || '17:00',
      days: legacy.map((d, i) => (d.on ? i : -1)).filter((i) => i >= 1 && i <= 5),
    };
    if (!fallback.days.length) fallback.days = [1, 2, 3, 4, 5];
    const out = {};
    for (const r of REGIONS) {
      const c = rc?.[r];
      out[r] = c
        ? {
            start: TIME_RE.test(c.start) ? c.start : fallback.start,
            end: TIME_RE.test(c.end) ? c.end : fallback.end,
            // Weekdays only: Saturday and Sunday are never checked for coverage.
            days: Array.isArray(c.days) ? c.days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 5) : fallback.days,
          }
        : { ...fallback, days: [...fallback.days] };
    }
    return out;
  }
  function regionCoverage(region) {
    return S.data?.settings.regionCoverage?.[region] || { start: '06:00', end: '17:00', days: [1, 2, 3, 4, 5] };
  }
  // The coverage window (in minutes) for a region on a date, or null if that
  // region isn't covered that weekday.
  function coverageWindow(dateStr, region) {
    const c = regionCoverage(region);
    if (!c.days.includes(parseYmd(dateStr).getDay())) return null;
    const hol = holidayOn(dateStr);
    if (hol?.kind === 'full') return null; // closed: nothing to cover
    const s = toMin(c.start);
    let e = toMin(c.end);
    if (e <= s) e += 1440;
    if (hol) e = Math.min(e, toMin(hol.closesAt || '12:00')); // closing early: only until closing time
    return e > s ? { s, e } : null;
  }
  function fmtWindow(w) {
    return `${minToTime(w.s)} – ${minToTime(w.e)}`;
  }
  // Coverage is checked per region: each region must have someone available
  // on its own. A region is checked when it's shown, has gap alerts on, and
  // has at least one person in it.
  function alertsOn(r) {
    return !(S.data?.settings.coverageOff || []).includes(r);
  }
  function checkedRegions() {
    return REGIONS.filter((r) => !isHidden(r) && alertsOn(r) && S.employees.some((e) => regionOf(e) === r));
  }
  // Per-region gaps for a day: [{ region, win, gaps }] for every checked
  // region whose coverage applies that weekday.
  function regionGaps(dateStr) {
    return checkedRegions()
      .map((r) => ({ region: r, win: coverageWindow(dateStr, r), gaps: coverageGaps(dateStr, r) }))
      .filter((x) => x.win);
  }
  // Stretches inside coverage hours where nobody in the region is on shift
  // and out of meetings. Checked in 5-minute steps.
  function coverageGaps(dateStr, region) {
    const win = coverageWindow(dateStr, region);
    if (!win || !S.employees.some((e) => regionOf(e) === region)) return [];
    // The region's own people (minus time split out to other regions), plus
    // people from other regions during the time they're covering this one.
    const people = [
      ...dayStatus(dateStr)
        .working.filter((w) => regionOf(w.e) === region)
        .map((w) => ({ s: toMin(w.shift.start), e: shiftEndMin(w.shift), busy: [...busySpans(w.e, dateStr, w.shift), ...splitSpans(w.e, dateStr, w.shift)] })),
      ...visitorsFor(region, dateStr).flatMap(({ w, spans }) => spans.map((x) => ({ s: x.from, e: x.to, busy: busySpans(w.e, dateStr, w.shift) }))),
    ];
    const STEP = 5;
    const gaps = [];
    for (let t = win.s; t < win.e; t += STEP) {
      if (people.some((p) => t >= p.s && t < p.e && !p.busy.some((b) => t >= b.from && t < b.to))) continue;
      const last = gaps[gaps.length - 1];
      if (last && last.to === t) last.to = t + STEP;
      else gaps.push({ from: t, to: t + STEP });
    }
    for (const g of gaps) g.to = Math.min(g.to, win.e);
    return gaps;
  }
  function fmtGap(g) {
    const mins = g.to - g.from;
    const dur = mins >= 60 ? `${+(mins / 60).toFixed(2)} hr${mins === 60 ? '' : 's'}` : `${mins} min`;
    return `${minToTime(g.from)} – ${minToTime(g.to)} (${dur})`;
  }
  // After a change, warn if any day in the range now has a coverage gap.
  // Only the changed person's region is checked, so unrelated gaps elsewhere
  // don't show up in the warning.
  function warnGaps(start, end, onlyRegion = null) {
    const hits = [];
    for (let d = start; d <= end && hits.length < 4; d = addDays(d, 1)) {
      for (const { region, gaps } of regionGaps(d).filter((x) => !onlyRegion || x.region === onlyRegion)) {
        if (gaps.length) hits.push(`${region}, ${fmtDate(d, { weekday: 'short', month: 'short', day: 'numeric' })}: ${gaps.map(fmtGap).join(', ')}`);
      }
    }
    if (hits.length) toast(`Heads up, no coverage in ${hits.slice(0, 4).join('; ')}`, 'warn');
  }

  // Dismissed coverage alerts: { 'YYYY-MM-DD': { Region: [[from, to], ...] } } (minutes).
  // A gap stays hidden only while it's inside what was dismissed, so a new or
  // bigger gap that day shows again. Shared, so it's dismissed for everyone.
  function gapDismissed(ds, region, gaps) {
    const d = S.data?.settings.covDismissed?.[ds]?.[region];
    return !!d && gaps.length > 0 && gaps.every((g) => d.some(([a, b]) => g.from >= a && g.to <= b));
  }
  async function dismissGap(ds, region, undo = false) {
    if (!S.admin) return;
    const gaps = regionGaps(ds).find((x) => x.region === region)?.gaps || [];
    await mutate((d) => {
      const all = (d.settings.covDismissed = d.settings.covDismissed || {});
      if (undo) {
        if (all[ds]) delete all[ds][region];
        if (all[ds] && !Object.keys(all[ds]).length) delete all[ds];
      } else (all[ds] = all[ds] || {})[region] = gaps.map((g) => [g.from, g.to]);
    }, undo ? 'Coverage alert shown again' : `Coverage alert dismissed for ${region} on ${fmtDate(ds, { weekday: 'short', month: 'short', day: 'numeric' })}`);
  }
  // Keeps dismissals from a week ago onward, for known regions only.
  function normCovDismissed(v) {
    const out = {};
    const keep = addDays(ymd(new Date()), -7);
    for (const [ds, regs] of Object.entries(v && typeof v === 'object' ? v : {})) {
      if (!DATE_RE.test(ds) || ds < keep || !regs || typeof regs !== 'object') continue;
      for (const [r, spans] of Object.entries(regs)) {
        if (!REGIONS.includes(r) || !Array.isArray(spans)) continue;
        const ok = spans.filter((s) => Array.isArray(s) && s.length === 2 && s.every(Number.isFinite) && s[0] < s[1]);
        if (ok.length) (out[ds] = out[ds] || {})[r] = ok;
      }
    }
    return out;
  }

  // Typical hours to suggest when adding a shift on a day off.
  function typicalHours(e) {
    const d = e.schedule.find((x) => x.on);
    return d ? { start: d.start, end: d.end } : { start: '08:00', end: '17:00' };
  }

  // Marked absent (called in, no-show, etc.) from Adjust hours → Absent.
  // "Late" and "Leaving early" keep them on the schedule; arriveAt holds the
  // time they come in (Late) or leave (Leaving early). See lateSpans().
  const LEAVING = 'Leaving early';
  const ABSENCE_REASONS = ['Sick', 'Personal', 'Other', 'Late', LEAVING];
  const OLD_REASONS = { 'Called In - Sick': 'Sick', 'Called In - Other': 'Other' }; // earlier names
  const isTimed = (reason) => reason === 'Late' || reason === LEAVING;
  const isLate = (a) => isTimed(a?.reason) && TIME_RE.test(a.arriveAt || '');
  function absenceFor(e, dateStr) {
    let best = null;
    for (const a of S.data?.absences || []) {
      if (a.employeeId !== e.id || a.start > dateStr || a.end < dateStr) continue;
      if (!best || (a.createdAt || '') > (best.createdAt || '')) best = a;
    }
    return best;
  }

  // Everyone's status on a date: absent, working (with shift), on approved PTO, or not scheduled.
  function dayStatus(dateStr) {
    const dow = parseYmd(dateStr).getDay();
    const working = [], pto = [], off = [], absent = [];
    for (const e of S.employees) {
      // Absent takes them off the schedule (and out of coverage) for the day.
      const abs = absenceFor(e, dateStr);
      if (abs) absent.push({ e, absence: abs });
      if (abs && !isLate(abs)) continue;
      const reqs = S.pto.filter((p) => p.employeeId === e.id && p.start <= dateStr && p.end >= dateStr && p.status !== 'denied');
      // A full day of approved PTO takes them off; partial-day PTO leaves them
      // working with those hours blocked out (see ptoSpans).
      const approved = reqs.find((p) => p.status === 'approved' && !isPartial(p));
      const partial = reqs.filter((p) => p.status === 'approved' && isPartial(p));
      const pending = reqs.find((p) => p.status === 'pending');
      // Running late keeps their normal hours; lateSpans() blocks out the time before they arrive.
      const shift = effectiveShift(e, dateStr, dow);
      if (approved) pto.push({ e, req: approved, scheduled: shift.on });
      else {
        if (shift.on) working.push({ e, shift, pending });
        else off.push({ e, pending });
        for (const req of partial) pto.push({ e, req, scheduled: shift.on, partial: true });
      }
    }
    return { working, pto, off, absent };
  }

  // PTO (approved or pending) that covers a date, one entry per person.
  function ptoOn(dateStr) {
    const out = new Map();
    for (const p of S.pto) {
      if (p.status === 'denied' || p.start > dateStr || p.end < dateStr) continue;
      const e = emp(p.employeeId);
      if (!e) continue;
      const cur = out.get(e.id);
      if (!cur || (cur.req.status !== 'approved' && p.status === 'approved')) out.set(e.id, { e, req: p });
    }
    return [...out.values()];
  }

  // ---------- validation ----------
  function str(v, field, max = 80, required = true) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (required && !s) throw new Error(`${field} is required`);
    if (s.length > max) throw new Error(`${field} is too long`);
    return s;
  }
  function cleanSchedule(raw) {
    if (!Array.isArray(raw) || raw.length !== 7) throw new Error('Schedule must have 7 days');
    return raw.map((d, i) => {
      const on = !!(d && d.on);
      const start = d && TIME_RE.test(d.start) ? d.start : '08:00';
      const end = d && TIME_RE.test(d.end) ? d.end : '17:00';
      if (on && start === end) throw new Error(`${DAY_NAMES[i]}: start and end times can't match`);
      return { on, start, end };
    });
  }
  // Job titles offered in Edit employee (managed in Admin → Settings).
  function roles() {
    const list = S.data?.settings?.roles;
    return Array.isArray(list) ? list : ROLES;
  }
  function cleanEmployee(body, prevRole) {
    if (!REGIONS.includes(body.region)) throw new Error('Please choose a region');
    // Titles come from the list in Admin → Settings; a removed title is kept only if left unchanged.
    if (!roles().includes(body.role) && !(prevRole && body.role === prevRole)) throw new Error('Please choose a title');
    return {
      name: str(body.name, 'Name', 60),
      role: body.role,
      region: body.region,
      color: COLOR_RE.test(body.color) ? body.color : COLORS[0],
      schedule: cleanSchedule(body.schedule),
      ...cleanInfo(body),
      ...cleanBreaks(body),
    };
  }
  function cleanBreaks(body) {
    const one = (b, label, maxMins) => {
      if (!b) return null;
      if (!TIME_RE.test(b.start)) throw new Error(`${label}: please enter a start time`);
      const mins = Number(b.mins);
      if (!Number.isInteger(mins) || mins < 5 || mins > maxMins) throw new Error(`${label}: please choose a length`);
      return { start: b.start, mins };
    };
    return {
      breaks: [one(body.breaks?.[0], 'Break 1', 60), one(body.breaks?.[1], 'Break 2', 60)],
      lunch: one(body.lunch, 'Lunch', 120),
    };
  }
  // Employee info (all optional). staffId/staffNumber are the company's own
  // identifiers, separate from the internal id the app uses.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  function formatPhone(raw) {
    const s = String(raw || '').trim();
    const digits = s.replace(/\D/g, '');
    if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
    if (digits.length === 11 && digits[0] === '1') return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
    return s;
  }
  function cleanInfo(body) {
    const email = str(body.email, 'Email', 120, false);
    if (email && !EMAIL_RE.test(email)) throw new Error('Please enter a valid email address');
    const startDate = str(body.startDate, 'Start date', 10, false);
    if (startDate && !DATE_RE.test(startDate)) throw new Error('Please enter a valid start date');
    return {
      staffId: str(body.staffId, 'Employee ID', 40, false),
      staffNumber: str(body.staffNumber, 'Employee number', 40, false),
      email,
      phone: formatPhone(str(body.phone, 'Phone', 40, false)),
      startDate,
    };
  }
  function tenure(startDate) {
    if (!DATE_RE.test(startDate || '')) return '';
    const s = parseYmd(startDate), now = new Date();
    if (s > now) return 'starts ' + fmtDate(startDate, { month: 'short', day: 'numeric', year: 'numeric' });
    let months = (now.getFullYear() - s.getFullYear()) * 12 + (now.getMonth() - s.getMonth());
    if (now.getDate() < s.getDate()) months--;
    if (months < 1) return 'new this month';
    const y = Math.floor(months / 12), m = months % 12;
    return [y && `${y} yr${y > 1 ? 's' : ''}`, m && `${m} mo`].filter(Boolean).join(' ');
  }
  function cleanPto(body, data) {
    const employeeId = str(body.employeeId, 'Employee');
    if (employeeId === ADMIN_ID ? !isAdmin() : !data.employees.some((e) => e.id === employeeId)) throw new Error('That employee no longer exists');
    const start = str(body.start, 'Start date', 10);
    const end = str(body.end, 'End date', 10);
    if (!DATE_RE.test(start) || !DATE_RE.test(end)) throw new Error('Please enter valid dates');
    if (end < start) throw new Error('End date is before start date');
    // Part of a day: the same hours on each day in the range.
    const fullDay = body.fullDay !== false;
    let times = {};
    if (!fullDay && body.ptoMode === 'leave') {
      // Leaving early: out from this time to the end of their shift.
      if (!TIME_RE.test(body.ptoStart)) throw new Error('Enter the time they are leaving');
      times = { startTime: body.ptoStart, endTime: '23:59', leaveAt: true };
    } else if (!fullDay) {
      if (!TIME_RE.test(body.ptoStart) || !TIME_RE.test(body.ptoEnd)) throw new Error('Enter the hours they will be out');
      if (body.ptoEnd <= body.ptoStart) throw new Error('The end time must be after the start time');
      times = { startTime: body.ptoStart, endTime: body.ptoEnd };
    }
    return { employeeId, start, end, fullDay, ...times, note: str(body.note, 'Note', 300, false) };
  }
  // ---------- PTO limits ----------
  // settings.ptoMax: { region: most people off on one day }. Missing or 0 = no limit.
  function normPtoMax(m) {
    const out = {};
    if (m && typeof m === 'object') for (const [r, n] of Object.entries(m)) if (Number.isInteger(n) && n > 0 && n <= 99) out[r] = n;
    return out;
  }
  // Days in the request where the person's region is already at its limit.
  // Counts other people in the same region with approved or pending PTO that day;
  // skips days the requester doesn't work and full-day holidays.
  function ptoLimitHits(d, req) {
    const e = d.employees.find((x) => x.id === req.employeeId);
    const region = e && regionOf(e);
    const max = region && d.settings.ptoMax?.[region];
    if (!max) return [];
    const regionIds = new Set(d.employees.filter((x) => x.id !== e.id && regionOf(x) === region).map((x) => x.id));
    const hits = [];
    for (let day = req.start; day <= req.end; day = addDays(day, 1)) {
      if (!e.schedule?.[parseYmd(day).getDay()]?.on) continue;
      if (holidaysOn(day).some((h) => h.kind === 'full')) continue;
      const off = new Set(d.pto.filter((p) => p.status !== 'denied' && regionIds.has(p.employeeId) && p.start <= day && p.end >= day).map((p) => p.employeeId));
      if (off.size >= max) hits.push(day);
    }
    return hits;
  }
  // Auto-denied for the limit, and no manager has overridden it or chosen "Keep denied" yet.
  const needsReview = (p) => p.autoDenied && p.status === 'denied' && !p.reviewed;
  // "Nov 25, Nov 27 and Dec 1"
  function listDays(days) {
    const f = days.map((x) => fmtDate(x, { month: 'short', day: 'numeric' }));
    return f.length < 2 ? f.join('') : `${f.slice(0, -1).join(', ')} and ${f[f.length - 1]}`;
  }

  // Partial-day PTO has startTime/endTime; older requests and full days don't.
  function isPartial(p) {
    return p.fullDay === false && TIME_RE.test(p.startTime || '') && TIME_RE.test(p.endTime || '');
  }
  function ptoHours(p) {
    if (p.leaveAt) return `Leaving at ${fmtTime(p.startTime)}`;
    return `${fmtTime(p.startTime)} – ${fmtTime(p.endTime)}`;
  }
  function normalize(d) {
    if (!d || typeof d !== 'object') throw new Error('not an object');
    // The region list comes first: everything below is checked against it.
    const regions = normRegions(d.settings?.regions);
    setRegions(regions);
    return {
      version: 1,
      settings: {
        regions,
        adminPinHash: d.settings?.adminPinHash || null,
        hiddenRegions: Array.isArray(d.settings?.hiddenRegions) ? d.settings.hiddenRegions.filter((r) => REGIONS.includes(r)) : [],
        splitShifts: !!d.settings?.splitShifts,
        coverageOff: Array.isArray(d.settings?.coverageOff) ? d.settings.coverageOff.filter((r) => REGIONS.includes(r)) : [],
        coverage: normCoverage(d.settings?.coverage),
        regionCoverage: normRegionCoverage(d.settings?.regionCoverage, normCoverage(d.settings?.coverage)),
        holidays: normHolidays(d.settings?.holidays),
        roles: Array.isArray(d.settings?.roles)
          ? [...new Set(d.settings.roles.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim().slice(0, 60)))]
          : [...ROLES],
        keySalt: d.settings?.keySalt || null,
        pagingUrl: typeof d.settings?.pagingUrl === 'string' ? d.settings.pagingUrl : '',
        adminName: typeof d.settings?.adminName === 'string' ? d.settings.adminName.trim().slice(0, 60) : '',
        // The team folder's name (Admin → Team folder). Empty = FOLDER_NAME.
        folderName: typeof d.settings?.folderName === 'string' ? d.settings.folderName.trim().slice(0, 120) : '',
        ptoMax: normPtoMax(d.settings?.ptoMax),
        covDismissed: normCovDismissed(d.settings?.covDismissed),
      },
      notes: Array.isArray(d.notes) ? d.notes.filter((n) => n && n.id && DATE_RE.test(n.date || '') && typeof n.body === 'string').map((n) => ({ ...n, kind: NOTE_KINDS[n.kind] ? n.kind : 'meeting' })) : [],
      // QA call reviews: { id, employeeId, employeeName, reviewer, incident, date, recording, scores{}, comments{}, strengths, coaching, steps[{stage, note, by, at}], reviewed, reviewedAt, createdBy, createdAt, updatedAt }
      qa: Array.isArray(d.qa) ? d.qa.filter((q) => q && q.id && q.employeeId && DATE_RE.test(q.date || '')).map((q) => ({ ...q, steps: normQaSteps(q) })) : [],
      employees: Array.isArray(d.employees) ? d.employees : [],
      pto: Array.isArray(d.pto) ? d.pto : [],
      overrides: Array.isArray(d.overrides) ? d.overrides : [],
      meetings: Array.isArray(d.meetings) ? d.meetings : [],
      splits: Array.isArray(d.splits) ? d.splits : [],
      absences: Array.isArray(d.absences)
        ? d.absences
            .filter((a) => a && DATE_RE.test(a.start || '') && DATE_RE.test(a.end || ''))
            .map((a) => (OLD_REASONS[a.reason] ? { ...a, reason: OLD_REASONS[a.reason] } : a))
        : [],
      breakDays: normBreakDays(d.breakDays),
      // Admin PTO: { id, start, end, fullDay, startTime?, endTime?, leaveAt?, note, createdAt, updatedAt? }
      adminPto: Array.isArray(d.adminPto) ? d.adminPto.filter((a) => a && a.id && DATE_RE.test(a.start || '') && DATE_RE.test(a.end || '') && a.end >= a.start) : [],
      history: Array.isArray(d.history) ? d.history.filter((h) => h && typeof h.at === 'string' && typeof h.action === 'string') : [],
      // For merging OneDrive conflict copies (see "conflict copies" below).
      trackSince: typeof d.trackSince === 'string' ? d.trackSince : null,
      deleted: Array.isArray(d.deleted) ? d.deleted.filter((t) => t && TRACKED.includes(t.c) && t.id && typeof t.at === 'string') : [],
      settingsAt: d.settingsAt && typeof d.settingsAt === 'object' ? d.settingsAt : {},
      updatedAt: d.updatedAt || null,
    };
  }

  // ---------- change tracking ----------
  // Every save stamps each added or changed item with _at (when) and records
  // deleted items in data.deleted, and settings changes in settingsAt. That's
  // what lets a OneDrive conflict copy be merged back in without undoing
  // anyone's deletes.
  const TRACKED = ['employees', 'pto', 'overrides', 'meetings', 'splits', 'absences', 'breakDays', 'notes', 'qa', 'adminPto'];
  const DELETED_KEEP_DAYS = 180, DELETED_MAX = 5000;
  const itemJson = (x) => JSON.stringify(x, (k, v) => (k === '_at' ? undefined : v));
  function trackSnapshot(d) {
    const items = new Map();
    for (const c of TRACKED) for (const x of Array.isArray(d[c]) ? d[c] : []) if (x?.id) items.set(`${c}\u0000${x.id}`, itemJson(x));
    const settings = {};
    for (const [k, v] of Object.entries(d.settings || {})) settings[k] = JSON.stringify(v);
    return { items, settings };
  }
  function trackChanges(d, before, now = new Date().toISOString()) {
    d.trackSince = d.trackSince || now;
    d.deleted = Array.isArray(d.deleted) ? d.deleted : [];
    d.settingsAt = d.settingsAt || {};
    const seen = new Set();
    for (const c of TRACKED)
      for (const x of Array.isArray(d[c]) ? d[c] : []) {
        if (!x?.id) continue;
        const k = `${c}\u0000${x.id}`;
        seen.add(k);
        if (before.items.get(k) !== itemJson(x)) x._at = now;
      }
    for (const k of before.items.keys())
      if (!seen.has(k)) {
        const [c, id] = k.split('\u0000');
        d.deleted.push({ c, id, at: now });
      }
    for (const k of new Set([...Object.keys(before.settings), ...Object.keys(d.settings || {})]))
      if (before.settings[k] !== JSON.stringify(d.settings?.[k])) d.settingsAt[k] = now;
    // One record per item (the latest), dropping old ones.
    const cutoff = new Date(Date.now() - DELETED_KEEP_DAYS * 86400000).toISOString();
    const last = new Map();
    for (const t of d.deleted) if (t.at >= cutoff && !(last.get(`${t.c}\u0000${t.id}`)?.at > t.at)) last.set(`${t.c}\u0000${t.id}`, t);
    d.deleted = [...last.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-DELETED_MAX);
  }

  // ---------- remembered folder (IndexedDB) ----------
  // Gives up after a few seconds instead of waiting forever (e.g. browser storage stuck).
  const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
  function idbOpen() {
    return withTimeout(
      new Promise((res, rej) => {
        const r = indexedDB.open('service-desk-hub', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
        r.onblocked = () => rej(new Error('Browser storage is busy'));
      }),
      5000,
      'Browser storage did not respond'
    );
  }
  async function idbGet(key) {
    const db = await idbOpen();
    return new Promise((res, rej) => {
      const q = db.transaction('kv').objectStore('kv').get(key);
      q.onsuccess = () => { res(q.result); db.close(); };
      q.onerror = () => { rej(q.error); db.close(); };
    });
  }
  async function idbDel(key) {
    const db = await idbOpen();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').delete(key);
      tx.oncomplete = () => { res(); db.close(); };
      tx.onerror = () => { rej(tx.error); db.close(); };
    });
  }
  async function idbSet(key, val) {
    const db = await idbOpen();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(val, key);
      tx.oncomplete = () => { res(); db.close(); };
      tx.onerror = () => { rej(tx.error); db.close(); };
    });
  }

  // ---------- file storage ----------
  async function readData() {
    // OneDrive can briefly leave a half-written file while syncing; retry before giving up.
    for (let attempt = 0; ; attempt++) {
      const file = await S.fileHandle.getFile();
      const text = await file.text();
      try {
        return { data: normalize(JSON.parse(text)), lastModified: file.lastModified };
      } catch {
        if (attempt >= 2) throw new Error(`${DATA_FILE} couldn't be read. It may still be syncing; try again in a moment. Nothing was changed.`);
        await sleep(700);
      }
    }
  }

  async function writeData(handle, data) {
    const w = await handle.createWritable();
    await w.write(JSON.stringify(data, null, 2));
    await w.close();
  }

  function applyData(data, lastModified) {
    S.data = data;
    setRegions(data.settings.regions);
    S.employees = data.employees;
    S.pto = data.pto;
    S.overrides = data.overrides;
    S.meetings = data.meetings;
    S.splits = data.splits;
    S.lastModified = lastModified;
  }

  // ---------- conflict copies ----------
  // OneDrive saves the losing side of a sync conflict as e.g. "data-LAPTOP123.json".
  // Any open page merges such a copy back into data.json and deletes it. Copies
  // saved before change tracking existed can't be merged safely; those stay and
  // the Admin tab lists them for a person to sort out.
  const CONFLICT_RE = /^data.*\.json$/i;
  const SWAP_RE = /\.crswap$/i; // Edge/Chrome's temporary save file, left behind if a save is cut off
  const SETTLE_MS = 15000; // leave a copy alone until OneDrive has finished writing it
  const SWAP_MAX_AGE = 5 * 60000;
  const touched = (x) => x._at || [x.updatedAt, x.decidedAt, x.setAt, x.createdAt].filter((s) => typeof s === 'string').sort().pop() || '';

  // Folds a conflict copy (raw JSON) into d. For an item both have, the one
  // changed more recently wins. An item only in the copy is added, unless
  // data.json deleted it later. A delete in the copy removes the item unless
  // data.json changed it afterwards.
  function mergeCopy(d, c) {
    const out = { added: 0, updated: 0, removed: 0 };
    const tomb = new Map();
    for (const t of [...(d.deleted || []), ...(Array.isArray(c.deleted) ? c.deleted : [])]) {
      if (!t || !TRACKED.includes(t.c) || !t.id || typeof t.at !== 'string') continue;
      const k = `${t.c}\u0000${t.id}`;
      if (!tomb.has(k) || tomb.get(k) < t.at) tomb.set(k, t.at);
    }
    const since = [d.trackSince, c.trackSince].filter(Boolean).sort().pop();
    const dead = (col, x) => {
      const at = tomb.get(`${col}\u0000${x.id}`);
      return !!at && at >= touched(x);
    };
    for (const col of TRACKED) {
      const mine = Array.isArray(d[col]) ? d[col] : (d[col] = []);
      const idx = new Map(mine.map((x, i) => [x?.id, i]));
      for (const x of Array.isArray(c[col]) ? c[col] : []) {
        if (!x?.id || dead(col, x)) continue;
        if (idx.has(x.id)) {
          if (touched(x) > touched(mine[idx.get(x.id)])) {
            mine[idx.get(x.id)] = x;
            out.updated++;
          }
        } else if (touched(x) >= since) {
          mine.push(x);
          idx.set(x.id, mine.length - 1);
          out.added++;
        }
      }
      d[col] = mine.filter((x) => {
        if (!x?.id || !dead(col, x)) return true;
        out.removed++;
        return false;
      });
    }
    d.deleted = [...tomb].map(([k, at]) => {
      const [col, id] = k.split('\u0000');
      return { c: col, id, at };
    }).sort((a, b) => a.at.localeCompare(b.at));
    // Settings: whichever side changed each one last.
    d.settingsAt = d.settingsAt || {};
    for (const [k, at] of Object.entries(c.settingsAt || {}))
      if (typeof at === 'string' && c.settings && k in c.settings && at > (d.settingsAt[k] || '')) {
        d.settings[k] = c.settings[k];
        d.settingsAt[k] = at;
        out.updated++;
      }
    // History is only ever added to: keep every entry from both, oldest first.
    const hist = new Map();
    for (const h of [...(d.history || []), ...(Array.isArray(c.history) ? c.history : [])])
      if (h && typeof h.at === 'string') hist.set(h.id || `${h.at}|${h.action}|${h.name}`, h);
    d.history = [...hist.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-HISTORY_MAX);
    return out;
  }

  async function scanConflicts() {
    const found = [];
    S.lastScan = Date.now();
    try {
      for await (const [name, h] of S.dir.entries()) {
        if (h.kind !== 'file') continue;
        if (SWAP_RE.test(name)) {
          // A leftover temporary save file. Fresh ones belong to a save happening right now.
          try {
            const f = await h.getFile();
            if (!S.saving && Date.now() - f.lastModified > SWAP_MAX_AGE) await S.dir.removeEntry(name);
          } catch {
            /* in use or already gone */
          }
        } else if (name !== DATA_FILE && CONFLICT_RE.test(name)) found.push({ name, h });
      }
    } catch {
      /* listing isn't essential */
    }
    const left = [];
    for (const x of found.sort((a, b) => a.name.localeCompare(b.name))) if (!(await mergeConflict(x.name, x.h))) left.push(x.name);
    S.conflicts = left;
  }

  // Merges one copy and deletes it. False if it has to stay (still syncing, unreadable, or too old to merge).
  async function mergeConflict(name, h) {
    if (S.saving) return false;
    let copy;
    try {
      const f = await h.getFile();
      if (Date.now() - f.lastModified < SETTLE_MS) return false;
      copy = JSON.parse(await f.text());
    } catch {
      return false;
    }
    if (!copy || typeof copy !== 'object' || !copy.trackSince) return false; // from before change tracking
    let res;
    const ok = await mutate((d) => {
      res = mergeCopy(d, copy);
      logEvent(d, 'merge', null, 'Merged a OneDrive conflict copy', `${name} · ${res.added} added, ${res.updated} updated, ${res.removed} removed`, 'Automatic');
    });
    if (!ok) return false;
    try {
      await S.dir.removeEntry(name);
    } catch (e) {
      if (e?.name !== 'NotFoundError') return false; // another PC may have merged and deleted it first
    }
    const n = res.added + res.updated + res.removed;
    if (S.admin) toast(n ? `Merged ${name} into ${DATA_FILE} (${n} change${n === 1 ? '' : 's'}) and deleted the copy` : `Deleted ${name}: nothing in it was missing from ${DATA_FILE}`);
    return true;
  }

  async function reload(force = false) {
    const file = await S.fileHandle.getFile();
    // Even when data.json hasn't changed, look for new conflict copies every 30 seconds.
    if (!force && file.lastModified === S.lastModified) {
      if (Date.now() - (S.lastScan || 0) > 30000) {
        await scanConflicts();
        if (currentTab() === 'admin') renderAdmin();
      }
      return;
    }
    const { data, lastModified } = await readData();
    applyData(data, lastModified);
    await scanConflicts();
    renderAll();
  }

  function friendly(e) {
    if (e?.name === 'NotAllowedError') return 'Permission to edit the folder was lost. Reload the page and reconnect.';
    if (e?.name === 'NotFoundError') return `${DATA_FILE} was moved or deleted. Reload the page and reconnect.`;
    if (e?.name === 'NoModificationAllowedError' || e?.name === 'InvalidStateError') return `${DATA_FILE} is busy (maybe syncing). Try again in a moment.`;
    return e?.message || 'Something went wrong';
  }

  // Read the latest file, apply one change to it, save. Re-reading right before
  // saving means we only ever overwrite what's actually on disk, not a stale copy.
  async function mutate(fn, okMsg) {
    if (S.saving) return false;
    S.saving = true;
    try {
      const { data } = await readData();
      const before = trackSnapshot(data);
      await fn(data);
      trackChanges(data, before);
      data.updatedAt = new Date().toISOString();
      await writeData(S.fileHandle, data);
      const file = await S.fileHandle.getFile();
      applyData(data, file.lastModified);
      renderAll();
      if (okMsg) toast(okMsg);
      return true;
    } catch (e) {
      toast(friendly(e), true);
      return false;
    } finally {
      S.saving = false;
    }
  }

  // ---------- connecting to the folder ----------
  function setConnected(on) {
    document.body.classList.toggle('disconnected', !on);
  }

  function showConnect(state, dir) {
    setConnected(false);
    const box = $('#connect-body');
    const want = S.pendingExpected || knownFolder();
    const folderNote = `<p class="muted small">Pick the team's <b>${esc(want)}</b> folder in OneDrive (synced from your Teams channel). That's where the shared <code>data.json</code> lives.</p>`;
    if (state === 'wrongfolder') {
      box.innerHTML = `<h2>That's not the team folder</h2>
        <p class="muted">You picked <b>${esc(dir.name)}</b>. Service Desk Hub only works from the folder named <b>${esc(want)}</b>, so everyone saves to the same <code>${DATA_FILE}</code>.</p>
        <p class="muted small">Look for it under OneDrive in File Explorer. If you only see a copy such as “${esc(want)} 1”, ask your admin before using it.</p>
        <button class="btn primary block" id="btn-pick">Choose the ${esc(want)} folder</button>`;
    } else if (state === 'renamed') {
      // This folder has a data.json, but its name isn't the one saved in it: the folder
      // was renamed (an admin can accept the new name) or it's a copy (choose the real one).
      box.innerHTML = `<h2>Folder name doesn't match</h2>
        <p class="muted">You picked <b>${esc(dir.name)}</b>, but the team folder is set to <b>${esc(want)}</b>.</p>
        <p class="muted small">If you meant the team folder, choose it instead. If this is a copy (like “${esc(want)} 1”), don't use it.</p>
        <button class="btn primary block" id="btn-pick">Choose the ${esc(want)} folder</button>
        <form id="rename-ok-form" class="rename-ok" autocomplete="off">
          <p class="muted small"><b>Admin:</b> if the team folder was renamed to <b>${esc(dir.name)}</b>, enter the admin PIN to use it. Everyone else will need to pick it too.</p>
          <div class="pin-row">
            <input type="password" name="pin" placeholder="Admin PIN" required />
            <button class="btn ghost sm" type="submit">Use this folder</button>
          </div>
        </form>`;
    } else if (state === 'unsupported') {
      box.innerHTML = `<h2>Open this in Edge or Chrome</h2>
        <p class="muted">This page saves to a shared file in your Teams/OneDrive folder, which only Microsoft Edge and Google Chrome on a computer can do.</p>`;
    } else if (state === 'reconnect') {
      box.innerHTML = `<h2>Welcome back</h2>
        <p class="muted">Allow access to the <b>${esc(dir.name)}</b> folder again to load the team calendar.</p>
        <button class="btn primary block" id="btn-reconnect">Reconnect to “${esc(dir.name)}”</button>
        <button class="btn ghost block" id="btn-pick">Choose a different folder</button>`;
    } else if (state === 'nofile') {
      // No "create" here on purpose: a new data.json would split the team's data in two.
      box.innerHTML = `<h2>${DATA_FILE} isn't here yet</h2>
        <p class="muted">There's no <code>${DATA_FILE}</code> in <b>${esc(dir.name)}</b> on this PC. OneDrive is usually still downloading it: check that OneDrive is running and the folder is set to <b>Always keep on this device</b>, then try again.</p>
        <p class="muted small">If it's still missing, tell your admin. Don't create a new one: they can restore it from the folder's version history.</p>
        <button class="btn primary block" id="btn-retry">Try again</button>
        <button class="btn ghost block" id="btn-pick">Choose a different folder</button>`;
      S.pendingDir = dir;
    } else {
      box.innerHTML = `<h2>Connect to your team's folder</h2>
        ${folderNote}
        <button class="btn primary block" id="btn-pick">Choose folder</button>
        <p class="muted small">Your browser will ask to let this page view and edit files in that folder. Choose <b>Allow on every visit</b> if it's offered so you won't be asked again.</p>`;
    }
  }

  async function connect(dir) {
    S.pendingExpected = null;
    let fh;
    try {
      fh = await dir.getFileHandle(DATA_FILE);
    } catch (e) {
      if (e.name !== 'NotFoundError') throw e;
      // No data.json: "still downloading" only makes sense in a folder with the team folder's name.
      return showConnect(sameFolder(dir.name, knownFolder()) ? 'nofile' : 'wrongfolder', dir);
    }
    // The folder must have the name saved in its own data.json.
    let expected = knownFolder();
    try {
      expected = JSON.parse(await (await fh.getFile()).text())?.settings?.folderName || FOLDER_NAME;
    } catch {
      /* can't read it right now (e.g. still syncing): go by the last known name */
    }
    if (!sameFolder(dir.name, expected)) {
      Object.assign(S, { pendingDir: dir, pendingFh: fh, pendingExpected: expected });
      return showConnect('renamed', dir);
    }
    await finishConnect(dir, fh);
  }
  async function finishConnect(dir, fh) {
    S.dir = dir;
    S.fileHandle = fh;
    await reload(true);
    localStorage.setItem('sdh-folder-name', teamFolder());
    try {
      await idbSet('dir', dir);
    } catch {
      /* remembering the folder is a convenience only */
    }
    setConnected(true);
  }

  async function pickFolder() {
    let dir;
    try {
      dir = await window.showDirectoryPicker({ id: 'service-desk-hub', mode: 'readwrite' });
    } catch (e) {
      if (e.name !== 'AbortError') toast(friendly(e), true);
      return;
    }
    try {
      await connect(dir);
    } catch (e) {
      toast(friendly(e), true);
    }
  }

  // ---------- UI helpers ----------
  function toast(msg, err = false) {
    const el = document.createElement('div');
    el.className = 'toast' + (err === 'warn' ? ' warn' : err ? ' err' : '');
    el.textContent = msg;
    $('#toasts').append(el);
    setTimeout(() => el.remove(), err === 'warn' ? 8000 : 3600);
  }

  // A message with just an OK button.
  function noticeBox(title, msg) {
    const dlg = $('#notice-dialog');
    $('#notice-title').textContent = title;
    $('#notice-msg').textContent = msg;
    dlg.showModal();
    return new Promise((resolve) => dlg.addEventListener('close', resolve, { once: true }));
  }
  function confirmBox(title, msg, okLabel = 'Confirm') {
    const dlg = $('#confirm-dialog');
    $('#confirm-title').textContent = title;
    $('#confirm-msg').textContent = msg;
    $('button[value="ok"]', dlg).textContent = okLabel;
    dlg.returnValue = '';
    dlg.showModal();
    return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
  }

  // Signed-in role for this browser tab: 'admin', 'supervisor' or null.
  // S.admin stays true for both, meaning "can approve PTO and adjust hours";
  // isAdmin() is for the things only the admin can do.
  function setRole(role, supId = null) {
    S.role = role;
    S.supId = role === 'supervisor' ? supId : null;
    S.admin = !!role;
    if (role !== 'admin') S.adminKey = null;
    document.body.classList.toggle('is-supervisor', role === 'supervisor');
    if (role) sessionStorage.setItem('sdh-role', JSON.stringify({ role, supId: S.supId }));
    else sessionStorage.removeItem('sdh-role');
  }
  function isAdmin() {
    return S.role === 'admin';
  }

  // ---------- PIN crypto ----------
  // Supervisor PINs are stored twice: a salted PBKDF2 hash to check sign-ins, and
  // an AES copy encrypted with a key derived from the admin PIN so only the admin
  // can reveal it. Nothing in data.json is readable as a PIN.
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const randomSalt = () => b64(crypto.getRandomValues(new Uint8Array(16)));
  const ITER = 150000;

  async function pbkdf2(pin, saltB64) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
    return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: unb64(saltB64), iterations: ITER, hash: 'SHA-256' }, base, 256));
  }
  async function hashPin(pin) {
    const salt = randomSalt();
    return { salt, hash: await pbkdf2(pin, salt) };
  }
  async function checkPin(pin, rec) {
    return !!(rec?.salt && rec?.hash) && (await pbkdf2(pin, rec.salt)) === rec.hash;
  }
  async function adminKeyFrom(pin, saltB64) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: unb64(saltB64), iterations: ITER, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  async function encryptPin(pin, key) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(pin));
    return { iv: b64(iv), data: b64(data) };
  }
  async function decryptPin(enc, key) {
    const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(enc.iv) }, key, unb64(enc.data));
    return new TextDecoder().decode(buf);
  }
  async function ensureKeySalt() {
    if (!S.data.settings.keySalt) {
      const salt = randomSalt();
      await mutate((d) => { if (!d.settings.keySalt) d.settings.keySalt = salt; });
    }
    return S.data.settings.keySalt;
  }
  async function isAdminPin(pin) {
    const expected = S.data.settings.adminPinHash || (await sha256(DEFAULT_PIN));
    return (await sha256(pin)) === expected;
  }
  // The admin's encryption key lives only in memory. After a page reload it's
  // gone, so ask for the admin PIN again before showing or setting a PIN.
  async function ensureAdminKey() {
    if (S.adminKey) return S.adminKey;
    if (!isAdmin()) return null;
    return askAdminPin();
  }
  function askAdminPin() {
    const dlg = $('#pin-prompt');
    const f = $('#pin-prompt-form');
    f.reset();
    dlg.showModal();
    f.elements.pp.focus();
    return new Promise((resolve) => {
      let done = false;
      f.onsubmit = async (ev) => {
        ev.preventDefault();
        const pin = f.elements.pp.value;
        if (!(await isAdminPin(pin))) {
          toast('Incorrect admin PIN', true);
          return f.elements.pp.select();
        }
        S.adminKey = await adminKeyFrom(pin, await ensureKeySalt());
        done = true;
        dlg.close();
        resolve(S.adminKey);
      };
      dlg.addEventListener('close', () => { if (!done) resolve(null); }, { once: true });
    });
  }

  function avatar(e, cls = '') {
    return `<span class="avatar ${cls}" style="--c:${e.color}">${esc(initials(e.name))}</span>`;
  }

  function personRow(e, right, sub) {
    return `<div class="person">
      ${avatar(e)}
      <div class="person-main"><div class="person-name">${esc(e.name)}</div><div class="person-sub">${sub ?? esc(e.role || '')}</div></div>
      ${right || ''}
    </div>`;
  }

  // ---------- routing ----------
  function currentTab() {
    const t = location.hash.slice(1);
    if (t === 'qa') return S.admin ? 'qa' : 'home'; // QA: admins and supervisors only
    return ['home', 'pto', 'notes', 'admin'].includes(t) ? t : 'home';
  }
  function showTab() {
    $('#qa-tab').hidden = !S.admin;
    $('#admin-tab').hidden = !S.admin;
    const tab = currentTab();
    $$('.tab').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
    $$('.view').forEach((v) => (v.hidden = v.id !== 'view-' + tab));
  }

  // ---------- render ----------
  // The paging link with MSGID set to a pager number.
  function pagingLink(pager) {
    const url = S.data?.settings.pagingUrl || '';
    if (!url) return '';
    if (/([?&]MSGID=)[^&#]*/i.test(url)) return url.replace(/([?&]MSGID=)[^&#]*/i, `$1${encodeURIComponent(pager)}`);
    return `${url}${url.includes('?') ? '&' : '?'}MSGID=${encodeURIComponent(pager)}`;
  }

  function renderAll() {
    if (!S.data) return;
    // The pager button on Home shows once the admin has saved a paging link.
    $('#pager-btn').hidden = !S.data.settings.pagingUrl;
    // A supervisor signed in on this tab loses access if the admin removes it.
    if (S.role === 'supervisor' && !S.employees.some((e) => e.id === S.supId && e.supervisor)) {
      setRole(null);
      toast('Your supervisor access was removed', true);
    }
    renderTopbar();
    showTab();
    renderNotes();
    renderQa();
    renderHome();
    renderCalendar();
    renderPtoForm();
    renderPtoList();
    renderAdmin();
  }

  function renderTopbar() {
    const pending = S.pto.filter((p) => p.status === 'pending' || needsReview(p)).length;
    const badge = $('#pending-badge');
    badge.hidden = !S.admin || !pending;
    badge.textContent = pending;
    const synced = S.data.updatedAt ? new Date(S.data.updatedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    // Data folder name sits in the footer at the bottom of the page.
    $('#site-foot').innerHTML = `<span class="sync" title="Saving to ${esc(S.dir?.name || '')}/${DATA_FILE}${synced ? ' · last change ' + esc(synced) : ''}"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/></svg>${esc(S.dir?.name || '')}</span>`;
    // Login, or the signed-in person's name with the Sign out menu.
    $('#login-btn').hidden = !!S.role;
    $('#user-menu').hidden = !S.role;
    if (!S.role) closeUserMenu();
    const who = S.role ? actorName() : '';
    // A blank admin name leaves just the Admin badge.
    $('#user-role').textContent = isAdmin() ? 'Admin' : 'Supervisor';
    const named = S.role === 'supervisor' || !!adminName();
    $('#user-name').textContent = named ? firstName(who) : '';
    $('#user-name').hidden = !named;
    $('#user-btn').title = S.role ? `Signed in as ${who} (${isAdmin() ? 'admin' : 'supervisor'})` : '';
  }
  function closeUserMenu() {
    $('#user-pop').hidden = true;
    $('#user-btn').setAttribute('aria-expanded', 'false');
  }

  // ---------- Notes: meeting notes, announcements and reminders ----------
  // Each note has a type, shown as a tag. With no title, a meeting is "Team meeting";
  // an announcement or reminder shows the start of its text instead.
  const NOTE_KINDS = {
    meeting: { label: 'Meeting', title: 'Team meeting', hint: 'Team meeting' },
    announcement: { label: 'Announcement', title: '', hint: 'e.g. New laptops arriving' },
    reminder: { label: 'Reminder', title: '', hint: 'e.g. Timecards due Friday' },
  };
  const noteKind = (n) => NOTE_KINDS[n.kind] || NOTE_KINDS.meeting;
  function noteTitle(n) {
    if (n.title) return n.title;
    if (noteKind(n).title) return noteKind(n).title;
    const s = (n.body || '').replace(/\s+/g, ' ').trim();
    return s.length > 70 ? s.slice(0, 70).trimEnd() + '…' : s || noteKind(n).label;
  }
  function adminName() {
    return (S.data?.settings.adminName || '').trim();
  }
  function noteAuthor() {
    return S.role === 'supervisor' ? emp(S.supId)?.name || 'Supervisor' : adminName() || 'Admin';
  }
  // Who's signed in, for "Approved by …", "Set by …" and notes.
  const actorName = () => noteAuthor();
  const stamp = () => ({ setBy: actorName(), setAt: new Date().toISOString() });
  // Saved before the admin had a name, it says "Admin": show the name now.
  // First name only, e.g. "Approved by Corey".
  function whoLabel(name) {
    const full = name === 'Admin' && adminName() ? adminName() : name || '';
    return full ? firstName(full) : '';
  }
  function authorLabel(n) {
    return n.author ? whoLabel(n.author) : '';
  }
  // "Approved by Corey Williams · Nov 23"
  function byLine(verb, name, iso) {
    if (!name) return '';
    const when = iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
    return `${verb} by ${whoLabel(name)}${when ? ` · ${when}` : ''}`;
  }
  function relDay(ds) {
    const n = daysBetween(ymd(new Date()), ds) - 1;
    if (n === 0) return 'Today';
    if (n === -1) return 'Yesterday';
    if (n === 1) return 'Tomorrow';
    return n < 0 ? `${-n} days ago` : `in ${n} days`;
  }
  function renderNotes() {
    if (!S.data) return;
    $('#note-form').hidden = !S.admin;
    const all = [...S.data.notes].sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || '').localeCompare(a.createdAt || ''));
    S.notesOpen = S.notesOpen || new Set(all.slice(0, 1).map((n) => n.id)); // newest starts open
    $('#notes-search-wrap').hidden = !all.length;
    // Search: every word must appear somewhere in the note (type, title, text or date).
    const terms = (S.noteQuery || '').toLowerCase().split(/\s+/).filter(Boolean);
    const whenText = (n) => fmtDate(n.date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    const notes = terms.length
      ? all.filter((n) => {
          const hay = `${noteKind(n).label} ${noteTitle(n)} ${n.body || ''} ${whenText(n)} ${n.date}`.toLowerCase();
          return terms.every((t) => hay.includes(t));
        })
      : all;
    // Only shown while searching: "2 of 9 notes match".
    $('#notes-sub').hidden = !terms.length || !all.length;
    $('#notes-sub').textContent = `${notes.length} of ${all.length} note${all.length === 1 ? '' : 's'} match`;
    $('#notes-expand').hidden = $('#notes-collapse').hidden = notes.length < 2 || !!terms.length;
    if (!all.length) {
      $('#notes-timeline').innerHTML = `<div class="empty-big">No notes yet.${S.admin ? ' Add the first one above.' : ''}</div>`;
      return;
    }
    if (!notes.length) {
      $('#notes-timeline').innerHTML = `<div class="empty-big">No notes mention “${esc(S.noteQuery.trim())}”.</div>`;
      return;
    }
    let lastYear = String(new Date().getFullYear());
    $('#notes-timeline').innerHTML = notes
      .map((n) => {
        // While searching, every match is shown open with the words highlighted.
        const open = terms.length ? true : S.notesOpen.has(n.id);
        const y = n.date.slice(0, 4);
        const yearMark = y !== lastYear ? `<div class="nt-year">${y}</div>` : '';
        lastYear = y;
        const when = fmtDate(n.date, { weekday: 'long', month: 'long', day: 'numeric', year: y === String(new Date().getFullYear()) ? undefined : 'numeric' });
        const edited = n.updatedAt && n.updatedAt !== n.createdAt ? ` · edited ${new Date(n.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : '';
        return `${yearMark}<article class="nt-item${open ? ' open' : ''}${S.noteEditing === n.id ? ' editing' : ''}" data-note="${esc(n.id)}">
          <span class="nt-dot"></span>
          <button type="button" class="nt-head" data-note-toggle="${esc(n.id)}" aria-expanded="${open}">
            <span class="nt-when"><b>${esc(when)}</b><span class="muted small">${esc(relDay(n.date))}</span></span>
            <span class="nt-title"><span class="tag nk nk-${esc(n.kind)}">${esc(noteKind(n).label)}</span>${markTerms(esc(noteTitle(n)), terms)}</span>
            <svg class="nt-chev" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M6 9l6 6 6-6"/></svg>
          </button>
          ${open ? `<div class="nt-body">
            <div class="nt-text nt-rich">${markTerms(noteHtml(n), terms)}</div>
            <div class="nt-meta"><span class="muted small">${n.author ? `Added by ${esc(authorLabel(n))}` : ''}${esc(edited)}</span>${S.admin ? `<span><button type="button" class="btn ghost xs" data-note-edit="${esc(n.id)}">Edit</button> <button type="button" class="btn ghost xs danger-text" data-note-del="${esc(n.id)}">Delete</button></span>` : ''}</div>
          </div>` : ''}
        </article>`;
      })
      .join('');
  }
  // Wraps search words in <mark>, only inside text (never inside tags or links' addresses).
  function markTerms(html, terms) {
    if (!terms?.length) return html;
    const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
    const box = document.createElement('div');
    box.innerHTML = html;
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const t of nodes) {
      if (!re.test(t.data)) continue;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      t.data.split(re).forEach((part, i) => {
        if (!part) return;
        if (i % 2) {
          const m = document.createElement('mark');
          m.textContent = part;
          frag.append(m);
        } else frag.append(part);
      });
      t.replaceWith(frag);
    }
    return box.innerHTML;
  }
  // Brings a form into view just below the pinned top bar (so the bar doesn't cover
  // its heading). Doesn't move the page if the top of the form is already showing.
  function scrollToForm(el) {
    const bar = $('.topbar');
    const barH = bar && getComputedStyle(bar).position === 'sticky' ? bar.getBoundingClientRect().height : 0;
    const top = el.getBoundingClientRect().top;
    if (top >= barH && top < innerHeight - 80) return;
    window.scrollTo({ top: Math.max(0, scrollY + top - barH - 12), behavior: 'smooth' });
  }  function resetNoteForm() {
    const f = $('#note-form');
    S.noteEditing = null;
    f.reset();
    $('#note-editor').innerHTML = '';
    f.noteDate.value = ymd(new Date());
    f.noteKind.value = 'meeting';
    f.noteTitle.placeholder = NOTE_KINDS.meeting.hint;
    $('#note-form-title').textContent = 'Create Note';
    $('#note-save').textContent = 'Save note';
    $('#note-cancel').hidden = $('#note-delete').hidden = true;
  }
  function editNote(id) {
    const n = S.data.notes.find((x) => x.id === id);
    if (!n) return;
    const f = $('#note-form');
    S.noteEditing = id;
    f.noteDate.value = n.date;
    f.noteTitle.value = n.title || '';
    f.noteKind.value = n.kind;
    f.noteTitle.placeholder = noteKind(n).hint;
    $('#note-editor').innerHTML = noteHtml(n);
    $('#note-form-title').textContent = 'Edit Note';
    $('#note-save').textContent = 'Save changes';
    $('#note-cancel').hidden = $('#note-delete').hidden = false;
    renderNotes();
    scrollToForm(f);
    $('#note-editor').focus();
  }

  // ---------- QA: call quality reviews (admins and supervisors only) ----------
  // Each category is rated Needs Work / Acceptable / Excellent (saved as 1–3), or N/A (0)
  // when it didn't come up. Overall is worked out from the other ratings (not picked).
  // Only the words are shown, never the numbers.
  const QA_CATS = [
    { key: 'greeting', label: 'Greeting & Verification', hint: 'Professional greeting, used their name, verified identity before account changes or password resets' },
    { key: 'communication', label: 'Communication', hint: 'Tone, empathy, active listening, clear plain-language explanations' },
    { key: 'troubleshooting', label: 'Troubleshooting', hint: 'Asked the right questions, accurate fix, used the knowledge base' },
    { key: 'documentation', label: 'Documentation', hint: 'Ticket notes complete, correct category and priority, steps taken recorded' },
    { key: 'callHandling', label: 'Call Handling', hint: 'Hold and transfer etiquette, kept control of the call, reasonable handle time' },
    { key: 'resolution', label: 'Ownership & Resolution', hint: 'Resolved or escalated correctly, set expectations, confirmed the fix before closing' },
    { key: 'overall', label: 'Overall Score', hint: 'Worked out from the ratings above (N/A areas are left out)', auto: true },
  ];
  const QA_SCORES = { 0: 'N/A', 1: 'Needs Work', 2: 'Acceptable', 3: 'Excellent' };
  const qaName = (q) => emp(q.employeeId)?.name || q.employeeName || 'Removed person';
  const qaPerson = (q) => emp(q.employeeId) || { name: qaName(q), color: '#94a3b8' };
  const qaScoreTag = (n) => `<span class="tag qs qs-${n}">${QA_SCORES[n] || 'N/A'}</span>`;
  // Average of the rated (not N/A) values, e.g. 2.4, or null. Shown as the nearest rating word.
  const qaMean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
  const qaRound = (avg) => (avg == null ? 0 : avg >= 2.5 ? 3 : avg >= 1.5 ? 2 : 1);
  // Overall: the average of the area ratings, rounded to the nearest word.
  const qaOverall = (scores) => qaRound(qaMean(QA_CATS.filter((c) => !c.auto).map((c) => +scores?.[c.key] || 0).filter(Boolean)));
  const qaScore = (q, key) => (key === 'overall' ? qaOverall(q.scores) || +q.scores?.overall || 0 : +q.scores?.[key] || 0);
  function qaAvg(list, key) {
    return qaMean(list.map((q) => qaScore(q, key)).filter(Boolean));
  }
  const qaAvgTag = (avg) => qaScoreTag(qaRound(avg));
  // Only a Needs Work overall has to be reviewed with the team member.
  const qaNeedsReview = (q) => qaScore(q, 'overall') === 1;
  // The review with the team member moves through steps, each with an optional comment.
  const QA_STAGES = {
    initiated: { label: 'Review initiated', tag: 'pending', placeholder: 'e.g. Sent them the QA and set up a time on Thursday' },
    pending: { label: 'Pending response', tag: 'pending', placeholder: "e.g. Waiting on them to listen to the recording, or to reply" },
    reviewed: { label: 'Reviewed', tag: 'approved', placeholder: 'What they said, questions they had, what they agreed to work on' },
  };
  const QA_STAGE_KEYS = Object.keys(QA_STAGES);
  const qaSteps = (q) => (Array.isArray(q.steps) ? q.steps : []);
  const qaStage = (q) => qaSteps(q).at(-1)?.stage || '';
  const qaReviewDue = (q) => qaNeedsReview(q) && qaStage(q) !== 'reviewed';
  // The status shown on a Needs Work QA: Review needed, then whichever step it's on.
  function qaStageTag(q) {
    const s = QA_STAGES[qaStage(q)];
    return s ? `<span class="tag ${s.tag} qa-todo">${esc(s.label)}</span>` : '<span class="tag pending qa-todo">Review needed</span>';
  }
  // Older versions only had a "Reviewed" tick with notes; those become a Reviewed step.
  function normQaSteps(q) {
    const steps = (Array.isArray(q.steps) ? q.steps : [])
      .filter((s) => s && QA_STAGES[s.stage])
      .map((s) => ({ stage: s.stage, note: String(s.note || '').slice(0, 2000), by: String(s.by || '').slice(0, 60), at: String(s.at || ''), ...(s.edited ? { edited: String(s.edited), editedBy: String(s.editedBy || '').slice(0, 60) } : {}) }));
    if (q.reviewed && steps.at(-1)?.stage !== 'reviewed') steps.push({ stage: 'reviewed', note: steps.length ? '' : String(q.reviewNotes || '').slice(0, 2000), by: String(q.reviewedBy || '').slice(0, 60), at: String(q.reviewedAt || '') });
    return steps;
  }
  // The form's Overall Score, updated as ratings are picked.
  function updateQaOverall() {
    const f = $('#qa-form');
    const scores = {};
    for (const c of QA_CATS) if (!c.auto) scores[c.key] = +(f.querySelector(`input[name="qs-${c.key}"]:checked`)?.value || 0);
    const n = qaOverall(scores);
    $('#qa-overall-out').innerHTML = n ? qaScoreTag(n) : '<span class="muted small">Rate at least one area above</span>';
    // Only Needs Work has to be reviewed with the team member (tracked with Update review).
    $('#qa-reviewed-row').hidden = n !== 1;
  }
  // Who can be picked as "Completed By": the admin and every supervisor.
  function qaReviewers() {
    return [...new Set([adminName() || 'Admin', ...S.employees.filter((e) => e.supervisor).map((e) => e.name)])];
  }
  // People grouped by region, for the person pickers.
  function qaPeopleOptions(extra = []) {
    let opts = '';
    for (const r of regionTabs()) {
      const list = S.employees.filter((e) => regionOf(e) === r);
      if (list.length) opts += `<optgroup label="${esc(regionLabel(r))}">${list.map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('')}</optgroup>`;
    }
    if (extra.length) opts += `<optgroup label="No longer on the team">${extra.map((q) => `<option value="${esc(q.employeeId)}">${esc(qaName(q))}</option>`).join('')}</optgroup>`;
    return opts;
  }
  const qaText = (s) => esc(s || '').replace(/\n/g, '<br>');
  const qaLinkOk = (u) => /^https?:\/\/\S+$/i.test(u || '');

  // The category rows in the form are built once.
  function buildQaCats() {
    $('#qa-cats').innerHTML = QA_CATS.map((c) => `<div class="qa-cat${c.auto ? ' overall' : ''}">
        <div class="qa-cat-head">
          <div class="qa-cat-label"><b>${esc(c.label)}</b><span class="muted small">${esc(c.hint)}</span></div>
          ${c.auto ? `<div class="qa-auto" id="qa-overall-out" aria-live="polite"></div>` : `<div class="qa-scale" role="radiogroup" aria-label="${esc(c.label)}">
            ${[0, 1, 2, 3].map((n) => `<label class="qs-${n}"><input type="radio" name="qs-${c.key}" value="${n}" /><span>${QA_SCORES[n]}</span></label>`).join('')}
          </div>`}
        </div>
        <textarea name="qc-${c.key}" rows="2" maxlength="1000" placeholder="Comments" aria-label="${esc(c.label)} comments"></textarea>
      </div>`).join('');
  }

  function openQaForm(id = null) {
    if (!S.admin) return;
    const f = $('#qa-form');
    const q = id ? S.data.qa.find((x) => x.id === id) : null;
    if (id && !q) return;
    S.qaEditing = id;
    f.reset();
    f.qaEmp.innerHTML = `<option value="" disabled>Choose a person…</option>` + qaPeopleOptions(q && !emp(q.employeeId) ? [q] : []);
    f.qaEmp.value = q ? q.employeeId : S.employees.some((e) => e.id === S.qaFilter) ? S.qaFilter : '';
    const me = actorName();
    const by = qaReviewers();
    if (!by.includes(me)) by.unshift(me);
    if (q?.reviewer && !by.includes(q.reviewer)) by.push(q.reviewer);
    f.qaBy.innerHTML = by.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    f.qaBy.value = q ? q.reviewer : me;
    f.qaIncident.value = q?.incident || '';
    f.qaDate.value = q?.date || ymd(new Date());
    f.qaLink.value = q?.recording || '';
    for (const c of QA_CATS) {
      if (c.auto) { f.elements['qc-' + c.key].value = q?.comments?.[c.key] || ''; continue; }
      const v = q ? +q.scores?.[c.key] || 0 : 0;
      const r = f.querySelector(`input[name="qs-${c.key}"][value="${v}"]`);
      if (r) r.checked = true;
      f.elements['qc-' + c.key].value = q?.comments?.[c.key] || '';
    }
    f.qaStrengths.value = q?.strengths || '';
    f.qaCoaching.value = q?.coaching || '';
    updateQaOverall();
    $('#qa-form-title').textContent = q ? `Edit QA · ${qaName(q)}` : 'New QA';
    $('#qa-save').textContent = q ? 'Save changes' : 'Save QA';
    $('#qa-delete').hidden = !q;
    f.hidden = false;
    $('#qa-new').hidden = true;
    renderQa();
    scrollToForm(f);
  }
  function closeQaForm() {
    S.qaEditing = null;
    $('#qa-form').hidden = true;
    $('#qa-new').hidden = false;
  }
  async function saveQa(f) {
    if (!S.admin) return;
    const id = S.qaEditing;
    const old = id ? S.data.qa.find((x) => x.id === id) : null;
    const employeeId = f.qaEmp.value;
    const person = S.employees.find((e) => e.id === employeeId);
    if (!person && !(old && old.employeeId === employeeId)) return toast('Pick the team member', true);
    const date = f.qaDate.value;
    if (!DATE_RE.test(date)) return toast('Pick the call date', true);
    const recording = f.qaLink.value.trim();
    if (recording && !qaLinkOk(recording)) return toast('The recording link should start with https://', true);
    const scores = {}, comments = {};
    for (const c of QA_CATS) {
      const v = +(f.querySelector(`input[name="qs-${c.key}"]:checked`)?.value || 0);
      if (!c.auto) scores[c.key] = v;
      const t = f.elements['qc-' + c.key].value.trim().slice(0, 1000);
      if (t) comments[c.key] = t;
    }
    scores.overall = qaOverall(scores);
    if (!scores.overall) return toast('Rate at least one area', true);
    const now = new Date().toISOString();
    const rec = {
      employeeId,
      employeeName: person?.name || old?.employeeName || '',
      reviewer: f.qaBy.value.slice(0, 60),
      incident: f.qaIncident.value.trim().slice(0, 40),
      date,
      recording: recording.slice(0, 2000),
      scores,
      comments,
      strengths: f.qaStrengths.value.trim().slice(0, 2000),
      coaching: f.qaCoaching.value.trim().slice(0, 2000),
    };
    const newId = uid();
    const ok = await mutate((d) => {
      d.qa = d.qa || [];
      if (id) Object.assign(findIn(d.qa, id, 'QA'), rec, { updatedAt: now });
      else d.qa.push({ id: newId, ...rec, steps: [], createdBy: actorName(), createdAt: now, updatedAt: now });
    }, id ? 'QA updated' : 'QA saved');
    if (ok) {
      S.qaOpen.add(id || newId);
      closeQaForm();
      renderQa();
    }
  }
  async function deleteQa(id) {
    const q = S.data.qa.find((x) => x.id === id);
    if (!q || !S.admin) return;
    if (!(await confirmBox('Delete QA?', `This removes the QA for ${qaName(q)} on ${fmtDate(q.date, { weekday: 'short', month: 'short', day: 'numeric' })}. It can't be undone here (OneDrive version history still has it).`, 'Delete'))) return;
    const ok = await mutate((d) => { d.qa = (d.qa || []).filter((x) => x.id !== id); }, 'QA deleted');
    if (ok && S.qaEditing === id) closeQaForm();
    if (ok) renderQa();
  }
  const qaDay = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');
  // Who added a step, when, and whether it was changed afterward.
  const qaStepMeta = (s) => [s.by ? whoLabel(s.by) : '', qaDay(s.at), s.edited ? `edited ${qaDay(s.edited)}${s.editedBy && s.editedBy !== s.by ? ` by ${whoLabel(s.editedBy)}` : ''}` : ''].filter(Boolean).join(' · ');
  // The steps so far, oldest first: status, who, when and the comment.
  function qaStepsHtml(q, terms = []) {
    return qaSteps(q).map((s) => {
      const st = QA_STAGES[s.stage];
      return `<li class="qa-step st-${esc(s.stage)}">
          <div class="qa-step-head"><span class="tag ${st.tag}">${esc(st.label)}</span><span class="muted small">${esc(qaStepMeta(s))}</span></div>
          ${s.note ? `<div class="qa-step-note">${markTerms(qaText(s.note), terms)}</div>` : ''}
        </li>`;
    }).join('');
  }
  // Keeps the old "reviewed" fields matching the last step, for anyone still on an older version of the site.
  function qaSyncReviewed(q) {
    const last = q.steps.at(-1);
    const done = last?.stage === 'reviewed';
    Object.assign(q, { reviewed: done, reviewedAt: done ? last.at : '', reviewedBy: done ? last.by : '', reviewNotes: done ? last.note : '' });
  }
  // "Update review": pick a step and write its comment. A step that's already saved
  // fills in its comment, and saving changes it; a new step is added.
  const qaStepFor = (q, stage) => qaSteps(q).findLast((s) => s.stage === stage);
  function updateQaReview(id) {
    const q = S.data.qa.find((x) => x.id === id);
    if (!q || !S.admin) return;
    S.qaReviewing = id;
    S.qaRevDrafts = {};
    const f = $('#qarev-form');
    f.reset();
    $('#qarev-sub').textContent = `${qaName(q)} · QA from ${fmtDate(q.date, { month: 'short', day: 'numeric', year: 'numeric' })}${q.incident ? ` · ${q.incident}` : ''}`;
    // Steps already saved get a check mark on their button.
    f.qarevStage.forEach((r) => r.closest('label').classList.toggle('has', !!qaStepFor(q, r.value)));
    // Start on the next step (or Reviewed, once it's done).
    const cur = QA_STAGE_KEYS.indexOf(qaStage(q));
    f.qarevStage.value = QA_STAGE_KEYS[Math.min(cur + 1, QA_STAGE_KEYS.length - 1)];
    S.qaRevStage = f.qarevStage.value;
    qaRevFill();
    $('#qarev-dialog').showModal();
    f.qarevNotes.focus();
  }
  // Shows the picked step's comment: what you typed for it in this pop-up, or what's saved.
  function qaRevFill() {
    const f = $('#qarev-form');
    const q = S.data.qa.find((x) => x.id === S.qaReviewing);
    const stage = f.qarevStage.value;
    const s = q && qaStepFor(q, stage);
    f.qarevNotes.value = S.qaRevDrafts[stage] ?? s?.note ?? '';
    f.qarevNotes.placeholder = QA_STAGES[stage]?.placeholder || '';
    $('#qarev-hint').textContent = s ? `Saved ${[s.by ? `by ${whoLabel(s.by)}` : '', qaDay(s.at)].filter(Boolean).join(' on ')}${s.edited ? `, edited ${qaDay(s.edited)}` : ''}. Saving updates this step.` : '';
  }
  function qaRevStageChanged() {
    const f = $('#qarev-form');
    if (S.qaRevStage) S.qaRevDrafts[S.qaRevStage] = f.qarevNotes.value;
    S.qaRevStage = f.qarevStage.value;
    qaRevFill();
  }
  async function saveQaReview(f) {
    const id = S.qaReviewing;
    if (!id || !S.admin) return;
    const stage = f.qarevStage.value;
    if (!QA_STAGES[stage]) return toast('Pick a status', true);
    const note = f.qarevNotes.value.trim().slice(0, 2000);
    const now = new Date().toISOString();
    const by = actorName();
    let added = false;
    const ok = await mutate((d) => {
      const q = findIn(d.qa || [], id, 'QA');
      q.steps = [...qaSteps(q)];
      const i = q.steps.findLastIndex((s) => s.stage === stage);
      if (i < 0) { q.steps.push({ stage, note, by, at: now }); added = true; }
      else if (q.steps[i].note !== note) q.steps[i] = { ...q.steps[i], note, edited: now, editedBy: by };
      qaSyncReviewed(q);
    }, '');
    if (ok) {
      toast(added ? `Review updated: ${QA_STAGES[stage].label}` : `${QA_STAGES[stage].label} comment saved`);
      S.qaReviewing = null;
      S.qaOpen.add(id);
      $('#qarev-dialog').close();
      renderQa();
    }
  }

  // ---------- QA email ----------
  // Opens the signed-in person's email app (e.g. Outlook) with the review written out
  // as readable text, addressed to the team member. Nothing is sent until they press Send.
  function qaEmailParts(q) {
    const e = emp(q.employeeId);
    const first = firstName(qaName(q));
    const when = fmtDate(q.date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    const rated = QA_CATS.filter((c) => !c.auto && qaScore(q, c.key));
    return {
      to: e?.email || '',
      subject: `QA review: ${qaName(q)}, ${fmtDate(q.date, { month: 'short', day: 'numeric', year: 'numeric' })}${q.incident ? ` (${q.incident})` : ''}`,
      first,
      when,
      rated,
      overall: QA_SCORES[qaScore(q, 'overall')] || 'N/A',
      followUp: qaReviewDue(q),
      signer: whoLabel(actorName()),
    };
  }
  // The comments from the Reviewed step(s): what was gone over with the team member.
  const qaRevNotes = (q) => qaSteps(q).filter((s) => s.stage === 'reviewed' && s.note).map((s) => s.note).join('\n\n');
  function qaEmailText(q) {
    const p = qaEmailParts(q);
    const L = [`Hi ${p.first},`, '', `Here is your QA review for the call on ${p.when}.`, ''];
    if (q.incident) L.push(`Incident: ${q.incident}`);
    L.push(`Completed by: ${q.reviewer || ''}`);
    if (qaLinkOk(q.recording)) L.push(`Call recording: ${q.recording}`);
    L.push('', `OVERALL: ${p.overall}`);
    if (q.comments?.overall) L.push(q.comments.overall);
    L.push('', 'RATINGS');
    for (const c of p.rated) {
      L.push(`- ${c.label}: ${QA_SCORES[qaScore(q, c.key)]}`);
      if (q.comments?.[c.key]) L.push(...q.comments[c.key].split('\n').map((s) => `    ${s}`));
    }
    if (q.strengths) L.push('', 'STRENGTHS', q.strengths);
    if (q.coaching) L.push('', 'COACHING / NEXT STEPS', q.coaching);
    if (qaRevNotes(q)) L.push('', 'NOTES FROM OUR REVIEW', qaRevNotes(q));
    if (p.followUp) L.push('', "Let's find a time to go over this review together.");
    L.push('', 'Thanks,', p.signer);
    return L.join('\r\n');
  }
  // The same review as a formatted table, for pasting into Outlook when it's too long for a link.
  function qaEmailHtml(q) {
    const p = qaEmailParts(q);
    const color = { 1: ['#fdecec', '#b91c1c'], 2: ['#fef3c7', '#b45309'], 3: ['#dcfce7', '#047857'] };
    const pill = (n) => `<span style="background:${color[n]?.[0] || '#f1f5f9'};color:${color[n]?.[1] || '#475569'};padding:2px 10px;border-radius:10px;font-weight:600">${esc(QA_SCORES[n] || 'N/A')}</span>`;
    const txt = (s) => esc(s || '').replace(/\n/g, '<br>');
    const cell = 'padding:6px 10px;border-bottom:1px solid #e2e8f0;vertical-align:top';
    return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1e293b">
      <p>Hi ${esc(p.first)},</p>
      <p>Here is your QA review for the call on ${esc(p.when)}.</p>
      <p>${q.incident ? `<b>Incident:</b> ${esc(q.incident)}<br>` : ''}<b>Completed by:</b> ${esc(q.reviewer || '')}${qaLinkOk(q.recording) ? `<br><b>Call recording:</b> <a href="${esc(q.recording)}">${esc(q.recording)}</a>` : ''}</p>
      <table style="border-collapse:collapse;border:1px solid #e2e8f0;min-width:420px">
        ${p.rated.map((c) => `<tr><td style="${cell};font-weight:600">${esc(c.label)}</td><td style="${cell}">${pill(qaScore(q, c.key))}</td><td style="${cell}">${txt(q.comments?.[c.key])}</td></tr>`).join('')}
        <tr style="background:#f8fafc"><td style="${cell};font-weight:700">Overall</td><td style="${cell}">${pill(qaScore(q, 'overall'))}</td><td style="${cell}">${txt(q.comments?.overall)}</td></tr>
      </table>
      ${q.strengths ? `<p><b>Strengths</b><br>${txt(q.strengths)}</p>` : ''}
      ${q.coaching ? `<p><b>Coaching / next steps</b><br>${txt(q.coaching)}</p>` : ''}
      ${qaRevNotes(q) ? `<p><b>Notes from our review</b><br>${txt(qaRevNotes(q))}</p>` : ''}
      ${p.followUp ? "<p>Let's find a time to go over this review together.</p>" : ''}
      <p>Thanks,<br>${esc(p.signer)}</p>
    </div>`;
  }
  async function emailQa(id) {
    const q = S.data.qa.find((x) => x.id === id);
    if (!q || !S.admin) return;
    const p = qaEmailParts(q);
    const text = qaEmailText(q);
    const link = (body) => `mailto:${encodeURIComponent(p.to)}?subject=${encodeURIComponent(p.subject)}${body ? `&body=${encodeURIComponent(body)}` : ''}`;
    let url = link(text);
    // Some email apps cut off long links. Then copy the review and paste it in instead.
    if (url.length > 1900) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([qaEmailHtml(q)], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]);
      } catch {
        await navigator.clipboard.writeText(text).catch(() => {});
      }
      // The email opens empty: the copied review already starts with "Hi …".
      url = link('');
      toast('The review is copied. Click in the email and press Ctrl+V to paste it.');
    } else if (!p.to) toast(`No email on file for ${qaName(q)}. Add it in Admin, or type it in the email.`, true);
    const a = document.createElement('a');
    a.href = url;
    a.click();
  }

  function renderQa() {
    if (!S.data) return;
    $('#qa-tab').hidden = !S.admin;
    if (!S.admin) {
      if (!$('#qa-form').hidden) closeQaForm();
      $('#qa-list').innerHTML = $('#qa-summary').innerHTML = '';
      return;
    }
    S.qaOpen = S.qaOpen || new Set();
    const all = [...(S.data.qa || [])].sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || '').localeCompare(a.createdAt || ''));
    // Person filter: everyone on the team, plus anyone removed who still has QAs.
    const gone = [...new Map(all.filter((q) => !S.employees.some((e) => e.id === q.employeeId)).map((q) => [q.employeeId, q])).values()];
    const sel = $('#qa-person');
    if (S.qaFilter && !S.employees.some((e) => e.id === S.qaFilter) && !gone.some((q) => q.employeeId === S.qaFilter)) S.qaFilter = '';
    sel.innerHTML = `<option value="">Everyone</option>` + qaPeopleOptions(gone);
    sel.value = S.qaFilter || '';
    // Search: every word must appear in the name, incident #, reviewer, date or any comment.
    const terms = (S.qaQuery || '').toLowerCase().split(/\s+/).filter(Boolean);
    const hay = (q) => [qaName(q), q.incident, q.reviewer, q.date, fmtDate(q.date, { month: 'long', day: 'numeric', year: 'numeric' }), q.strengths, q.coaching, ...qaSteps(q).map((s) => s.note), ...Object.values(q.comments || {})].join(' ').toLowerCase();
    const mine = S.qaFilter ? all.filter((q) => q.employeeId === S.qaFilter) : all;
    const list = terms.length ? mine.filter((q) => terms.every((t) => hay(q).includes(t))) : mine;
    $('#qa-sub').textContent = !all.length ? '' : list.length === all.length ? `${all.length} review${all.length === 1 ? '' : 's'}` : `Showing ${list.length} of ${all.length} reviews`;

    // One person picked: their averages, so trends are easy to spot.
    if (S.qaFilter && mine.length) {
      const last = mine[0];
      const notReviewed = mine.filter(qaReviewDue).length;
      $('#qa-summary').innerHTML = `<div class="qa-summary">
          <div class="qa-sum-head">${avatar(qaPerson(last))}<div><b>${esc(qaName(last))}</b><span class="muted small">${mine.length} QA${mine.length === 1 ? '' : 's'} · last on ${esc(fmtDate(last.date, { month: 'short', day: 'numeric', year: 'numeric' }))}${notReviewed ? ` · <span class="warn-text">${notReviewed} Needs Work not reviewed with them yet</span>` : ''}</span></div></div>
          <div class="qa-avgs">${QA_CATS.map((c) => `<div class="qa-avg${c.auto ? ' overall' : ''}"><span>${esc(c.label)}</span>${qaAvgTag(qaAvg(mine, c.key))}</div>`).join('')}</div>
        </div>`;
    } else $('#qa-summary').innerHTML = '';

    if (!all.length) {
      $('#qa-list').innerHTML = `<div class="empty-big">No QAs yet. Click <b>New QA</b> to add the first one.</div>`;
      return;
    }
    if (!list.length) {
      $('#qa-list').innerHTML = `<div class="empty-big">${terms.length ? `No QAs match “${esc(S.qaQuery.trim())}”.` : 'No QAs for this person yet.'}</div>`;
      return;
    }
    const thisYear = String(new Date().getFullYear());
    $('#qa-list').innerHTML = list
      .map((q) => {
        const open = terms.length ? true : S.qaOpen.has(q.id);
        const p = qaPerson(q);
        const when = fmtDate(q.date, { weekday: 'short', month: 'short', day: 'numeric', year: q.date.slice(0, 4) === thisYear ? undefined : 'numeric' });
        const edited = q.updatedAt && q.updatedAt !== q.createdAt ? ` · edited ${new Date(q.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : '';
        return `<article class="qa-item${open ? ' open' : ''}${S.qaEditing === q.id ? ' editing' : ''}">
          <button type="button" class="qa-head" data-qa-toggle="${esc(q.id)}" aria-expanded="${open}">
            ${avatar(p)}
            <span class="qa-who"><b>${markTerms(esc(qaName(q)), terms)}</b><span class="muted small">${esc(when)}${q.incident ? ` · ${markTerms(esc(q.incident), terms)}` : ''} · by ${markTerms(esc(whoLabel(q.reviewer) || q.reviewer || ''), terms)}</span></span>
            ${qaNeedsReview(q) ? qaStageTag(q) : ''}
            ${qaScoreTag(qaScore(q, 'overall'))}
            <svg class="nt-chev" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M6 9l6 6 6-6"/></svg>
          </button>
          ${open ? `<div class="qa-body">
            <div class="qa-meta">
              <span>Completed by <b>${esc(q.reviewer || '')}</b></span>
              ${q.incident ? `<span>Incident <b>${markTerms(esc(q.incident), terms)}</b></span>` : ''}
              ${qaLinkOk(q.recording) ? `<a href="${esc(q.recording)}" target="_blank" rel="noopener noreferrer">Call recording ↗</a>` : '<span class="muted">No recording link</span>'}
              ${qaNeedsReview(q) ? `<span class="${qaReviewDue(q) ? 'warn-text' : 'ok-text'}">${qaReviewDue(q) ? 'Needs Work: must be reviewed with them' : '✓ Reviewed with them'}</span>` : ''}
            </div>
            <div class="qa-scores">${QA_CATS.map((c) => `<div class="qa-score-row${c.auto ? ' overall' : ''}">
                <span class="qa-cat-name">${esc(c.label)}</span>${qaScoreTag(qaScore(q, c.key))}
                <div class="qa-comment${q.comments?.[c.key] ? '' : ' empty'}">${q.comments?.[c.key] ? markTerms(qaText(q.comments[c.key]), terms) : '<span class="muted">—</span>'}</div>
              </div>`).join('')}</div>
            ${q.strengths ? `<div class="qa-block"><b>Strengths</b><div>${markTerms(qaText(q.strengths), terms)}</div></div>` : ''}
            ${q.coaching ? `<div class="qa-block"><b>Coaching / next steps</b><div>${markTerms(qaText(q.coaching), terms)}</div></div>` : ''}
            ${qaSteps(q).length ? `<div class="qa-block qa-revnotes"><b>Review with the team member</b><ol class="qa-steps">${qaStepsHtml(q, terms)}</ol></div>` : ''}
            <div class="nt-meta"><span class="muted small">${q.createdBy ? `Added by ${esc(whoLabel(q.createdBy))}` : ''}${esc(edited)}</span>
              <span>${!qaNeedsReview(q) ? '' : `<button type="button" class="btn ${qaReviewDue(q) ? 'primary' : 'ghost'} xs" data-qa-reviewed="${esc(q.id)}">Update review</button> `}<button type="button" class="btn ghost xs" data-qa-email="${esc(q.id)}" title="${esc(emp(q.employeeId)?.email ? `Email this review to ${emp(q.employeeId).email}` : 'Email this review (no email on file)')}">Email</button> <button type="button" class="btn ghost xs" data-qa-edit="${esc(q.id)}">Edit</button> <button type="button" class="btn ghost xs danger-text" data-qa-del="${esc(q.id)}">Delete</button></span>
            </div>
          </div>` : ''}
        </article>`;
      })
      .join('');
  }

  // ---------- rich text for notes ----------
  // Notes are stored as HTML, but only a short list of formatting tags is ever
  // kept (anything else, e.g. scripts or styles pasted from Word or typed into
  // data.json by hand, is stripped), both when saving and when showing.
  const RICH_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'P', 'DIV', 'BR', 'UL', 'OL', 'LI', 'H3', 'H4', 'A', 'BLOCKQUOTE']);
  const RICH_DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'SVG', 'MATH', 'IMG', 'VIDEO', 'AUDIO', 'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'LINK', 'META', 'HEAD', 'TITLE']);
  const RICH_RENAME = { H1: 'H3', H2: 'H3', H5: 'H4', H6: 'H4' };
  function sanitizeRich(html) {
    const doc = new DOMParser().parseFromString(`<body>${html || ''}</body>`, 'text/html');
    const out = document.createElement('div');
    const copy = (src, dst) => {
      for (const node of [...src.childNodes]) {
        if (node.nodeType === 3) { dst.append(node.textContent); continue; }
        if (node.nodeType !== 1) continue; // comments etc.
        let tag = node.tagName;
        if (RICH_DROP.has(tag)) continue;
        tag = RICH_RENAME[tag] || tag;
        // Word/Docs often mark bold/italic with styles on a span.
        const st = node.getAttribute('style') || '';
        if (!RICH_TAGS.has(tag)) {
          let target = dst;
          if (/font-weight\s*:\s*(bold|[6-9]00)/i.test(st)) target = target.appendChild(document.createElement('b'));
          if (/font-style\s*:\s*italic/i.test(st)) target = target.appendChild(document.createElement('i'));
          if (/text-decoration[^;]*underline/i.test(st)) target = target.appendChild(document.createElement('u'));
          copy(node, target); // unknown tag: keep its text, drop the tag
          continue;
        }
        const el = document.createElement(tag.toLowerCase());
        if (tag === 'A') {
          const href = (node.getAttribute('href') || '').trim();
          if (!/^(https?:|mailto:)/i.test(href)) { copy(node, dst); continue; }
          el.setAttribute('href', href);
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        }
        copy(node, el);
        dst.append(el);
      }
    };
    copy(doc.body, out);
    return out.innerHTML;
  }
  // Older notes were plain text: show them with their line breaks.
  function noteHtml(n) {
    if (typeof n.html === 'string' && n.html) return sanitizeRich(n.html);
    return esc(n.body || '').replace(/\n/g, '<br>');
  }
  function richToText(html) {
    const d = document.createElement('div');
    d.innerHTML = html.replace(/<br\s*\/?>/gi, '\n').replace(/<(p|div|li|h3|h4|ul|ol|blockquote)\b/gi, '\n$&');
    return d.textContent.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  function bindRichEditor() {
    const ed = $('#note-editor');
    const bar = $('#note-toolbar');
    try { document.execCommand('defaultParagraphSeparator', false, 'div'); } catch { /* older browsers */ }
    const refresh = () => {
      for (const b of $$('button[data-cmd]', bar)) {
        const c = b.dataset.cmd;
        let on = false;
        try {
          if (c === 'heading') on = /^h[34]$/i.test(document.queryCommandValue('formatBlock'));
          else if (!['indent', 'outdent', 'link', 'removeFormat'].includes(c)) on = document.queryCommandState(c);
        } catch { /* ignore */ }
        b.classList.toggle('on', on && ed.contains(document.getSelection()?.anchorNode));
      }
    };
    // Keep the text selection when clicking a toolbar button.
    bar.addEventListener('mousedown', (ev) => { if (ev.target.closest('button')) ev.preventDefault(); });
    bar.addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-cmd]');
      if (!b) return;
      ed.focus();
      const c = b.dataset.cmd;
      // An empty box has no line yet for a heading or list to apply to: add one.
      if (!ed.textContent.trim() && !ed.querySelector('li, h3, h4')) {
        ed.innerHTML = '<div><br></div>';
        const r = document.createRange();
        r.setStart(ed.firstChild, 0);
        r.collapse(true);
        const sel = document.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      }
      if (c === 'heading') {
        const isH = /^h[34]$/i.test(document.queryCommandValue('formatBlock'));
        document.execCommand('formatBlock', false, isH ? 'div' : 'h3');
      } else if (c === 'link') {
        const sel = document.getSelection();
        if (!sel || sel.isCollapsed) return toast('Select the text to turn into a link first', 'warn');
        let url = (prompt('Link address (https://…)', 'https://') || '').trim();
        if (!url || url === 'https://') return;
        if (!/^(https?:|mailto:)/i.test(url)) url = 'https://' + url;
        document.execCommand('createLink', false, url);
      } else if (c === 'removeFormat') {
        document.execCommand('removeFormat');
        document.execCommand('unlink');
        document.execCommand('formatBlock', false, 'div');
      } else document.execCommand(c);
      refresh();
    });
    // Tab / Shift+Tab indent and outdent inside lists.
    ed.addEventListener('keydown', (ev) => {
      if (ev.key === 'Tab') {
        ev.preventDefault();
        document.execCommand(ev.shiftKey ? 'outdent' : 'indent');
      }
    });
    // Pasting from Word, Outlook, Teams or a web page keeps simple formatting only.
    ed.addEventListener('paste', (ev) => {
      const html = ev.clipboardData?.getData('text/html');
      const text = ev.clipboardData?.getData('text/plain') || '';
      ev.preventDefault();
      if (html) document.execCommand('insertHTML', false, sanitizeRich(html.replace(/^[\s\S]*<!--StartFragment-->|<!--EndFragment-->[\s\S]*$/g, '')));
      else document.execCommand('insertText', false, text);
    });
    ed.addEventListener('input', () => {
      // Leave it truly empty so the placeholder shows again.
      if (!ed.textContent.trim() && !ed.querySelector('li, h3, h4')) ed.innerHTML = '';
    });
    document.addEventListener('selectionchange', () => { if (document.activeElement === ed) refresh(); });
    ed.addEventListener('blur', refresh);
  }
  async function deleteNote(id) {
    const n = S.data.notes.find((x) => x.id === id);
    if (!n) return;
    if (!(await confirmBox('Delete note?', `This removes ${noteTitle(n)} on ${fmtDate(n.date, { weekday: 'short', month: 'short', day: 'numeric' })}. It can't be undone here (OneDrive version history still has it).`, 'Delete'))) return;
    const ok = await mutate((d) => { d.notes = (d.notes || []).filter((x) => x.id !== id); }, 'Note deleted');
    if (ok && S.noteEditing === id) { resetNoteForm(); renderNotes(); }
  }

  // ---------- Home: day breakdown ----------
  function renderHome() {
    const ds = S.homeDate;
    const isToday = ds === ymd(new Date());
    $('#home-dow').textContent = isToday ? 'Today' : fmtDate(ds, { weekday: 'long' });
    $('#home-date').textContent = fmtDate(ds, { weekday: isToday ? 'long' : undefined, month: 'long', day: 'numeric' });

    const everyone = dayStatus(ds);
    const status = {
      working: everyone.working.filter((x) => visibleEmp(x.e)),
      pto: everyone.pto.filter((x) => visibleEmp(x.e)),
      off: everyone.off.filter((x) => visibleEmp(x.e)),
      absent: everyone.absent.filter((x) => visibleEmp(x.e)),
    };
    const regs = ['all', ...regionTabs()];
    if (!regs.includes(S.region)) S.region = 'all';
    const week = S.homeView === 'week';
    $$('#view-seg [data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === S.homeView));
    $('#day-prev').setAttribute('aria-label', week ? 'Previous week' : 'Previous day');
    $('#day-next').setAttribute('aria-label', week ? 'Next week' : 'Next day');
    $('#day-today').textContent = week ? 'This week' : 'Today';
    $('#home-grid').hidden = week;
    $('#week-card').hidden = !week;
    $('#region-tabs').innerHTML = regs
      .map((r) => {
        // Day: who's on shift that day. Week: how many people are in the region.
        const n = week ? S.employees.filter((e) => visibleEmp(e) && inRegion(e, r)).length : status.working.filter((w) => inRegion(w.e, r)).length;
        const dot = r === 'all' ? '' : `<i style="--c:${REGION_COLORS[r]}"></i>`;
        return `<button type="button" data-region="${esc(r)}" class="${S.region === r ? 'on' : ''}">${dot}${r === 'all' ? 'All regions' : esc(regionLabel(r))}<span class="cnt">${n}</span></button>`;
      })
      .join('');
    if (week) {
      $('#holiday-banner').hidden = $('#coverage-banner').hidden = true;
      return renderWeek();
    }

    const working = status.working.filter((w) => inRegion(w.e, S.region));
    const onPto = status.pto.filter((p) => inRegion(p.e, S.region));
    const off = status.off.filter((o) => inRegion(o.e, S.region));
    const pendingPto = [...working, ...off].filter((x) => x.pending);
    const absent = status.absent.filter((x) => inRegion(x.e, S.region));

    // Coverage check per region: "All regions" shows every checked region,
    // a single region's tab shows just that region.
    const hols = holidaysOn(ds);
    const hb = $('#holiday-banner');
    hb.hidden = !hols.length;
    hb.innerHTML = hols
      .map(
        (h) => `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="M3 9h18M8 2v4M16 2v4"/></svg>
        <div><b>${esc(h.name)}</b> · ${esc(holidayLabel(h))}</div>`
      )
      .join('');

    const checks = regionGaps(ds).filter((x) => S.region === 'all' || x.region === S.region);
    const gapMap = Object.fromEntries(checks.map((x) => [x.region, x.gaps]));
    // Gaps someone dismissed for this day don't show in the banner (the graph still marks them).
    const bad = checks.filter((x) => x.gaps.length && !gapDismissed(ds, x.region, x.gaps));
    // The graph's time range covers every shown region's coverage window.
    const win = checks.length ? { s: Math.min(...checks.map((x) => x.win.s)), e: Math.max(...checks.map((x) => x.win.e)) } : null;
    const tag = (r) => `<span class="rtag" style="--c:${REGION_COLORS[r]}">${esc(r)}</span>`;
    const cb = $('#coverage-banner');
    if (!checks.length) {
      cb.hidden = true;
    } else if (bad.length) {
      cb.hidden = false;
      cb.className = 'cov-banner bad';
      cb.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/></svg>
        <div>
          <b>No coverage</b>
          ${bad
            .map((x) => `<div class="cov-line">${tag(x.region)} ${x.gaps.map((g) => esc(fmtGap(g))).join(', ')}<span class="cov-hours">covers ${fmtWindow(x.win)}</span>${S.admin ? `<button type="button" class="btn ghost xs cov-dismiss" data-dismiss-gap="${esc(ds)}" data-region="${esc(x.region)}" title="Hide this alert for ${esc(x.region)} on this day (for everyone)">Dismiss</button>` : ''}</div>`)
            .join('')}
        </div>`;
    } else {
      // Fully covered: show nothing. The banner only appears when there's a gap.
      cb.hidden = true;
    }

    renderTimeline(working, isToday, win, gapMap);
    renderStartGroups(working);
    renderTimeOff(onPto, pendingPto, off.filter((o) => !o.pending), working, absent);
  }

  // ---------- week view ----------
  // Jump from the week view (or anywhere) to one day in Day view.
  function showDay(ds) {
    S.homeDate = ds;
    S.homeView = 'day';
    localStorage.setItem('sdh-home-view', 'day');
    renderHome();
    window.scrollTo({ top: 0 });
  }
  function renderWeek() {
    const ds = S.homeDate;
    const today = ymd(new Date());
    const mon = addDays(ds, -((parseYmd(ds).getDay() + 6) % 7));
    const all = Array.from({ length: 7 }, (_, i) => addDays(mon, i));
    const people = S.employees.filter((e) => visibleEmp(e) && inRegion(e, S.region));
    const stat = Object.fromEntries(all.map((d) => [d, dayStatus(d)]));
    // Weekends only show when someone shown is working them.
    const days = all.filter((d, i) => i < 5 || stat[d].working.some((w) => people.includes(w.e)));
    $('#home-dow').textContent = days.includes(today) ? 'This week' : 'Week of';
    $('#home-date').textContent = `${fmtDate(mon, { month: 'long', day: 'numeric' })} – ${fmtDate(days[days.length - 1], mon.slice(5, 7) === days[days.length - 1].slice(5, 7) ? { day: 'numeric' } : { month: 'long', day: 'numeric' })}`;

    const grid = $('#week-grid');
    if (!people.length) {
      grid.innerHTML = `<div class="empty-big">${S.employees.length ? 'No one in this region.' : 'No team members yet. Add people from the <a href="#admin">Admin</a> tab.'}</div>`;
      return;
    }
    const cell = (e, d) => {
      const st = stat[d];
      const attrs = (kind, extra = '') => `data-wk-emp="${e.id}" data-wk-date="${d}" data-wk-kind="${kind}"${extra}`;
      const abs = st.absent.find((x) => x.e === e);
      const w = st.working.find((x) => x.e === e);
      const full = st.pto.find((x) => x.e === e && !x.partial);
      const subs = [];
      if (abs && !w) return `<button type="button" class="wk-c abs" ${attrs('abs', ` data-wk-abs="${abs.absence.id}"`)} title="${esc(abs.absence.note || abs.absence.reason)}">${esc(abs.absence.reason)}</button>`;
      if (full) return `<button type="button" class="wk-c pto" ${attrs('pto', ` data-wk-pto="${full.req.id}"`)} title="${esc(full.req.note || 'Approved PTO')}">PTO</button>`;
      if (w) {
        const s = w.shift;
        if (abs) subs.push(`<span class="wk-sub abs">${esc(absenceLabel(abs.absence))}</span>`);
        for (const p of st.pto.filter((x) => x.e === e && x.partial)) subs.push(`<span class="wk-sub pto">PTO ${esc(ptoHours(p.req))}</span>`);
        if (w.pending) subs.push(`<span class="wk-sub pend">PTO pending</span>`);
        if (s.extra) subs.push(`<span class="wk-sub">Extra shift</span>`);
        const star = s.override && !s.extra ? '<b class="adj-star">*</b>' : '';
        const tip = s.override?.note ? ` title="${esc(s.override.note)}"` : '';
        return `<button type="button" class="wk-c shift" style="--c:${e.color}" ${attrs('shift')}${tip}><span class="wk-h">${fmtTime(s.start)} – ${fmtTime(s.end)}${star}</span>${subs.join('')}</button>`;
      }
      const o = st.off.find((x) => x.e === e);
      const hol = holidayOn(d);
      return `<button type="button" class="wk-c off" ${attrs('off')}>${hol && hol.kind === 'full' ? 'Holiday' : 'Off'}${o?.pending ? '<span class="wk-sub pend">PTO pending</span>' : ''}</button>`;
    };
    const head = days
      .map((d) => {
        const hol = holidayOn(d);
        return `<button type="button" class="wk-day${d === today ? ' today' : ''}${hol ? ' hol' : ''}" data-wk-day="${d}" title="Open this day">
          <b>${fmtDate(d, { weekday: 'short' })} ${fmtDate(d, { day: 'numeric' })}</b>${hol ? `<span>${esc(hol.name)}</span>` : ''}</button>`;
      })
      .join('');
    const groups = regionGroups()
      .map((r) => {
        const list = people.filter((e) => regionOf(e) === r).sort((a, b) => a.name.localeCompare(b.name));
        if (!list.length) return '';
        return (
          `<div class="wk-group" style="--c:${REGION_COLORS[r]}"><i></i>${esc(regionLabel(r))}</div>` +
          list.map((e) => `<div class="wk-name" title="${esc(e.name)}">${esc(e.name)}</div>${days.map((d) => `<div class="wk-cell${d === today ? ' today' : ''}">${cell(e, d)}</div>`).join('')}`).join('')
        );
      })
      .join('');
    const cov = days
      .map((d) => {
        const hol = holidayOn(d);
        const checks = regionGaps(d).filter((x) => S.region === 'all' || x.region === S.region);
        const on = stat[d].working.filter((w) => people.includes(w.e)).length;
        let txt;
        if (hol?.kind === 'full' && !on) txt = `<span class="muted">Closed</span>`;
        else {
          const bad = checks.filter((x) => x.gaps.length);
          txt = bad.length
            ? bad.map((x) => { const dis = gapDismissed(d, x.region, x.gaps); return `<span class="wk-gap${dis ? ' dismissed' : ''}" title="${esc(x.region)}: no coverage ${esc(x.gaps.map(fmtGap).join(', '))}${dis ? ' (alert dismissed)' : ''}">Gap · ${esc(x.region)}</span>`; }).join('')
            : `<span class="wk-ok">${on} on${checks.length ? ' · covered' : ''}</span>`;
        }
        return `<div class="wk-cov${d === today ? ' today' : ''}">${txt}</div>`;
      })
      .join('');
    grid.innerHTML = `<div class="wk-grid" style="--days:${days.length}">
      <div class="wk-corner"></div>${head}
      ${groups}
      <div class="wk-name wk-cov-label">Coverage</div>${cov}
    </div>`;
  }

  function renderTimeline(working, isToday, win = null, gapMap = {}) {
    const el = $('#timeline');
    const where = S.region === 'all' ? '' : ` in ${esc(regionLabel(S.region))}`;
    if (!S.employees.length) {
      el.innerHTML = `<div class="empty-big">No team members yet. Add people from the <a href="#admin">Admin</a> tab.</div>`;
      return;
    }
    // People from other regions covering the region(s) shown, by region.
    const visitRegions = S.region === 'all' ? regionGroups() : [S.region];
    const visitors = Object.fromEntries(visitRegions.map((r) => [r, visitorsFor(r, S.homeDate)]));
    const allVisits = S.region === 'all' ? [] : visitors[S.region] || [];
    if (!working.length && !allVisits.length) {
      el.innerHTML = `<div class="empty-big">Nobody is scheduled${where} on this day.</div>`;
      return;
    }

    // Axis: from the earliest start to the latest finish, at least 8 hours wide.
    const starts = [...working.map((w) => toMin(w.shift.start)), ...allVisits.flatMap((v) => v.spans.map((x) => x.from))];
    const ends = [...working.map((w) => shiftEndMin(w.shift)), ...allVisits.flatMap((v) => v.spans.map((x) => x.to))];
    let a = Math.floor(Math.min(...starts) / 60);
    let b = Math.ceil(Math.max(...ends) / 60);
    // Always show the full coverage window so gaps at either end are visible.
    if (win) {
      a = Math.min(a, Math.floor(win.s / 60));
      b = Math.max(b, Math.ceil(win.e / 60));
    }
    if (b - a < 8) {
      const pad = 8 - (b - a);
      a = Math.max(0, a - Math.floor(pad / 2));
      b = a + Math.max(8, b - a);
    }
    const hours = b - a;
    const pct = (min) => ((min - a * 60) / (hours * 60)) * 100;
    const labelEvery = hours > 14 ? 2 : 1;

    const ticks = [];
    for (let h = a; h <= b; h += 1) {
      if ((h - a) % labelEvery === 0) ticks.push(`<span class="tick" style="left:${pct(h * 60)}%">${hourLabel(h)}</span>`);
    }

    // The shift's start and end time, once per person, at the beginning of the first
    // bar. It sits on top of everything in the row; see placeBarLabels().
    const timesLabel = (from, text, color, pending) =>
      `<span class="tl-label${pending ? ' pending' : ''}" data-left="${pct(from)}" style="--c:${color};left:${pct(from)}%">${esc(text)}</span>`;

    const row = (w) => {
      const label = `${fmtTime(w.shift.start)} – ${fmtTime(w.shift.end)}`;
      const o = w.shift.override;
      const cls = ['tl-bar', 'editable', w.pending && 'pending', o && 'adjusted'].filter(Boolean).join(' ');
      const s0 = toMin(w.shift.start), e0 = shiftEndMin(w.shift);
      // Time away from their own region's work during the shift: late, leaving
      // early, partial-day PTO (dashed bars) and split shifts (a bar in the
      // covered region's color). Each gets its own bar, and the hours they're
      // working in their region are drawn as separate bars around them.
      const away = [
        ...lateSpans(w.e, S.homeDate, w.shift).map((x) => ({ ...x, kind: 'late' })),
        ...ptoSpans(w.e, S.homeDate, w.shift).map((x) => ({ ...x, kind: 'pto' })),
      ];
      // A split during time they're out anyway only shows for the part they're in.
      const splitOuts = splitHere(w.e, S.homeDate, w.shift).map((x) => ({ ...x, kind: 'split' }));
      const outs = [...away, ...splitOuts].sort((x, y) => x.from - y.from);
      const segs = [];
      let cur = s0;
      for (const x of outs) {
        if (x.from > cur) segs.push([cur, x.from]);
        cur = Math.max(cur, x.to);
      }
      if (e0 > cur) segs.push([cur, e0]);
      const mtgs = meetingSpans(w.e, S.homeDate, w.shift);
      const brks = breakSpans(w.e, S.homeDate, w.shift);
      const bd = breakDayFor(w.e, S.homeDate);
      const bdTip = bd ? `\nBreaks changed for this day${bd.note ? `: ${bd.note}` : ''}${bd.setBy ? `\n${byLine('Set', bd.setBy, bd.setAt)}` : ''}` : '';
      // Meetings and breaks inside one worked bar (s to e), clipped to it.
      // Anything that falls in time they're out or covering elsewhere isn't shown there.
      const blocksIn = (s, e) => {
        const at = (from, to) => {
          const a = Math.max(from, s), b = Math.min(to, e);
          return b > a ? `left:${((a - s) / (e - s)) * 100}%;width:${((b - a) / (e - s)) * 100}%` : null;
        };
        const html = (list, fn) =>
          list
            .map((x) => [x, at(x.from, x.to)])
            .filter(([, pos]) => pos)
            .map(([x, pos]) => fn(x, pos))
            .join('');
        return (
          html(brks, ({ b }, pos) => `<div class="brk ${b.kind}" style="${pos}" title="${b.label}: ${esc(fmtBreak(b) + bdTip)}">${b.kind === 'lunch' ? LUNCH_ICON : BREAK_ICON}</div>`) +
          html(
            mtgs,
            ({ m }, pos) =>
              `<div class="mtg" data-mtg="${m.id}" style="${pos}" title="${esc(m.title)}: ${fmtTime(m.startTime)} – ${fmtTime(m.endTime)}${
                m.repeat && m.repeat !== 'none' ? `\n${esc(repeatLabel(m.repeat, m.date))}${m.until ? ` until ${esc(fmtDate(m.until))}` : ''}` : ''
              }\nClick to edit"><span class="mtg-name">${m.repeat && m.repeat !== 'none' ? '↻ ' : ''}${esc(m.title)}</span></div>`
          )
        );
      };
      const segText = (s, e) => (outs.length ? `${minToTime(s)} – ${minToTime(e)}` : label);
      const outText = away.map((x) => `\n${x.kind === 'pto' ? 'PTO' : x.leaving ? reasonText(x.a, S.homeDate) : 'Late'}: ${minToTime(x.from)} – ${minToTime(x.to)}`).join('');
      const tip =
        `${w.e.name}: ${outs.length ? `${segs.map(([s, e]) => segText(s, e)).join(', ') || 'out'} (scheduled ${label})` : label}` +
        outText +
        splitOuts.map((x) => `\nCovering ${x.region}: ${minToTime(x.from)} – ${minToTime(x.to)}`).join('') +
        brks.map(({ b }) => `\n${b.label}: ${fmtBreak(b)}`).join('') +
        (o ? ` (${w.shift.extra ? 'extra shift' : 'adjusted'}${o.note ? ': ' + o.note : ''})${o.setBy ? `\n${byLine(w.shift.extra ? 'Extra shift added' : 'Adjusted', o.setBy, o.setAt)}` : ''}` : '') +
        (w.pending ? ' (PTO pending)' : '') +
        bdTip +
        mtgs.map(({ m }) => `\nMeeting: ${m.title}, ${fmtTime(m.startTime)} – ${fmtTime(m.endTime)}`).join('') +
        `\nClick to ${S.admin ? 'add a meeting block or adjust hours' : 'add a meeting block'}`;
      const workBars = segs
        .map(
          ([s, e], i) =>
            `<div class="${cls}${outs.some((x) => x.to === s) ? ' join-l' : ''}${outs.some((x) => x.from === e) ? ' join-r' : ''}" data-emp="${w.e.id}" data-from="${s}" data-to="${e}" style="--c:${w.e.color};left:${pct(s)}%;width:${pct(e) - pct(s)}%" title="${esc(tip)}">${blocksIn(s, e)}</div>`
        )
        .join('');
      // The out bars, with a small gap on any side that touches a worked bar.
      const outBars = outs
        .map((x) => {
          const gl = segs.some(([, b]) => b === x.from) ? 1 : 0;
          const gr = segs.some(([a]) => a === x.to) ? 1 : 0;
          const pos = `left:calc(${pct(x.from)}% + ${gl}px);width:calc(${pct(x.to) - pct(x.from)}% - ${gl + gr}px)`;
          const join = `${gl ? ' join-l' : ''}${gr ? ' join-r' : ''}`;
          const hrs = `${minToTime(x.from)} – ${minToTime(x.to)}`;
          if (x.kind === 'split') {
            const { sp, region } = x;
            const rep = sp.repeat !== 'none' ? '↻ ' : '';
            const tipS = `${w.e.name}: covering ${region}, ${hrs}${sp.repeat !== 'none' ? ` (${sp.repeat === 'daily' ? 'every day' : 'every week'})` : ''}${sp.setBy ? `\n${byLine('Set', sp.setBy, sp.setAt)}` : ''}${S.admin ? '\nClick to change or remove' : ''}`;
            // Just the swap icon, in the covered region's color (the tooltip names the region and hours).
            return `<div class="tl-bar out-bar split-out${S.admin ? ' editable' : ''}${join}" data-split="${sp.id}" data-split-emp="${w.e.id}" style="--c:${w.e.color};--r:${REGION_COLORS[region]};${pos}" title="${esc(tipS)}"><span class="late-text">${SPLIT_ICON}</span></div>`;
          }
          if (x.kind === 'pto') {
            const p = x.p;
            const tipP = `${w.e.name}: PTO, ${hrs}${p.note ? `\n${p.note}` : ''}${p.decidedBy ? `\n${byLine('Approved', p.decidedBy, p.decidedAt)}` : ''}\nClick to see the request`;
            return `<div class="tl-bar out-bar pto-out editable${join}" data-pto="${p.id}" style="--c:${w.e.color};${pos}" title="${esc(tipP)}"><span class="late-text"><b>PTO</b></span></div>`;
          }
          const { a, leaving } = x;
          const what = leaving ? reasonText(a, S.homeDate) : 'Late';
          const tipL = `${w.e.name}: ${what}, ${hrs}${leaving ? '' : ` (in at ${fmtTime(a.arriveAt)})`}${a.note ? `\n${a.note}` : ''}${a.setBy ? `\n${byLine('Set', a.setBy, a.setAt)}` : ''}${S.admin ? '\nClick to change or remove' : ''}`;
          return `<div class="tl-bar out-bar late-bar${S.admin ? ' editable' : ''}${join}" data-late-emp="${w.e.id}" style="--c:${w.e.color};${pos}" title="${esc(tipL)}"><span class="late-text"><b>${esc(what)}</b></span></div>`;
        })
        .join('');
      // The bars carry one set of hours: the shift's start and end, at the very
      // beginning (timesLabel). The line under their name is their title;
      // hovering over it gives the hours they're here today.
      // The tooltip has the scheduled hours and any adjusted-hours note.
      const hereText = segs.length ? (outs.length ? `${minToTime(segs[0][0])} – ${minToTime(segs[segs.length - 1][1])}` : label) : 'Out';
      const subTip = [w.e.role, `Here ${hereText}${outs.length ? ` (scheduled ${label})` : ''}`, o && (w.shift.extra ? 'Extra shift' : 'Adjusted hours'), o?.note].filter(Boolean).join('\n');
      return `<div class="tl-row">
        <div class="tl-who">${avatar(w.e, 'sm')}<div class="tl-names"><div class="tl-name" title="${esc(w.e.name)}">${esc(w.e.name)}</div><div class="tl-sub" title="${esc(subTip)}">${esc(w.e.role || '')}</div></div></div>
        <div class="tl-track">${workBars}${outBars}${timesLabel(s0, label, w.e.color, w.pending)}</div>
      </div>`;
    };
    // Someone from another region shown in the region they're covering: a bar
    // for just the covering window(s), with only the swap icon (no times; the
    // tooltip has them).
    const visitRow = ({ w, spans }) => {
      const home = regionLabel(regionOf(w.e));
      const bars = spans
        .map(
          (x) =>
            `<div class="tl-bar visit${S.admin ? ' editable' : ''}" data-split="${x.sp.id}" data-visit-emp="${w.e.id}" style="--c:${w.e.color};--r:${REGION_COLORS[regionOf(w.e)]};left:${pct(x.from)}%;width:${pct(x.to) - pct(x.from)}%" title="${esc(w.e.name)} from ${esc(home)} covering ${esc(x.region)}: ${minToTime(x.from)} – ${minToTime(x.to)}${S.admin ? '\nClick to change or remove' : ''}">${SPLIT_ICON}</div>`
        )
        .join('');
      return `<div class="tl-row tl-visit">
        <div class="tl-who">${avatar(w.e, 'sm')}<div class="tl-names"><div class="tl-name" title="${esc(w.e.name)}">${esc(w.e.name)}</div><div class="tl-sub" title="${esc([w.e.role, `Covering from ${home}: ${spans.map((x) => `${minToTime(x.from)} – ${minToTime(x.to)}`).join(', ')}`].filter(Boolean).join('\n'))}">${esc(w.e.role || '')}</div></div></div>
        <div class="tl-track">${bars}</div>
      </div>`;
    };
    const byStart = (x, y) => toMin(x.shift.start) - toMin(y.shift.start) || x.e.name.localeCompare(y.e.name);

    // Red shading for a region's coverage gaps, drawn over just that region's rows.
    const gapEls = (gaps = []) =>
      gaps.map((g) => `<div class="tl-gap" style="--x:${pct(g.from)};--w:${pct(g.to) - pct(g.from)}" title="No coverage ${esc(fmtGap(g))}"><span>No coverage</span></div>`).join('');

    let body = '';
    if (S.region === 'all') {
      for (const r of regionGroups()) {
        const list = working.filter((w) => regionOf(w.e) === r).sort(byStart);
        const vis = visitors[r] || [];
        const gaps = gapMap[r] || [];
        if (!list.length && !vis.length && !gaps.length) continue;
        body += `<div class="tl-group"><i style="--c:${REGION_COLORS[r]}"></i>${esc(regionLabel(r))}<span>${list.length} working${vis.length ? ` · ${vis.length} covering` : ''}</span></div>
        <div class="tl-groupbox">
          ${list.length ? list.map(row).join('') : vis.length ? '' : `<div class="tl-row"><div class="tl-who"><span class="muted small">Nobody scheduled</span></div><div class="tl-track"></div></div>`}
          ${vis.map(visitRow).join('')}
          ${gapEls(gaps)}
        </div>`;
      }
    } else {
      body = `<div class="tl-groupbox">${[...working].sort(byStart).map(row).join('')}${allVisits.map(visitRow).join('')}${gapEls(gapMap[S.region])}</div>`;
    }

    // Coverage: how many people are available during each hour. Someone counts
    // if any 15 minutes of that hour are on shift and not in a meeting. On a
    // single region's tab, time split out to other regions doesn't count and
    // people covering from other regions do.
    const single = S.region !== 'all';
    const avail = [
      ...working.map((w) => ({
        s: toMin(w.shift.start),
        e: shiftEndMin(w.shift),
        busy: [...busySpans(w.e, S.homeDate, w.shift), ...(single ? splitSpans(w.e, S.homeDate, w.shift) : [])],
      })),
      ...allVisits.flatMap(({ w, spans }) => spans.map((x) => ({ s: x.from, e: x.to, busy: busySpans(w.e, S.homeDate, w.shift) }))),
    ];
    const cov = [];
    for (let h = a; h < b; h++) {
      let n = 0;
      for (const p of avail) {
        for (let t = h * 60; t < (h + 1) * 60; t += 15) {
          if (t >= p.s && t < p.e && !p.busy.some((x) => t >= x.from && t < x.to)) {
            n++;
            break;
          }
        }
      }
      cov.push(n);
    }
    const peak = Math.max(...cov, 1);
    const inWindow = (h) => win && h * 60 < win.e && (h + 1) * 60 > win.s;
    const covCells = cov
      .map((n, i) => {
        const zero = !n && inWindow(a + i);
        return `<span class="cov-cell ${zero ? 'zero' : ''}" style="--a:${n ? 0.15 + 0.85 * (n / peak) : 0}" title="${hourLabel(a + i)}: ${n} available">${n || (zero ? '0' : '')}</span>`;
      })
      .join('');
    let now = '';
    if (isToday) {
      const d = new Date();
      const m = d.getHours() * 60 + d.getMinutes();
      if (m >= a * 60 && m <= b * 60) now = `<div class="tl-now" style="--x:${pct(m)}"><span>Now</span></div>`;
    }

    el.innerHTML = `<div class="tl" style="--hours:${hours}">
      <div class="tl-row tl-axis"><div class="tl-who"></div><div class="tl-track">${ticks.join('')}</div></div>
      ${body}
      <div class="tl-row tl-cov"><div class="tl-who"><span class="muted small">Available by hour</span></div><div class="tl-track cov">${covCells}</div></div>
      ${now}
    </div>`;
    placeBarLabels();
  }

  // Late / Leaving early / PTO bars: a narrower label style when the word
  // doesn't fit (the tooltip always has everything).
  function placeBarLabels() {
    for (const bar of $$('#timeline .out-bar')) {
      if (!bar.clientWidth) continue; // Home isn't on screen; redone when it is
      bar.classList.remove('compact');
      const txt = $('.late-text', bar);
      if (txt && txt.scrollWidth > txt.clientWidth + 1) bar.classList.add('compact');
    }
    // The shift times stay at the beginning of the bar. When a meeting, break or
    // another bar is underneath, they become a small solid badge on top of it.
    for (const lab of $$('#timeline .tl-label')) {
      const track = lab.parentElement;
      if (!track.clientWidth) continue;
      lab.classList.remove('over');
      // For a shift starting near the right edge, this keeps the times on the graph.
      lab.style.left = `max(0px, min(${lab.dataset.left}%, 100% - ${lab.offsetWidth + 8}px))`;
      const l = lab.getBoundingClientRect();
      const hits = (el) => {
        const r = el.getBoundingClientRect();
        return r.left < l.right && r.right > l.left;
      };
      const bars = $$('.tl-bar', track).filter(hits);
      const b = bars[0]?.getBoundingClientRect();
      const inside = bars.length === 1 && !bars[0].matches('.out-bar') && b.left <= l.left && b.right >= l.right;
      if (!inside || $$('.mtg, .brk, .split-ico', track).some(hits)) lab.classList.add('over');
    }
    peekUnderTimes();
  }

  // Pointing at times that cover something hides them, to show what's underneath.
  // The label ignores the mouse, so the tooltip and clicks go to the bar or block
  // under it; that's why this goes by position instead of :hover.
  let timesMouse = null;
  function peekUnderTimes() {
    for (const lab of $$('#timeline .tl-label')) {
      const r = lab.getBoundingClientRect();
      const m = timesMouse;
      lab.classList.toggle('peek', !!m && lab.classList.contains('over') && m.x >= r.left && m.x <= r.right && m.y >= r.top && m.y <= r.bottom);
    }
  }
  function renderStartGroups(working) {
    const el = $('#start-groups');
    if (!working.length) {
      el.innerHTML = '';
      return;
    }
    const groups = new Map();
    for (const w of [...working].sort((x, y) => toMin(x.shift.start) - toMin(y.shift.start))) {
      if (!groups.has(w.shift.start)) groups.set(w.shift.start, []);
      groups.get(w.shift.start).push(w);
    }
    el.innerHTML = [...groups]
      .map(
        ([t, list]) => `<div class="sg">
          <div class="sg-time">${fmtTime(t)}</div>
          <div class="sg-people">${list
            .map((w) => `<span class="sg-person" title="${esc(w.e.name)} · ${esc(regionLabel(regionOf(w.e)))}">${avatar(w.e, 'xs')}${esc(firstName(w.e.name))}</span>`)
            .join('')}</div>
          <div class="sg-count">${list.length}</div>
        </div>`
      )
      .join('');
  }

  // ---------- Events panel ----------
  // Build the day's events for the people shown: shift starts and ends,
  // breaks, lunch and meetings. For today, things in progress are "now" and
  // the rest are upcoming; past items drop off.
  const EVENT_CAP = 10;
  function dayEvents(working, dateStr, nowMin, visits = []) {
    const now = [], next = [];
    for (const w of working) {
      const s = toMin(w.shift.start), e = shiftEndMin(w.shift);
      const name = firstName(w.e.name);
      const add = (list, ev) => list.push({ e: w.e, ...ev });
      // Running late: "arrives (late)" at their arrival time takes the place of the shift start.
      const late = lateSpans(w.e, dateStr, w.shift)[0];
      if (late?.leaving) {
        // Leaving early: their shift effectively ends when they leave.
        if (nowMin < s) add(next, { t: s, kind: 'start', text: `${name}'s shift starts`, sub: `${fmtTime(w.shift.start)} – ${fmtTime(late.a.arriveAt)}` });
        if (nowMin < late.from) add(next, { t: late.from, kind: 'end', text: `${name} leaving early` });
      } else if (late) {
        if (late.from <= nowMin && nowMin < late.to) add(now, { t: late.from, until: late.to, kind: 'meeting', text: `${name} coming in late` });
        else if (nowMin < late.to) add(next, { t: late.to, kind: 'start', text: `${name} coming in late` });
      } else if (nowMin < s) add(next, { t: s, kind: 'start', text: `${name}'s shift starts`, sub: `${fmtTime(w.shift.start)} – ${fmtTime(w.shift.end)}` });
      const spans = [
        ...breakSpans(w.e, S.homeDate, w.shift).map((x) => ({ ...x, kind: x.b.kind, what: x.b.kind === 'lunch' ? 'lunch' : 'a break', label: x.b.kind === 'lunch' ? 'lunch' : 'break' })),
        ...meetingSpans(w.e, dateStr, w.shift).map((x) => ({ ...x, kind: 'meeting', what: `a meeting: ${x.m.title}`, label: `a meeting: ${x.m.title}` })),
      ];
      for (const x of spans) {
        if (x.from <= nowMin && nowMin < x.to) add(now, { t: x.from, until: x.to, kind: x.kind, text: `${name} is ${x.kind === 'meeting' ? 'in' : 'on'} ${x.label}` });
        else if (nowMin < x.from) add(next, { t: x.from, until: x.to, kind: x.kind, text: `${name} has ${x.what}` });
      }
      let leftEarly = false;
      for (const x of ptoSpans(w.e, dateStr, w.shift)) {
        // Leaving early: one "leaves for PTO" event replaces the shift end.
        const leaving = x.p.leaveAt && x.to >= e;
        if (leaving) leftEarly = true;
        if (x.from <= nowMin && nowMin < x.to) add(now, { t: x.from, until: x.to, kind: 'pto', text: leaving ? `${name} left early (PTO)` : `${name} is out (PTO)` });
        else if (nowMin < x.from) add(next, { t: x.from, until: x.to, kind: 'pto', text: leaving ? `${name} leaves for PTO` : `${name} is out for PTO until ${minToTime(x.to)}` });
      }
      for (const x of splitHere(w.e, dateStr, w.shift)) {
        if (x.from <= nowMin && nowMin < x.to) add(now, { t: x.from, until: x.to, kind: 'split', text: `${name} is covering ${x.region}` });
        else if (nowMin < x.from) add(next, { t: x.from, until: x.to, kind: 'split', text: `${name} covers ${x.region}` });
      }
      if (nowMin < e && !leftEarly && !late?.leaving) add(next, { t: e, kind: 'end', text: `${name}'s shift ends` });
    }
    // People from other regions covering the region being viewed.
    for (const { w, spans } of visits) {
      const name = firstName(w.e.name), home = regionLabel(regionOf(w.e));
      for (const x of spans) {
        if (x.from <= nowMin && nowMin < x.to) now.push({ e: w.e, t: x.from, until: x.to, kind: 'split', text: `${name} (${home}) is covering here` });
        else if (nowMin < x.from) next.push({ e: w.e, t: x.from, until: x.to, kind: 'split', text: `${name} (${home}) covers here` });
      }
    }
    now.sort((a, b) => a.until - b.until);
    next.sort((a, b) => a.t - b.t || a.e.name.localeCompare(b.e.name));
    return { now, next };
  }
  // "45 min", "2 hr", "2 hr 39 min"
  function durText(mins) {
    if (mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60), m = mins % 60;
    return `${h} hr${m ? ` ${m} min` : ''}`;
  }
  function relTime(mins) {
    return mins <= 0 ? 'now' : `in ${durText(mins)}`;
  }

  function renderTimeOff(onPto, pendingPto, notScheduled, working = [], absent = []) {
    const section = (title, count, body) => `<div class="panel-sec"><h3><span>${title}</span><span>${count}</span></h3>${body}</div>`;
    const sub = (e, text) => `${S.region === 'all' ? regionTag(e) + ' ' : ''}${text}`;
    const isToday = S.homeDate === ymd(new Date());
    let html = `<div class="card-head"><h2>Events</h2>${isToday ? `<span class="live-dot" title="Updates automatically">Live</span>` : ''}</div>`;
    if (!S.employees.length) {
      $('#time-off').innerHTML = html + `<div class="empty">No team members yet.</div>`;
      return;
    }

    // 0. Out of Office: only when someone is marked absent this day.
    if (absent.length) {
      const oooIcon = `<svg class="sec-ico" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/></svg>`;
      const rows = absent
        .sort((a, b) => a.e.name.localeCompare(b.e.name))
        .map(({ e, absence: a }) =>
          personRow(
            e,
            `<span class="ooo-right"><span class="tag absent"${a.setBy ? ` title="${esc(byLine('Set', a.setBy, a.setAt))}"` : ''}>${esc(absencePill(a, S.homeDate))}</span>${S.admin ?`<button class="btn ghost icon xs" data-unabsent="${a.id}" data-unabsent-emp="${e.id}" title="Edit or remove" aria-label="Edit absence for ${esc(e.name)}"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg></button>` : ''}</span>`,
            // Just who and their region; the tag says why.
            sub(e, '')
          )
        );
      html += `<div class="ooo-sec">${section(`${oooIcon}Call-ins / Late / Early Out`, rows.length, rows.join(''))}</div>`;
    }

    // 1. PTO.
    const ptoRows = [
      ...onPto.map((p) =>
        personRow(
          p.e,
          `<span class="tag approved">${p.partial ? esc(ptoHours(p.req)) : 'PTO'}</span>`,
          sub(p.e, p.partial ? `${p.req.leaveAt ? '' : 'Out '}${esc(ptoHours(p.req))}${p.req.start !== p.req.end ? ` · ${esc(fmtRangeShort(p.req.start, p.req.end))}` : ''}` : esc(fmtRangeShort(p.req.start, p.req.end)))
        )
      ),
      // Admin time off shows on every region's tab.
      ...adminPtoList()
        .filter((a) => a.start <= S.homeDate && a.end >= S.homeDate && calShownDays(a).includes(S.homeDate))
        .map((a) => {
          const e = adminEmp();
          return personRow(
            e,
            `<span class="tag approved">${isPartial(a) ? esc(ptoHours(a)) : 'PTO'}</span>`,
            `${isPartial(a) ? `${a.leaveAt ? '' : 'Out '}${esc(ptoHours(a))}${a.start !== a.end ? ` · ${esc(fmtRangeShort(a.start, a.end))}` : ''}` : esc(fmtRangeShort(a.start, a.end))}`
          );
        }),
      ...pendingPto.map((x) => personRow(x.e, `<span class="tag pending">Pending</span>`, sub(x.e, esc(fmtRangeShort(x.pending.start, x.pending.end))))),
    ];
    const calIcon = `<svg class="sec-ico" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="M3 9h18M8 2v4M16 2v4"/></svg>`;
    const clockIcon = `<svg class="sec-ico" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`;
    html += section(`${calIcon}PTO`, ptoRows.length, ptoRows.length ? ptoRows.join('') : `<div class="empty">Nobody is on PTO ${isToday ? 'today' : 'this day'}.</div>`);

    // 2. Live feed (today) or the day's schedule (other days), capped.
    const d = new Date();
    const nowMin = isToday ? d.getHours() * 60 + d.getMinutes() : -1;
    const visits = S.region === 'all' ? [] : visitorsFor(S.region, S.homeDate);
    const { now, next } = dayEvents(working, S.homeDate, nowMin, visits);
    const shownNow = now.slice(0, EVENT_CAP);
    const shownNext = next.slice(0, EVENT_CAP - shownNow.length);
    const evRow = (ev, right) => `<div class="ev ev-${ev.kind}">
        ${avatar(ev.e, 'xs')}
        <div class="ev-text">${esc(ev.text)}</div>
        <div class="ev-when">${right}</div>
      </div>`;
    let feed = '';
    if (shownNow.length)
      feed += `<div class="ev-head">Now</div>` + shownNow.map((ev) => evRow(ev, `until ${minToTime(ev.until)}<small>${durText(ev.until - nowMin)} left</small>`)).join('');
    if (shownNext.length)
      feed +=
        (isToday ? `<div class="ev-head">Up next</div>` : '') +
        shownNext.map((ev) => evRow(ev, isToday ? `${relTime(ev.t - nowMin)}<small>${minToTime(ev.t)}</small>` : minToTime(ev.t))).join('');
    const total = now.length + next.length;
    if (total > EVENT_CAP) feed += `<div class="ev-more">+${total - EVENT_CAP} more later</div>`;
    html += section(
      `${clockIcon}${isToday ? 'Today' : 'Schedule'}`,
      '',
      feed || `<div class="empty">${isToday && working.length ? 'Nothing else coming up today.' : 'Nobody scheduled.'}</div>`
    );

    // 3. People with the day off (admins can add a shift from here).
    if (notScheduled.length)
      html += section(
        'Not scheduled',
        notScheduled.length,
        notScheduled
          .map((o) => {
            const hol = holidayOn(S.homeDate);
            const why = hol && (hol.kind === 'full' || o.e.schedule[parseYmd(S.homeDate).getDay()].on) ? esc(hol.name) : 'Regular day off';
            return personRow(o.e, S.admin ? `<button class="btn ghost xs" data-add-shift="${o.e.id}">Add shift</button>` : '', sub(o.e, why));
          })
          .join('')
      );
    $('#time-off').innerHTML = html;
  }

  // ---------- PTO tab: PTO-only calendar ----------
  // The PTO calendar always shows everyone (minus hidden regions).
  function ptoVisible(e) {
    return visibleEmp(e);
  }

  // Call-ins for the PTO calendar. Where two overlap for one person, the newest wins (as on Home).
  function visibleAbsences() {
    const list = S.data?.absences || [];
    return list.filter((a) => {
      const e = emp(a.employeeId);
      if (!e || !ptoVisible(e)) return false;
      return !list.some((b) => b !== a && b.employeeId === a.employeeId && b.start <= a.start && b.end >= a.end && (b.createdAt || '') > (a.createdAt || ''));
    });
  }
  // "Sick", "Late 9 AM", "Leaving early 2 PM" ("Left early 2 PM" once they've left).
  function absenceLabel(a) {
    return isTimed(a.reason) && TIME_RE.test(a.arriveAt || '') ? `${reasonText(a)} ${fmtTime(a.arriveAt)}` : a.reason;
  }

  // The days a PTO request or call-in shows on the calendar: only days the
  // person works (their usual days, plus any extra shifts). One with no work
  // days in it keeps all its days, so it can still be seen and clicked.
  function calShownDays(p) {
    const e = emp(p.employeeId);
    const all = [], work = [];
    for (let ds = p.start; ds <= p.end; ds = addDays(ds, 1)) {
      all.push(ds);
      if (e.schedule[parseYmd(ds).getDay()].on || effectiveShift(e, ds).on) work.push(ds);
    }
    return work.length ? work : all;
  }

  function renderCalendar() {
    const y = S.view.getFullYear(), m = S.view.getMonth();
    $('#cal-title').textContent = S.view.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    $('#ptorep-open').hidden = !S.admin;
    if (!S.admin && $('#ptorep-dialog').open) $('#ptorep-dialog').close();

    const first = new Date(y, m, 1);
    const start = new Date(y, m, 1 - first.getDay());
    const weeks = Math.ceil((first.getDay() + new Date(y, m + 1, 0).getDate()) / 7);
    const today = ymd(new Date());
    const MAX_LANES = 4;
    const reqs = [...S.pto.filter((p) => p.status !== 'denied' && emp(p.employeeId) && ptoVisible(emp(p.employeeId))), ...adminPtoList()];
    const absences = visibleAbsences();
    const shown = new Map(); // request or call-in -> its days, worked out once per draw
    const shownDays = (x) => {
      if (!shown.has(x)) shown.set(x, calShownDays(x));
      return shown.get(x);
    };
    let html = '';

    // Draw one row per week. Each PTO request becomes a bar spanning its work
    // days in that week, split around any day off in between; a longer request
    // continues on the next row.
    for (let w = 0; w < weeks; w++) {
      const days = Array.from({ length: 7 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + i));
      const ws = ymd(days[0]), we = ymd(days[6]);

      // Where a request or call-in sits in this week; null if none of its days show.
      const weekSeg = (x) => {
        if (x.start > we || x.end < ws) return null;
        const all = shownDays(x);
        const cols = all.filter((ds) => ds >= ws && ds <= we).map((ds) => daysBetween(ws, ds) - 1);
        if (!cols.length) return null;
        const col = cols[0], span = cols[cols.length - 1] - col + 1;
        const skip = days.map((_, i) => !cols.includes(i));
        return { e: emp(x.employeeId), col, span, skip, contL: all[0] < ws, contR: all[all.length - 1] > we };
      };
      const segs = reqs
        .flatMap((p) => {
          const sg = weekSeg(p);
          return sg ? [{ p, ...sg }] : [];
        })
        .sort((a, b) => a.col - b.col || b.span - a.span || (a.p.status === b.p.status ? a.e.name.localeCompare(b.e.name) : a.p.status === 'approved' ? -1 : 1));

      // Holidays go in the top lane first, then PTO bars are stacked into the
      // first lane that's free for all of their days.
      // Full-day holidays close the whole day box: no bars are drawn in it, and
      // PTO or call-ins that run across it pick up again on the other side, in
      // the same lane. Closing-early holidays still get a bar in the top lane.
      const closed = days.map((d) => holidaysOn(ymd(d)).find((h) => h.kind === 'full') || null);
      const holSegs = days.flatMap((d, i) => (closed[i] ? [] : holidaysOn(ymd(d)).map((h) => ({ h, col: i, span: 1 }))));
      const pieces = (sg) => {
        const out = [];
        for (let c = sg.col; c < sg.col + sg.span; c++) {
          if (closed[c] || sg.skip?.[c]) continue;
          const last = out[out.length - 1];
          if (last && last.col + last.span === c) last.span++;
          else out.push({ ...sg, col: c, span: 1 });
        }
        return out.map((pc) => ({ ...pc, contL: sg.contL || pc.col > sg.col, contR: sg.contR || pc.col + pc.span < sg.col + sg.span }));
      };
      const occ = []; // occ[lane][col] = taken
      const place = (sg) => {
        let lane = 0;
        while (occ[lane] && [...Array(sg.span)].some((_, k) => occ[lane][sg.col + k])) lane++;
        occ[lane] = occ[lane] || Array(7).fill(false);
        for (let k = 0; k < sg.span; k++) occ[lane][sg.col + k] = true;
        sg.lane = lane;
      };
      // Call-ins (absent, late, leaving early) go right under holidays.
      const absSegs = absences
        .flatMap((a) => {
          const sg = weekSeg(a);
          return sg ? [{ a, ...sg }] : [];
        })
        .sort((x, y) => x.col - y.col || y.span - x.span || x.e.name.localeCompare(y.e.name));
      const open = (sg) => pieces(sg).length > 0; // skip anything that falls only on closed days
      holSegs.forEach(place);
      absSegs.filter(open).forEach(place);
      segs.filter(open).forEach(place);
      const lanes = Math.min(occ.length, MAX_LANES);
      const count = Array(7).fill(0), hidden = Array(7).fill(0);
      for (const sg of [...absSegs, ...segs]) {
        if (sg.lane == null) continue;
        for (let c = sg.col; c < sg.col + sg.span; c++) {
          if (closed[c] || sg.skip?.[c]) continue;
          count[c]++;
          if (sg.lane >= MAX_LANES) hidden[c]++;
        }
      }

      const cells = days
        .map((d, i) => {
          const ds = ymd(d);
          const hol = closed[i] || holidayOn(ds);
          const cls = ['day', d.getMonth() !== m && 'other', ds === today && 'today', ds === S.selected && 'selected', (d.getDay() === 0 || d.getDay() === 6) && 'weekend', hol && 'holiday', closed[i] && 'closed']
            .filter(Boolean)
            .join(' ');
          if (closed[i]) {
            const th = holidayTheme(hol);
            return `<button class="${cls}${th ? ` themed ${th.cls}` : ''}" data-date="${ds}" title="${esc(hol.name)}: ${esc(holidayLabel(hol))}" aria-label="${fmtDate(ds, { weekday: 'long', month: 'long', day: 'numeric' })}, ${esc(hol.name)}, office closed">
            <div class="day-top"><span class="day-num">${d.getDate()}</span></div>
            <span class="closed-name">${th?.badge || `${th?.art || ''}<span>${esc(hol.name)}</span>`}<small class="closed-sub">- Closed -</small></span>
          </button>`;
          }
          return `<button class="${cls}" data-date="${ds}" aria-label="${fmtDate(ds, { weekday: 'long', month: 'long', day: 'numeric' })}${hol ? `, ${esc(hol.name)}` : ''}${count[i] ? `, ${count[i]} on PTO` : ''}">
            <div class="day-top"><span class="day-num">${d.getDate()}</span>${count[i] ? `<span class="day-count">${count[i]} off</span>` : ''}</div>
            ${hidden[i] ? `<span class="more" data-more="${ds}" title="See everyone out this day">+${hidden[i]} more</span>` : ''}
          </button>`;
        })
        .join('');

      const holBars = holSegs
        .filter((sg) => sg.lane < MAX_LANES)
        .map(
          (sg) =>
            `<div class="pto-bar hol-bar ${sg.h.kind}" style="grid-column:${sg.col + 1} / span 1;grid-row:${sg.lane + 1}" title="${esc(sg.h.name)}: ${esc(holidayLabel(sg.h))}">${esc(sg.h.name)}${sg.h.kind === 'half' ? ` <em>closes ${esc(fmtTime(sg.h.closesAt || '12:00'))}</em>` : ''}</div>`
        )
        .join('');
      const absBars = absSegs
        .filter((sg) => sg.lane < MAX_LANES)
        .flatMap(pieces)
        .map((sg) => {
          const what = absenceLabel(sg.a);
          const cls = ['pto-bar', 'abs-bar', sg.contL && 'cont-l', sg.contR && 'cont-r'].filter(Boolean).join(' ');
          const tip = `${sg.e.name}: ${what}, ${fmtRange(sg.a.start, sg.a.end)}${sg.a.note ? ` — ${sg.a.note}` : ''}${sg.a.setBy ? `\n${byLine('Set', sg.a.setBy, sg.a.setAt)}` : ''}${S.admin ? '\nClick to change' : ''}`;
          return `<div class="${cls}" data-abs="${sg.a.id}" style="--c:${sg.e.color};grid-column:${sg.col + 1} / span ${sg.span};grid-row:${sg.lane + 1}" title="${esc(tip)}">${esc(shortName(sg.e.name))} <b>${esc(what)}</b></div>`;
        })
        .join('');
      const bars = holBars + absBars + segs
        .filter((sg) => sg.lane < MAX_LANES)
        .flatMap(pieces)
        .map((sg) => {
          const pending = sg.p.status === 'pending';
          const cls = ['pto-bar', pending && 'pending', sg.contL && 'cont-l', sg.contR && 'cont-r'].filter(Boolean).join(' ');
          const hours = isPartial(sg.p) ? ptoHours(sg.p) : '';
          const tip = `${sg.e.name}: ${fmtRange(sg.p.start, sg.p.end)}${hours ? `, ${hours}` : ''}${pending ? ' (pending approval)' : ''}${sg.p.note ? ` — ${sg.p.note}` : ''}${sg.p.decidedBy ? `\n${byLine('Approved', sg.p.decidedBy, sg.p.decidedAt)}` : ''}${sg.p.isAdmin && isAdmin() ? '\nClick to change' : ''}`;
          return `<div class="${cls}${hours ? ' partial' : ''}${sg.p.isAdmin ? ` admin-pto${isAdmin() ? '' : ' locked'}` : ''}" ${sg.p.isAdmin ? `data-apto="${sg.p.id}"` : `data-pto="${sg.p.id}"`} style="--c:${sg.e.color};grid-column:${sg.col + 1} / span ${sg.span};grid-row:${sg.lane + 1}" title="${esc(tip)}">${esc(shortName(sg.e.name))}${hours ? ` <b>${esc(hours)}</b>` : ''}${pending ? ' <em>pending</em>' : ''}</div>`;
        })
        .join('');

      html += `<div class="cal-week${hidden.some(Boolean) ? ' has-more' : ''}" style="--lanes:${lanes}"><div class="week-days">${cells}</div><div class="week-bars">${bars}</div></div>`;
    }
    $('#cal-grid').innerHTML = html;
  }

  function renderPtoForm() {
    const f = $('#pto-form');
    const sel = f.employeeId;
    // Keep the person picked here; otherwise use whoever this browser last submitted for.
    const prev = sel.value || localStorage.getItem('sdh-pto-emp') || '';
    // Dates default to today until someone picks other dates.
    const today = ymd(new Date());
    if (!f.start.value) f.start.value = today;
    if (!f.end.value) f.end.value = f.start.value;
    f.end.min = f.start.value;
    if (!S.employees.length) {
      sel.innerHTML = `<option value="" disabled selected>No employees yet</option>`;
    } else {
      let opts = `<option value="" disabled ${prev ? '' : 'selected'}>Choose a person…</option>`;
      for (const r of regionTabs()) {
        const list = S.employees.filter((e) => regionOf(e) === r);
        if (list.length) opts += `<optgroup label="${esc(regionLabel(r))}">${list.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</optgroup>`;
      }
      // The admin's own name, only while signed in as admin.
      if (isAdmin()) opts += `<optgroup label="Admin"><option value="${ADMIN_ID}">${esc(adminEmp().name)}</option></optgroup>`;
      sel.innerHTML = opts;
    }
    if (S.employees.some((e) => e.id === prev) || (prev === ADMIN_ID && isAdmin())) sel.value = prev;
    updatePtoHint();
  }

  function updatePtoHint() {
    const f = $('#pto-form');
    const a = f.start.value, b = f.end.value;
    if (!(a && b && b >= a)) return ($('#pto-days-hint').textContent = '');
    const n = daysBetween(a, b);
    const days = `${n} calendar day${n === 1 ? '' : 's'}`;
    const s = f.ptoStart.value, e = f.ptoEnd.value;
    const each = n > 1 ? ` on each of ${n} days` : '';
    if (!f.fullDay.checked && f.ptoMode.value === 'leave' && TIME_RE.test(s))
      return ($('#pto-days-hint').textContent = `Leaving at ${fmtTime(s)}, out the rest of the shift${each}`);
    $('#pto-days-hint').textContent =
      f.fullDay.checked || f.ptoMode.value === 'leave' || !TIME_RE.test(s) || !TIME_RE.test(e) || e <= s
        ? days
        : `${fmtTime(s)} – ${fmtTime(e)} (${+((toMin(e) - toMin(s)) / 60).toFixed(2)} hrs)${each}`;
  }

  // "Submitted Wed, Dec 17 at 8:05 AM" (with the year if it isn't this year). Requests saved
  // without a time don't get the line.
  function submittedLine(p) {
    const d = p.createdAt ? new Date(p.createdAt) : null;
    if (!d || isNaN(d)) return '';
    const day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return `<div class="req-by req-submitted" title="${esc(d.toLocaleString())}">Submitted ${esc(day)} at ${esc(time)}</div>`;
  }
  // Pending approvals: who else in the requester's region is out on each day they'd be off.
  // Skips days the requester isn't working anyway (unless that's every day of the request).
  function regionOffDays(p, e) {
    const all = [];
    for (let day = p.start; day <= p.end; day = addDays(day, 1)) all.push(day);
    const worked = all.filter((day) => effectiveShift(e, day).on);
    const team = S.employees.filter((x) => x.id !== e.id && regionOf(x) === regionOf(e)).sort((a, b) => a.name.localeCompare(b.name));
    return (worked.length ? worked : all).map((day) => {
      const off = [], part = [], pend = [];
      for (const x of team) {
        const abs = absenceFor(x, day);
        const reqs = S.pto.filter((q) => q.employeeId === x.id && q.status !== 'denied' && q.start <= day && q.end >= day);
        const partial = reqs.filter((q) => q.status === 'approved' && isPartial(q));
        const waiting = reqs.find((q) => q.status === 'pending');
        if (reqs.some((q) => q.status === 'approved' && !isPartial(q))) off.push({ e: x, what: '' });
        else if (abs && !isLate(abs)) off.push({ e: x, what: 'call-in' });
        else if (partial.length) part.push({ e: x, what: partial.map(ptoHours).join(', ') });
        else if (waiting) pend.push({ e: x, what: isPartial(waiting) ? `pending, ${ptoHours(waiting)}` : 'pending' });
      }
      return { day, off, part, pend };
    });
  }
  function whoElseOff(p, e) {
    const dayName = (day) => fmtDate(day, { weekday: 'short', month: 'short', day: 'numeric' });
    const where = regionOf(e) ? `in ${regionLabel(regionOf(e))}` : 'without a region';
    const days = regionOffDays(p, e);
    // (x) = different people with approved time off or a call-in on any of the days; pending ones only show in the list.
    const n = new Set(days.flatMap((d) => [...d.off, ...d.part]).map((x) => x.e.id)).size;
    if (!n) return '';
    const label = `Others off ${esc(where)} (${n})`;
    const open = !!S.whoOff?.has(p.id);
    const person = (x) => `<span class="off-who"><i class="dot" style="--c:${esc(x.e.color)}"></i>${esc(x.e.name)}${x.what ? ` <em>${esc(x.what)}</em>` : ''}</span>`;
    const rows = days
      .map((d) => `<div class="off-day"><b>${esc(dayName(d.day))}</b><div>${[...d.off, ...d.part, ...d.pend].map(person).join('') || '<span class="muted">No one else</span>'}</div></div>`)
      .join('');
    return `<button type="button" class="req-off" data-who-off="${esc(p.id)}" aria-expanded="${open}" title="Show or hide who's off">
        <span class="off-head"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>${label}</span></button>
      <div class="off-list"${open ? '' : ' hidden'}>${rows}</div>`;
  }
  function requestRow(p, showOff = false) {
    const e = emp(p.employeeId);
    if (!e) return '';
    const days = daysBetween(p.start, p.end);
    let btns = '';
    const limitHit = p.autoDenied && p.status === 'denied';
    if (S.admin) {
      btns =
        p.status === 'pending'
          ? `<button class="btn ok xs" data-approve="${p.id}">Approve</button><button class="btn ghost xs" data-deny="${p.id}">Deny</button>`
          : limitHit && !p.reviewed
          ? `<button class="btn ok xs" data-approve="${p.id}" title="Approve even though the region is at its PTO limit">Override &amp; approve</button><button class="btn ghost xs" data-keep-denied="${p.id}">Keep denied</button>`
          : `${limitHit ? `<button class="btn ok xs" data-approve="${p.id}" title="Approve even though the region is at its PTO limit">Override</button>` : ''}<button class="btn ghost xs" data-reset="${p.id}">Reopen</button><button class="btn ghost xs" data-del-pto="${p.id}">Delete</button>`;
    }
    const limitNote = limitHit
      ? `<div class="req-limit">Over the ${esc(regionLabel(regionOf(e)))} PTO limit on ${esc(listDays(p.limitDays || []))}${p.reviewed ? ' · kept denied' : ''}</div>`
      : p.overridden ? `<div class="req-limit ok">Approved over the PTO limit</div>` : '';
    return `<div class="req">
      ${avatar(e)}
      <div class="req-main">
        <div class="req-title">${esc(e.name)} ${regionTag(e)} <span class="tag ${esc(p.status)}">${esc(p.status[0].toUpperCase() + p.status.slice(1))}</span></div>
        <div class="req-meta">${esc(fmtRange(p.start, p.end))} · ${
          isPartial(p) ? `${esc(ptoHours(p))}${days > 1 ? ` on ${days} days` : ''}` : `${days} day${days === 1 ? '' : 's'}`
        }</div>
        ${limitNote}
        ${showOff ? whoElseOff(p, e) : ''}
        ${p.note ? `<div class="req-note">“${esc(p.note)}”</div>` : ''}
        ${submittedLine(p)}
        ${p.decidedBy && !(limitHit && p.decidedBy.startsWith('Automatic')) ? `<div class="req-by">${esc(byLine(p.status === 'denied' ? 'Denied' : 'Approved', p.decidedBy, p.decidedAt))}</div>` : ''}
      </div>
      <div class="req-actions">${btns}</div>
    </div>`;
  }

  function renderPtoList() {
    $$('#pto-filter button').forEach((b) => b.classList.toggle('on', b.dataset.f === S.ptoFilter));
    // Person picker: everyone who has a request.
    const sel = $('#pto-person');
    const people = [...new Set(S.pto.map((p) => p.employeeId))].map(emp).filter((e) => e && ptoVisible(e)).sort((a, b) => a.name.localeCompare(b.name));
    if (S.ptoPerson && !people.some((e) => e.id === S.ptoPerson)) S.ptoPerson = '';
    const opts = `<option value="">Everyone</option>` + people.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('');
    if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
    sel.value = S.ptoPerson || '';

    const today = ymd(new Date());
    const list = S.pto.filter(
      (p) => (S.ptoFilter === 'all' || p.status === S.ptoFilter) && emp(p.employeeId) && ptoVisible(emp(p.employeeId)) && (!S.ptoPerson || p.employeeId === S.ptoPerson)
    );
    if (!list.length) {
      $('#pto-list').innerHTML = `<div class="empty-big">No ${S.ptoFilter === 'all' ? '' : S.ptoFilter + ' '}requests to show.</div>`;
      return;
    }
    // Upcoming and current first (soonest at the top), then past (most recent first, folded away).
    const upcoming = list.filter((p) => p.end >= today).sort((a, b) => a.start.localeCompare(b.start));
    const past = list.filter((p) => p.end < today).sort((a, b) => b.start.localeCompare(a.start));
    const byMonth = (rows) => {
      let html = '', cur = '';
      for (const p of rows) {
        const m = p.start.slice(0, 7);
        if (m !== cur) {
          cur = m;
          const n = rows.filter((x) => x.start.startsWith(m)).length;
          html += `<div class="req-month">${esc(fmtDate(`${m}-01`, { month: 'long', year: 'numeric' }))}<span>${n}</span></div>`;
        }
        html += requestRow(p);
      }
      return html;
    };
    $('#pto-list').innerHTML =
      `<div class="req-sec">Upcoming &amp; current<span>${upcoming.length}</span></div>` +
      (upcoming.length ? byMonth(upcoming) : `<div class="empty">Nothing upcoming.</div>`) +
      (past.length
        ? `<button type="button" class="req-sec req-past-toggle" id="pto-past-toggle" aria-expanded="${!!S.ptoPast}">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M9 6l6 6-6 6"/></svg>Past<span>${past.length}</span></button>` +
          (S.ptoPast ? byMonth(past) : '')
        : '');
  }

  // ---------- Admin ----------
  // Upcoming Schedule Adjustments filter: first and last day of each choice. Weeks run Mon–Sun, like Home.
  const adjWeek = (today, n) => {
    const mon = addDays(today, -((parseYmd(today).getDay() + 6) % 7) + n * 7);
    return [mon, addDays(mon, 6)];
  };
  const adjMonth = (today, n) => {
    const d = parseYmd(today);
    return [ymd(new Date(d.getFullYear(), d.getMonth() + n, 1)), ymd(new Date(d.getFullYear(), d.getMonth() + n + 1, 0))];
  };
  const ADJ_RANGES = {
    today: { range: (t) => [t, t], empty: ' today' },
    week: { range: (t) => adjWeek(t, 0), empty: ' for the rest of this week' },
    nextweek: { range: (t) => adjWeek(t, 1), empty: ' next week' },
    month: { range: (t) => adjMonth(t, 0), empty: ' for the rest of this month' },
    nextmonth: { range: (t) => adjMonth(t, 1), empty: ' next month' },
    all: { range: () => ['0000-01-01', '9999-12-31'], empty: '' },
  };
  function renderAdmin() {
    $('#admin-login').hidden = S.admin;
    $('#admin-panel').hidden = !S.admin;
    if (!S.admin) return;

    $('#conflict-banner').hidden = !S.conflicts.length;
    $('#conflict-files').textContent = S.conflicts.join(', ');

    const today = ymd(new Date());
    const st = dayStatus(today);
    const pending = S.pto.filter((p) => p.status === 'pending');
    const upcoming = S.pto.filter((p) => p.status === 'approved' && p.end >= today).length;
    $('#admin-stats').innerHTML = [
      [S.employees.length, 'Team members'],
      [st.working.length, 'Working today'],
      [pending.length, 'Pending requests'],
      [upcoming, 'Upcoming approved PTO'],
    ].map(([v, l]) => `<div class="card stat"><div class="stat-v">${v}</div><div class="stat-l">${l}</div></div>`).join('');

    // Pending requests, plus auto-denied ones (over the PTO limit) a manager hasn't looked at yet.
    const review = [...pending, ...S.pto.filter(needsReview)];
    $('#approval-list').innerHTML = review.length
      ? review.sort((a, b) => a.start.localeCompare(b.start)).map((p) => requestRow(p, true)).join('')
      : `<div class="empty-big">You're all caught up ✨</div>`;

    if (!S.employees.length) {
      $('#team-list').innerHTML = `<div class="empty-big">No team members yet. Click <b>Add employee</b> to get started.</div>`;
    } else {
      const header = `<div class="tt-row tt-head">
        <span>Employee</span><span>Schedule</span><span>Employee ID</span><span>Contact</span><span>Start date</span><span></span>
      </div>`;
      $('#team-list').innerHTML =
        `<div class="team-table ${S.admin ? '' : 'no-actions'}">` +
        header +
        regionGroups()
          .map((r) => {
            // Earliest start date first; anyone without a start date goes last, by name.
            const list = S.employees
              .filter((e) => regionOf(e) === r)
              .sort((x, y) => (x.startDate || '9999').localeCompare(y.startDate || '9999') || x.name.localeCompare(y.name));
            const hiddenNote = isHidden(r) ? `<em>hidden</em>` : '';
            const head = `<div class="team-group"><i style="--c:${REGION_COLORS[r]}"></i>${esc(regionLabel(r))}${hiddenNote}<span>${list.length}</span></div>`;
            return head + (list.length ? list.map(teamRow).join('') : `<div class="empty tt-empty">No one assigned yet.</div>`);
          })
          .join('') +
        `</div>`;
    }

    $('#folder-name').textContent = `${S.dir?.name || ''}/${DATA_FILE}`;
    $('#split-toggle').checked = splitsEnabled();

    // Coverage hours editor (left alone while someone is editing it).
    if (!S.covDirty) renderCoverageEditor();
    if (!S.ptoMaxDirty) {
      const max = S.data.settings.ptoMax || {};
      $('#ptomax-list').innerHTML = REGIONS.filter((r) => !isHidden(r))
        .map(
          (r) => `<label class="ptomax-row"><span class="rc-name"><i style="--c:${REGION_COLORS[r]}"></i>${esc(r)}</span>
            <input type="number" min="1" max="99" step="1" inputmode="numeric" data-ptomax="${esc(r)}" value="${max[r] || ''}" placeholder="No limit" aria-label="Max people on PTO per day in ${esc(r)}" /></label>`
        )
        .join('');
    }
    renderHolidays();
    // One entry per day that has a gap, listing each affected region.
    const alerts = [];
    for (let i = 0; i < 14; i++) {
      const d = addDays(today, i);
      const bad = regionGaps(d).filter((x) => x.gaps.length).map((x) => ({ ...x, dismissed: gapDismissed(d, x.region, x.gaps) }));
      if (bad.length) alerts.push({ d, bad, open: bad.some((x) => !x.dismissed) });
    }
    const checked = checkedRegions();
    // The Coverage gaps button turns red with a count of days that have a gap nobody dismissed.
    const gapDays = checked.length ? alerts.filter((a) => a.open).length : 0;
    $('#gaps-open').classList.toggle('alert', gapDays > 0);
    $('#gaps-count').hidden = !gapDays;
    $('#gaps-count').textContent = gapDays;
    $('#gaps-open').title = gapDays ? `${gapDays} day${gapDays === 1 ? '' : 's'} with a coverage gap in the next 14 days` : 'No coverage gaps in the next 14 days';
    $('#cov-alerts').innerHTML = !checked.length
      ? `<div class="empty-big">Gap alerts are off for every region. Turn them on under Settings → Regions.</div>`
      : alerts.length
      ? alerts
          .map(
            ({ d, bad, open }) => `<div class="req${open ? '' : ' gap-dismissed'}">
              <span class="gap-dot"></span>
              <div class="req-main">
                <div class="req-title">${fmtDate(d, { weekday: 'short', month: 'short', day: 'numeric' })}${d === today ? ' <span class="tag pending">Today</span>' : ''}</div>
                ${bad
                  .map((x) => `<div class="req-meta"><span class="rtag" style="--c:${REGION_COLORS[x.region]}">${esc(x.region)}</span> No coverage ${x.gaps.map((g) => esc(fmtGap(g))).join(', ')}
                    ${x.dismissed
                      ? `<span class="muted">· dismissed</span> <button type="button" class="link-btn" data-undismiss-gap="${d}" data-region="${esc(x.region)}">Undo</button>`
                      : `<button type="button" class="link-btn" data-dismiss-gap="${d}" data-region="${esc(x.region)}">Dismiss</button>`}</div>`)
                  .join('')}
              </div>
              <button class="btn ghost xs" data-goto-day="${d}" data-goto-region="${bad.length === 1 ? esc(bad[0].region) : 'all'}">View</button>
            </div>`
          )
          .join('')
      : `<div class="empty-big">No coverage gaps in the next 14 days ✓</div>`;

    const adjKey = ADJ_RANGES[S.adjRange] ? S.adjRange : 'week'; // opens on This Week
    $('#adj-range').value = adjKey;
    const [adjFrom, adjTo] = ADJ_RANGES[adjKey].range(today);
    // Not over yet, and at least one day falls in the chosen range.
    const adjs = [...S.overrides, ...(S.data.breakDays || []).map((x) => ({ ...x, isBreaks: true }))]
      .filter((o) => o.end >= today && o.start <= adjTo && o.end >= adjFrom && emp(o.employeeId))
      .sort((a, b) => a.start.localeCompare(b.start) || a.employeeId.localeCompare(b.employeeId));
    const ADJ_SHOW = 5;
    const more = adjs.length - ADJ_SHOW;
    $('#adj-more').hidden = more <= 0;
    $('#adj-more').textContent = S.adjAll ? 'Show less' : `Show ${more} more`;
    $('#adj-list').innerHTML = adjs.length
      ? (S.adjAll ? adjs : adjs.slice(0, ADJ_SHOW))
          .map((o) => {
            const e = emp(o.employeeId);
            if (o.isBreaks)
              return personRow(
                e,
                `<div class="req-actions"><button class="btn ghost xs" data-del-brk="${esc(o.id)}">Remove</button></div>`,
                `${esc(fmtRange(o.start, o.end))} · <b>${esc(breaksText(o, e))}</b>${o.note ? ' · ' + esc(o.note) : ''}`
              );
            return personRow(
              e,
              `<div class="req-actions"><button class="btn ghost xs" data-del-ovr="${o.id}">Remove</button></div>`,
              `${esc(fmtRange(o.start, o.end))} · <b>${fmtTime(o.startTime)} – ${fmtTime(o.endTime)}</b>${o.allDays ? ' · incl. days off' : ''}${o.note ? ' · ' + esc(o.note) : ''}`
            );
          })
          .join('')
      : `<div class="empty-big">No ${adjKey === 'all' ? 'upcoming ' : ''}adjustments${ADJ_RANGES[adjKey].empty}.</div>`;
    renderHistory();

    // Regions table: show/hide, and per-region coverage gap alerts.
    $('#region-toggles').innerHTML =
      `<div class="rt-row rt-head"><span>Region</span><span>Show</span><span>Gap alerts</span><span></span></div>` +
      REGIONS.map((r) => {
        const n = S.employees.filter((e) => regionOf(e) === r).length;
        const hidden = isHidden(r);
        const delTip = n ? `Move the ${n === 1 ? 'person' : `${n} people`} in ${r} to another region first` : `Remove ${r}`;
        return `<div class="rt-row" draggable="true" data-region-row="${esc(r)}">
          <span class="rt-name"><span class="drag-handle" title="Drag to reorder" aria-hidden="true">${GRIP_ICON}</span><i style="--c:${REGION_COLORS[r]}"></i>${esc(r)}<span class="muted small">${n} ${n === 1 ? 'person' : 'people'}</span></span>
          <label class="toggle"><input type="checkbox" data-region-toggle="${esc(r)}" ${hidden ? '' : 'checked'} aria-label="Show ${esc(r)}" /></label>
          <label class="toggle" title="${hidden ? 'Hidden regions are not checked' : ''}"><input type="checkbox" data-cov-toggle="${esc(r)}" ${alertsOn(r) ? 'checked' : ''} ${hidden ? 'disabled' : ''} aria-label="Gap alerts for ${esc(r)}" /></label>
          <button type="button" class="btn ghost icon xs" data-del-region="${esc(r)}" aria-label="Remove ${esc(r)}" title="${esc(delTip)}">${X_ICON}</button>
        </div>`;
      }).join('');

    // On-call paging link (kept in data.json only). Don't overwrite while someone is typing.
    const an = $('#admin-name-form').adminName;
    if (document.activeElement !== an && !S.adminNameDirty) an.value = S.data.settings.adminName || '';
    const fn = $('#folder-form').folderName;
    if (document.activeElement !== fn && !S.folderDirty) fn.value = teamFolder();
    const here = S.dir?.name || '';
    $('#folder-current').innerHTML = here
      ? sameFolder(here, teamFolder())
        ? `This PC is connected to <b>${esc(here)}</b>.`
        : `<span class="folder-warn">This PC is connected to <b>${esc(here)}</b>, which doesn't match. Rename the folder in Teams to the name above, or change the name back.</span>`
      : '';
    const pg = $('#paging-form').pagingUrl;
    const url = S.data.settings.pagingUrl || '';
    if (document.activeElement !== pg && !S.pagingDirty) pg.value = url;
    $('#paging-open').hidden = !url;
    $('#paging-open').href = url || '#';

    // Job titles offered in Edit employee.
    $('#role-list').innerHTML = roles().length
      ? roles()
          .map((r) => {
            const n = S.employees.filter((e) => e.role === r).length;
            return `<div class="role-row" draggable="true" data-role="${esc(r)}"><span class="drag-handle" title="Drag to reorder" aria-hidden="true">${GRIP_ICON}</span><span>${esc(r)}</span><span class="muted small">${n ? `${n} ${n === 1 ? 'person' : 'people'}` : ''}</span><button type="button" class="btn ghost icon xs" data-del-role="${esc(r)}" aria-label="Remove ${esc(r)}" title="Remove">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>`;
          })
          .join('')
      : `<p class="muted small">No titles yet. Add one below.</p>`;
    renderReport();
  }

  // ---------- history ----------
  // Oldest at the top, today at the bottom (like a chat). "Show earlier" reaches back a week at a time.
  const HIST_ICONS = { approved: '✓', denied: '✕', pending: '↺', adjust: '⏱', unadjust: '⏱', split: '⇄', unsplit: '⇄', late: '⏰', absent: '●', unabsent: '○', merge: '⇊' };
  function renderHistory() {
    const box = $('#hist-list');
    const today = ymd(new Date());
    if (!S.histFrom) S.histFrom = today;
    const all = S.data?.history || [];
    const dayOf = (h) => ymd(new Date(h.at));
    const shown = all.filter((h) => S.histAll || dayOf(h) >= S.histFrom).sort((a, b) => a.at.localeCompare(b.at));
    const older = S.histAll ? [] : all.filter((h) => dayOf(h) < S.histFrom);
    const groups = new Map();
    if (!S.histAll || shown.length) groups.set(today, []); // Today is always shown, even if it's empty
    for (const h of shown) {
      const k = dayOf(h);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(h);
    }
    const dayLabel = (k) => (k === today ? 'Today' : k === addDays(today, -1) ? 'Yesterday' : fmtDate(k, { weekday: 'long', month: 'short', day: 'numeric', year: k.slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric' }));
    const row = (h) => {
      const e = emp(h.employeeId);
      const time = new Date(h.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      return `<div class="hist-row k-${esc(h.kind || '')}">
        <span class="hist-time">${esc(time)}</span>
        <span class="hist-ico" aria-hidden="true">${HIST_ICONS[h.kind] || '•'}</span>
        <div class="hist-main">
          <div class="hist-title"><b>${esc(h.action)}</b>${h.name || e ? ` · <span class="hist-who" style="--c:${e?.color || 'var(--faint)'}">${esc(e?.name || h.name)}</span>` : ''}</div>
          <div class="req-meta">${h.detail ? `${esc(h.detail)} · ` : ''}by ${esc(whoLabel(h.by) || 'Unknown')}</div>
        </div>
      </div>`;
    };
    const top = S.histAll
      ? `<div class="hist-top muted small">${all.length ? 'Beginning of history' : ''}</div>`
      : older.length
      ? `<div class="hist-top"><button type="button" class="btn ghost xs" id="hist-earlier">Show earlier</button><button type="button" class="btn ghost xs" id="hist-all">Show all (${all.length})</button></div>`
      : `<div class="hist-top muted small">${all.length ? 'Beginning of history' : 'Actions will be logged here from now on.'}</div>`;
    const html =
      top +
      [...groups.keys()]
        .sort()
        .map((k) => `<div class="hist-day">${esc(dayLabel(k))}</div>${groups.get(k).length ? groups.get(k).map(row).join('') : `<div class="empty hist-empty">Nothing logged ${k === today ? 'today' : 'this day'} yet.</div>`}`)
        .join('');
    if (box.dataset.html === html) return; // unchanged: leave the scroll position alone
    // The box is column-reverse, so it opens scrolled to the newest entry and stays
    // anchored to the bottom when older days are added above.
    box.innerHTML = `<div>${html}</div>`;
    box.dataset.html = html;
  }

  // ---------- call-in report ----------
  // Absences (Sick, Personal, Other, Late, Leaving early) for one person or everyone over a date range.
  const REP_REASONS = ['Sick', 'Personal', 'Other', 'Late', LEAVING];
  function repRange(preset) {
    const today = ymd(new Date());
    if (preset === 'all') {
      const first = (S.data?.absences || []).reduce((m, a) => (a.start < m ? a.start : m), today);
      return { from: first, to: today };
    }
    if (preset === 'year') return { from: `${today.slice(0, 4)}-01-01`, to: today };
    return { from: addDays(today, -(+preset - 1)), to: today };
  }
  // Their regular working days inside the part of the absence that falls in the range (at least 1).
  function repDays(a, e, from, to) {
    const s = a.start > from ? a.start : from, en = a.end < to ? a.end : to;
    let n = 0;
    for (let d = s; d <= en; d = addDays(d, 1)) if (e.schedule?.[parseYmd(d).getDay()]?.on) n++;
    return Math.max(n, 1);
  }
  function reportRows() {
    const r = S.rep;
    return (S.data?.absences || [])
      .filter((a) => emp(a.employeeId) && (!r.emp || a.employeeId === r.emp) && a.start <= r.to && a.end >= r.from)
      .map((a) => {
        const e = emp(a.employeeId);
        const timed = isLate(a);
        return { a, e, timed, days: timed ? 0 : repDays(a, e, r.from, r.to) };
      })
      .sort((x, y) => y.a.start.localeCompare(x.a.start) || x.e.name.localeCompare(y.e.name));
  }
  function repCounts(rows) {
    const c = { total: rows.length, days: 0 };
    for (const x of rows) {
      c[x.a.reason] = (c[x.a.reason] || 0) + 1;
      c.days += x.days;
    }
    return c;
  }
  function repWhen(x) {
    const r = fmtRangeShort(x.a.start, x.a.end);
    return x.timed ? `${r} · ${x.a.reason === LEAVING ? 'left at' : 'in at'} ${fmtTime(x.a.arriveAt)}` : r;
  }
  function renderReport() {
    if (!S.rep) S.rep = { emp: '', preset: 'year', ...repRange('year') };
    const r = S.rep;
    if (r.emp && !emp(r.emp)) r.emp = '';
    if (r.preset) Object.assign(r, repRange(r.preset));
    const sel = $('#rep-emp');
    sel.innerHTML =
      `<option value="">Everyone</option>` +
      regionGroups()
        .map((g) => {
          const list = S.employees.filter((e) => regionOf(e) === g).sort((x, y) => x.name.localeCompare(y.name));
          return list.length ? `<optgroup label="${esc(regionLabel(g))}">${list.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</optgroup>` : '';
        })
        .join('');
    sel.value = r.emp;
    if (document.activeElement !== $('#rep-from')) $('#rep-from').value = r.from;
    if (document.activeElement !== $('#rep-to')) $('#rep-to').value = r.to;
    $$('#rep-presets [data-rep-preset]').forEach((b) => b.classList.toggle('on', b.dataset.repPreset === r.preset));

    const rows = reportRows();
    const c = repCounts(rows);
    const chip = (v, l, cls = '') => `<div class="rep-stat ${cls}"><b>${v}</b><span>${l}</span></div>`;
    $('#rep-summary').innerHTML =
      chip(c.total, c.total === 1 ? 'Occurrence' : 'Occurrences', 'main') +
      chip(c.days, c.days === 1 ? 'Day missed' : 'Days missed') +
      REP_REASONS.map((x) => chip(c[x] || 0, x, c[x] ? '' : 'zero')).join('') +
      Object.keys(c)
        .filter((k) => !['total', 'days', ...REP_REASONS].includes(k))
        .map((k) => chip(c[k], k))
        .join('');
    $('#rep-csv').disabled = $('#rep-print').disabled = !rows.length;

    const range = fmtRange(r.from, r.to);
    if (!rows.length) {
      $('#rep-list').innerHTML = `<div class="empty-big">No call-ins ${r.emp ? `for ${esc(emp(r.emp).name)} ` : ''}from ${esc(range)}.</div>`;
      return;
    }
    if (!r.emp) {
      // Everyone: one line per person, most occurrences first. Click to see their details.
      const by = new Map();
      for (const x of rows) (by.get(x.e.id) || by.set(x.e.id, []).get(x.e.id)).push(x);
      const people = [...by.values()].sort((p, q) => q.length - p.length || p[0].e.name.localeCompare(q[0].e.name));
      $('#rep-list').innerHTML =
        `<div class="rep-table"><div class="rep-row rep-head"><span>Employee</span><span>Total</span><span>Days</span>${REP_REASONS.map((x) => `<span>${x === LEAVING ? 'Left early' : x}</span>`).join('')}<span>Last</span></div>` +
        people
          .map((list) => {
            const e = list[0].e, k = repCounts(list);
            return `<button type="button" class="rep-row" data-rep-person="${e.id}" title="Show ${esc(e.name)}'s call-ins">
              <span class="rep-name">${avatar(e)}<span>${esc(e.name)}</span></span><b>${k.total}</b><span>${k.days}</span>
              ${REP_REASONS.map((x) => `<span class="${k[x] ? '' : 'muted'}">${k[x] || '–'}</span>`).join('')}
              <span class="muted small">${esc(fmtRangeShort(list[0].a.start, list[0].a.start))}</span></button>`;
          })
          .join('') +
        `</div>`;
      return;
    }
    $('#rep-list').innerHTML = rows
      .map(
        (x) => `<div class="req rep-item">
          <span class="tag absent">${esc(x.a.reason)}</span>
          <div class="req-main">
            <div class="req-title">${esc(repWhen(x))}${x.days > 1 ? ` <span class="muted small">· ${x.days} work days</span>` : ''}</div>
            ${x.a.note || x.a.setBy ? `<div class="req-meta">${x.a.note ? esc(x.a.note) : ''}${x.a.note && x.a.setBy ? ' · ' : ''}${x.a.setBy ? `<span class="req-by">${esc(byLine('Set', x.a.setBy, x.a.setAt))}</span>` : ''}</div>` : ''}
          </div>
          <button type="button" class="btn ghost xs" data-rep-abs="${x.a.id}">Edit</button>
        </div>`
      )
      .join('');
  }
  function reportTitle() {
    const r = S.rep;
    return `Call-in report · ${r.emp ? emp(r.emp).name : 'Everyone'} · ${fmtRange(r.from, r.to)}`;
  }
  function downloadReportCsv() {
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['Employee', 'Region', 'Start', 'End', 'Reason', 'Time', 'Work days', 'Note', 'Set by', 'Set on'].map(q).join(',')];
    for (const x of reportRows())
      lines.push(
        [x.e.name, regionLabel(regionOf(x.e)), x.a.start, x.a.end, x.a.reason, x.timed ? fmtTime(x.a.arriveAt) : '', x.days || '',x.a.note || '', x.a.setBy ? whoLabel(x.a.setBy) : '', x.a.setAt ? x.a.setAt.slice(0, 10) : '']
          .map(q)
          .join(',')
      );
    const r = S.rep;
    const who = r.emp ? emp(r.emp).name.replace(/[^\w-]+/g, '-') : 'everyone';
    const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: `call-ins-${who}-${r.from}-to-${r.to}.csv` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function printReport() {
    const rows = reportRows(), c = repCounts(rows);
    const w = window.open('', '_blank', 'width=900,height=700');
    if (!w) return toast('Allow pop-ups to print the report', 'warn');
    const sums = [`${c.total} occurrence${c.total === 1 ? '' : 's'}`, `${c.days} day${c.days === 1 ? '' : 's'} missed`, ...REP_REASONS.filter((x) => c[x]).map((x) => `${x}: ${c[x]}`)].join(' · ');
    const body = rows
      .map((x) => `<tr><td>${esc(x.e.name)}</td><td>${esc(repWhen(x))}</td><td>${esc(x.a.reason)}</td><td>${x.days || ''}</td><td>${esc(x.a.note || '')}</td><td>${x.a.setBy ? esc(byLine('Set', x.a.setBy, x.a.setAt)) : ''}</td></tr>`)
      .join('');
    w.document.write(`<!DOCTYPE html><html><head><title>${esc(reportTitle())}</title><style>
      body{font:13px/1.45 'Segoe UI',system-ui,sans-serif;color:#111;margin:28px}h1{font-size:19px;margin:0 0 4px}p{margin:0 0 16px;color:#555}
      table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #ddd;vertical-align:top}th{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#666}
      </style></head><body><h1>${esc(reportTitle())}</h1><p>${esc(sums)} · Printed ${esc(fmtDate(ymd(new Date()), { month: 'short', day: 'numeric', year: 'numeric' }))}</p>
      <table><thead><tr><th>Employee</th><th>When</th><th>Reason</th><th>Work days</th><th>Note</th><th>Set by</th></tr></thead><tbody>${body}</tbody></table></body></html>`);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 200);
  }

  // ---------- PTO report (PTO tab → Report, admins and supervisors) ----------
  // A printable calendar of time off over a range, with totals per person, or the same as a CSV.
  // Week / Month / 3 / 6 months start from the month showing on the PTO calendar; Year is that month's year.
  function ptoRepRange(preset) {
    const today = ymd(new Date());
    const vy = S.view.getFullYear(), vm = S.view.getMonth();
    const mStart = (n) => ymd(new Date(vy, vm + n, 1));
    const mEnd = (n) => ymd(new Date(vy, vm + n + 1, 0));
    if (preset === 'week') {
      // This week when the calendar shows this month, otherwise the first week of the month shown. Sun–Sat, like the calendar.
      const base = today.slice(0, 7) === mStart(0).slice(0, 7) ? today : mStart(0);
      const sun = addDays(base, -parseYmd(base).getDay());
      return { from: sun, to: addDays(sun, 6) };
    }
    if (preset === 'month') return { from: mStart(0), to: mEnd(0) };
    if (preset === '3') return { from: mStart(0), to: mEnd(2) };
    if (preset === '6') return { from: mStart(0), to: mEnd(5) };
    if (preset === 'year') return { from: `${vy}-01-01`, to: `${vy}-12-31` };
    // All: every month from the first time off on record to the last.
    const items = [...S.pto.filter((p) => p.status !== 'denied'), ...(S.data?.absences || [])];
    if (!items.length) return { from: mStart(0), to: mEnd(0) };
    const first = items.reduce((m, x) => (x.start < m ? x.start : m), items[0].start);
    const last = items.reduce((m, x) => (x.end > m ? x.end : m), items[0].end);
    const l = parseYmd(last);
    return { from: `${first.slice(0, 7)}-01`, to: ymd(new Date(l.getFullYear(), l.getMonth() + 1, 0)) };
  }
  function ptoRepPeople() {
    const r = S.ptoRep;
    return S.employees.filter((e) => ptoVisible(e) && (r.region === 'all' || regionOf(e) === r.region) && (!r.emp || e.id === r.emp));
  }
  // Each request (and call-in, if included) in the range, with the work days it covers
  // there: the same days the calendar draws it on, minus full-day holidays.
  function ptoRepItems() {
    const r = S.ptoRep;
    const ids = new Set(ptoRepPeople().map((e) => e.id));
    const inRange = (x) => ids.has(x.employeeId) && x.start <= r.to && x.end >= r.from;
    const closed = (ds) => holidaysOn(ds).some((h) => h.kind === 'full');
    const daysIn = (x) => calShownDays(x).filter((ds) => ds >= r.from && ds <= r.to && !closed(ds));
    const pto = S.pto
      .filter((p) => (p.status === 'approved' || (r.pending && p.status === 'pending')) && inRange(p))
      .map((p) => ({ kind: 'pto', x: p, e: emp(p.employeeId), days: daysIn(p) }));
    const abs = r.callins ? visibleAbsences().filter(inRange).map((a) => ({ kind: 'abs', x: a, e: emp(a.employeeId), days: daysIn(a) })) : [];
    return [...pto, ...abs].filter((it) => it.days.length).sort((a, b) => a.x.start.localeCompare(b.x.start) || a.e.name.localeCompare(b.e.name));
  }
  function ptoRepTotals(items) {
    const per = new Map();
    for (const it of items) {
      if (!per.has(it.e.id)) per.set(it.e.id, { e: it.e, days: 0, part: 0, pend: 0, calls: 0, reqs: 0 });
      const k = per.get(it.e.id);
      if (it.kind === 'abs') k.calls++;
      else {
        k.reqs++;
        if (it.x.status === 'pending') k.pend += it.days.length;
        else if (isPartial(it.x)) k.part += it.days.length;
        else k.days += it.days.length;
      }
    }
    const people = [...per.values()].sort((a, b) => a.e.name.localeCompare(b.e.name));
    const sum = (f) => people.reduce((n, p) => n + p[f], 0);
    return { people, days: sum('days'), part: sum('part'), pend: sum('pend'), calls: sum('calls'), reqs: sum('reqs') };
  }
  const ptoRepType = (it) => (it.kind === 'abs' ? absenceLabel(it.x) : isPartial(it.x) ? ptoHours(it.x) : 'Full day');
  const ptoRepStatus = (it) => (it.kind === 'abs' ? 'Call-in' : it.x.status === 'pending' ? 'Pending' : 'Approved');
  const ptoRepBy = (it) => (it.kind === 'abs' ? byLine('Set', it.x.setBy, it.x.setAt) : byLine('Approved', it.x.decidedBy, it.x.decidedAt));
  function ptoRepFilters() {
    const r = S.ptoRep;
    return [r.emp ? emp(r.emp)?.name : r.region === 'all' ? 'All regions' : regionLabel(r.region), r.pending ? 'approved and pending' : 'approved only', r.callins && 'with call-ins'].filter(Boolean).join(' · ');
  }

  function renderPtoRep() {
    const r = S.ptoRep;
    if (r.preset) Object.assign(r, ptoRepRange(r.preset));
    $$('#ptorep-presets [data-p]').forEach((b) => b.classList.toggle('on', b.dataset.p === r.preset));
    if (document.activeElement !== $('#ptorep-from')) $('#ptorep-from').value = r.from;
    if (document.activeElement !== $('#ptorep-to')) $('#ptorep-to').value = r.to;
    const shown = S.view.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const thisMonth = ymd(new Date()).slice(0, 7) === ymd(S.view).slice(0, 7);
    const hint = {
      week: thisMonth ? 'This week' : `First week of ${shown}`,
      month: `${shown}, the month showing on the calendar`,
      3: `3 months starting with ${shown}, the month showing on the calendar`,
      6: `6 months starting with ${shown}, the month showing on the calendar`,
      year: `${S.view.getFullYear()}, the year showing on the calendar`,
      all: 'Everything on record',
    }[r.preset] || 'Your own dates';
    $('#ptorep-anchor').textContent = `${fmtRange(r.from, r.to)} · ${hint}`;

    const regions = regionTabs();
    if (r.region !== 'all' && !regions.includes(r.region)) r.region = 'all';
    $('#ptorep-region').innerHTML = `<option value="all">All regions</option>` + regions.map((g) => `<option value="${esc(g)}">${esc(regionLabel(g))}</option>`).join('');
    $('#ptorep-region').value = r.region;
    const groups = (r.region === 'all' ? regions : [r.region])
      .map((g) => {
        const list = S.employees.filter((e) => regionOf(e) === g && ptoVisible(e)).sort((x, y) => x.name.localeCompare(y.name));
        return list.length ? `<optgroup label="${esc(regionLabel(g))}">${list.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</optgroup>` : '';
      })
      .join('');
    $('#ptorep-emp').innerHTML = `<option value="">Everyone</option>${groups}`;
    if (r.emp && !$(`#ptorep-emp option[value="${r.emp}"]`)) r.emp = '';
    $('#ptorep-emp').value = r.emp;
    $('#ptorep-pending').checked = r.pending;
    $('#ptorep-callins').checked = r.callins;
    $('#ptorep-hol').checked = r.hol;

    const items = ptoRepItems(), t = ptoRepTotals(items);
    const pl = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
    $('#ptorep-count').innerHTML = items.length
      ? [pl(t.people.length, 'person', 'people'), pl(t.days + t.part, 'PTO day'), r.pending && t.pend && `${pl(t.pend, 'day')} pending`, r.callins && t.calls && pl(t.calls, 'call-in')].filter(Boolean).map(esc).join(' · ')
      : `<span class="muted">No time off ${r.emp ? `for ${esc(emp(r.emp).name)} ` : ''}in this range.</span>`;
    $('#ptorep-csv').disabled = !items.length;
  }
  function openPtoReport() {
    if (!S.admin) return;
    if (!S.ptoRep) S.ptoRep = { preset: 'month', region: 'all', emp: '', pending: true, callins: false, hol: true };
    renderPtoRep(); // presets are worked out again from the month showing on the calendar

    $('#ptorep-dialog').showModal();
  }

  function ptoRepHtml() {
    const r = S.ptoRep, items = ptoRepItems(), t = ptoRepTotals(items);
    const today = ymd(new Date());
    const byDay = new Map();
    for (const it of items) for (const ds of it.days) (byDay.get(ds) || byDay.set(ds, []).get(ds)).push(it);
    const order = (it) => (it.kind === 'abs' ? 0 : it.x.status === 'approved' ? 1 : 2);
    for (const list of byDay.values()) list.sort((a, b) => order(a) - order(b) || a.e.name.localeCompare(b.e.name));

    const chip = (it) => {
      const what = it.kind === 'abs' ? absenceLabel(it.x) : isPartial(it.x) ? ptoHours(it.x) : '';
      const cls = it.kind === 'abs' ? 'abs' : it.x.status;
      return `<div class="it ${cls}" style="--c:${esc(it.e.color)}">${esc(shortName(it.e.name))}${what ? ` <em>${esc(what)}</em>` : ''}${cls === 'pending' ? ' <em>pending</em>' : ''}</div>`;
    };
    const td = (ds, inMonth, label) => {
      if (!inMonth) return '<td class="out"></td>';
      const dow = parseYmd(ds).getDay(), inR = ds >= r.from && ds <= r.to;
      const hols = holidaysOn(ds), closed = hols.some((h) => h.kind === 'full');
      const list = inR ? byDay.get(ds) || [] : [];
      const cls = [(dow === 0 || dow === 6) && 'we', !inR && 'dim', closed && 'closed', ds === today && 'today'].filter(Boolean).join(' ');
      const holHtml = inR && r.hol ? hols.map((h) => `<div class="hol">${esc(h.name)}${h.kind === 'half' ? ` · closes ${esc(fmtTime(h.closesAt || '12:00'))}` : ''}</div>`).join('') : '';
      return `<td class="${cls}"><div class="dn"><span>${esc(label)}</span>${list.length > 1 ? `<small>${list.length} out</small>` : ''}</div>${holHtml}${list.map(chip).join('')}</td>`;
    };
    const head = `<tr>${DAY_SHORT.map((d) => `<th>${esc(d)}</th>`).join('')}</tr>`;
    const weeks = (from, to, month) => {
      let rows = '';
      for (let sun = addDays(from, -parseYmd(from).getDay()); sun <= to; sun = addDays(sun, 7)) {
        let cells = '';
        for (let i = 0; i < 7; i++) {
          const ds = addDays(sun, i);
          cells += td(ds, !month || ds.slice(0, 7) === month, month ? String(parseYmd(ds).getDate()) : fmtDate(ds));
        }
        rows += `<tr>${cells}</tr>`;
      }
      return `<table class="cal${month ? '' : ' wk'}"><thead>${head}</thead><tbody>${rows}</tbody></table>`;
    };
    let cal = '';
    if (daysBetween(r.from, r.to) <= 14) cal = `<section class="month">${weeks(r.from, r.to, null)}</section>`;
    else
      for (let d = parseYmd(`${r.from.slice(0, 7)}-01`); ymd(d) <= r.to; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
        const first = ymd(d), last = ymd(new Date(d.getFullYear(), d.getMonth() + 1, 0));
        cal += `<section class="month"><h2>${esc(fmtDate(first, { month: 'long', year: 'numeric' }))}</h2>${weeks(first, last, first.slice(0, 7))}</section>`;
      }

    const stat = (n, one, many) => `<div class="stat"><b>${n}</b>${esc(n === 1 ? one : many)}</div>`;
    const stats =
      stat(t.people.length, 'person', 'people') +
      stat(t.days, 'full PTO day', 'full PTO days') +
      stat(t.part, 'part day', 'part days') +
      (r.pending ? stat(t.pend, 'day pending', 'days pending') : '') +
      (r.callins ? stat(t.calls, 'call-in', 'call-ins') : '');
    const summary = t.people.length
      ? `<table class="list"><thead><tr><th>Employee</th><th>Region</th><th class="n">Full PTO days</th><th class="n">Part days</th>${r.pending ? '<th class="n">Days pending</th>' : ''}${r.callins ? '<th class="n">Call-ins</th>' : ''}<th class="n">Requests</th></tr></thead><tbody>${t.people
          .map(
            (p) =>
              `<tr><td><span class="dot" style="--c:${esc(p.e.color)}"></span>${esc(p.e.name)}</td><td>${esc(regionLabel(regionOf(p.e)))}</td><td class="n">${p.days}</td><td class="n">${p.part}</td>${r.pending ? `<td class="n">${p.pend}</td>` : ''}${r.callins ? `<td class="n">${p.calls}</td>` : ''}<td class="n">${p.reqs}</td></tr>`
          )
          .join('')}</tbody><tfoot><tr><td>Total</td><td></td><td class="n">${t.days}</td><td class="n">${t.part}</td>${r.pending ? `<td class="n">${t.pend}</td>` : ''}${r.callins ? `<td class="n">${t.calls}</td>` : ''}<td class="n">${t.reqs}</td></tr></tfoot></table>`
      : '<p class="none">No time off in this range.</p>';
    const detail = items.length
      ? `<table class="list"><thead><tr><th>Employee</th><th>Dates</th><th class="n">Work days</th><th>Hours / reason</th><th>Status</th><th>Note</th><th>Approved / set by</th></tr></thead><tbody>${items
          .map(
            (it) =>
              `<tr><td><span class="dot" style="--c:${esc(it.e.color)}"></span>${esc(it.e.name)}</td><td>${esc(fmtRange(it.x.start, it.x.end))}</td><td class="n">${it.days.length}</td><td>${esc(ptoRepType(it))}</td><td>${esc(ptoRepStatus(it))}</td><td>${esc(it.x.note || '')}</td><td>${esc(ptoRepBy(it))}</td></tr>`
          )
          .join('')}</tbody></table>`
      : '';
    const title = `PTO report · ${fmtRange(r.from, r.to)}`;
    const printed = fmtDate(today, { month: 'short', day: 'numeric', year: 'numeric' });
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
      @page{size:landscape;margin:10mm}
      *{box-sizing:border-box}
      body{font:12px/1.35 'Segoe UI',system-ui,sans-serif;color:#111;margin:24px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .bar{display:flex;gap:8px;align-items:center;margin:-8px 0 18px;padding:10px 12px;background:#f4f4f8;border-radius:10px}
      .bar button{font:inherit;font-weight:600;padding:7px 14px;border-radius:8px;border:1px solid #c9c9d6;background:#fff;cursor:pointer}
      .bar button.primary{background:#4f46e5;border-color:#4f46e5;color:#fff}
      .bar span{color:#666;margin-left:auto}
      h1{font-size:20px;margin:0 0 2px}.sub{color:#555;margin:0 0 12px}
      h2{font-size:15px;margin:0 0 6px}h2.sec{margin:22px 0 8px;break-after:avoid}
      .stats{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px}.stat{border:1px solid #ddd;border-radius:8px;padding:5px 10px;color:#555}.stat b{font-size:16px;color:#111;margin-right:5px}
      .legend{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:14px;color:#555;font-size:11px}.legend .it{display:inline-block;margin:0;--c:#6366f1}
      .month{break-inside:avoid;margin-bottom:18px}
      table.cal{width:100%;border-collapse:collapse;table-layout:fixed}
      .cal th{font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#666;padding:4px;border:1px solid #ddd;background:#f6f6f8}
      .cal td{vertical-align:top;border:1px solid #ddd;height:68px;padding:3px 4px}
      .cal.wk td{height:130px}
      .cal td.we{background:#fafafa}.cal td.out{background:#f1f1f3}.cal td.dim .dn{color:#bbb}.cal td.closed{background:#ececef}
      .dn{display:flex;justify-content:space-between;gap:4px;font-size:10.5px;font-weight:600;color:#444;margin-bottom:2px}.dn small{font-weight:600;color:#888}
      .today .dn span{color:#fff;background:#4f46e5;border-radius:9px;padding:0 5px}
      .it{font-size:10.5px;padding:1px 4px;margin-top:2px;border-radius:4px;background:color-mix(in srgb,var(--c) 18%,#fff);border-left:3px solid var(--c);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .it em{font-style:normal;color:#555}
      .it.pending{background:#fff;border:1px dashed var(--c);border-left:3px solid var(--c)}
      .it.abs{background:#eceef2;border-left-color:#6b7280}
      .hol{font-size:10px;font-weight:600;color:#444;background:#e2e3e8;border-radius:4px;padding:1px 4px;margin-top:2px}
      table.list{width:100%;border-collapse:collapse;margin-bottom:8px}
      .list th,.list td{text-align:left;padding:5px 8px;border-bottom:1px solid #ddd;vertical-align:top}
      .list th{font-size:10.5px;text-transform:uppercase;letter-spacing:.04em;color:#666}
      .list .n{text-align:right}.list tfoot td{font-weight:700;border-bottom:0}
      .list tr{break-inside:avoid}
      .dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--c);margin-right:7px}
      .none{color:#666}
      @media print{.bar{display:none}body{margin:0}}
      </style></head><body>
      <div class="bar"><button class="primary" onclick="print()">Print or save as PDF</button><span>In the print window, choose <b>Save as PDF</b> to download it.</span></div>
      <h1>${esc(title)}</h1><p class="sub">${esc(ptoRepFilters())} · Generated ${esc(printed)}</p>
      <div class="stats">${stats}</div>
      <div class="legend"><span><span class="it">Approved</span></span>${r.pending ? '<span><span class="it pending">Pending</span></span>' : ''}${r.callins ? '<span><span class="it abs">Call-in</span></span>' : ''}${r.hol ? '<span><span class="hol">Holiday</span></span>' : ''}<span>Only work days are shown for each person; full-day holidays are skipped.</span></div>
      ${cal}
      <h2 class="sec">Totals by person</h2>${summary}
      ${detail ? `<h2 class="sec">All time off</h2>${detail}` : ''}
      </body></html>`;
  }
  function openPtoReportWindow() {
    if (!S.admin) return;
    const w = window.open('', '_blank', 'width=1100,height=800');
    if (!w) return toast('Allow pop-ups to open the report', 'warn');
    w.document.write(ptoRepHtml());
    w.document.close();
    w.focus();
  }
  function downloadPtoRepCsv() {
    if (!S.admin) return;
    const r = S.ptoRep;
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['Employee', 'Region', 'Type', 'Status', 'Start', 'End', 'Work days in range', 'Hours / reason', 'Note', 'Approved / set by', 'On', 'Requested on'].map(q).join(',')];
    for (const it of ptoRepItems()) {
      const x = it.x, abs = it.kind === 'abs';
      const by = abs ? x.setBy : x.decidedBy, at = abs ? x.setAt : x.decidedAt;
      lines.push(
        [it.e.name, regionLabel(regionOf(it.e)), abs ? 'Call-in' : 'PTO', ptoRepStatus(it), x.start, x.end, it.days.length, ptoRepType(it), x.note || '', by ? whoLabel(by) : '', at ? at.slice(0, 10) : '', x.createdAt ? x.createdAt.slice(0, 10) : '']
          .map(q)
          .join(',')
      );
    }
    const who = r.emp ? emp(r.emp).name.replace(/[^\w-]+/g, '-') : r.region === 'all' ? 'everyone' : regionLabel(r.region).replace(/[^\w-]+/g, '-');
    const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: `pto-report-${who}-${r.from}-to-${r.to}.csv` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- Admin → Holidays ----------
  function renderHolidays() {
    const year = S.holYear || (S.holYear = new Date().getFullYear());
    $('#hol-year-label').textContent = year;
    const rows = (S.data.settings.holidays || [])
      .map((h) => ({ h, date: holidayDate(h, year) }))
      .filter((x) => x.date)
      .sort((a, b) => a.date.localeCompare(b.date));
    const today = ymd(new Date());
    $('#hol-list').innerHTML = rows.length
      ? rows
          .map(
            ({ h, date }) => `<div class="hol-row ${date < today ? 'past' : ''}">
              <div class="hol-date"><b>${fmtDate(date, { month: 'short', day: 'numeric' })}</b><span>${fmtDate(date, { weekday: 'short' })}</span></div>
              <div class="hol-main"><div class="hol-name">${esc(h.name)}</div><div class="hol-rule-text">${esc(ruleLabel(h.rule))}</div></div>
              <span class="tag ${h.kind === 'half' ? 'pending' : 'denied'}">${h.kind === 'half' ? `Closing early · ${fmtTime(h.closesAt || '12:00')}` : 'Closed all day'}</span>
              <div class="req-actions">${isAdmin() ? `<button class="btn ghost xs" data-edit-hol="${esc(h.id)}">Edit</button>` : ''}</div>
            </div>`
          )
          .join('')
      : `<div class="empty-big">No holidays in ${year}.</div>`;
  }

  function openHolidayDialog(id = null) {
    const h = id ? S.data.settings.holidays.find((x) => x.id === id) : null;
    S.holEditing = h ? h.id : null;
    const f = $('#hol-form').elements;
    $('#hol-title').textContent = h ? 'Edit holiday' : 'Add holiday';
    const monthOpts = MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('');
    f.fixMonth.innerHTML = monthOpts;
    f.nthMonth.innerHTML = monthOpts;
    f.nthWeekday.innerHTML = DAY_NAMES.map((d, i) => `<option value="${i}">${d}</option>`).join('');
    const r = h?.rule || { type: 'fixed', month: 1, day: 1, observe: true };
    f.holName.value = h?.name || '';
    f.holType.value = r.type;
    f.fixMonth.value = String(r.type === 'fixed' ? r.month : 1);
    f.fixDay.value = String(r.type === 'fixed' ? r.day : 1);
    f.fixObserve.checked = r.type === 'fixed' ? !!r.observe : true;
    f.nthN.value = String(r.type === 'nth' ? r.n : 1);
    f.nthWeekday.value = String(r.type === 'nth' ? r.weekday : 1);
    f.nthMonth.value = String(r.type === 'nth' ? r.month : 1);
    f.oneDate.value = r.type === 'date' ? r.date : '';
    f.holClose.value = h?.closesAt || '12:00';
    setHolKind(h?.kind || 'full');
    $('#hol-delete').hidden = !h;
    updateHolForm();
    $('#hol-dialog').showModal();
    f.holName.focus();
  }
  function setHolKind(kind) {
    S.holKind = kind;
    $$('#hol-kind [data-kind]').forEach((b) => b.classList.toggle('on', b.dataset.kind === kind));
    $('#hol-close-wrap').hidden = kind !== 'half';
    updateHolForm();
  }
  function readHolRule() {
    const f = $('#hol-form').elements;
    const type = f.holType.value;
    if (type === 'fixed') return { type, month: Number(f.fixMonth.value), day: Number(f.fixDay.value), observe: f.fixObserve.checked };
    if (type === 'nth') return { type, month: Number(f.nthMonth.value), weekday: Number(f.nthWeekday.value), n: Number(f.nthN.value) };
    return { type, date: f.oneDate.value };
  }
  // Show only the fields for the chosen rule, and preview the next date.
  function updateHolForm() {
    const f = $('#hol-form').elements;
    $$('#hol-form .hol-rule').forEach((el) => (el.hidden = el.dataset.for !== f.holType.value));
    const rule = readHolRule();
    const y = S.holYear || new Date().getFullYear();
    const dates = [y, y + 1].map((yr) => holidayDate({ rule }, yr)).filter(Boolean);
    $('#hol-preview').textContent = dates.length
      ? `${S.holKind === 'half' ? `Closing early at ${fmtTime(f.holClose.value || '12:00')} on` : 'Closed'} ${dates.map((d) => fmtDate(d, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })).join(' and ')}`
      : rule.type === 'date' ? 'Pick a date' : '';
  }
  function cleanHoliday() {
    const f = $('#hol-form').elements;
    const name = str(f.holName.value, 'Name', 60);
    const rule = readHolRule();
    if (rule.type === 'fixed') {
      const max = new Date(2024, rule.month, 0).getDate(); // leap year allows Feb 29
      if (!(rule.day >= 1 && rule.day <= max)) throw new Error(`${MONTHS[rule.month - 1]} only has ${max} days`);
    }
    if (rule.type === 'date' && !DATE_RE.test(rule.date)) throw new Error('Please pick a date');
    if (rule.type === 'nth' && rule.n !== -1 && !holidayDate({ rule }, S.holYear || new Date().getFullYear()))
      throw new Error("That month doesn't have that many of that weekday");
    const kind = S.holKind === 'half' ? 'half' : 'full';
    if (kind === 'half' && !TIME_RE.test(f.holClose.value)) throw new Error('Please enter a closing time');
    return { name, rule, kind, ...(kind === 'half' ? { closesAt: f.holClose.value } : {}) };
  }

  // Admin → Coverage hours: one row per shown region with a start/end time
  // and the weekdays it applies.
  function renderCoverageEditor() {
    const order = [1, 2, 3, 4, 5]; // coverage is weekdays only
    $('#cov-editor').innerHTML = REGIONS.filter((r) => !isHidden(r))
      .map((r) => {
        const c = regionCoverage(r);
        const off = !alertsOn(r);
        return `<div class="rc-row" data-region="${esc(r)}">
          <div class="rc-name"><i style="--c:${REGION_COLORS[r]}"></i>${esc(r)}${off ? '<span class="muted small">alerts off</span>' : ''}</div>
          <div class="rc-times">
            <input type="time" class="rc-start" value="${c.start}" step="900" aria-label="${esc(r)} coverage start" />
            <span class="muted">to</span>
            <input type="time" class="rc-end" value="${c.end}" step="900" aria-label="${esc(r)} coverage end" />
          </div>
          <div class="rc-days">${order
            .map((i) => `<button type="button" data-dow="${i}" class="${c.days.includes(i) ? 'on' : ''}" title="${DAY_NAMES[i]}">${DAY_SHORT[i][0]}</button>`)
            .join('')}</div>
        </div>`;
      })
      .join('');
  }
  function readCoverageEditor() {
    const out = {};
    for (const row of $$('#cov-editor .rc-row')) {
      const r = row.dataset.region;
      const start = $('.rc-start', row).value;
      const end = $('.rc-end', row).value;
      if (!TIME_RE.test(start) || !TIME_RE.test(end)) throw new Error(`${r}: please enter a start and end time`);
      if (start === end) throw new Error(`${r}: start and end times can't match`);
      out[r] = { start, end, days: $$('.rc-days .on', row).map((b) => Number(b.dataset.dow)).sort() };
    }
    return out;
  }

  // Schedule cell: a Mon–Sun strip of the days worked, then the hours. Days
  // that share the same hours are grouped onto one line.
  function scheduleCell(e) {
    const order = [1, 2, 3, 4, 5, 6, 0];
    const s = e.schedule;
    const strip = order
      .map((i) => {
        const d = s[i];
        const tip = `${DAY_NAMES[i]}: ${d.on ? `${fmtTime(d.start)} – ${fmtTime(d.end)}` : 'Off'}`;
        return `<span class="wd ${d.on ? 'on' : ''}" title="${tip}">${DAY_SHORT[i][0]}</span>`;
      })
      .join('');
    const groups = new Map();
    order.forEach((i, pos) => {
      if (!s[i].on) return;
      const key = `${s[i].start}-${s[i].end}`;
      if (!groups.has(key)) groups.set(key, { start: s[i].start, end: s[i].end, pos: [] });
      groups.get(key).pos.push(pos);
    });
    const dayLabel = (positions) => {
      const runs = [];
      for (const p of positions) {
        const last = runs[runs.length - 1];
        if (last && last[1] === p - 1) last[1] = p;
        else runs.push([p, p]);
      }
      return runs
        .map(([a, b]) => (a === b ? DAY_SHORT[order[a]] : `${DAY_SHORT[order[a]]}${b - a > 1 ? '–' : ', '}${DAY_SHORT[order[b]]}`))
        .join(', ');
    };
    let hours;
    if (!groups.size) hours = `<div class="tt-sub">No scheduled days</div>`;
    else if (groups.size === 1) {
      const g = [...groups.values()][0];
      hours = `<div class="sched-hours">${fmtTime(g.start)} – ${fmtTime(g.end)}</div>`;
    } else {
      hours = [...groups.values()]
        .map((g) => `<div class="sched-hours"><span class="sched-days">${dayLabel(g.pos)}</span>${fmtTime(g.start)} – ${fmtTime(g.end)}</div>`)
        .join('');
    }
    const bl = breakList(e).sort((a, b) => toMin(a.start) - toMin(b.start));
    const brkLine = bl.length
      ? `<div class="tt-sub">${bl.map((b) => `${b.label} ${fmtTime(b.start)}`).join(' · ')}</div>`
      : '';
    return `<div class="tt-cell tt-sched" data-label="Schedule" style="--c:${e.color}"><div class="week-strip">${strip}</div>${hours}${brkLine}</div>`;
  }

  // One row of the Admin → Team table. Each cell has a main line and a smaller
  // second line; on narrow screens the cells stack with their own labels.
  function teamRow(e) {
    const none = `<span class="tt-none">—</span>`;
    const cell = (label, main, sub = '') => `<div class="tt-cell" data-label="${label}"><div class="tt-main">${main || none}</div>${sub ? `<div class="tt-sub">${sub}</div>` : ''}</div>`;
    const t = e.startDate ? tenure(e.startDate) : '';
    return `<div class="tt-row">
      <div class="tt-cell tt-emp">
        ${avatar(e)}
        <div class="tt-emp-text">
          <div class="tt-main tt-name">${esc(e.name)}${e.supervisor ? ` <span class="tag sup">Supervisor</span>` : ''}</div>
          <div class="tt-sub">${esc(e.role || '')}</div>
        </div>
      </div>
      ${scheduleCell(e)}
      ${(() => {
        const num = e.staffNumber && e.staffNumber !== e.staffId ? esc(e.staffNumber) : '';
        return e.staffId ? cell('Employee ID', esc(e.staffId), num) : cell('Employee ID', num);
      })()}
      ${(() => {
        const mail = e.email ? `<a href="mailto:${esc(e.email)}" title="${esc(e.email)}">${esc(e.email)}</a>` : '';
        const tel = e.phone ? `<a href="tel:${esc(e.phone.replace(/[^\d+]/g, ''))}">${esc(e.phone)}</a>` : '';
        return mail ? cell('Contact', mail, tel) : cell('Contact', tel);
      })()}
      ${cell('Start date', e.startDate ? esc(fmtDate(e.startDate, { month: 'short', day: 'numeric', year: 'numeric' })) : '', esc(t))}
      <div class="tt-actions">${
        // Admins and supervisors can edit; only the admin can remove a supervisor.
        S.admin
          ? `<button class="btn ghost xs" data-edit="${e.id}">Edit</button>` +
            (isAdmin() || !e.supervisor ? `<button class="btn ghost xs" data-del-emp="${e.id}">Remove</button>` : '')
          : ''
      }</div>
    </div>`;
  }

  // ---------- employee dialog ----------
  function openEmployeeDialog(e) {
    S.editingId = e ? e.id : null;
    const f = $('#emp-form');
    $('#emp-dialog-title').textContent = e ? 'Edit employee' : 'Add employee';
    f.name.value = e ? e.name : '';
    const legacyRole = e && e.role && !roles().includes(e.role) ? e.role : null;
    f.role.innerHTML =
      `<option value="" disabled>Choose a title…</option>` +
      roles().map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('') +
      (legacyRole ? `<option value="${esc(legacyRole)}">${esc(legacyRole)} (removed title)</option>` : '');
    f.role.value = e && e.role ? e.role : '';
    // Hidden regions aren't offered, unless this person is already in one.
    const choices = REGIONS.filter((r) => !isHidden(r) || (e && regionOf(e) === r));
    f.region.innerHTML =
      `<option value="" disabled>Choose a region…</option>` +
      choices.map((r) => `<option value="${r}">${r}${isHidden(r) ? ' (hidden)' : ''}</option>`).join('');
    f.region.value = e ? regionOf(e) : S.region !== 'all' && REGIONS.includes(S.region) ? S.region : '';
    const used = new Set(S.employees.map((x) => x.color));
    S.editColor = e ? e.color : COLORS.find((c) => !used.has(c)) || COLORS[0];
    renderSwatches();
    const startSched = e ? e.schedule : DAY_NAMES.map((_, i) => ({ on: i > 0 && i < 6, start: '08:00', end: '17:00' }));
    loadEmpSchedule(startSched);
    loadBreaks(e, startSched);
    const el = f.elements;
    for (const k of ['staffId', 'staffNumber', 'email', 'phone', 'startDate']) el[k].value = e?.[k] || '';
    // Supervisor access: the PIN box starts empty; leaving it empty keeps the current PIN.
    el.supervisor.checked = !!e?.supervisor;
    el.supPin.value = '';
    el.supPin.type = 'password';
    el.supPin.placeholder = e?.supPin ? '•••••• (unchanged)' : 'Set a PIN, at least 4 characters';
    $('#sup-show').textContent = 'Show';
    $('#sup-show').hidden = !e?.supPin;
    $('#sup-pin').hidden = !el.supervisor.checked;
    $('#emp-dialog').showModal();
    f.name.focus();
  }

  function renderSwatches() {
    $('#swatches').innerHTML = COLORS.map(
      (c) => `<button type="button" class="swatch ${c === S.editColor ? 'on' : ''}" style="--c:${c}" data-color="${c}" aria-label="Color ${c}"></button>`
    ).join('');
  }

  // ---------- breaks & lunch editor ----------
  // Rows: b0 = Break 1, lunch, b1 = Break 2. Defaults are suggested from the
  // shift: a break ~2 hours in, lunch around the middle, a break ~2 hours before the end.
  // Used by Edit employee (#brk-box) and Adjust Hours (#ovr-brk-box). `e` is an employee or a break change.
  function loadBreaks(e, sched, box = '#brk-box') {
    const base = sched.find((d) => d.on) || { start: '08:00', end: '17:00' };
    const s = toMin(base.start), en = shiftEndMin(base);
    const hhmm = (m) => minToHHMM(Math.round(m / 15) * 15);
    const defaults = { b0: hhmm(s + 120), lunch: hhmm((s + en) / 2 - 15), b1: hhmm(en - 120) };
    const cur = { b0: e?.breaks?.[0], lunch: e?.lunch, b1: e?.breaks?.[1] };
    for (const row of $$(`${box} .brk-row`)) {
      const k = row.dataset.k, v = cur[k];
      $('.b-on', row).checked = !!v;
      $('.b-start', row).value = v ? v.start : defaults[k];
      $('.b-mins', row).value = String(v ? v.mins : k === 'lunch' ? 30 : 15);
      row.classList.toggle('off', !v);
    }
  }
  function readBreaks(box = '#brk-box') {
    const get = (k) => {
      const row = $(`${box} .brk-row[data-k="${k}"]`);
      return $('.b-on', row).checked ? { start: $('.b-start', row).value, mins: Number($('.b-mins', row).value) } : null;
    };
    return { breaks: [get('b0'), get('b1')], lunch: get('lunch') };
  }
  function minToHHMM(min) {
    const v = ((min % 1440) + 1440) % 1440;
    return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
  }

  // ---------- employee weekly schedule (two modes) ----------
  // "simple": one start/end time + the days they work. "advanced": each day
  // has its own hours. Both produce the same 7-day schedule when saved.
  function readSimpleSchedule() {
    const start = $('#ss-start').value || '08:00';
    const end = $('#ss-end').value || '17:00';
    const on = new Set($$('#ss-days .on').map((b) => Number(b.dataset.dow)));
    return DAY_NAMES.map((_, i) => ({ on: on.has(i), start, end }));
  }
  // The hours used on the most working days (Monday-first on a tie).
  function commonHours(sched) {
    const counts = new Map();
    for (const i of [1, 2, 3, 4, 5, 6, 0]) {
      const d = sched[i];
      if (!d.on) continue;
      const k = `${d.start}|${d.end}`;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    let best = null, n = 0;
    for (const [k, c] of counts) if (c > n) [best, n] = [k, c];
    if (!best) return { start: '08:00', end: '17:00' };
    const [start, end] = best.split('|');
    return { start, end };
  }
  function fillSimpleSchedule(sched) {
    const h = commonHours(sched);
    $('#ss-start').value = h.start;
    $('#ss-end').value = h.end;
    $$('#ss-days [data-dow]').forEach((b) => b.classList.toggle('on', !!sched[Number(b.dataset.dow)].on));
  }
  function showSchedMode(mode) {
    S.schedMode = mode;
    $$('#sched-mode [data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    $('#sched-simple').hidden = mode !== 'simple';
    $('#sched-advanced').hidden = mode !== 'advanced';
  }
  // Open in "simple" when every working day has the same hours.
  function loadEmpSchedule(sched) {
    const on = sched.filter((d) => d.on);
    const uniform = on.every((d) => d.start === on[0].start && d.end === on[0].end);
    fillSimpleSchedule(sched);
    renderSchedEditor(sched);
    S.simpleDirty = uniform; // a uniform schedule can be rebuilt from "Same hours" safely
    showSchedMode(uniform ? 'simple' : 'advanced');
  }
  // Switching carries the current choices across.
  function setSchedMode(mode) {
    if (mode === S.schedMode) return;
    if (mode === 'advanced') {
      // Only rebuild the per-day rows if something was changed in "Same hours";
      // otherwise flipping back and forth keeps each day's own hours.
      if (S.simpleDirty) renderSchedEditor(readSimpleSchedule());
    } else {
      const sched = readSchedEditor();
      const on = sched.filter((d) => d.on);
      if (on.some((d) => d.start !== on[0].start || d.end !== on[0].end)) {
        const h = commonHours(sched);
        toast(`All selected days will use ${fmtTime(h.start)} – ${fmtTime(h.end)}. Switch back before saving to keep the different hours.`);
      }
      fillSimpleSchedule(sched);
    }
    S.simpleDirty = false;
    showSchedMode(mode);
  }
  function readEmpSchedule() {
    return S.schedMode === 'simple' ? readSimpleSchedule() : readSchedEditor();
  }

  function renderSchedEditor(sched, target = '#sched-editor') {
    const order = [1, 2, 3, 4, 5, 6, 0]; // Monday first
    $(target).innerHTML = order
      .map((i) => {
        const d = sched[i];
        return `<div class="sched-row ${d.on ? '' : 'off'}" data-dow="${i}">
          <label class="toggle"><input type="checkbox" ${d.on ? 'checked' : ''} /> ${DAY_SHORT[i]}</label>
          <div class="times">
            <input type="time" class="t-start" value="${d.start}" step="900" />
            <span class="muted">to</span>
            <input type="time" class="t-end" value="${d.end}" step="900" />
          </div>
        </div>`;
      })
      .join('');
  }

  function readSchedEditor(target = '#sched-editor') {
    const out = Array(7);
    $$(`${target} .sched-row`).forEach((row) => {
      out[Number(row.dataset.dow)] = {
        on: $('input[type=checkbox]', row).checked,
        start: $('.t-start', row).value || '08:00',
        end: $('.t-end', row).value || '17:00',
      };
    });
    return out;
  }

  // ---------- bar menu + meeting blocks ----------
  // From the week view: date is that cell's day, working says whether they have a shift.
  function openBarMenu(x, y, empId, at, { date = null, working = true } = {}) {
    const e = emp(empId);
    const menu = $('#bar-menu');
    S.menu = { emp: empId, at, date };
    $('#bar-menu-head').textContent = date ? `${e.name} · ${fmtDate(date, { weekday: 'short', month: 'short', day: 'numeric' })}` : e.name;
    $('[data-act="meeting"]', menu).hidden = !working;
    $('[data-act="adjust"]', menu).hidden = !S.admin || !working;
    $('[data-act="split"]', menu).hidden = !S.admin || !working || !splitsEnabled();
    $('[data-act="absent"]', menu).hidden = !S.admin || !date || !working;
    $('[data-act="addshift"]', menu).hidden = !S.admin || working;
    $('[data-act="viewday"]', menu).hidden = !date;
    menu.hidden = false;
    const w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = Math.min(x, window.innerWidth - w - 8) + 'px';
    menu.style.top = (y + 10 + h > window.innerHeight ? y - h - 10 : y + 10) + 'px';
  }
  function closeBarMenu() {
    const menu = $('#bar-menu');
    if (menu && !menu.hidden) menu.hidden = true;
  }

  function openMeetingDialog(empId, dateStr, { id = null, at = null } = {}) {
    const e = emp(empId);
    if (!e) return;
    const shift = effectiveShift(e, dateStr);
    const m = id ? S.meetings.find((x) => x.id === id) : null;
    S.mtg = { empId, date: dateStr, id: m ? m.id : null };
    const f = $('#mtg-form').elements;
    $('#mtg-title').textContent = m ? 'Edit meeting block' : 'Add meeting block';
    $('#mtg-sub').textContent = `${e.name} · ${fmtDate(dateStr, { weekday: 'short', month: 'short', day: 'numeric' })} · on shift ${fmtTime(shift.start)} – ${fmtTime(shift.end)}`;
    const hhmm = (min) => {
      const v = ((min % 1440) + 1440) % 1440;
      return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
    };
    const start = at ?? toMin(shift.start);
    f.mtgName.value = m ? m.title : '';
    f.mtgStart.value = m ? m.startTime : hhmm(start);
    f.mtgEnd.value = m ? m.endTime : hhmm(Math.min(start + 60, shiftEndMin(shift)));
    // Repeat options are worded from the series' first day (or this day for a new one).
    const seriesStart = m ? m.date : dateStr;
    f.mtgRepeat.innerHTML = REPEAT_KINDS.map((k) => `<option value="${k}">${esc(repeatLabel(k, seriesStart))}</option>`).join('');
    f.mtgRepeat.value = m?.repeat || 'none';
    f.mtgUntil.value = m?.until || '';
    f.mtgUntil.min = seriesStart;
    const recurring = !!m && (m.repeat || 'none') !== 'none';
    $('#mtg-scope').hidden = !recurring;
    setMtgScope('one');
    updateMtgRepeatUI();
    $('#mtg-delete').hidden = !m;
    $('#mtg-dialog').showModal();
    f.mtgName.focus();
  }
  function updateMtgRepeatUI() {
    $('#mtg-until-wrap').style.visibility = $('#mtg-form').elements.mtgRepeat.value === 'none' ? 'hidden' : 'visible';
  }
  // "This day only" vs "Every day in the series" when editing a repeating meeting.
  function setMtgScope(scope) {
    S.mtgScope = scope;
    $$('#mtg-scope-seg [data-scope]').forEach((b) => b.classList.toggle('on', b.dataset.scope === scope));
    const f = $('#mtg-form').elements;
    const m = S.mtg?.id && S.meetings.find((x) => x.id === S.mtg.id);
    // A single day can't change how the series repeats.
    const lock = !!m && (m.repeat || 'none') !== 'none' && scope === 'one';
    f.mtgRepeat.disabled = lock;
    f.mtgUntil.disabled = lock;
    if (lock) {
      f.mtgRepeat.value = m.repeat;
      f.mtgUntil.value = m.until || '';
    }
  }

  // ---------- adjust hours (overrides) ----------
  function openOverrideDialog(empId, dateStr, { mode = 'hours', splitId = null } = {}) {
    const e = emp(empId);
    if (!e) return;
    S.ovrDate = dateStr;
    const base = e.schedule[parseYmd(dateStr).getDay()];
    const shift = effectiveShift(e, dateStr);
    const o = shift.override || null;
    const dayName = fmtDate(dateStr, { weekday: 'long' });
    S.ovrEmp = e.id;
    S.ovrExisting = o ? o.id : null;
    const f = $('#ovr-form');
    S.ovrTitleBase = base.on ? 'Adjust hours' : 'Add shift';
    $('#ovr-title').textContent = `${S.ovrTitleBase}: ${e.name}`;
    $('#ovr-usual').textContent = base.on
      ? `Usual hours on ${dayName}s: ${fmtTime(base.start)} – ${fmtTime(base.end)}`
      : `${firstName(e.name)} is normally off on ${dayName}s.`;
    f.start.value = dateStr;
    f.end.value = dateStr;
    f.end.min = dateStr;
    const hours = shift.on ? shift : typicalHours(e);
    f.startTime.value = hours.start;
    f.endTime.value = hours.end;
    f.note.value = '';
    // On a day off the shift must include days off, so the box is ticked and locked.
    f.allDays.checked = !base.on || !!o?.allDays;
    f.allDays.disabled = !base.on;
    updateOvrHint();
    $('#ovr-existing').hidden = !o;
    if (o) $('#ovr-existing-text').textContent = `This day already has an adjustment (${fmtRange(o.start, o.end)}, ${fmtTime(o.startTime)} – ${fmtTime(o.endTime)}${o.note ? ', ' + o.note : ''}).`;
    // Breaks & lunch for this day, plus what the form started with (to tell what was changed).
    const bd = breakDayFor(e, dateStr);
    S.ovrBreakDay = bd ? bd.id : null;
    loadBreaks(bd || e, [{ ...hours, on: true }], '#ovr-brk-box');
    S.ovrStart = {
      on: shift.on, hasOverride: !!o, date: dateStr, startTime: f.startTime.value, endTime: f.endTime.value,
      allDays: f.allDays.checked, breaks: readBreaks('#ovr-brk-box'),
    };
    $('#ovr-brk-existing').hidden = !bd;
    if (bd) $('#ovr-brk-existing-text').textContent = `Breaks are changed for ${fmtRange(bd.start, bd.end)}${bd.note ? ` (${bd.note})` : ''}.${bd.setBy ? ` ${byLine('Set', bd.setBy, bd.setAt)}.` : ''}`;
    fillSplitFields(e, dateStr, shift, splitId);
    fillAbsentFields(e, dateStr);
    $('#ovr-mode-split').hidden = !splitsEnabled();
    setOvrMode(mode === 'absent' ? 'absent' : splitsEnabled() && (mode === 'split' || splitId) ? 'split' : 'hours');
    $('#ovr-dialog').showModal();
    (S.ovrMode === 'split' ? f.elements.splitRegion : S.ovrMode === 'absent' ? f.elements.absReason : f.startTime).focus();
  }

  // ---------- absent fields (inside the Adjust hours window) ----------
  function fillAbsentFields(e, dateStr) {
    const f = $('#ovr-form').elements;
    const a = absenceFor(e, dateStr);
    S.absEditing = a ? a.id : null;
    const reasons = a && !ABSENCE_REASONS.includes(a.reason) ? [...ABSENCE_REASONS, a.reason] : ABSENCE_REASONS;
    // Only the dropdown text changes; the saved reason stays "Leaving early" so older entries still match.
    f.absReason.innerHTML = reasons.map((r) => `<option value="${esc(r)}">${esc(r === LEAVING ? 'Leaving early (unscheduled)' : r)}</option>`).join('');
    f.absReason.value = a ? a.reason : ABSENCE_REASONS[0];
    f.absStart.value = a ? a.start : dateStr;
    f.absEnd.value = a ? a.end : dateStr;
    f.absEnd.min = f.absStart.value;
    f.absNote.value = a?.note || '';
    // Default time: an hour after their usual start (Late) or before their usual end (Leaving early).
    const shift = effectiveShift(e, dateStr);
    S.absDefaults = {
      late: minToHHMM(Math.min((shift.on ? toMin(shift.start) : 8 * 60) + 60, 23 * 60 + 45)),
      leave: minToHHMM(Math.max((shift.on ? shiftEndMin(shift) % 1440 : 17 * 60) - 60, 0)),
    };
    f.absArrive.value = a?.arriveAt || (a?.reason === LEAVING ? S.absDefaults.leave : S.absDefaults.late);
    S.absLastReason = f.absReason.value;
    updateAbsentUI();
  }
  // "Late" and "Leaving early" ask for one day and a time instead of a date range.
  function updateAbsentUI() {
    const f = $('#ovr-form').elements;
    const reason = f.absReason.value;
    const timed = isTimed(reason);
    // Switching between Late and Leaving early swaps in that reason's default time.
    if (timed && S.absLastReason !== reason && S.absDefaults) f.absArrive.value = reason === LEAVING ? S.absDefaults.leave : S.absDefaults.late;
    S.absLastReason = reason;
    $('#abs-end-wrap').hidden = timed;
    $('#abs-arrive-wrap').hidden = !timed;
    $('#abs-arrive-label').textContent = reason === LEAVING ? 'Leaving at' : 'Arriving at';
    $('#abs-start-label').textContent = timed ? 'Date' : 'From';
    $('#abs-hint').innerHTML =
      reason === 'Late'
        ? "Their bar keeps its normal hours with a striped <b>Late</b> block until they arrive (coverage counts them from then), and they're listed under <b>Call-ins / Late / Early Out</b> in Events."
        : reason === LEAVING
          ? "Their bar keeps its normal hours with a striped <b>Leaving early</b> block from when they leave (coverage stops counting them then), and they're listed under <b>Call-ins / Late / Early Out</b> in Events."
          : "They're taken off the schedule and coverage for these days and listed under <b>Call-ins / Late / Early Out</b> in Events.";
  }
  function cleanAbsence() {
    const f = $('#ovr-form').elements;
    const reason = f.absReason.value;
    if (!reason) throw new Error('Choose a reason');
    const late = isTimed(reason);
    const start = f.absStart.value, end = late ? start : f.absEnd.value;
    if (!DATE_RE.test(start) || !DATE_RE.test(end)) throw new Error('Please enter valid dates');
    if (end < start) throw new Error('End date is before start date');
    const out = { start, end, reason: reason.slice(0, 60), note: str(f.absNote.value, 'Note', 120, false) };
    if (late) {
      if (!TIME_RE.test(f.absArrive.value)) throw new Error(reason === LEAVING ? 'Enter the time they are leaving' : 'Enter the time they will be in');
      out.arriveAt = f.absArrive.value;
    }
    return out;
  }

  // ---------- split shift fields (inside the Adjust hours window) ----------
  // With no splitId, a split they already have that day opens for editing;
  // fresh = true starts a separate new one instead ("Add a separate split").
  function fillSplitFields(e, dateStr, shift, splitId, { fresh = false } = {}) {
    const f = $('#ovr-form').elements;
    if (!splitId && !fresh) splitId = splitSpans(e, dateStr, shift)[0]?.sp.id || null;
    const sp = splitId ? S.splits.find((x) => x.id === splitId) : null;
    S.splitEditing = sp ? sp.id : null;
    $('#split-existing').hidden = !sp;
    if (sp)
      $('#split-existing-text').textContent = `Editing ${firstName(e.name)}'s split: ${sp.region}, ${fmtTime(sp.startTime)} – ${fmtTime(sp.endTime)}${
        sp.repeat === 'daily' ? ', every day' : sp.repeat === 'weekly' ? ', every week' : ''
      }. Change the hours and Save, or Remove it.`;
    const others = REGIONS.filter((r) => r !== regionOf(e) && !isHidden(r));
    f.splitRegion.innerHTML = others.map((r) => `<option value="${r}">${r}</option>`).join('');
    f.splitRegion.value = sp?.region || others[0] || '';
    const seriesStart = sp ? sp.date : dateStr;
    f.splitDate.value = seriesStart;
    // Suggest the middle two hours of their shift.
    const s = shift.on ? toMin(shift.start) : 9 * 60, en = shift.on ? shiftEndMin(shift) : 17 * 60;
    const mid = Math.round((s + en) / 2 / 30) * 30;
    f.splitStart.value = sp ? sp.startTime : minToHHMM(Math.max(s, mid - 60));
    f.splitEnd.value = sp ? sp.endTime : minToHHMM(Math.min(en, mid + 60));
    const label = (k) => ({ none: "Doesn't repeat", daily: 'Every day', weekly: `Every week on ${DAY_NAMES[parseYmd(seriesStart).getDay()]}` }[k]);
    f.splitRepeat.innerHTML = ['none', 'daily', 'weekly'].map((k) => `<option value="${k}">${label(k)}</option>`).join('');
    f.splitRepeat.value = sp?.repeat || 'none';
    f.splitUntil.value = sp?.until || '';
    f.splitUntil.min = seriesStart;
    $('#split-intro').textContent = `${firstName(e.name)} (${regionLabel(regionOf(e))}) works part of the shift for another region. That time counts toward the other region's coverage, not ${regionLabel(regionOf(e))}'s.`;
    $('#split-scope').hidden = !(sp && sp.repeat !== 'none');
    $('#split-delete').hidden = !sp;
    setSplitScope('one');
    updateSplitUI();
  }
  function setOvrMode(mode) {
    S.ovrMode = mode;
    $$('#ovr-mode [data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    $('#ovr-hours').hidden = mode !== 'hours';
    $('#ovr-split').hidden = mode !== 'split';
    $('#ovr-absent').hidden = mode !== 'absent';
    $('#ovr-save').textContent = mode === 'split' ? 'Save split' : 'Save';
    $('#split-delete').hidden = mode !== 'split' || !S.splitEditing;
    $('#abs-delete').hidden = mode !== 'absent' || !S.absEditing;
    const e = emp(S.ovrEmp);
    if (e) $('#ovr-title').textContent = `${mode === 'split' ? 'Split Shift' : mode === 'absent' ? 'Call-in / Late / Early Out' : S.ovrTitleBase}: ${e.name}`;
    // Who set the adjustment, split or call-in being edited.
    const item =
      mode === 'split' ? S.splitEditing && S.splits.find((x) => x.id === S.splitEditing)
      : mode === 'absent' ? S.absEditing && (S.data?.absences || []).find((x) => x.id === S.absEditing)
      : S.ovrExisting && S.overrides.find((x) => x.id === S.ovrExisting);
    const by = item?.setBy ? byLine('Set', item.setBy, item.setAt || item.updatedAt || item.createdAt) : '';
    $('#ovr-by').textContent = by;
    $('#ovr-by').hidden = !by;
  }
  function updateSplitUI() {
    $('#split-until-wrap').style.visibility = $('#ovr-form').elements.splitRepeat.value === 'none' ? 'hidden' : 'visible';
  }
  function setSplitScope(scope) {
    S.splitScope = scope;
    $$('#split-scope-seg [data-scope]').forEach((b) => b.classList.toggle('on', b.dataset.scope === scope));
    const f = $('#ovr-form').elements;
    const sp = S.splitEditing && S.splits.find((x) => x.id === S.splitEditing);
    const lock = !!sp && sp.repeat !== 'none' && scope === 'one';
    f.splitRepeat.disabled = lock;
    f.splitUntil.disabled = lock;
    f.splitDate.disabled = !!sp; // a series keeps its first day
  }
  function cleanSplit() {
    const f = $('#ovr-form').elements;
    const e = emp(S.ovrEmp);
    const region = f.splitRegion.value;
    if (!REGIONS.includes(region) || region === regionOf(e)) throw new Error('Choose the region they will cover');
    const date = S.splitEditing ? S.splits.find((x) => x.id === S.splitEditing).date : f.splitDate.value;
    if (!DATE_RE.test(date)) throw new Error('Choose a starting date');
    const startTime = f.splitStart.value, endTime = f.splitEnd.value;
    if (!TIME_RE.test(startTime) || !TIME_RE.test(endTime)) throw new Error('Enter the hours they will cover');
    if (startTime === endTime) throw new Error("Start and end times can't match");
    const repeat = ['none', 'daily', 'weekly'].includes(f.splitRepeat.value) ? f.splitRepeat.value : 'none';
    const until = repeat === 'none' ? '' : f.splitUntil.value;
    if (until && until < date) throw new Error('"Until" is before the split starts');
    // It has to overlap their shift on the day it starts (or the day being edited).
    const day = S.splitEditing ? S.ovrDate : date;
    const shift = effectiveShift(e, day);
    const probe = { id: '_', employeeId: e.id, region, date: day, startTime, endTime, repeat: 'none' };
    const saved = S.splits;
    S.splits = [probe];
    const inside = splitSpans(e, day, shift).length > 0;
    S.splits = saved;
    if (!inside) throw new Error(shift.on ? `That's outside ${firstName(e.name)}'s hours (${fmtTime(shift.start)} – ${fmtTime(shift.end)})` : `${firstName(e.name)} isn't working on ${fmtDate(day)}`);
    return { region, date, startTime, endTime, repeat, until };
  }

  function updateOvrHint() {
    const f = $('#ovr-form');
    $('#ovr-hint').textContent = f.allDays.checked
      ? 'Applies to every day in the range, including their regular days off. Their weekly schedule isn’t changed.'
      : 'Only changes days this person normally works. Their weekly schedule isn’t changed.';
  }

  function cleanOverride(f) {
    const start = f.start.value, end = f.end.value, startTime = f.startTime.value, endTime = f.endTime.value;
    if (!DATE_RE.test(start) || !DATE_RE.test(end)) throw new Error('Please enter valid dates');
    if (end < start) throw new Error('End date is before start date');
    if (!TIME_RE.test(startTime) || !TIME_RE.test(endTime)) throw new Error('Please enter a start and end time');
    if (startTime === endTime) throw new Error("Start and end times can't match");
    return { start, end, startTime, endTime, allDays: !!f.allDays.checked, note: str(f.note.value, 'Note', 120, false) };
  }

  // Breaks & lunch in Adjust Hours: null if they weren't changed. Anything that was
  // changed has to fit inside the hours being saved or, when only breaks change,
  // inside their shift on every day they work in the date range.
  function cleanOvrBreaks(hours, hoursChanged) {
    const raw = readBreaks('#ovr-brk-box'), was = S.ovrStart.breaks;
    if (JSON.stringify(raw) === JSON.stringify(was)) return null; // as typed, so a blank time still gets an error below
    const next = cleanBreaks(raw);
    const changed = [['Break 1', next.breaks[0], was.breaks[0]], ['Lunch', next.lunch, was.lunch], ['Break 2', next.breaks[1], was.breaks[1]]]
      .filter(([, b, old]) => b && JSON.stringify(b) !== JSON.stringify(old));
    const check = (shift, day) => {
      for (const [label, b] of changed)
        if (!breakFits(b, shift)) throw new Error(`${label} has to be inside their hours${day ? ` on ${fmtDate(day)}` : ''} (${fmtTime(shift.start)} – ${fmtTime(shift.end)})`);
    };
    if (hoursChanged) check({ start: hours.startTime, end: hours.endTime });
    else {
      let works = false;
      for (let day = hours.start; day <= hours.end; day = addDays(day, 1)) {
        const shift = effectiveShift(emp(S.ovrEmp), day);
        if (!shift.on) continue;
        works = true;
        check(shift, hours.start === hours.end ? '' : day);
      }
      if (!works) throw new Error(`${firstName(emp(S.ovrEmp).name)} isn't working on ${hours.start === hours.end ? 'that day' : 'those days'}`);
    }
    return next;
  }

  // ---------- data changes ----------
  function findIn(list, id, label) {
    const item = list.find((x) => x.id === id);
    if (!item) throw new Error(`That ${label} no longer exists (someone may have just removed it)`);
    return item;
  }
  // ---------- history ----------
  // Who approved/denied PTO, adjusted hours, or marked someone late/absent. Kept in
  // data.json (newest HISTORY_MAX entries) and shown under Admin → History.
  const HISTORY_MAX = 3000;
  function logEvent(d, kind, employeeId, action, detail, by) {
    d.history = Array.isArray(d.history) ? d.history : [];
    const e = d.employees.find((x) => x.id === employeeId);
    d.history.push({ id: uid(), at: new Date().toISOString(), by: by || actorName(), kind, employeeId, name: e?.name || '', action, detail: detail || '' });
    if (d.history.length > HISTORY_MAX) d.history.splice(0, d.history.length - HISTORY_MAX);
  }
  const ptoDetail = (p) => `${fmtRangeShort(p.start, p.end)}${isPartial(p) ? ` · ${ptoHours(p)}` : ''}`;
  const ovrDetail = (o) => `${fmtRangeShort(o.start, o.end)} · ${fmtTime(o.startTime)} – ${fmtTime(o.endTime)}${o.allDays ? ' · incl. days off' : ''}${o.note ? ` · ${o.note}` : ''}`;
  const splitDetail = (s, day) =>
    `Covering ${s.region} · ${fmtTime(s.startTime)} – ${fmtTime(s.endTime)} · ${
      day ? `${fmtRangeShort(day, day)} only` : s.repeat && s.repeat !== 'none' ? `${s.repeat === 'daily' ? 'every day' : 'weekly'} from ${fmtRangeShort(s.date, s.date)}${s.until ? ` until ${fmtRangeShort(s.until, s.until)}` : ''}` : fmtRangeShort(s.date, s.date)
    }`;
  const absAction = (a) => (a.reason === LEAVING ? 'Marked leaving early' : isTimed(a.reason) && a.arriveAt ? 'Marked late' : `Marked absent: ${a.reason}`);
  const absDetail = (a) => `${fmtRangeShort(a.start, a.end)}${a.arriveAt ? ` · ${a.reason === LEAVING ? 'leaving' : 'in'} at ${fmtTime(a.arriveAt)}` : ''}${a.note ? ` · ${a.note}` : ''}`;
  function logOverrideRemoved(d, id) {
    const o = findIn(d.overrides, id, 'adjustment');
    logEvent(d, 'unadjust', o.employeeId, 'Removed hours adjustment', ovrDetail(o));
    d.overrides = d.overrides.filter((x) => x.id !== id);
  }
  const breakDetail = (x, e) => `${fmtRangeShort(x.start, x.end)} · ${breaksText(x, e)}${x.note ? ` · ${x.note}` : ''}`;
  async function removeBreakDay(id) {
    const x = (S.data?.breakDays || []).find((b) => b.id === id);
    const ok = await mutate((d) => {
      const b = findIn(d.breakDays, id, 'break change');
      logEvent(d, 'unadjust', b.employeeId, 'Removed break/lunch change', breakDetail(b, d.employees.find((e) => e.id === b.employeeId)));
      d.breakDays = d.breakDays.filter((y) => y.id !== id);
    }, 'Break change removed');
    if (ok && x) warnGaps(x.start, x.end, regionOf(emp(x.employeeId) || {}));
    return ok;
  }

  const setStatus = async (id, status, msg) => {
    const ok = await mutate((d) => {
      const p = findIn(d.pto, id, 'request');
      p.status = status;
      p.decidedAt = status === 'pending' ? null : new Date().toISOString();
      if (status === 'pending') delete p.decidedBy;
      else p.decidedBy = actorName();
      // A manager acting on an auto-denied (over the limit) request.
      const override = p.autoDenied && status === 'approved';
      if (p.autoDenied) {
        p.reviewed = true;
        if (override) p.overridden = true;
      }
      const action = override ? 'Approved PTO (over the limit)' : { approved: 'Approved PTO', denied: 'Denied PTO', pending: 'Moved PTO back to pending' }[status];
      logEvent(d, status, p.employeeId, action, ptoDetail(p));
    }, msg);
    const p = S.pto.find((x) => x.id === id);
    if (ok && status === 'approved' && p) warnGaps(p.start, p.end, regionOf(emp(p.employeeId) || {}));
    return ok;
  };

  function prefillPto(dateStr) {
    const f = $('#pto-form');
    f.start.value = f.end.value = dateStr;
    f.end.min = dateStr;
    updatePtoHint();
  }

  // ---------- events ----------
  function bind() {
    window.addEventListener('hashchange', showTab);

    // connect screen
    $('#connect-body').addEventListener('click', async (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      if (b.id === 'btn-pick') pickFolder();
      if (b.id === 'btn-reconnect') {
        try {
          const dir = await idbGet('dir');
          if ((await dir.requestPermission({ mode: 'readwrite' })) === 'granted') await connect(dir);
          else toast('Access was not allowed', true);
        } catch (e) {
          toast(friendly(e), true);
        }
      }
      if (b.id === 'btn-retry') {
        if (!S.pendingDir) return;
        try {
          await connect(S.pendingDir);
        } catch (e) {
          toast(friendly(e), true);
        }
      }
    });

    // "Folder name doesn't match": the admin accepts a renamed team folder.
    $('#connect-body').addEventListener('submit', async (ev) => {
      if (ev.target.id !== 'rename-ok-form') return;
      ev.preventDefault();
      const dir = S.pendingDir, fh = S.pendingFh, old = S.pendingExpected;
      if (!dir || !fh) return;
      try {
        const raw = JSON.parse(await (await fh.getFile()).text());
        const hash = raw?.settings?.adminPinHash || (await sha256(DEFAULT_PIN));
        if ((await sha256(ev.target.pin.value)) !== hash) return toast('Wrong admin PIN', true);
        await finishConnect(dir, fh);
        const ok = await mutate((d) => {
          d.settings.folderName = dir.name;
          logEvent(d, 'folder', null, 'Changed the team folder name', `${old} → ${dir.name}`, 'Admin');
        }, `Team folder set to “${dir.name}”`);
        if (ok) localStorage.setItem('sdh-folder-name', dir.name);
      } catch (e) {
        toast(friendly(e), true);
      }
    });

    // Home: day navigation + region
    // In Week view the arrows move a week at a time.
    const goDay = (n) => { S.homeDate = n === 0 ? ymd(new Date()) : addDays(S.homeDate, S.homeView === 'week' ? n * 7 : n); renderHome(); };
    $('#view-seg').onclick = (ev) => {
      const b = ev.target.closest('[data-view]');
      if (!b || b.dataset.view === S.homeView) return;
      S.homeView = b.dataset.view;
      localStorage.setItem('sdh-home-view', S.homeView);
      renderHome();
    };
    // Week view: a day header goes to that day; a cell opens the same menu as a bar in Day view.
    $('#week-grid').addEventListener('click', (ev) => {
      const head = ev.target.closest('[data-wk-day]');
      if (head) return showDay(head.dataset.wkDay);
      const c = ev.target.closest('[data-wk-emp]');
      if (!c) return;
      ev.stopPropagation();
      const { wkEmp: empId, wkDate: date, wkKind: kind } = c.dataset;
      if (kind === 'pto') return openPtoEdit(c.dataset.wkPto);
      if (kind === 'abs') return S.admin ? openAbsence(c.dataset.wkAbs) : showDay(date);
      const working = kind === 'shift';
      if (!S.admin && !working) return showDay(date);
      const shift = working && effectiveShift(emp(empId), date);
      openBarMenu(ev.clientX, ev.clientY, empId, working ? toMin(shift.start) : null, { date, working });
    });
    $('#day-prev').onclick = () => goDay(-1);
    $('#day-next').onclick = () => goDay(1);
    $('#day-today').onclick = () => goDay(0);
    $('#day-pick').onchange = (ev) => { if (DATE_RE.test(ev.target.value)) { S.homeDate = ev.target.value; renderHome(); } };
    $('#day-pick-btn').onclick = (ev) => {
      ev.stopPropagation();
      const p = $('#day-pick');
      p.value = S.homeDate;
      openDatePicker(p, ev.currentTarget);
    };
    bindPickers();
    $('#region-tabs').onclick = (ev) => {
      const b = ev.target.closest('[data-region]');
      if (!b) return;
      S.region = b.dataset.region;
      localStorage.setItem('sdh-region', S.region);
      renderHome();
    };
    // Re-place the hours when the window resizes or Home comes back on screen.
    if ('ResizeObserver' in window) new ResizeObserver(() => placeBarLabels()).observe($('#timeline'));
    $('#timeline').addEventListener('mousemove', (ev) => {
      timesMouse = { x: ev.clientX, y: ev.clientY };
      peekUnderTimes();
    });
    $('#timeline').addEventListener('mouseleave', () => {
      timesMouse = null;
      peekUnderTimes();
    });
    $('#timeline').addEventListener('click', (ev) => {
      // A split shift bar opens that split to change or remove.
      const splitBar = ev.target.closest('.split-out[data-split]');
      if (splitBar) {
        ev.stopPropagation();
        if (S.admin) openOverrideDialog(splitBar.dataset.splitEmp, S.homeDate, { splitId: splitBar.dataset.split });
        return;
      }
      // A partial-day PTO bar opens that request (same as Week view and the PTO calendar).
      const ptoBar = ev.target.closest('.pto-out[data-pto]');
      if (ptoBar) {
        ev.stopPropagation();
        return openPtoEdit(ptoBar.dataset.pto);
      }
      // The Late / Leaving early bar opens that entry to change or remove.
      const lateBar = ev.target.closest('.late-bar[data-late-emp]');
      if (lateBar) {
        ev.stopPropagation();
        if (S.admin) openOverrideDialog(lateBar.dataset.lateEmp, S.homeDate, { mode: 'absent' });
        return;
      }
      // The dashed "covering" bar shown in the region someone is covering opens that split.
      const visit = ev.target.closest('.tl-bar.visit[data-split]');
      if (visit) {
        ev.stopPropagation();
        if (S.admin) openOverrideDialog(visit.dataset.visitEmp, S.homeDate, { splitId: visit.dataset.split });
        return;
      }
      const bar = ev.target.closest('.tl-bar[data-emp]');
      if (!bar) return;
      ev.stopPropagation();
      const block = ev.target.closest('.mtg[data-mtg]');
      if (block) return openMeetingDialog(bar.dataset.emp, S.homeDate, { id: block.dataset.mtg });
      // Turn the click position into a time, to suggest a meeting start.
      // The bar covers data-from to data-to (shorter than the shift when they're late or leaving early).
      const e = emp(bar.dataset.emp);
      const r = bar.getBoundingClientRect();
      const s = +bar.dataset.from, end = +bar.dataset.to;
      const at = Math.floor((s + ((ev.clientX - r.left) / r.width) * (end - s)) / 15) * 15;
      openBarMenu(ev.clientX, ev.clientY, e.id, Math.min(Math.max(at, s), end - 15));
    });
    $('#bar-menu').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-act]');
      if (!b) return;
      const { emp: empId, at } = S.menu;
      const date = S.menu.date || S.homeDate;
      closeBarMenu();
      const act = b.dataset.act;
      if (act === 'meeting') openMeetingDialog(empId, date, { at });
      if (act === 'adjust' || act === 'addshift') openOverrideDialog(empId, date);
      if (act === 'split') openOverrideDialog(empId, date, { mode: 'split' });
      if (act === 'absent') openOverrideDialog(empId, date, { mode: 'absent' });
      if (act === 'viewday') showDay(date);
    });
    document.addEventListener('click', (ev) => {
      if (!ev.target.closest('#bar-menu')) closeBarMenu();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') closeBarMenu();
    });

    // top bar: the signed-in person's menu
    $('#user-btn').onclick = () => {
      const open = $('#user-pop').hidden;
      $('#user-pop').hidden = !open;
      $('#user-btn').setAttribute('aria-expanded', String(open));
    };
    document.addEventListener('click', (ev) => {
      if (!ev.target.closest('#user-menu')) closeUserMenu();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape' || $('#user-pop').hidden) return;
      closeUserMenu();
      $('#user-btn').focus();
    });
    window.addEventListener('scroll', closeBarMenu, { passive: true });

    $$('#mtg-dialog [data-close]').forEach((b) => (b.onclick = () => $('#mtg-dialog').close()));
    $('#mtg-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const f = ev.target.elements;
      const { empId, date, id } = S.mtg;
      let clean;
      try {
        const title = str(f.mtgName.value, 'Meeting name', 60);
        const startTime = f.mtgStart.value, endTime = f.mtgEnd.value;
        if (!TIME_RE.test(startTime) || !TIME_RE.test(endTime)) throw new Error('Please enter a start and end time');
        if (startTime === endTime) throw new Error("Start and end times can't match");
        const e = emp(empId);
        const shift = effectiveShift(e, date);
        const probe = { id: '_', employeeId: empId, date, startTime, endTime, title };
        const saved = S.meetings;
        S.meetings = [probe];
        const inside = meetingSpans(e, date, shift).length > 0;
        S.meetings = saved;
        if (!inside) throw new Error(`That's outside ${firstName(e.name)}'s hours (${fmtTime(shift.start)} – ${fmtTime(shift.end)})`);
        const repeat = REPEAT_KINDS.includes(f.mtgRepeat.value) ? f.mtgRepeat.value : 'none';
        const until = repeat === 'none' ? '' : f.mtgUntil.value;
        const series = id ? S.meetings.find((x) => x.id === id) : null;
        if (until && until < (series ? series.date : date)) throw new Error('"Until" is before the meeting starts');
        clean = { title, startTime, endTime, repeat, until };
      } catch (e) {
        return toast(e.message, true);
      }
      const series = id ? S.meetings.find((x) => x.id === id) : null;
      const recurring = !!series && (series.repeat || 'none') !== 'none';
      const oneDay = recurring && S.mtgScope === 'one';
      const ok = await mutate((d) => {
        findIn(d.employees, empId, 'employee');
        if (!id) {
          d.meetings.push({ id: uid(), employeeId: empId, date, ...clean, createdAt: new Date().toISOString() });
        } else if (oneDay) {
          // Change just this day: skip it in the series and add a one-off copy.
          const s = findIn(d.meetings, id, 'meeting');
          s.skip = [...new Set([...(s.skip || []), date])];
          d.meetings.push({ id: uid(), employeeId: empId, date, ...clean, repeat: 'none', until: '', createdAt: new Date().toISOString() });
        } else {
          Object.assign(findIn(d.meetings, id, 'meeting'), clean); // whole series keeps its first day
        }
      }, !id ? (clean.repeat !== 'none' ? 'Repeating meeting added' : 'Meeting block added') : oneDay ? 'Meeting updated for this day' : 'Meeting updated');
      if (ok) {
        $('#mtg-dialog').close();
        // For repeating meetings, check the next two weeks of occurrences.
        const horizon = clean.repeat !== 'none' && !oneDay ? addDays(date, 13) : date;
        warnGaps(date, clean.until && clean.until < horizon ? clean.until : horizon, regionOf(emp(empId) || {}));
      }
    };
    $('#mtg-delete').onclick = async () => {
      const id = S.mtg?.id;
      if (!id) return;
      const series = S.meetings.find((x) => x.id === id);
      const oneDay = !!series && (series.repeat || 'none') !== 'none' && S.mtgScope === 'one';
      const date = S.mtg.date;
      const ok = await mutate((d) => {
        const s = findIn(d.meetings, id, 'meeting');
        if (oneDay) s.skip = [...new Set([...(s.skip || []), date])];
        else d.meetings = d.meetings.filter((m) => m.id !== id);
      }, oneDay ? 'Meeting removed for this day' : series?.repeat && series.repeat !== 'none' ? 'Repeating meeting deleted' : 'Meeting block removed');
      if (ok) $('#mtg-dialog').close();
    };
    $('#mtg-form').elements.mtgRepeat.addEventListener('change', updateMtgRepeatUI);
    $('#mtg-scope-seg').onclick = (ev) => {
      const b = ev.target.closest('[data-scope]');
      if (b) setMtgScope(b.dataset.scope);
    };
    $$('#ovr-dialog [data-close]').forEach((b) => (b.onclick = () => $('#ovr-dialog').close()));
    $('#ovr-form').allDays.addEventListener('change', updateOvrHint);
    $('#ovr-form').start.addEventListener('change', (ev) => {
      const f = $('#ovr-form');
      if (!f.end.value || f.end.value < ev.target.value) f.end.value = ev.target.value;
      f.end.min = ev.target.value;
    });
    $('#ovr-mode').onclick = (ev) => {
      const b = ev.target.closest('[data-mode]');
      if (b) setOvrMode(b.dataset.mode);
    };
    $('#ovr-form').elements.splitRepeat.addEventListener('change', updateSplitUI);
    $('#split-new').onclick = () => {
      const e = emp(S.ovrEmp);
      if (!e) return;
      fillSplitFields(e, S.ovrDate, effectiveShift(e, S.ovrDate), null, { fresh: true });
      setOvrMode('split');
      $('#ovr-form').elements.splitRegion.focus();
    };
    $('#split-scope-seg').onclick = (ev) => {
      const b = ev.target.closest('[data-scope]');
      if (b) setSplitScope(b.dataset.scope);
    };
    $('#split-delete').onclick = async () => {
      const id = S.splitEditing;
      const sp = id && S.splits.find((x) => x.id === id);
      if (!sp) return;
      const oneDay = sp.repeat !== 'none' && S.splitScope === 'one';
      const day = S.ovrDate;
      const ok = await mutate((d) => {
        const s = findIn(d.splits, id, 'split');
        logEvent(d, 'unsplit', s.employeeId, 'Removed split shift', splitDetail(s, oneDay ? day : ''));
        if (oneDay) s.skip = [...new Set([...(s.skip || []), day])];
        else d.splits = d.splits.filter((x) => x.id !== id);
      }, oneDay ? 'Split removed for this day' : 'Split shift removed');
      if (ok) {
        $('#ovr-dialog').close();
        warnGaps(day, day, regionOf(emp(sp.employeeId) || {}));
      }
    };
    $('#ovr-form').absReason.addEventListener('change', updateAbsentUI);
    $('#ovr-form').absStart.addEventListener('change', (ev) => {
      const f = $('#ovr-form');
      if (!f.absEnd.value || f.absEnd.value < ev.target.value) f.absEnd.value = ev.target.value;
      f.absEnd.min = ev.target.value;
    });
    $('#abs-delete').onclick = async () => {
      const id = S.absEditing;
      if (!id) return;
      const ok = await mutate((d) => {
        const a = findIn(d.absences, id, 'absence');
        logEvent(d, 'unabsent', a.employeeId, `Removed ${a.reason === LEAVING ? 'leaving early' : isTimed(a.reason) ? 'late' : 'absence'}`, `${a.reason} · ${absDetail(a)}`);
        d.absences = d.absences.filter((a) => a.id !== id);
      }, 'Absence removed');
      if (ok) $('#ovr-dialog').close();
    };
    $('#ovr-form').onsubmit = async (ev) => {
      ev.preventDefault();
      if (S.ovrMode === 'absent') {
        let clean;
        try {
          clean = cleanAbsence();
        } catch (e) {
          return toast(e.message, true);
        }
        const empId = S.ovrEmp, id = S.absEditing;
        Object.assign(clean, stamp());
        const ok = await mutate((d) => {
          findIn(d.employees, empId, 'employee');
          if (id) {
            const a = findIn(d.absences, id, 'absence');
            delete a.arriveAt;
            Object.assign(a, clean, { updatedAt: new Date().toISOString() });
          }
          else d.absences.push({ id: uid(), employeeId: empId, ...clean, createdAt: new Date().toISOString() });
          logEvent(d, isTimed(clean.reason) ? 'late' : 'absent', empId, id ? `Updated: ${absAction(clean).replace(/^Marked /, '')}` : absAction(clean), absDetail(clean));
        }, id ? 'Updated' : clean.arriveAt ? (clean.reason === LEAVING ? `${firstName(emp(empId).name)} leaving early at ${fmtTime(clean.arriveAt)}` : `${firstName(emp(empId).name)} is late, in at ${fmtTime(clean.arriveAt)}`) : `${firstName(emp(empId).name)} marked absent: ${clean.reason}`);
        if (ok) {
          $('#ovr-dialog').close();
          warnGaps(clean.start, clean.end, regionOf(emp(empId) || {}));
        }
        return;
      }
      if (S.ovrMode === 'split') {
        let clean;
        try {
          clean = cleanSplit();
        } catch (e) {
          return toast(e.message, true);
        }
        const empId = S.ovrEmp, id = S.splitEditing, day = S.ovrDate;
        const sp = id && S.splits.find((x) => x.id === id);
        const oneDay = !!sp && sp.repeat !== 'none' && S.splitScope === 'one';
        Object.assign(clean, stamp());
        const ok = await mutate((d) => {
          d.splits = d.splits || [];
          findIn(d.employees, empId, 'employee');
          if (!id) d.splits.push({ id: uid(), employeeId: empId, ...clean, createdAt: new Date().toISOString() });
          else if (oneDay) {
            // Change just this day: skip it in the series, add a one-off.
            const s = findIn(d.splits, id, 'split');
            s.skip = [...new Set([...(s.skip || []), day])];
            d.splits.push({ id: uid(), employeeId: empId, ...clean, date: day, repeat: 'none', until: '', createdAt: new Date().toISOString() });
          } else Object.assign(findIn(d.splits, id, 'split'), clean);
          logEvent(d, 'split', empId, id ? 'Changed split shift' : 'Added split shift', splitDetail(clean, oneDay ? day : ''));
        }, !id ? `${firstName(emp(empId).name)} covers ${clean.region}${clean.repeat !== 'none' ? ' (repeating)' : ''}` : oneDay ? 'Split updated for this day' : 'Split shift updated');
        if (ok) {
          $('#ovr-dialog').close();
          // Check both the home region (losing them) and the region they cover.
          const end = clean.repeat !== 'none' ? addDays(day, 13) : day;
          warnGaps(day, clean.until && clean.until < end ? clean.until : end, regionOf(emp(empId) || {}));
        }
        return;
      }
      let clean, breaks, saveHours;
      try {
        clean = cleanOverride(ev.target);
        const was = S.ovrStart;
        const moved = clean.start !== was.date || clean.end !== was.date;
        const hoursChanged =
          !was.on || clean.startTime !== was.startTime || clean.endTime !== was.endTime || clean.allDays !== was.allDays || (was.hasOverride && moved);
        breaks = cleanOvrBreaks(clean, hoursChanged);
        // If only the breaks changed, leave their hours alone (no * on the day).
        saveHours = hoursChanged || !breaks;
      } catch (e) {
        return toast(e.message, true);
      }
      const empId = S.ovrEmp;
      Object.assign(clean, stamp());
      const ok = await mutate((d) => {
        const e = findIn(d.employees, empId, 'employee');
        const inside = (x) => x.employeeId === empId && x.start >= clean.start && x.end <= clean.end;
        const createdAt = new Date().toISOString();
        // Older adjustments that fall entirely inside the new range are replaced by it.
        if (saveHours) {
          d.overrides = d.overrides.filter((o) => !inside(o));
          d.overrides.push({ id: uid(), employeeId: empId, ...clean, createdAt });
          logEvent(d, 'adjust', empId, 'Adjusted hours', ovrDetail(clean));
        }
        if (breaks) {
          const { start, end, setBy, setAt } = clean;
          const item = { id: uid(), employeeId: empId, start, end, ...breaks, note: saveHours ? '' : clean.note, setBy, setAt, createdAt };
          d.breakDays = d.breakDays.filter((x) => !inside(x));
          // Back to their usual breaks: nothing to save, unless a longer change still covers these dates.
          const covered = d.breakDays.some((x) => x.employeeId === empId && x.start <= end && x.end >= start);
          if (covered || !sameBreaks(breaks, e)) d.breakDays.push(item);
          logEvent(d, 'adjust', empId, 'Changed breaks/lunch', breakDetail(item, e));
        }
      }, saveHours ? (breaks ? 'Hours and breaks updated' : 'Hours adjusted') : 'Breaks updated');
      if (ok) {
        $('#ovr-dialog').close();
        warnGaps(clean.start, clean.end, regionOf(emp(empId) || {}));
      }
    };
    $('#ovr-remove').onclick = async () => {
      const id = S.ovrExisting;
      if (!id) return;
      const ok = await mutate((d) => logOverrideRemoved(d, id), 'Adjustment removed');
      if (ok) $('#ovr-dialog').close();
    };
    $('#ovr-brk-remove').onclick = async () => {
      if (S.ovrBreakDay && (await removeBreakDay(S.ovrBreakDay))) $('#ovr-dialog').close();
    };

    $('#time-off').addEventListener('click', (ev) => {
      const a = ev.target.closest('[data-request]');
      if (a) prefillPto(a.dataset.request);
      // Edit or remove an absence from Out of Office.
      const u = ev.target.closest('[data-unabsent-emp]');
      if (u) openOverrideDialog(u.dataset.unabsentEmp, S.homeDate, { mode: 'absent' });
    });

    // PTO calendar
    $('#cal-prev').onclick = () => { S.view = new Date(S.view.getFullYear(), S.view.getMonth() - 1, 1); renderCalendar(); };
    $('#cal-next').onclick = () => { S.view = new Date(S.view.getFullYear(), S.view.getMonth() + 1, 1); renderCalendar(); };
    $('#cal-today').onclick = () => {
      const now = new Date();
      S.view = new Date(now.getFullYear(), now.getMonth(), 1);
      renderCalendar();
    };
    $('#cal-grid').onclick = (ev) => {
      // Clicking a PTO bar opens that request to change or delete it.
      const bar = ev.target.closest('[data-pto]');
      if (bar) return openPtoEdit(bar.dataset.pto);
      // Admin time off: only the admin can open it.
      const abar = ev.target.closest('[data-apto]');
      if (abar) return isAdmin() ? openAdminPtoEdit(abar.dataset.apto) : undefined;
      // Clicking a call-in opens it in the Absent window (admins and supervisors).
      const ab = ev.target.closest('[data-abs]');
      if (ab && S.admin) return openAbsence(ab.dataset.abs);
      // "+N more" lists everyone out that day.
      const more = ev.target.closest('[data-more]');
      if (more) return openDayList(more.dataset.more);
      // Other bars (holidays) sit on top of the days; clicking picks the day underneath.
      const day = ev.target.closest('.day') || document.elementsFromPoint(ev.clientX, ev.clientY).find((el) => el.classList.contains('day'));
      if (!day) return;
      S.selected = day.dataset.date;
      const d = parseYmd(S.selected);
      if (d.getMonth() !== S.view.getMonth()) S.view = new Date(d.getFullYear(), d.getMonth(), 1);
      renderCalendar();
      prefillPto(S.selected);
    };

    document.addEventListener('keydown', (ev) => {
      if (document.body.classList.contains('disconnected') || ev.target.closest?.('input, select, textarea, dialog') || P.el) return;
      const tab = currentTab();
      if (tab === 'home') {
        if (ev.key === 'ArrowLeft') goDay(-1);
        if (ev.key === 'ArrowRight') goDay(1);
      } else if (tab === 'pto') {
        if (ev.key === 'ArrowLeft') $('#cal-prev').click();
        if (ev.key === 'ArrowRight') $('#cal-next').click();
      }
    });

    // PTO form
    const pf = $('#pto-form');
    pf.start.addEventListener('change', () => {
      if (!pf.end.value || pf.end.value < pf.start.value) pf.end.value = pf.start.value;
      pf.end.min = pf.start.value;
      updatePtoHint();
    });
    pf.end.addEventListener('change', updatePtoHint);
    // Full day on/off shows the From/To hours.
    pf.fullDay.addEventListener('change', () => {
      $('#pto-times').hidden = pf.fullDay.checked;
      updatePtoHint();
    });
    $('#pto-times').addEventListener('change', updatePtoHint);
    // "Leaving at" (out for the rest of their shift) or "From – to".
    const setPtoMode = (mode) => {
      pf.ptoMode.value = mode;
      $$('#pto-mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
      $('#pto-start-label').textContent = mode === 'leave' ? 'Leaving at' : 'From';
      $('#pto-end-wrap').hidden = mode === 'leave';
      updatePtoHint();
    };
    $('#pto-mode').onclick = (ev) => {
      const b = ev.target.closest('button');
      if (b) setPtoMode(b.dataset.mode);
    };
    pf.onsubmit = async (ev) => {
      ev.preventDefault();
      const body = { ...Object.fromEntries(new FormData(pf)), fullDay: pf.fullDay.checked };
      let hits = [];
      const forAdmin = body.employeeId === ADMIN_ID;
      const ok = await mutate((d) => {
        const req = cleanPto(body, d);
        // Admin time off: saved on its own, already approved, no limits or approval.
        if (forAdmin) {
          const { employeeId, ...rest } = req;
          d.adminPto = d.adminPto || [];
          d.adminPto.push({ id: uid(), ...rest, createdAt: new Date().toISOString() });
          return;
        }
        hits = ptoLimitHits(d, req);
        const now = new Date().toISOString();
        if (hits.length) {
          // Over the region's limit: saved as denied so a manager can see it and override.
          d.pto.push({ id: uid(), ...req, status: 'denied', autoDenied: true, limitDays: hits, decidedBy: 'Automatic (PTO limit)', createdAt: now, decidedAt: now });
          logEvent(d, 'denied', req.employeeId, 'PTO auto-denied (limit reached)', `${ptoDetail(req)} · full on ${listDays(hits)}`, 'Automatic');
        } else d.pto.push({ id: uid(), ...req, status: 'pending', createdAt: now, decidedAt: null });
      }, null);
      if (ok && hits.length) {
        const e = emp(body.employeeId);
        await noticeBox(
          'PTO limit reached',
          `${regionLabel(regionOf(e || {}))} already has the maximum number of people on PTO on ${listDays(hits)}. Your request was submitted but marked denied. Please contact your manager; they can override it.`
        );
      } else if (ok) toast(forAdmin ? 'Time off added' : 'Request submitted');
      if (ok) {
        // Clear the request but keep the person, and go back to today's date.
        const who = body.employeeId;
        localStorage.setItem('sdh-pto-emp', who);
        pf.reset();
        pf.employeeId.value = who;
        pf.start.value = pf.end.value = ymd(new Date());
        pf.end.min = pf.start.value;
        $('#pto-times').hidden = true;
        setPtoMode('leave');
        S.selected = null;
        renderCalendar();
        updatePtoHint();
      }
    };
    function openAbsence(id) {
      const a = (S.data?.absences || []).find((x) => x.id === id);
      if (a) openOverrideDialog(a.employeeId, a.start, { mode: 'absent' });
    }
    // Everyone out on one day (from "+N more" on the PTO calendar).
    function openDayList(ds) {
      S.dayListDate = ds;
      const abs = visibleAbsences()
        .filter((a) => a.start <= ds && a.end >= ds && calShownDays(a).includes(ds))
        .sort((x, y) => emp(x.employeeId).name.localeCompare(emp(y.employeeId).name));
      const reqs = [...S.pto, ...adminPtoList()]
        .filter((p) => p.status !== 'denied' && p.start <= ds && p.end >= ds && emp(p.employeeId) && ptoVisible(emp(p.employeeId)) && calShownDays(p).includes(ds))
        .sort((a, b) => (a.status === b.status ? emp(a.employeeId).name.localeCompare(emp(b.employeeId).name) : a.status === 'approved' ? -1 : 1));
      const hols = holidaysOn(ds);
      $('#dl-title').textContent = fmtDate(ds, { weekday: 'long', month: 'long', day: 'numeric' });
      const total = reqs.length + abs.length;
      $('#dl-sub').textContent = `${total} ${total === 1 ? 'person' : 'people'} out${abs.length ? ` · ${abs.length} call-in${abs.length === 1 ? '' : 's'}` : ''}${reqs.some((p) => p.status === 'pending') ? ` · ${reqs.filter((p) => p.status === 'pending').length} pending` : ''}`;
      $('#dl-list').innerHTML =
        hols.map((h) => `<div class="dl-hol">${esc(h.name)} <span class="muted small">${esc(holidayLabel(h))}</span></div>`).join('') +
        abs
          .map((a) => {
            const e = emp(a.employeeId);
            const range = a.start !== a.end ? fmtRange(a.start, a.end) : '';
            const inner = `${avatar(e)}<span class="dl-main"><b>${esc(e.name)}</b><span class="muted small">${esc(range || 'Call-in')}</span></span>${regionTag(e)}<span class="tag absent">${esc(absenceLabel(a))}</span>`;
            return S.admin ? `<button type="button" class="dl-row" data-dl-abs="${a.id}">${inner}</button>` : `<div class="dl-row">${inner}</div>`;
          })
          .join('') +
        reqs
          .map((p) => {
            const e = emp(p.employeeId);
            const what = isPartial(p) ? ptoHours(p) : 'Full day';
            const range = p.start !== p.end ? ` · ${fmtRange(p.start, p.end)}` : '';
            if (p.isAdmin) {
              const inner = `${avatar(e)}<span class="dl-main"><b>${esc(e.name)}</b><span class="muted small">${esc(what)}${esc(range)}</span></span><span class="tag approved">Admin</span>`;
              return isAdmin() ? `<button type="button" class="dl-row" data-dl-apto="${p.id}">${inner}</button>` : `<div class="dl-row">${inner}</div>`;
            }
            return `<button type="button" class="dl-row" data-dl-pto="${p.id}">${avatar(e)}<span class="dl-main"><b>${esc(e.name)}</b><span class="muted small">${esc(what)}${esc(range)}</span></span>${regionTag(e)}<span class="tag ${esc(p.status)}">${p.status === 'approved' ? 'Approved' : 'Pending'}</span></button>`;
          })
          .join('');
      $('#day-dialog').showModal();
    }
    $$('#day-dialog [data-close]').forEach((b) => (b.onclick = () => $('#day-dialog').close()));
    $('#dl-list').onclick = (ev) => {
      const ab = ev.target.closest('[data-dl-abs]');
      if (ab) {
        $('#day-dialog').close();
        return openAbsence(ab.dataset.dlAbs);
      }
      const arow = ev.target.closest('[data-dl-apto]');
      if (arow && isAdmin()) {
        $('#day-dialog').close();
        return openAdminPtoEdit(arow.dataset.dlApto);
      }
      const row = ev.target.closest('[data-dl-pto]');
      if (!row) return;
      $('#day-dialog').close();
      openPtoEdit(row.dataset.dlPto);
    };
    $('#dl-request').onclick = () => {
      $('#day-dialog').close();
      S.selected = S.dayListDate;
      renderCalendar();
      prefillPto(S.selected);
    };

    // Edit time off dialog
    const pe = $('#pe-form');
    const setPeMode = (mode) => {
      pe.ptoMode.value = mode;
      $$('#pe-mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
      $('#pe-start-label').textContent = mode === 'leave' ? 'Leaving at' : 'From';
      $('#pe-end-wrap').hidden = mode === 'leave';
      updatePeHint();
    };
    function updatePeHint() {
      const a = pe.start.value, b = pe.end.value;
      const p = S.pto.find((x) => x.id === S.peId);
      let t = '';
      if (a && b && b >= a) {
        const n = daysBetween(a, b), each = n > 1 ? ` on each of ${n} days` : '';
        const s = pe.ptoStart.value, e = pe.ptoEnd.value;
        if (pe.fullDay.checked) t = `${n} calendar day${n === 1 ? '' : 's'}`;
        else if (pe.ptoMode.value === 'leave') t = TIME_RE.test(s) ? `Leaving at ${fmtTime(s)}, out the rest of the shift${each}` : '';
        else if (TIME_RE.test(s) && TIME_RE.test(e) && e > s) t = `${fmtTime(s)} – ${fmtTime(e)} (${+((toMin(e) - toMin(s)) / 60).toFixed(2)} hrs)${each}`;
      }
      if (p && p.status !== 'pending' && !S.admin) t += `${t ? '. ' : ''}Saving changes sends it back for approval.`;
      $('#pe-hint').textContent = t;
    }
    function openPtoEdit(id) {
      const p = S.pto.find((x) => x.id === id);
      const e = p && emp(p.employeeId);
      if (!e) return;
      S.peId = id;
      S.peAdmin = false;
      const label = p.status[0].toUpperCase() + p.status.slice(1);
      $('#pe-who').innerHTML = `${avatar(e)}<span>${esc(e.name)}</span><span class="tag ${esc(p.status)}">${esc(label)}</span>`;
      const by = [p.decidedBy && byLine(p.status === 'denied' ? 'Denied' : 'Approved', p.decidedBy, p.decidedAt), p.updatedBy && byLine('Last changed', p.updatedBy, p.updatedAt)].filter(Boolean);
      $('#pe-by').textContent = by.join(' · ');
      $('#pe-by').hidden = !by.length;
      pe.start.value = p.start;
      pe.end.value = p.end;
      pe.end.min = p.start;
      const partial = isPartial(p);
      pe.fullDay.checked = !partial;
      $('#pe-times').hidden = !partial;
      pe.ptoStart.value = partial ? p.startTime : '13:00';
      pe.ptoEnd.value = partial && !p.leaveAt ? p.endTime : '15:00';
      pe.note.value = p.note || '';
      // Only admins and supervisors can delete approved time off.
      $('#pe-delete').hidden = p.status === 'approved' && !S.admin;
      setPeMode(partial && !p.leaveAt ? 'range' : 'leave');
      $('#pe-dialog').showModal();
    }
    // The same window, for the admin's own time off.
    function openAdminPtoEdit(id) {
      const p = (S.data.adminPto || []).find((x) => x.id === id);
      if (!p || !isAdmin()) return;
      S.peId = id;
      S.peAdmin = true;
      const e = adminEmp();
      $('#pe-who').innerHTML = `${avatar(e)}<span>${esc(e.name)}</span><span class="tag approved">Admin</span>`;
      $('#pe-by').hidden = true;
      pe.start.value = p.start;
      pe.end.value = p.end;
      pe.end.min = p.start;
      const partial = isPartial(p);
      pe.fullDay.checked = !partial;
      $('#pe-times').hidden = !partial;
      pe.ptoStart.value = partial ? p.startTime : '13:00';
      pe.ptoEnd.value = partial && !p.leaveAt ? p.endTime : '15:00';
      pe.note.value = p.note || '';
      $('#pe-delete').hidden = false;
      setPeMode(partial && !p.leaveAt ? 'range' : 'leave');
      $('#pe-dialog').showModal();
    }
    $$('#pe-dialog [data-close]').forEach((b) => (b.onclick = () => $('#pe-dialog').close()));
    $('#pe-mode').onclick = (ev) => {
      const b = ev.target.closest('button');
      if (b) setPeMode(b.dataset.mode);
    };
    pe.fullDay.addEventListener('change', () => { $('#pe-times').hidden = pe.fullDay.checked; updatePeHint(); });
    pe.start.addEventListener('change', () => {
      if (!pe.end.value || pe.end.value < pe.start.value) pe.end.value = pe.start.value;
      pe.end.min = pe.start.value;
      updatePeHint();
    });
    pe.addEventListener('change', updatePeHint);
    pe.onsubmit = async (ev) => {
      ev.preventDefault();
      const id = S.peId;
      if (S.peAdmin) {
        if (!isAdmin()) return;
        const body = { ...Object.fromEntries(new FormData(pe)), employeeId: ADMIN_ID, fullDay: pe.fullDay.checked };
        const ok = await mutate((d) => {
          const p = findIn(d.adminPto || [], id, 'time off');
          const { employeeId, ...clean } = cleanPto(body, d);
          delete p.startTime; delete p.endTime; delete p.leaveAt;
          Object.assign(p, clean, { updatedAt: new Date().toISOString() });
        }, 'Time off updated');
        if (ok) $('#pe-dialog').close();
        return;
      }
      const orig = S.pto.find((x) => x.id === id);
      if (!orig) return;
      const body = { ...Object.fromEntries(new FormData(pe)), employeeId: orig.employeeId, fullDay: pe.fullDay.checked };
      let reopened = false;
      const ok = await mutate((d) => {
        const p = findIn(d.pto, id, 'request');
        const clean = cleanPto(body, d);
        delete p.startTime; delete p.endTime; delete p.leaveAt;
        Object.assign(p, clean);
        // A non-admin changing decided time off sends it back for approval.
        if (!S.admin && p.status !== 'pending') { p.status = 'pending'; p.decidedAt = null; delete p.decidedBy; reopened = true; }
        p.updatedAt = new Date().toISOString();
        // Changes by someone not signed in have no name to record.
        if (S.admin) p.updatedBy = actorName();
        else delete p.updatedBy;
      }, 'Time off updated');
      if (ok) {
        $('#pe-dialog').close();
        if (reopened) toast('Sent back for approval');
        if (S.admin && orig.status === 'approved') warnGaps(body.start, body.end, regionOf(emp(orig.employeeId) || {}));
      }
    };
    $('#pe-delete').onclick = async () => {
      const id = S.peId;
      if (S.peAdmin) {
        const p = (S.data.adminPto || []).find((x) => x.id === id);
        if (!p || !isAdmin() || !(await confirmBox('Delete time off?', `${adminEmp().name}, ${fmtRange(p.start, p.end)}.`, 'Delete'))) return;
        const ok = await mutate((d) => { findIn(d.adminPto || [], id, 'time off'); d.adminPto = d.adminPto.filter((x) => x.id !== id); }, 'Time off deleted');
        if (ok) $('#pe-dialog').close();
        return;
      }
      const p = S.pto.find((x) => x.id === id);
      const e = p && emp(p.employeeId);
      if (!p || !(await confirmBox('Delete time off?', `${e ? e.name + ', ' : ''}${fmtRange(p.start, p.end)}. This removes the request for everyone.`, 'Delete'))) return;
      const ok = await mutate((d) => { findIn(d.pto, id, 'request'); d.pto = d.pto.filter((x) => x.id !== id); }, 'Time off deleted');
      if (ok) $('#pe-dialog').close();
    };

    $('#pto-filter').onclick = (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      S.ptoFilter = b.dataset.f;
      renderPtoList();
    };
    $('#pto-person').onchange = (ev) => { S.ptoPerson = ev.target.value; renderPtoList(); };
    $('#pto-list').addEventListener('click', (ev) => {
      if (!ev.target.closest('#pto-past-toggle')) return;
      S.ptoPast = !S.ptoPast;
      renderPtoList();
    });

    // buttons in lists
    document.addEventListener('click', async (ev) => {
      const t = ev.target.closest('button');
      if (!t) return;
      if (t.dataset.whoOff) {
        // Remembered so it stays open when the list redraws.
        S.whoOff ||= new Set();
        const open = !S.whoOff.has(t.dataset.whoOff);
        S.whoOff[open ? 'add' : 'delete'](t.dataset.whoOff);
        t.setAttribute('aria-expanded', open);
        t.nextElementSibling.hidden = !open;
      }
      if (t.dataset.approve) setStatus(t.dataset.approve, 'approved', 'Request approved');
      if (t.dataset.deny) setStatus(t.dataset.deny, 'denied', 'Request denied');
      if (t.dataset.reset) setStatus(t.dataset.reset, 'pending', 'Moved back to pending');
      if (t.dataset.keepDenied)
        mutate((d) => {
          const p = findIn(d.pto, t.dataset.keepDenied, 'request');
          p.reviewed = true;
          p.decidedBy = actorName();
          p.decidedAt = new Date().toISOString();
          logEvent(d, 'denied', p.employeeId, 'Kept PTO denied (over the limit)', ptoDetail(p));
        }, 'Kept denied');
      if (t.dataset.delPto && (await confirmBox('Delete request?', 'This removes the request from the shared file.', 'Delete')))
        mutate((d) => { findIn(d.pto, t.dataset.delPto, 'request'); d.pto = d.pto.filter((p) => p.id !== t.dataset.delPto); }, 'Request deleted');
      if (t.dataset.addShift) openOverrideDialog(t.dataset.addShift, S.homeDate);
      if (t.dataset.dismissGap) dismissGap(t.dataset.dismissGap, t.dataset.region);
      if (t.dataset.undismissGap) dismissGap(t.dataset.undismissGap, t.dataset.region, true);
      if (t.dataset.gotoDay) {
        if ($('#gaps-dialog').open) $('#gaps-dialog').close();
        S.homeDate = t.dataset.gotoDay;
        // Open Home on the affected region (or All regions if several have gaps).
        if (t.dataset.gotoRegion) {
          S.region = t.dataset.gotoRegion;
          localStorage.setItem('sdh-region', S.region);
        }
        location.hash = '#home';
        renderHome();
        window.scrollTo(0, 0);
      }
      if (t.dataset.delOvr)
        mutate((d) => logOverrideRemoved(d, t.dataset.delOvr), 'Adjustment removed');
      if (t.dataset.delBrk) removeBreakDay(t.dataset.delBrk);
      if (t.dataset.edit) openEmployeeDialog(emp(t.dataset.edit));
      if (t.dataset.delEmp) {
        const e = emp(t.dataset.delEmp);
        if (e?.supervisor && !isAdmin()) return toast('Only the admin can remove a supervisor', true);
        if (e && (await confirmBox(`Remove ${e.name}?`, 'Their schedule and all of their PTO requests will be removed from the shared file.', 'Remove')))
          mutate((d) => {
            d.employees = d.employees.filter((x) => x.id !== e.id);
            d.pto = d.pto.filter((p) => p.employeeId !== e.id);
            d.overrides = d.overrides.filter((o) => o.employeeId !== e.id);
            d.meetings = d.meetings.filter((m) => m.employeeId !== e.id);
            d.splits = (d.splits || []).filter((x) => x.employeeId !== e.id);
            d.breakDays = d.breakDays.filter((x) => x.employeeId !== e.id);
          }, `${e.name} removed`);
      }
      if (t.id === 'logout') {
        setRole(null);
        renderAll();
        toast('Signed out');
      }
      if (t.id === 'switch-folder') pickFolder();
      if (t.id === 'recheck-conflicts') {
        await scanConflicts();
        renderAdmin();
        toast(S.conflicts.length ? 'Conflict copies still present' : 'No conflict copies found');
      }
    });

    // sign in: the admin PIN, or any supervisor's own PIN
    $('#login-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const f = ev.target;
      const pin = f.pin.value;
      const btn = $('button[type=submit]', f);
      btn.disabled = true;
      try {
        if (await isAdminPin(pin)) {
          setRole('admin');
          S.adminKey = await adminKeyFrom(pin, await ensureKeySalt());
          f.reset();
          renderAll();
          return toast('Signed in as admin');
        }
        for (const e of S.employees) {
          if (e.supervisor && (await checkPin(pin, e.supPin))) {
            setRole('supervisor', e.id);
            f.reset();
            renderAll();
            return toast(`Signed in as supervisor: ${e.name}`);
          }
        }
        toast('Incorrect PIN', true);
        f.pin.select();
      } finally {
        btn.disabled = false;
      }
    };

    // coverage hours
    $('#cov-editor').addEventListener('change', () => (S.covDirty = true));
    $('#cov-editor').addEventListener('click', (ev) => {
      const b = ev.target.closest('.rc-days [data-dow]');
      if (!b) return;
      b.classList.toggle('on');
      S.covDirty = true;
    });
    $('#cov-form').onsubmit = async (ev) => {
      ev.preventDefault();
      let rc;
      try {
        rc = readCoverageEditor();
      } catch (e) {
        return toast(e.message, true);
      }
      S.covDirty = false;
      const ok = await mutate((d) => {
        d.settings.regionCoverage = { ...(d.settings.regionCoverage || {}), ...rc };
      }, 'Coverage hours saved');
      if (!ok) S.covDirty = true;
    };

    // split shifts on/off
    $('#split-toggle').addEventListener('change', (ev) => {
      const on = ev.target.checked;
      mutate((d) => { d.settings.splitShifts = on; }, `Split shifts ${on ? 'on' : 'off'}`).then((ok) => {
        if (!ok) ev.target.checked = !on;
      });
    });

    // Call-in report filters
    $('#rep-emp').addEventListener('change', (ev) => {
      S.rep.emp = ev.target.value;
      renderReport();
    });
    for (const id of ['#rep-from', '#rep-to'])
      $(id).addEventListener('change', () => {
        const from = $('#rep-from').value, to = $('#rep-to').value;
        if (!DATE_RE.test(from) || !DATE_RE.test(to)) return;
        Object.assign(S.rep, from <= to ? { from, to } : { from: to, to: from }, { preset: null });
        renderReport();
      });
    $('#rep-presets').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-rep-preset]');
      if (!b) return;
      S.rep.preset = b.dataset.repPreset;
      renderReport();
    });
    $('#rep-list').addEventListener('click', (ev) => {
      const p = ev.target.closest('[data-rep-person]');
      if (p) {
        S.rep.emp = p.dataset.repPerson;
        return renderReport();
      }
      const a = ev.target.closest('[data-rep-abs]');
      if (a) openAbsence(a.dataset.repAbs);
    });
    $('#rep-csv').addEventListener('click', downloadReportCsv);
    $('#rep-print').addEventListener('click', printReport);
    $('#ptomax-form').addEventListener('input', () => (S.ptoMaxDirty = true));
    $('#ptomax-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const next = {};
      for (const inp of $$('#ptomax-list [data-ptomax]')) {
        const v = inp.value.trim();
        if (!v) continue;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 99) return toast(`${inp.dataset.ptomax}: enter a whole number from 1 to 99, or leave it blank`, true);
        next[inp.dataset.ptomax] = n;
      }
      const ok = await mutate((d) => {
        // Hidden regions aren't listed, so keep whatever limit they already had.
        const kept = Object.fromEntries(Object.entries(d.settings.ptoMax || {}).filter(([r]) => isHidden(r)));
        d.settings.ptoMax = { ...kept, ...next };
      }, 'PTO limits saved');
      if (ok) {
        S.ptoMaxDirty = false;
        renderAdmin();
      }
    };
    // PTO report (PTO tab, admins and supervisors)
    $('#ptorep-open').onclick = openPtoReport;
    $$('#ptorep-dialog [data-close]').forEach((b) => (b.onclick = () => $('#ptorep-dialog').close()));
    $('#ptorep-presets').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-p]');
      if (!b) return;
      S.ptoRep.preset = b.dataset.p;
      renderPtoRep();
    });
    for (const id of ['#ptorep-from', '#ptorep-to'])
      $(id).addEventListener('change', () => {
        const from = $('#ptorep-from').value, to = $('#ptorep-to').value;
        if (!DATE_RE.test(from) || !DATE_RE.test(to)) return;
        Object.assign(S.ptoRep, from <= to ? { from, to } : { from: to, to: from }, { preset: null });
        renderPtoRep();
      });
    $('#ptorep-region').onchange = (ev) => { S.ptoRep.region = ev.target.value; renderPtoRep(); };
    $('#ptorep-emp').onchange = (ev) => { S.ptoRep.emp = ev.target.value; renderPtoRep(); };
    $('#ptorep-pending').onchange = (ev) => { S.ptoRep.pending = ev.target.checked; renderPtoRep(); };
    $('#ptorep-callins').onchange = (ev) => { S.ptoRep.callins = ev.target.checked; renderPtoRep(); };
    $('#ptorep-hol').onchange = (ev) => { S.ptoRep.hol = ev.target.checked; renderPtoRep(); };
    $('#ptorep-go').onclick = openPtoReportWindow;
    $('#ptorep-csv').onclick = downloadPtoRepCsv;
    $('#gaps-open').onclick =() => $('#gaps-dialog').showModal();
    $$('#gaps-dialog [data-close]').forEach((b) => (b.onclick = () => $('#gaps-dialog').close()));
    $('#adj-range').onchange = (ev) => {
      S.adjRange = ev.target.value;
      S.adjAll = false; // back to the first 5
      renderAdmin();
    };
    $('#adj-more').onclick = () => { S.adjAll = !S.adjAll; renderAdmin(); };
    $('#hist-list').addEventListener('click', (ev) => {
      if (ev.target.closest('#hist-all')) S.histAll = true;
      else if (ev.target.closest('#hist-earlier')) {
        // Back to the most recent earlier day that has something, plus the week before it.
        const days = (S.data?.history || []).map((h) => ymd(new Date(h.at))).filter((k) => k < S.histFrom).sort();
        if (!days.length) return;
        S.histFrom = addDays(days[days.length - 1], -6);
      } else return;
      renderHistory();
    });


    // Team Updates tab: create / edit / delete, expand / collapse
    bindRichEditor();
    resetNoteForm();
    $('#note-form').onsubmit = async (ev) => {
      ev.preventDefault();
      if (!S.admin) return;
      const f = ev.target;
      const date = f.noteDate.value, title = f.noteTitle.value.trim().slice(0, 80);
      const kind = NOTE_KINDS[f.noteKind.value] ? f.noteKind.value : 'meeting';
      const html = sanitizeRich($('#note-editor').innerHTML);
      const body = richToText(html); // plain-text copy, readable in data.json
      if (!DATE_RE.test(date)) return toast('Pick the date', true);
      if (!body) return toast('Add the details', true);
      if (html.length > 100000) return toast('This note is too long to save', true);
      const id = S.noteEditing;
      const now = new Date().toISOString();
      const ok = await mutate((d) => {
        d.notes = d.notes || [];
        if (id) Object.assign(findIn(d.notes, id, 'note'), { kind, date, title, body, html, updatedAt: now });
        else d.notes.push({ id: uid(), kind, date, title, body, html, author: noteAuthor(), createdAt: now, updatedAt: now });
      }, id ? 'Note updated' : 'Note saved');
      if (ok) {
        const newest = !id && [...S.data.notes].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0];
        if (newest) S.notesOpen.add(newest.id);
        resetNoteForm();
        renderNotes();
      }
    };
    $('#note-cancel').onclick = () => { resetNoteForm(); renderNotes(); };
    // The title's placeholder follows the type.
    $('#note-form').noteKind.onchange = (ev) => { $('#note-form').noteTitle.placeholder = (NOTE_KINDS[ev.target.value] || NOTE_KINDS.meeting).hint; };
    $('#note-delete').onclick = () => S.noteEditing && deleteNote(S.noteEditing);
    $('#notes-timeline').addEventListener('click', (ev) => {
      const t = ev.target.closest('[data-note-toggle]');
      if (t) {
        const id = t.dataset.noteToggle;
        S.notesOpen.has(id) ? S.notesOpen.delete(id) : S.notesOpen.add(id);
        return renderNotes();
      }
      const e = ev.target.closest('[data-note-edit]');
      if (e) return editNote(e.dataset.noteEdit);
      const x = ev.target.closest('[data-note-del]');
      if (x) deleteNote(x.dataset.noteDel);
    });
    $('#notes-search').addEventListener('input', (ev) => { S.noteQuery = ev.target.value; renderNotes(); });
    $('#notes-search').addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.target.value = ''; S.noteQuery = ''; renderNotes(); }
    });
    $('#notes-expand').onclick = () => { S.notesOpen = new Set(S.data.notes.map((n) => n.id)); renderNotes(); };
    $('#notes-collapse').onclick = () => { S.notesOpen = new Set(); renderNotes(); };

    // QA tab
    buildQaCats();
    $('#qa-cats').addEventListener('change', updateQaOverall);
    $('#qarev-form').qarevStage.forEach((r) => r.addEventListener('change', qaRevStageChanged));
    $$('#qarev-dialog [data-close]').forEach((b) => (b.onclick = () => $('#qarev-dialog').close()));
    $('#qarev-form').onsubmit = (ev) => { ev.preventDefault(); saveQaReview(ev.target); };
    $('#qa-new').onclick = () => openQaForm();
    $('#qa-cancel').onclick = () => { closeQaForm(); renderQa(); };
    $('#qa-delete').onclick = () => S.qaEditing && deleteQa(S.qaEditing);
    $('#qa-form').onsubmit = (ev) => { ev.preventDefault(); saveQa(ev.target); };
    $('#qa-person').onchange = (ev) => { S.qaFilter = ev.target.value; renderQa(); };
    $('#qa-search').addEventListener('input', (ev) => { S.qaQuery = ev.target.value; renderQa(); });
    $('#qa-search').addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.target.value = ''; S.qaQuery = ''; renderQa(); }
    });
    $('#qa-list').addEventListener('click', (ev) => {
      const t = ev.target.closest('[data-qa-toggle]');
      if (t) {
        const id = t.dataset.qaToggle;
        S.qaOpen.has(id) ? S.qaOpen.delete(id) : S.qaOpen.add(id);
        return renderQa();
      }
      const e = ev.target.closest('[data-qa-edit]');
      if (e) return openQaForm(e.dataset.qaEdit);
      const x = ev.target.closest('[data-qa-del]');
      if (x) return deleteQa(x.dataset.qaDel);
      const r = ev.target.closest('[data-qa-reviewed]');
      if (r) return updateQaReview(r.dataset.qaReviewed);
      const m = ev.target.closest('[data-qa-email]');
      if (m) emailQa(m.dataset.qaEmail);
    });

    // holidays
    $('#hol-prev').onclick = () => { S.holYear = (S.holYear || new Date().getFullYear()) - 1; renderHolidays(); };
    $('#hol-next').onclick = () => { S.holYear = (S.holYear || new Date().getFullYear()) + 1; renderHolidays(); };
    $('#add-holiday').onclick = () => openHolidayDialog(null);
    $('#hol-list').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-edit-hol]');
      if (b) openHolidayDialog(b.dataset.editHol);
    });
    $$('#hol-dialog [data-close]').forEach((b) => (b.onclick = () => $('#hol-dialog').close()));
    $('#hol-kind').onclick = (ev) => {
      const b = ev.target.closest('[data-kind]');
      if (b) setHolKind(b.dataset.kind);
    };
    $('#hol-form').addEventListener('change', updateHolForm);
    $('#hol-form').addEventListener('input', updateHolForm);
    $('#hol-form').onsubmit = async (ev) => {
      ev.preventDefault();
      let clean;
      try {
        clean = cleanHoliday();
      } catch (e) {
        return toast(e.message, true);
      }
      const id = S.holEditing;
      const ok = await mutate((d) => {
        if (id) Object.assign(findIn(d.settings.holidays, id, 'holiday'), clean);
        else d.settings.holidays.push({ id: 'h-' + uid(), ...clean });
      }, id ? 'Holiday updated' : `${clean.name} added`);
      if (ok) $('#hol-dialog').close();
    };
    $('#hol-delete').onclick = async () => {
      const id = S.holEditing;
      const h = S.data.settings.holidays.find((x) => x.id === id);
      if (!h || !(await confirmBox(`Remove ${h.name}?`, 'It will no longer appear on the calendar in any year.', 'Remove'))) return;
      const ok = await mutate((d) => {
        findIn(d.settings.holidays, id, 'holiday');
        d.settings.holidays = d.settings.holidays.filter((x) => x.id !== id);
      }, `${h.name} removed`);
      if (ok) $('#hol-dialog').close();
    };

    // show / hide regions
    // per-region coverage gap alerts on/off
    $('#region-toggles').addEventListener('change', (ev) => {
      const r = ev.target.dataset.covToggle;
      if (!r) return;
      const on = ev.target.checked;
      mutate((d) => {
        const off = new Set(d.settings.coverageOff || []);
        if (on) off.delete(r);
        else off.add(r);
        d.settings.coverageOff = REGIONS.filter((x) => off.has(x));
      }, `Gap alerts ${on ? 'on' : 'off'} for ${r}`).then((ok) => {
        if (!ok) ev.target.checked = !on;
      });
    });
    $('#region-toggles').addEventListener('change', (ev) => {
      const r = ev.target.dataset.regionToggle;
      if (!r) return;
      const show = ev.target.checked;
      mutate((d) => {
        const hidden = new Set(d.settings.hiddenRegions);
        if (show) hidden.delete(r);
        else hidden.add(r);
        d.settings.hiddenRegions = REGIONS.filter((x) => hidden.has(x));
      }, `${r} is now ${show ? 'shown' : 'hidden'}`).then((ok) => {
        if (!ok) ev.target.checked = !show;
      });
    });

    // job titles: add / remove
    $('#role-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const name = ev.target.role.value.trim().replace(/\s+/g, ' ');
      if (!name) return;
      const ok = await mutate((d) => {
        if (d.settings.roles.some((r) => r.toLowerCase() === name.toLowerCase())) throw new Error('That title is already in the list');
        d.settings.roles.push(name.slice(0, 60));
      }, `Added "${name}"`);
      if (ok) ev.target.reset();
    };
    $('#role-list').addEventListener('click', async (ev) => {
      const b = ev.target.closest('[data-del-role]');
      if (!b) return;
      const r = b.dataset.delRole;
      const n = S.employees.filter((e) => e.role === r).length;
      const msg = n
        ? `${n} ${n === 1 ? 'person has' : 'people have'} this title and will keep it until you pick a new one in Edit employee.`
        : 'It will no longer be offered in Edit employee.';
      if (!(await confirmBox(`Remove "${r}"?`, msg, 'Remove'))) return;
      mutate((d) => { d.settings.roles = d.settings.roles.filter((x) => x !== r); }, `Removed "${r}"`);
    });

    // Drag rows to reorder a list. key(row) names the row; onMove(from, target, after) saves it.
    function sortable(list, rowSel, key, onMove) {
      let from = null;
      const rows = () => $$(rowSel, list);
      const clear = () => rows().forEach((x) => x.classList.remove('drop-before', 'drop-after', 'dragging'));
      list.addEventListener('dragstart', (ev) => {
        const row = ev.target.closest?.(rowSel);
        if (!row) return;
        from = key(row);
        row.classList.add('dragging');
        ev.dataTransfer.effectAllowed = 'move';
        ev.dataTransfer.setData('text/plain', from);
      });
      list.addEventListener('dragover', (ev) => {
        const row = ev.target.closest?.(rowSel);
        if (from == null || !row) return;
        ev.preventDefault();
        const after = ev.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
        rows().forEach((x) => x.classList.remove('drop-before', 'drop-after'));
        if (key(row) !== from) row.classList.add(after ? 'drop-after' : 'drop-before');
      });
      list.addEventListener('dragend', () => { from = null; clear(); });
      list.addEventListener('drop', (ev) => {
        ev.preventDefault();
        const row = ev.target.closest?.(rowSel);
        const src = from;
        const after = row?.classList.contains('drop-after');
        from = null;
        clear();
        if (row && src != null && key(row) !== src) onMove(src, key(row), after);
      });
    }
    const moved = (list, from, target, after) => {
      const order = list.filter((x) => x !== from);
      order.splice(order.indexOf(target) + (after ? 1 : 0), 0, from);
      return order;
    };

    // job titles: drag to reorder (the order is the dropdown order)
    sortable($('#role-list'), '.role-row', (row) => row.dataset.role, (from, target, after) => {
      const order = moved(roles(), from, target, after);
      // Show the new order right away, then save it.
      S.data.settings.roles = order;
      renderAdmin();
      mutate((d) => {
        const rest = d.settings.roles.filter((r) => !order.includes(r)); // added by someone else meanwhile
        d.settings.roles = [...order.filter((r) => d.settings.roles.includes(r)), ...rest];
      }, 'Order saved');
    });

    // regions: drag to reorder (the order of the region buttons and groups)
    sortable($('#region-toggles'), '.rt-row[data-region-row]', (row) => row.dataset.regionRow, (from, target, after) => {
      const order = moved([...REGIONS], from, target, after);
      const byName = (list) => order.map((n) => list.find((r) => r.name === n)).filter(Boolean);
      S.data.settings.regions = byName(S.data.settings.regions);
      setRegions(S.data.settings.regions);
      renderAll();
      mutate((d) => {
        const rest = d.settings.regions.filter((r) => !order.includes(r.name));
        d.settings.regions = [...byName(d.settings.regions), ...rest];
      }, 'Order saved');
    });

    // Home: send a page
    $('#pager-btn').onclick = () => {
      const f = $('#pager-form');
      f.reset();
      $('#pager-dialog').showModal();
      f.pager.focus();
    };
    $$('#pager-dialog [data-close]').forEach((b) => (b.onclick = () => $('#pager-dialog').close()));
    $('#pager-form').pager.addEventListener('input', (ev) => (ev.target.value = ev.target.value.replace(/\D/g, '')));
    $('#pager-form').onsubmit = (ev) => {
      ev.preventDefault();
      const pager = ev.target.pager.value.trim();
      if (!/^\d{1,10}$/.test(pager)) return toast('Enter the pager number (digits only)', true);
      const link = pagingLink(pager);
      if (!link) return toast('No paging link is set up yet', true);
      window.open(link, '_blank', 'noopener');
      $('#pager-dialog').close();
    };

    // on-call paging link
    $('#paging-form').pagingUrl.addEventListener('input', () => (S.pagingDirty = true));
    $('#paging-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const url = ev.target.pagingUrl.value.trim();
      if (url && !/^https?:\/\/[^\s]+$/i.test(url)) return toast('Enter a full link starting with https://', true);
      if (url.length > 500) return toast('That link is too long', true);
      const ok = await mutate((d) => { d.settings.pagingUrl = url; }, url ? 'Paging link saved' : 'Paging link cleared');
      if (ok) S.pagingDirty = false;
    };

    // Admin name, shown on notes the admin adds.
    $('#admin-name-form').adminName.addEventListener('input', () => (S.adminNameDirty = true));
    $('#admin-name-form').onsubmit = async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const name = ev.target.adminName.value.trim().replace(/\s+/g, ' ').slice(0, 60);
      const ok = await mutate((d) => { d.settings.adminName = name; }, name ? 'Admin name saved' : 'Admin name cleared');
      if (ok) S.adminNameDirty = false;
    };

    // Team folder name (Admin → Team folder)
    $('#folder-form').folderName.addEventListener('input', () => (S.folderDirty = true));
    $('#folder-form').onsubmit = async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const name = ev.target.folderName.value.trim().replace(/\s+/g, ' ');
      if (!name) return toast('Enter the folder name', true);
      if (name.length > 120) return toast('That name is too long', true);
      if (/[\\/:*?"<>|]/.test(name)) return toast('A folder name can\'t contain \\ / : * ? " < > |', true);
      const old = teamFolder();
      if (sameFolder(name, old)) {
        S.folderDirty = false;
        return renderAdmin();
      }
      const ok = await mutate((d) => {
        d.settings.folderName = sameFolder(name, FOLDER_NAME) ? '' : name;
        logEvent(d, 'folder', null, 'Changed the team folder name', `${old} → ${name}`);
      }, sameFolder(name, S.dir?.name) ? `Team folder set to “${name}”` : `Saved. Now rename the folder in Teams to “${name}”`);
      if (ok) {
        S.folderDirty = false;
        localStorage.setItem('sdh-folder-name', teamFolder());
      }
    };

    // regions: add / remove
    $('#region-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const name = ev.target.region.value.trim().replace(/\s+/g, ' ').slice(0, 30);
      if (!name) return;
      if (/^(all|all regions|unassigned)$/i.test(name)) return toast('Please choose a different name', true);
      const ok = await mutate((d) => {
        if (d.settings.regions.some((r) => r.name.toLowerCase() === name.toLowerCase())) throw new Error('That region already exists');
        const used = new Set(d.settings.regions.map((r) => r.color));
        const color = REGION_PALETTE.find((c) => !used.has(c)) || REGION_PALETTE[d.settings.regions.length % REGION_PALETTE.length];
        d.settings.regions.push({ name, color });
      }, `Added ${name}`);
      if (ok) ev.target.reset();
    };
    $('#region-toggles').addEventListener('click', async (ev) => {
      const b = ev.target.closest('[data-del-region]');
      if (!b) return;
      const r = b.dataset.delRegion;
      const n = S.employees.filter((e) => regionOf(e) === r).length;
      if (n) return toast(`Move the ${n === 1 ? 'person' : `${n} people`} in ${r} to another region first (Edit employee)`, true);
      if (REGIONS.length <= 1) return toast('Keep at least one region', true);
      const splits = S.splits.filter((sp) => sp.region === r).length;
      const msg = `Its coverage hours and settings are removed${splits ? `, along with ${splits} split shift${splits === 1 ? '' : 's'} covering it` : ''}. You can add it again later.`;
      if (!(await confirmBox(`Remove ${r}?`, msg, 'Remove'))) return;
      mutate((d) => {
        if (d.employees.some((e) => e.region === r)) throw new Error(`Someone was just added to ${r}; move them first`);
        d.settings.regions = d.settings.regions.filter((x) => x.name !== r);
        d.settings.hiddenRegions = d.settings.hiddenRegions.filter((x) => x !== r);
        d.settings.coverageOff = d.settings.coverageOff.filter((x) => x !== r);
        delete d.settings.regionCoverage[r];
        d.splits = d.splits.filter((sp) => sp.region !== r);
      }, `Removed ${r}`);
    });

    // change PIN
    $('#pin-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const f = ev.target;
      const pin = f.newpin.value.trim();
      if (pin.length < 4) return toast('Use at least 4 characters', true);
      if (pin !== f.confirmpin.value.trim()) return toast("PINs don't match", true);
      for (const e of S.employees) {
        if (e.supervisor && (await checkPin(pin, e.supPin))) return toast(`That PIN is already ${e.name}'s supervisor PIN`, true);
      }
      // Supervisor PINs are encrypted with the admin PIN, so re-encrypt them
      // with the new one.
      const sups = S.employees.filter((e) => e.supervisor && e.supPin?.enc);
      const reenc = {};
      if (sups.length) {
        const oldKey = await ensureAdminKey();
        if (!oldKey) return;
        const newKey = await adminKeyFrom(pin, await ensureKeySalt());
        try {
          for (const e of sups) reenc[e.id] = await encryptPin(await decryptPin(e.supPin.enc, oldKey), newKey);
        } catch {
          return toast("Couldn't unlock the saved supervisor PINs. Nothing was changed.", true);
        }
        S.pendingKey = newKey;
      }
      const hash = await sha256(pin);
      const ok = await mutate((d) => {
        d.settings.adminPinHash = hash;
        for (const e of d.employees) if (reenc[e.id] && e.supPin) e.supPin.enc = reenc[e.id];
      }, 'Admin PIN changed');
      if (ok) {
        if (S.pendingKey) S.adminKey = S.pendingKey;
        else S.adminKey = await adminKeyFrom(pin, await ensureKeySalt());
        f.reset();
      }
      S.pendingKey = null;
    };

    // employee dialog
    $('#add-employee').onclick = () => openEmployeeDialog(null);
    $$('#emp-dialog [data-close]').forEach((b) => (b.onclick = () => $('#emp-dialog').close()));
    $('#swatches').onclick = (ev) => {
      const s = ev.target.closest('.swatch');
      if (!s) return;
      S.editColor = s.dataset.color;
      renderSwatches();
    };
    $('#sched-editor').addEventListener('change', (ev) => {
      if (ev.target.type === 'checkbox') ev.target.closest('.sched-row').classList.toggle('off', !ev.target.checked);
    });
    // Weekly schedule: Same hours (simple) vs. Different hours per day (advanced)
    $('#sched-mode').onclick = (ev) => {
      const b = ev.target.closest('[data-mode]');
      if (b) setSchedMode(b.dataset.mode);
    };
    $('#ss-days').onclick = (ev) => {
      const b = ev.target.closest('[data-dow]');
      if (!b) return;
      b.classList.toggle('on');
      S.simpleDirty = true;
    };
    $('#sched-simple').addEventListener('change', () => (S.simpleDirty = true));
    $('.ss-quick').onclick = (ev) => {
      const b = ev.target.closest('[data-days]');
      if (!b) return;
      S.simpleDirty = true;
      const want = new Set(b.dataset.days.split(','));
      $$('#ss-days [data-dow]').forEach((d) => d.classList.toggle('on', want.has(d.dataset.dow)));
    };
    $('#emp-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const f = ev.target;
      let clean;
      try {
        const prev = S.editingId ? emp(S.editingId) : null;
        const el = f.elements;
        clean = cleanEmployee(
          {
            name: el.name.value, role: el.role.value, region: el.region.value, color: S.editColor, schedule: readEmpSchedule(), ...readBreaks(),
            staffId: el.staffId.value, staffNumber: el.staffNumber.value, email: el.email.value, phone: el.phone.value, startDate: el.startDate.value,
          },
          prev?.role
        );
        const dupe = clean.staffId && S.employees.find((o) => o.id !== S.editingId && (o.staffId || '').toLowerCase() === clean.staffId.toLowerCase());
        if (dupe) throw new Error(`Employee ID ${clean.staffId} is already used by ${dupe.name}`);
      } catch (e) {
        return toast(e.message, true);
      }
      const editing = S.editingId;
      const prev = editing ? emp(editing) : null;
      // Supervisors can edit employees but never supervisor access or PINs:
      // for them, whatever the person already had is kept as-is.
      const isSup = isAdmin() ? f.elements.supervisor.checked : !!prev?.supervisor;
      const newPin = isAdmin() ? f.elements.supPin.value.trim() : '';
      let supPin = null; // null = keep whatever is there
      if (isSup) {
        if (newPin) {
          if (newPin.length < 4 || newPin.length > 20) return toast('Supervisor PIN must be 4–20 characters', true);
          if (await isAdminPin(newPin)) return toast("That's the admin PIN. Choose a different one.", true);
          for (const o of S.employees) {
            if (o.id !== editing && o.supervisor && (await checkPin(newPin, o.supPin))) return toast(`That PIN is already ${o.name}'s. Choose a different one.`, true);
          }
          const key = await ensureAdminKey();
          if (!key) return;
          supPin = { ...(await hashPin(newPin)), enc: await encryptPin(newPin, key) };
        } else if (!prev?.supPin) {
          return toast('Set a PIN for this supervisor', true);
        }
      }
      const ok = await mutate(
        (d) => {
          const target = editing ? Object.assign(findIn(d.employees, editing, 'employee'), clean) : { id: uid(), ...clean };
          if (!editing) d.employees.push(target);
          target.supervisor = isSup;
          if (!isSup) delete target.supPin;
          else if (supPin) target.supPin = supPin;
        },
        editing ? 'Employee updated' : `${clean.name} added`
      );
      if (ok) $('#emp-dialog').close();
    };

    // breaks & lunch rows dim when switched off
    $$('#brk-box, #ovr-brk-box').forEach((box) =>
      box.addEventListener('change', (ev) => {
        if (ev.target.classList.contains('b-on')) ev.target.closest('.brk-row').classList.toggle('off', !ev.target.checked);
      })
    );

    // tidy phone numbers as you leave the field
    $('#emp-form').elements.phone.addEventListener('blur', (ev) => { ev.target.value = formatPhone(ev.target.value); });

    // supervisor PIN box
    {
      const el = $('#emp-form').elements;
      el.supervisor.addEventListener('change', () => {
        $('#sup-pin').hidden = !el.supervisor.checked;
        if (el.supervisor.checked && !el.supPin.placeholder.includes('unchanged')) el.supPin.focus();
      });
      $('#sup-gen').onclick = () => {
        el.supPin.value = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
        el.supPin.type = 'text';
        $('#sup-show').hidden = false;
        $('#sup-show').textContent = 'Hide';
      };
      $('#sup-show').onclick = async () => {
        if (el.supPin.type === 'text') {
          el.supPin.type = 'password';
          $('#sup-show').textContent = 'Show';
          return;
        }
        // Nothing typed yet: decrypt and show the saved PIN (admin only).
        if (!el.supPin.value) {
          const e = emp(S.editingId);
          if (!e?.supPin?.enc) return;
          const key = await ensureAdminKey();
          if (!key) return;
          try {
            el.supPin.value = await decryptPin(e.supPin.enc, key);
          } catch {
            return toast("Couldn't unlock this PIN. Set a new one instead.", true);
          }
        }
        el.supPin.type = 'text';
        $('#sup-show').textContent = 'Hide';
      };
    }

    // pick up other people's changes as OneDrive syncs them in
    const poll = () => {
      if (S.fileHandle && !S.saving && !document.hidden) reload().catch(() => {});
    };
    setInterval(poll, POLL_MS);
    window.addEventListener('focus', poll);
    // keep the "Now" line moving
    // Keep the "Now" line and the Events feed current. Skips while a dialog or
    // picker is open so nothing jumps under the user.
    setInterval(() => {
      if (!S.data || document.querySelector('dialog[open]') || P.el || !$('#bar-menu').hidden) return;
      if (currentTab() === 'home' && S.homeDate === ymd(new Date())) renderHome();
      // So "Leaving early" changes to "Left early" on the PTO calendar too.
      if (currentTab() === 'pto') renderCalendar();
    }, 30000);
  }

  // ---------- time & date pickers ----------
  // The browser's own pickers follow the Windows theme and can't be styled, so
  // time and date fields get site-styled dropdowns instead. Typing still works.
  // The dropdown uses the Popover API so it shows above open dialogs too.
  const P = { el: null, input: null };

  function closePicker() {
    if (!P.el) return;
    try { P.el.hidePopover(); } catch { /* already hidden */ }
    P.el.remove();
    P.el = P.input = null;
  }

  function showPicker(pop, input, anchor) {
    closePicker();
    pop.popover = 'manual';
    // Inside an open dialog the rest of the page can't be clicked, so the
    // picker has to live inside that dialog.
    (anchor.closest('dialog[open]') || document.body).append(pop);
    pop.showPopover();
    P.el = pop;
    P.input = input;
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    pop.style.top = top + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
  }

  function setValue(input, v) {
    input.value = v;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function openTimePicker(input) {
    const pop = document.createElement('div');
    pop.className = 'picker time-picker';
    let html = '';
    for (let m = 0; m < 1440; m += 15) {
      const v = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      html += `<button type="button" data-v="${v}" class="${v === input.value ? 'on' : ''}">${fmtTime(v)}</button>`;
    }
    pop.innerHTML = `<div class="tp-list">${html}</div>`;
    pop.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-v]');
      if (!b) return;
      setValue(input, b.dataset.v);
      closePicker();
    });
    showPicker(pop, input, input);
    pop.style.minWidth = input.getBoundingClientRect().width + 'px';
    // Scroll so the current value (or the nearest 15-minute slot) is centered.
    const list = $('.tp-list', pop);
    const cur = TIME_RE.test(input.value) ? toMin(input.value) : 8 * 60;
    const target = list.children[Math.min(95, Math.round(cur / 15))];
    list.scrollTop = target.offsetTop - list.clientHeight / 2 + target.offsetHeight / 2;
  }

  function openDatePicker(input, anchor = input) {
    const pop = document.createElement('div');
    pop.className = 'picker date-picker';
    const today = ymd(new Date());
    const sel = DATE_RE.test(input.value) ? input.value : null;
    let view = parseYmd(sel || today);
    view = new Date(view.getFullYear(), view.getMonth(), 1);

    const render = () => {
      const y = view.getFullYear(), m = view.getMonth();
      const start = new Date(y, m, 1 - view.getDay());
      let days = '';
      for (let i = 0; i < 42; i++) {
        const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
        const ds = ymd(d);
        const cls = [d.getMonth() !== m && 'other', ds === today && 'today', ds === sel && 'on'].filter(Boolean).join(' ');
        const disabled = input.min && ds < input.min;
        days += `<button type="button" data-d="${ds}" class="${cls}" ${disabled ? 'disabled' : ''}>${d.getDate()}</button>`;
      }
      pop.innerHTML = `
        <div class="dp-head">
          <button type="button" class="dp-nav" data-nav="-1" aria-label="Previous month"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M15 6l-6 6 6 6"/></svg></button>
          <span>${view.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</span>
          <button type="button" class="dp-nav" data-nav="1" aria-label="Next month"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M9 6l6 6-6 6"/></svg></button>
        </div>
        <div class="dp-dow">${DAY_SHORT.map((d) => `<span>${d.slice(0, 2)}</span>`).join('')}</div>
        <div class="dp-grid">${days}</div>
        <div class="dp-foot"><button type="button" data-d="${today}" ${input.min && today < input.min ? 'disabled' : ''}>Today</button></div>`;
    };
    render();
    pop.addEventListener('click', (ev) => {
      const nav = ev.target.closest('[data-nav]');
      if (nav) {
        view = new Date(view.getFullYear(), view.getMonth() + Number(nav.dataset.nav), 1);
        return render();
      }
      const b = ev.target.closest('[data-d]');
      if (!b || b.disabled) return;
      setValue(input, b.dataset.d);
      closePicker();
    });
    showPicker(pop, input, anchor);
  }

  function bindPickers() {
    document.addEventListener('click', (ev) => {
      const input = ev.target.closest('input[type=time], input[type=date]');
      if (input && !input.disabled && input.id !== 'day-pick') {
        if (P.input === input) return; // already open for this field
        return input.type === 'time' ? openTimePicker(input) : openDatePicker(input);
      }
      // composedPath() is captured when the click happens, so it still includes
      // the picker even if the click re-rendered it (e.g. the month arrows).
      if (P.el && !ev.composedPath().includes(P.el)) closePicker();
    });
    // Typing a value directly closes the list.
    document.addEventListener(
      'keydown',
      (ev) => {
        if (!P.el) return;
        if (ev.key === 'Escape') ev.preventDefault(); // close just the list, not the dialog behind it
        if (ev.key === 'Escape' || ev.key === 'Tab' || ev.target === P.input) closePicker();
      },
      true
    );
    window.addEventListener('resize', closePicker);
    document.addEventListener('scroll', (ev) => { if (P.el && !P.el.contains(ev.target)) closePicker(); }, true);
    $$('dialog').forEach((d) => d.addEventListener('close', closePicker));
  }

  // ---------- boot ----------
  // When served from a web address (e.g. GitHub Pages), register the service
  // worker so Edge/Chrome can install the site as an app. Installed apps keep
  // folder access permanently, so people aren't asked again every visit.
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    // updateViaCache: 'none' = always check GitHub for a newer sw.js too.
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  }

  async function boot() {
    try {
      const saved = JSON.parse(sessionStorage.getItem('sdh-role') || 'null');
      if (saved?.role === 'admin' || saved?.role === 'supervisor') setRole(saved.role, saved.supId);
    } catch {
      /* no saved sign-in */
    }
    // If part of the page fails to set up (e.g. an update only half-downloaded),
    // keep going so the data still loads, and say so instead of hanging.
    let partial = null;
    try {
      bind();
      showTab();
    } catch (e) {
      partial = e;
      console.error(e);
    }
    if (!('showDirectoryPicker' in window)) return showConnect('unsupported');
    // "Choose the folder again" from the stuck-loading screen.
    const forget = localStorage.getItem('sdh-forget-folder');
    localStorage.removeItem('sdh-forget-folder');
    let dir = null;
    try {
      if (forget) await idbDel('dir');
      else dir = await idbGet('dir');
    } catch {
      /* no remembered folder */
    }
    if (!dir) showConnect('first');
    else {
      try {
        if ((await dir.queryPermission({ mode: 'readwrite' })) === 'granted') await connect(dir);
        else showConnect('reconnect', dir);
      } catch (e) {
        console.error(e);
        showConnect('reconnect', dir);
      }
    }
    if (partial) toast(`Part of the page didn't load (${partial.message}). Reload in a minute; if you just uploaded an update, GitHub may still be publishing it.`, 'warn');
  }

  // Light / dark mode: each browser remembers its own choice (index.html applies it before the page draws).
  function applyTheme(dark) {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const b = $('#theme-btn');
    if (b) {
      b.title = dark ? 'Light mode' : 'Dark mode';
      b.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    }
  }
  applyTheme(document.documentElement.dataset.theme === 'dark');
  $('#theme-btn')?.addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme !== 'dark';
    try { localStorage.setItem('sdh-theme', dark ? 'dark' : 'light'); } catch {}
    applyTheme(dark);
  });

  boot().catch((e) => {
    console.error(e);
    window.sdhStartupError?.(e);
  });
})();

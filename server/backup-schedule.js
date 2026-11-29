'use strict';
/** Schedule and restic-retention helpers for backup profiles. No I/O. */

function parseSchedule(raw) {
  if (raw == null || raw === '' || raw === false) return null;
  if (typeof raw === 'number' && raw > 0) return { everyMinutes: Math.max(1, Math.floor(raw)) };
  if (typeof raw === 'object') {
    if (raw.everyMinutes || raw.intervalMinutes) {
      return { everyMinutes: Math.max(1, Math.floor(Number(raw.everyMinutes || raw.intervalMinutes))) };
    }
    if (raw.hour != null || raw.minute != null) {
      return { hour: Math.min(23, Math.max(0, Number(raw.hour) || 0)), minute: Math.min(59, Math.max(0, Number(raw.minute) || 0)) };
    }
    if (raw.cron) return { cron: String(raw.cron).trim() };
    return null;
  }
  const s = String(raw).trim();
  if (!s || s === 'off' || s === 'none') return null;
  if (/^\d+$/.test(s)) return { everyMinutes: Math.max(1, parseInt(s, 10)) };
  const hm = s.match(/^(\d{1,2}):(\d{2})$/);
  if (hm) return { hour: Math.min(23, Number(hm[1])), minute: Math.min(59, Number(hm[2])) };
  if (/^daily$/i.test(s)) return { hour: 3, minute: 0 };
  if (/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(s)) return { cron: s };
  return null;
}

function cronField(field, value, min, max) {
  const v = Number(value);
  if (field === '*') return true;
  if (/^\*\/\d+$/.test(field)) {
    const n = Number(field.slice(2));
    return n > 0 && (v - min) % n === 0;
  }
  return field.split(',').some((part) => {
    const r = part.match(/^(\d+)-(\d+)$/);
    if (r) return v >= Number(r[1]) && v <= Number(r[2]);
    return Number(part) === v;
  });
}

function cronMatch(expr, now) {
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const d = now instanceof Date ? now : new Date(now);
  const [min, hour, dom, mon, dow] = parts;
  return cronField(min, d.getMinutes(), 0, 59)
    && cronField(hour, d.getHours(), 0, 23)
    && cronField(dom, d.getDate(), 1, 31)
    && cronField(mon, d.getMonth() + 1, 1, 12)
    && cronField(dow, d.getDay(), 0, 6);
}

function slotKey(sch, now) {
  const d = now instanceof Date ? now : new Date(now);
  if (sch.everyMinutes) return 'iv:' + Math.floor(d.getTime() / (sch.everyMinutes * 60 * 1000));
  if (sch.cron) return 'cron:' + d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate() + ' ' + d.getHours() + ':' + d.getMinutes();
  return 'daily:' + d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate() + ' ' + (sch.hour || 0) + ':' + (sch.minute || 0);
}

function isDue(profile, now = new Date()) {
  const sch = parseSchedule(profile && profile.schedule);
  if (!sch) return false;
  if (profile.lastStatus === 'running') return false;
  const t = now instanceof Date ? now : new Date(now);
  if (sch.everyMinutes) {
    if (!profile.lastRun) return true;
    const last = Date.parse(profile.lastRun);
    if (!Number.isFinite(last)) return true;
    return t.getTime() - last >= sch.everyMinutes * 60 * 1000;
  }
  if (sch.cron) {
    if (!cronMatch(sch.cron, t)) return false;
  } else {
    if (t.getHours() !== sch.hour || t.getMinutes() !== sch.minute) return false;
  }
  if (profile.lastRun) {
    const last = Date.parse(profile.lastRun);
    if (Number.isFinite(last) && slotKey(sch, last) === slotKey(sch, t)) return false;
  }
  return true;
}

function retentionArgs(retention) {
  if (!retention || typeof retention !== 'object') return null;
  const args = ['--prune'];
  let any = false;
  const add = (flag, key) => {
    const n = Number(retention[key]);
    if (Number.isFinite(n) && n > 0) { args.push(flag, String(Math.floor(n))); any = true; }
  };
  add('--keep-last', 'keepLast');
  add('--keep-hourly', 'keepHourly');
  add('--keep-daily', 'keepDaily');
  add('--keep-weekly', 'keepWeekly');
  add('--keep-monthly', 'keepMonthly');
  add('--keep-yearly', 'keepYearly');
  return any ? args : null;
}

module.exports = { parseSchedule, cronMatch, isDue, retentionArgs, slotKey };

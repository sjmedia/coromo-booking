/**
 * マンジャロ処方 予約システム API（Netlify Functions + Netlify Blobs）
 *
 *   GET  /api?action=public_data          予約可能な枠（韓国語ページ用）
 *   POST /api?action=book                 予約
 *   POST /api?action=admin_login          管理ログイン
 *   POST /api?action=admin_logout         管理ログアウト
 *   GET  /api?action=admin_data           枠・予約一覧
 *   POST /api?action=admin_add_slots      空き枠の一括登録
 *   POST /api?action=admin_delete_slot    空き枠の削除
 *   POST /api?action=admin_cancel_booking 予約キャンセル（枠を空きに戻す）
 *   GET  /api?action=admin_export         予約一覧 CSV
 *
 * データの持ち方（Netlify Blobs、ストア名 "kororo-booking"）
 *   slot/<日付>/<HHmm>                 空き枠（先生が登録）
 *   claim/<日付>/<HHmm>                予約（「まだ無いときだけ作成」で書き込むので、1枠に1件しか入らない）
 *   cancelled/<日付>/<HHmm>/<予約番号>  キャンセル済みの予約
 *   authfail/<IP>                      ログイン失敗回数
 */
import { getStore } from '@netlify/blobs';
import { createHmac, timingSafeEqual, randomInt } from 'node:crypto';
import { CONFIG, calcPrice } from '../lib/config.mjs';

export const config = { path: '/api' };

class ApiError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const SLOT_ID = /^\d{4}-\d{2}-\d{2}\/\d{4}$/;
// 予約キー: 1人目は claim/<日付>/<HHmm>（従来どおり）、2人目以降は claim/<日付>/<HHmm>-2 …
const CLAIM_ID = /^\d{4}-\d{2}-\d{2}\/\d{4}(-\d{1,2})?$/;
const claimId = (slotId, seat) => (seat === 1 ? slotId : slotId + '-' + seat);
const slotOf = (cid) => cid.slice(0, 15);
function countBySlot(claimIds) {
  const c = {};
  for (const cid of claimIds) c[slotOf(cid)] = (c[slotOf(cid)] || 0) + 1;
  return c;
}
const COOKIE = 'kororo_admin';
const SESSION_HOURS = 12;

export default async (req, context) => {
  try {
    const action = new URL(req.url).searchParams.get('action') || '';
    const handler = handlers[action];
    if (!handler) throw new ApiError('NOT_FOUND', 404);
    return await handler(req, context);
  } catch (e) {
    if (e instanceof ApiError) return json({ ok: false, error: e.message }, e.status);
    console.error(e);
    return json({ ok: false, error: 'SERVER_ERROR' }, 500);
  }
};

const handlers = {
  // ---------- 韓国人観光客向け ----------
  async public_data() {
    const s = store();
    const minKey = nowKey(CONFIG.MIN_LEAD_MINUTES);
    const maxDate = dateOffset(CONFIG.DAYS_AHEAD);
    const months = monthPrefixes(dateOffset(0), maxDate);
    const [slotKeys, claimKeys] = await Promise.all([listIds(s, 'slot/', months), listIds(s, 'claim/', months)]);
    const count = countBySlot(claimKeys);
    const slots = [...new Set(slotKeys)]
      .map((id) => ({ ...parseId(id), remaining: CONFIG.SLOT_CAPACITY - (count[id] || 0) }))
      .filter((x) => x.remaining > 0 && x.key > minKey && x.date <= maxDate)
      .sort(byKey)
      .map(({ id, date, time, remaining }) => ({ id, date, time, remaining }));
    return ok({
      clinicName: CONFIG.CLINIC_NAME_EN,
      address: CONFIG.CLINIC_ADDRESS,
      products: CONFIG.PRODUCTS,
      options: CONFIG.OPTIONS,
      slotCapacity: CONFIG.SLOT_CAPACITY,
      minTotalQty: CONFIG.MIN_TOTAL_QTY,
      maxQtyPerDose: CONFIG.MAX_QTY_PER_DOSE,
      discountMinQty: CONFIG.DISCOUNT_MIN_QTY,
      discountRate: CONFIG.DISCOUNT_RATE,
      slots,
    });
  },

  async book(req) {
    const b = await body(req);
    const id = String(b.slotId || '');
    const rawItems = b.items && typeof b.items === 'object' && !Array.isArray(b.items) ? b.items : null;
    const optionIds = Array.isArray(b.options) ? [...new Set(b.options.map(String))] : [];
    const nameEn = String(b.nameEn || '').trim().replace(/\s+/g, ' ').toUpperCase();
    const contact = [...String(b.contact || '').trim()].slice(0, 100).join('');

    if (!rawItems) throw new ApiError('INVALID_ITEMS');
    const items = {};
    for (const [dose, qty] of Object.entries(rawItems)) {
      if (!CONFIG.PRODUCTS.some((p) => p.dose === dose)) throw new ApiError('INVALID_ITEMS');
      if (!Number.isInteger(qty) || qty < 0 || qty > CONFIG.MAX_QTY_PER_DOSE) throw new ApiError('INVALID_ITEMS');
      if (qty > 0) items[dose] = qty;
    }
    if (optionIds.some((id) => !CONFIG.OPTIONS.some((o) => o.id === id))) throw new ApiError('INVALID_OPTIONS');
    const price = calcPrice(items, optionIds);
    if (price.totalQty < CONFIG.MIN_TOTAL_QTY) throw new ApiError('MIN_QTY');
    if (!/^[A-Z][A-Z .,'-]{1,79}$/.test(nameEn)) throw new ApiError('INVALID_NAME');
    if (b.agree !== true) throw new ApiError('NO_CONSENT');
    if (!SLOT_ID.test(id)) throw new ApiError('SLOT_TAKEN', 409);

    const slot = parseId(id);
    if (slot.key <= nowKey(CONFIG.MIN_LEAD_MINUTES)) throw new ApiError('SLOT_TAKEN', 409);

    const s = store();
    if (!(await s.getMetadata('slot/' + id))) throw new ApiError('SLOT_TAKEN', 409);

    const booking = {
      bookingId: newBookingId(),
      createdAt: nowKey(0, true),
      date: slot.date,
      time: slot.time,
      items: price.lines,
      totalQty: price.totalQty,
      subtotal: price.subtotal,
      discount: price.discount,
      options: price.options,
      total: price.total,
      nameEn,
      contact,
      status: 'confirmed',
    };
    // 席ごとに「まだ予約が無いときだけ書き込む」= 同時に押されても定員を超えない
    let taken = false;
    for (let seat = 1; seat <= CONFIG.SLOT_CAPACITY && !taken; seat++) {
      const { modified } = await s.setJSON('claim/' + claimId(id, seat), booking, { onlyIfNew: true });
      taken = modified;
    }
    if (!taken) throw new ApiError('SLOT_TAKEN', 409);

    const { contact: _c, status: _s, createdAt: _t, ...publicView } = booking;
    return ok(publicView);
  },

  // ---------- 先生用（管理ページ） ----------
  async admin_login(req, context) {
    const b = await body(req);
    const s = store();
    const ip = (context && context.ip) || req.headers.get('x-nf-client-connection-ip') || 'unknown';
    const failKey = 'authfail/' + ip.replace(/[^0-9a-fA-F.:]/g, '_');
    const now = Date.now();

    let fail = await s.get(failKey, { type: 'json' });
    if (fail && now - fail.since > 15 * 60000) fail = null;
    if (fail && fail.count >= 10) throw new ApiError('ログイン失敗が続いたため15分間ロックしています', 429);

    const secret = adminPassword();
    if (!secret) throw new ApiError('Netlify の環境変数 ADMIN_PASSWORD を設定してください（8文字以上）', 403);
    if (!safeEqual(secret, String(b.password || ''))) {
      await s.setJSON(failKey, { count: (fail ? fail.count : 0) + 1, since: fail ? fail.since : now });
      await new Promise((r) => setTimeout(r, 800));
      throw new ApiError('パスワードが違います', 401);
    }
    if (fail) await s.delete(failKey);

    const token = signToken(now + SESSION_HOURS * 3600000);
    return ok(true, 200, {
      'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`,
    });
  },

  async admin_logout(req) {
    await body(req);
    return ok(true, 200, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
  },

  async admin_data(req) {
    requireAdmin(req);
    const s = store();
    const today = dateOffset(0);
    const months = monthPrefixes(today, dateOffset(CONFIG.ADMIN_MONTHS_AHEAD * 31));
    const [slotIds, claimIds, cancelledKeys] = await Promise.all([
      listIds(s, 'slot/', months),
      listIds(s, 'claim/', months),
      listIds(s, 'cancelled/', months),
    ]);
    const count = countBySlot(claimIds);

    const slots = [...new Set(slotIds)]
      .map(parseId)
      .filter((x) => x.date >= today)
      .sort(byKey)
      .map(({ id, date, time }) => {
        const booked = count[id] || 0;
        return { id, date, time, booked, capacity: CONFIG.SLOT_CAPACITY, status: booked >= CONFIG.SLOT_CAPACITY ? 'booked' : booked ? 'partial' : 'open' };
      });

    const futureClaims = claimIds.filter((id) => id.slice(0, 10) >= today);
    const futureCancelled = cancelledKeys.filter((k) => k.slice(0, 10) >= today);
    const [claims, cancelled] = await Promise.all([
      mapLimit(futureClaims, 20, async (id) => ({ ...(await s.get('claim/' + id, { type: 'json' })), slotId: id })),
      mapLimit(futureCancelled, 20, async (k) => ({ ...(await s.get('cancelled/' + k, { type: 'json' })), slotId: k.slice(0, 15) })),
    ]);
    const bookings = claims.concat(cancelled)
      .filter((x) => x && x.bookingId)
      .sort((a, b) => (a.date + a.time + a.createdAt).localeCompare(b.date + b.time + b.createdAt));

    return ok({
      clinicName: CONFIG.CLINIC_NAME_JA,
      slots,
      bookings,
      settings: {
        capacity: CONFIG.SLOT_CAPACITY,
        weeklySchedule: CONFIG.WEEKLY_SCHEDULE,
        scheduleFrom: CONFIG.SCHEDULE_FROM,
        open: CONFIG.OPEN_TIME,
        close: CONFIG.CLOSE_TIME,
        slotMinutes: CONFIG.SLOT_MINUTES,
        closedWeekdays: CONFIG.CLOSED_WEEKDAYS,
      },
    });
  },

  async admin_add_slots(req) {
    requireAdmin(req);
    const b = await body(req);
    const from = String(b.dateFrom || '');
    const to = String(b.dateTo || '') || from;
    const start = normTime(b.start);
    const end = b.end ? normTime(b.end) : '';
    const weekdays = Array.isArray(b.weekdays) && b.weekdays.length ? b.weekdays.map(Number) : [0, 1, 2, 3, 4, 5, 6];

    if (!validDate(from) || !validDate(to) || to < from) throw new ApiError('日付が正しくありません');
    if (!start) throw new ApiError('開始時刻が正しくありません');
    if (b.end && (!end || end <= start)) throw new ApiError('終了時刻は開始時刻より後にしてください');

    const times = [];
    if (!end) times.push(start);
    else for (let m = toMin(start); m < toMin(end); m += CONFIG.SLOT_MINUTES) times.push(fromMin(m));

    const dates = [];
    for (let d = utcDate(from); d <= utcDate(to); d = new Date(d.getTime() + 86400000)) {
      if (weekdays.includes(d.getUTCDay())) dates.push(d.toISOString().slice(0, 10));
      if (dates.length > 92) throw new ApiError('一度に登録できるのは92日分までです');
    }
    if (dates.length * times.length > 2000) throw new ApiError('一度に登録できる枠は2000件までです');

    const s = store();
    const ids = [];
    for (const dt of dates) for (const t of times) ids.push(dt + '/' + t.replace(':', ''));
    const results = await mapLimit(ids, 25, (id) => s.set('slot/' + id, '1', { onlyIfNew: true }));
    const added = results.filter((r) => r && r.modified).length;
    return ok({ added, skipped: ids.length - added });
  },

  /** 定型スケジュール（config の WEEKLY_SCHEDULE）で枠を登録。管理ページが2週間ずつに分けて呼ぶ */
  async admin_add_schedule(req) {
    requireAdmin(req);
    const b = await body(req);
    const from = String(b.dateFrom || '');
    const to = String(b.dateTo || '');
    if (!validDate(from) || !validDate(to) || to < from) throw new ApiError('日付が正しくありません');
    if ((utcDate(to) - utcDate(from)) / 86400000 > 31) throw new ApiError('一度に登録できるのは31日分までです');

    const ids = [];
    for (let d = utcDate(from); d <= utcDate(to); d = new Date(d.getTime() + 86400000)) {
      const date = d.toISOString().slice(0, 10);
      for (const [start, last] of CONFIG.WEEKLY_SCHEDULE[d.getUTCDay()] || []) {
        for (let m = toMin(start); m <= toMin(last); m += CONFIG.SLOT_MINUTES) ids.push(date + '/' + fromMin(m).replace(':', ''));
      }
    }
    const s = store();
    const results = await mapLimit(ids, 40, (id) => s.set('slot/' + id, '1', { onlyIfNew: true }));
    const added = results.filter((r) => r && r.modified).length;
    return ok({ added, skipped: ids.length - added });
  },

  async admin_delete_slot(req) {
    requireAdmin(req);
    const b = await body(req);
    const id = String(b.id || '');
    if (!SLOT_ID.test(id)) throw new ApiError('空き枠が見つかりません');
    const s = store();
    const claims = await s.list({ prefix: 'claim/' + id });
    if (claims.blobs.length) throw new ApiError('予約が入っている枠は削除できません。先に予約をキャンセルしてください');
    await s.delete('slot/' + id);
    return ok(true);
  },

  async admin_cancel_booking(req) {
    requireAdmin(req);
    const b = await body(req);
    const id = String(b.slotId || '');
    const bookingId = String(b.bookingId || '');
    if (!CLAIM_ID.test(id)) throw new ApiError('予約が見つかりません');
    const s = store();
    const entry = await s.getWithMetadata('claim/' + id, { type: 'json' });
    if (!entry || !entry.data || entry.data.bookingId !== bookingId) throw new ApiError('予約が見つかりません');
    await s.setJSON('cancelled/' + id + '/' + bookingId, {
      ...entry.data,
      status: 'cancelled',
      cancelledAt: nowKey(0, true),
    });
    await s.delete('claim/' + id); // 枠が空きに戻る
    return ok(true);
  },

  async admin_export(req) {
    requireAdmin(req);
    const s = store();
    const [claims, cancelled] = await Promise.all([s.list({ prefix: 'claim/' }), s.list({ prefix: 'cancelled/' })]);
    const keys = claims.blobs.map((x) => x.key).concat(cancelled.blobs.map((x) => x.key));
    const rows = (await mapLimit(keys, 20, (k) => s.get(k, { type: 'json' })))
      .filter((x) => x && x.bookingId)
      .sort((a, b) => (a.date + a.time + a.createdAt).localeCompare(b.date + b.time + b.createdAt));
    const header = ['予約番号', '受付日時', '日付', '時間', '内訳', '本数合計', '小計', '割引', 'オプション', '合計金額', '氏名(英語)', '連絡先', '状態'];
    const lines = [header].concat(rows.map((r) => [
      r.bookingId, r.createdAt, r.date, r.time,
      (r.items || []).map((l) => `${l.dose}×${l.qty}`).join(' / '),
      r.totalQty, r.subtotal, r.discount,
      (r.options || []).map((o) => o.nameJa).join(' / '),
      r.total, r.nameEn, r.contact,
      r.status === 'confirmed' ? '確定' : 'キャンセル',
    ])).map((cols) => cols.map(csvCell).join(','));
    return new Response('﻿' + lines.join('\r\n') + '\r\n', {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="bookings-${dateOffset(0).replace(/-/g, '')}.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  },
};

// ---------------------------------------------------------------------------

function store() {
  return getStore({ name: 'kororo-booking', consistency: 'strong' });
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function ok(data, status = 200, headers = {}) {
  return json({ ok: true, data }, status, headers);
}

/** POST の JSON 本文を読む（JSON 以外は拒否＝他サイトからのフォーム送信を防ぐ） */
async function body(req) {
  if (req.method !== 'POST') throw new ApiError('METHOD_NOT_ALLOWED', 405);
  if (!(req.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) throw new ApiError('BAD_REQUEST');
  let b;
  try { b = await req.json(); } catch { throw new ApiError('BAD_REQUEST'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new ApiError('BAD_REQUEST');
  return b;
}

// ----- 管理ログイン -----
function adminPassword() {
  const pw = process.env.ADMIN_PASSWORD || '';
  return pw.length >= 8 ? pw : '';
}

function safeEqual(a, b) {
  const x = createHmac('sha256', 'cmp').update(a).digest();
  const y = createHmac('sha256', 'cmp').update(b).digest();
  return timingSafeEqual(x, y);
}

function signToken(exp) {
  const sig = createHmac('sha256', adminPassword()).update('kororo-admin:' + exp).digest('base64url');
  return exp + '.' + sig;
}

function requireAdmin(req) {
  const cookie = req.headers.get('cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  const token = m ? m[1] : '';
  const [exp, sig] = token.split('.');
  if (!adminPassword() || !exp || !sig || !(Number(exp) > Date.now()) || !safeEqual(signToken(exp), token)) {
    throw new ApiError('AUTH', 401);
  }
}

// ----- 日付・時刻（日本時間） -----
function parts(date) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: CONFIG.TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  return Object.fromEntries(f.formatToParts(date).map((p) => [p.type, p.value]));
}

function nowKey(leadMinutes, withSeconds = false) {
  const p = parts(new Date(Date.now() + leadMinutes * 60000));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}` + (withSeconds ? ':' + p.second : '');
}

function dateOffset(days) {
  return nowKey(days * 1440).slice(0, 10);
}

function monthPrefixes(fromDate, toDate) {
  const out = [];
  let [y, m] = fromDate.split('-').map(Number);
  const [ty, tm] = toDate.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
}

async function listIds(s, prefix, months) {
  const lists = await Promise.all(months.map((mo) => s.list({ prefix: prefix + mo })));
  return lists.flatMap((l) => l.blobs.map((x) => x.key.slice(prefix.length)));
}

function parseId(id) {
  const date = id.slice(0, 10);
  const time = id.slice(11, 13) + ':' + id.slice(13, 15);
  return { id, date, time, key: date + ' ' + time };
}

function byKey(a, b) {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = utcDate(s);
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

function utcDate(s) {
  return new Date(s + 'T00:00:00Z');
}

function normTime(v) {
  const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return '';
  return m[1].padStart(2, '0') + ':' + m[2];
}

function toMin(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

function fromMin(m) {
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

function newBookingId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[randomInt(chars.length)];
  return 'K' + dateOffset(0).slice(5).replace('-', '') + '-' + s;
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

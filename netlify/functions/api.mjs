/**
 * マンジャロ処方 予約システム API（Netlify Functions + Netlify Blobs）
 *
 *   GET  /api?action=public_data          予約可能な枠（韓国語ページ用）
 *   POST /api?action=book                 予約
 *   POST /api?action=lookup_booking       お客様が予約番号＋メールで自分の予約を呼び出す
 *   POST /api?action=change_booking       お客様が自分の予約を空いている別の枠へ変更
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
 *   claim/<日付>/<HHmm>[-2]            予約（席ごとに「まだ無いときだけ作成」で書き込むので、定員を超えない）
 *   closed/<日付>/<HHmm>               先生が閉じた枠（予約ページに出さない）
 *   cap/<日付>/<HHmm>/<人数>           枠ごとの定員（指定がなければ日付ごとの標準）
 *   cancelled/<日付>/<HHmm>/<予約番号>  キャンセル済みの予約
 *   bid/<予約番号>                     予約番号 → 予約キー（お客様の予約変更で使う索引）
 *   lock/<予約番号>                    予約変更の二重実行防止
 *   lookfail/<IP>                      予約呼び出しの失敗回数
 *   authfail/<IP>                      ログイン失敗回数
 */
import { getStore } from '@netlify/blobs';
import { createHmac, timingSafeEqual, randomInt } from 'node:crypto';
import { CONFIG, calcPrice, capacityFor, pricingAt } from '../lib/config.mjs';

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
/** 新規予約の受付終了日時を過ぎたか（日本時間） */
function isBookingClosed() {
  return !!CONFIG.BOOKING_CLOSE_AT && nowKey(0) >= CONFIG.BOOKING_CLOSE_AT;
}

/** 1人分の入力を検証して料金を計算 */
function parsePerson(raw, pricing) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const nameEn = String(raw.nameEn || '').trim().replace(/\s+/g, ' ').toUpperCase();
  const rawItems = raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items) ? raw.items : null;
  const optionIds = Array.isArray(raw.options) ? [...new Set(raw.options.map(String))] : [];
  if (!rawItems) throw new ApiError('INVALID_ITEMS');
  const items = {};
  for (const [dose, qty] of Object.entries(rawItems)) {
    if (!pricing.products.some((p) => p.dose === dose)) throw new ApiError('INVALID_ITEMS');
    if (qty > 0 && pricing.products.some((p) => p.dose === dose && p.soldOut)) throw new ApiError('SOLD_OUT');
    if (!Number.isInteger(qty) || qty < 0 || qty > CONFIG.MAX_QTY_PER_DOSE) throw new ApiError('INVALID_ITEMS');
    if (qty > 0) items[dose] = qty;
  }
  if (optionIds.some((id) => !pricing.options.some((o) => o.id === id))) throw new ApiError('INVALID_OPTIONS');
  const price = calcPrice(items, optionIds, pricing);
  if (price.totalQty < CONFIG.MIN_TOTAL_QTY) throw new ApiError('MIN_QTY');
  if (!/^[A-Z][A-Z .,'-]{1,79}$/.test(nameEn)) throw new ApiError('INVALID_NAME');
  return { nameEn, items: price.lines, totalQty: price.totalQty, subtotal: price.subtotal, discount: price.discount, options: price.options, total: price.total };
}
const sum = (arr, k) => arr.reduce((n, x) => n + (x[k] || 0), 0);
function mergeLines(people) {
  const m = {};
  for (const p of people) for (const l of p.items) {
    m[l.dose] = m[l.dose] || { dose: l.dose, qty: 0, unitPrice: l.unitPrice, amount: 0 };
    m[l.dose].qty += l.qty; m[l.dose].amount += l.amount;
  }
  return CONFIG.PRODUCTS.map((p) => m[p.dose]).filter(Boolean);
}
/** 旧形式の予約（1人分）も people 形式で扱う */
function peopleOf(bk) {
  if (Array.isArray(bk.people) && bk.people.length) return bk.people;
  return [{ nameEn: bk.nameEn, items: bk.items || [], totalQty: bk.totalQty, subtotal: bk.subtotal, discount: bk.discount, options: bk.options || [], total: bk.total }];
}

function capMapFrom(capKeys) {
  const m = {};
  for (const k of capKeys) m[k.slice(0, 15)] = Number(k.slice(16)) || 1;
  return m;
}
const capOf = (capMap, id) => capMap[id] || capacityFor(id.slice(0, 10));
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
    const bookingClosed = isBookingClosed();
    const minKey = nowKey(CONFIG.MIN_LEAD_MINUTES);
    const maxDate = dateOffset(CONFIG.DAYS_AHEAD);
    const months = monthPrefixes(dateOffset(0), maxDate);
    const [slotKeys, claimKeys, closedKeys, capKeys] = await Promise.all([listIds(s, 'slot/', months), listIds(s, 'claim/', months), listIds(s, 'closed/', months), listIds(s, 'cap/', months)]);
    const capMap = capMapFrom(capKeys);
    const count = countBySlot(claimKeys);
    const closed = new Set(closedKeys);
    const slots = [...new Set(slotKeys)]
      .filter((id) => !closed.has(id))
      .map((id) => ({ ...parseId(id), capacity: capOf(capMap, id), remaining: capOf(capMap, id) - (count[id] || 0) }))
      .filter((x) => x.remaining > 0 && x.key > minKey && x.date <= maxDate)
      .sort(byKey)
      .map(({ id, date, time, capacity, remaining }) => ({ id, date, time, capacity, remaining }));
    if (bookingClosed) slots.length = 0;
    return ok({
      clinicName: CONFIG.CLINIC_NAME_EN,
      address: CONFIG.CLINIC_ADDRESS,
      ...(() => { const pr = pricingAt(nowKey(0)); return { products: pr.products, options: pr.options, notices: pr.notices }; })(),
      bookingCloseAt: CONFIG.BOOKING_CLOSE_AT || '',
      bookingCloseAtMs: CONFIG.BOOKING_CLOSE_AT ? Date.parse(CONFIG.BOOKING_CLOSE_AT.replace(' ', 'T') + ':00+09:00') : null,
      bookingClosed,
      serverNow: Date.now(),
      slotCapacity: CONFIG.SLOT_CAPACITY,
      maxParty: CONFIG.MAX_PARTY,
      minTotalQty: CONFIG.MIN_TOTAL_QTY,
      maxQtyPerDose: CONFIG.MAX_QTY_PER_DOSE,
      discountMinQty: CONFIG.DISCOUNT_MIN_QTY,
      discountRate: CONFIG.DISCOUNT_RATE,
      slots,
    });
  },

  async book(req, context) {
    const b = await body(req);
    const id = String(b.slotId || '');
    if (isBookingClosed()) throw new ApiError('BOOKING_CLOSED', 409);
    const contact = String(b.contact || '').trim().toLowerCase();

    // 本人＋同伴者（旧形式の1人分の送信にも対応）
    const rawPeople = Array.isArray(b.people) ? b.people : [{ nameEn: b.nameEn, items: b.items, options: b.options }];
    if (rawPeople.length < 1 || rawPeople.length > CONFIG.MAX_PARTY) throw new ApiError('INVALID_PEOPLE');
    const pricing = pricingAt(nowKey(0));
    const people = rawPeople.map((rp) => parsePerson(rp, pricing));
    // 画面に出ていた金額と違う（価格改定をまたいだ等）なら、確認してもらう
    if (b.expectedTotal !== undefined && Number(b.expectedTotal) !== sum(people, 'total')) throw new ApiError('PRICE_CHANGED', 409);
    if (contact.length > 100 || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(contact)) throw new ApiError('INVALID_EMAIL');
    if (b.agree !== true) throw new ApiError('NO_CONSENT');
    if (!SLOT_ID.test(id)) throw new ApiError('SLOT_TAKEN', 409);

    const slot = parseId(id);
    if (slot.key <= nowKey(CONFIG.MIN_LEAD_MINUTES)) throw new ApiError('SLOT_TAKEN', 409);

    const s = store();
    const [slotMeta, closedMeta, capList] = await Promise.all([s.getMetadata('slot/' + id), s.getMetadata('closed/' + id), s.list({ prefix: 'cap/' + id + '/' })]);
    const seats = capOf(capMapFrom(capList.blobs.map((x) => x.key.slice(4))), id);
    if (!slotMeta || closedMeta) throw new ApiError('SLOT_TAKEN', 409);

    const booking = {
      bookingId: newBookingId(),
      createdAt: nowKey(0, true),
      date: slot.date,
      time: slot.time,
      partySize: people.length,
      people,
      // 以下は全員分の合計（一覧・CSV用）
      items: mergeLines(people),
      totalQty: sum(people, 'totalQty'),
      subtotal: sum(people, 'subtotal'),
      discount: sum(people, 'discount'),
      options: people.flatMap((p) => p.options),
      total: sum(people, 'total'),
      nameEn: people[0].nameEn,
      contact,
      status: 'confirmed',
    };
    // 席ごとに「まだ予約が無いときだけ書き込む」= 同時に押されても定員を超えない
    let taken = '';
    for (let seat = 1; seat <= seats && !taken; seat++) {
      const { modified } = await s.setJSON('claim/' + claimId(id, seat), booking, { onlyIfNew: true });
      if (modified) taken = claimId(id, seat);
    }
    if (!taken) throw new ApiError('SLOT_TAKEN', 409);
    await s.set('bid/' + booking.bookingId, taken).catch((e) => console.error('index', e && e.message));

    const emailSent = await sendConfirmation(booking, { siteUrl: siteUrl(req, context) });
    const { contact: _c, status: _s, createdAt: _t, ...publicView } = booking;
    return ok({ ...publicView, emailSent });
  },

  /** お客様: 予約番号＋メール（旧予約は電話番号）で自分の予約を呼び出す */
  async lookup_booking(req, context) {
    const b = await body(req);
    const s = store();
    const { found } = await verifyCustomer(s, b, req, context);
    return ok(customerView(found.data));
  },

  /** お客様: 自分の予約を空いている別の枠へ変更（料金・内容はそのまま、日時だけ変わる） */
  async change_booking(req, context) {
    const b = await body(req);
    if (!CONFIG.CUSTOMER_CHANGE) throw new ApiError('CHANGE_DISABLED', 403);
    const newId = String(b.slotId || '');
    const s = store();
    const { found, bookingId } = await verifyCustomer(s, b, req, context);

    // 二重実行防止（同じ予約の変更が同時に走らないように）
    const lockKey = 'lock/' + bookingId;
    let got = (await s.setJSON(lockKey, { at: Date.now() }, { onlyIfNew: true })).modified;
    if (!got) {
      const cur = await s.get(lockKey, { type: 'json' });
      if (!cur || Date.now() - cur.at > 60000) {
        await s.delete(lockKey);
        got = (await s.setJSON(lockKey, { at: Date.now() }, { onlyIfNew: true })).modified;
      }
    }
    if (!got) throw new ApiError('BUSY', 409);

    try {
      // ロック取得後に最新の状態を読み直す
      const old = await s.get('claim/' + found.cid, { type: 'json' });
      if (!old || old.bookingId !== bookingId) throw new ApiError('NOT_FOUND', 404);
      const reason = changeBlockedReason(old);
      if (reason) throw new ApiError(reason, 409);
      if (isBookingClosed()) throw new ApiError('BOOKING_CLOSED', 409);
      if (!SLOT_ID.test(newId)) throw new ApiError('SLOT_TAKEN', 409);
      if (newId === slotOf(found.cid)) throw new ApiError('SAME_SLOT');
      const slot = parseId(newId);
      if (slot.key <= nowKey(CONFIG.MIN_LEAD_MINUTES) || slot.date > dateOffset(CONFIG.DAYS_AHEAD)) throw new ApiError('SLOT_TAKEN', 409);
      const [slotMeta, closedMeta, capList] = await Promise.all([s.getMetadata('slot/' + newId), s.getMetadata('closed/' + newId), s.list({ prefix: 'cap/' + newId + '/' })]);
      if (!slotMeta || closedMeta) throw new ApiError('SLOT_TAKEN', 409);
      const seats = capOf(capMapFrom(capList.blobs.map((x) => x.key.slice(4))), newId);

      const from = old.date + ' ' + old.time;
      const changedAt = nowKey(0, true);
      const updated = {
        ...old,
        date: slot.date,
        time: slot.time,
        changedAt,
        changes: (Array.isArray(old.changes) ? old.changes : []).concat({ from, to: slot.key, at: changedAt, by: 'customer' }),
      };
      // 新しい枠の席を「空いているときだけ」確保 → 取れたら元の枠を空ける
      let taken = '';
      for (let seat = 1; seat <= seats && !taken; seat++) {
        const { modified } = await s.setJSON('claim/' + claimId(newId, seat), updated, { onlyIfNew: true });
        if (modified) taken = claimId(newId, seat);
      }
      if (!taken) throw new ApiError('SLOT_TAKEN', 409);
      await s.set('bid/' + bookingId, taken);
      await s.delete('claim/' + found.cid);

      const emailSent = await sendConfirmation(updated, { changedFrom: from, siteUrl: siteUrl(req, context) });
      return ok({ ...customerView(updated), previous: from, emailSent });
    } finally {
      await s.delete(lockKey).catch(() => {});
    }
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
    const [slotIds, claimIds, cancelledKeys, closedIds, capKeys] = await Promise.all([
      listIds(s, 'slot/', months),
      listIds(s, 'claim/', months),
      listIds(s, 'cancelled/', months),
      listIds(s, 'closed/', months),
      listIds(s, 'cap/', months),
    ]);
    const closed = new Set(closedIds);
    const capMap = capMapFrom(capKeys);
    const count = countBySlot(claimIds);

    const slots = [...new Set(slotIds)]
      .map(parseId)
      .filter((x) => x.date >= today)
      .sort(byKey)
      .map(({ id, date, time }) => {
        const booked = count[id] || 0;
        const capacity = capOf(capMap, id);
        const status = booked > capacity ? 'over' : booked >= capacity ? 'booked' : booked ? 'partial' : 'open';
        return { id, date, time, booked, capacity, closed: closed.has(id), status };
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
        capacityFrom: CONFIG.SLOT_CAPACITY_FROM,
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

  /** 枠を閉じる／開ける（予約が入っていても可。入っている予約はそのまま） */
  async admin_close_slots(req) {
    requireAdmin(req);
    const b = await body(req);
    const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
    if (!ids.length || ids.length > 200 || ids.some((id) => !SLOT_ID.test(id))) throw new ApiError('枠の指定が正しくありません');
    const s = store();
    await mapLimit(ids, 20, (id) => (b.closed ? s.set('closed/' + id, '1') : s.delete('closed/' + id)));
    return ok({ count: ids.length });
  },

  /** 枠ごとの定員を変更（capacity を省略 or 0 で標準に戻す） */
  async admin_set_capacity(req) {
    requireAdmin(req);
    const b = await body(req);
    const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
    const cap = Number(b.capacity) || 0;
    if (!ids.length || ids.length > 200 || ids.some((id) => !SLOT_ID.test(id))) throw new ApiError('枠の指定が正しくありません');
    if (!Number.isInteger(cap) || cap < 0 || cap > 5) throw new ApiError('定員は1〜5名で指定してください');
    const s = store();
    await mapLimit(ids, 10, async (id) => {
      const old = await s.list({ prefix: 'cap/' + id + '/' });
      await Promise.all(old.blobs.map((x) => s.delete(x.key)));
      if (cap && cap !== capacityFor(id.slice(0, 10))) await s.set('cap/' + id + '/' + cap, '1');
    });
    return ok({ count: ids.length });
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
    await s.delete('closed/' + id);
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
    await s.delete('bid/' + bookingId).catch(() => {});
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
    const header = ['予約番号', '受付日時', '日付', '時間', '人数', '区分', '氏名(英語)', '内訳', '本数', '小計', '割引', 'オプション', '個人合計', '予約合計', '連絡先', '状態'];
    const out = [header];
    for (const r of rows) {
      const ps = peopleOf(r);
      ps.forEach((p, i) => out.push([
        r.bookingId, r.createdAt, r.date, r.time, ps.length, i === 0 ? '本人' : '同伴者' + i, p.nameEn,
        (p.items || []).map((l) => `${l.dose}×${l.qty}`).join(' / '), p.totalQty, p.subtotal, p.discount,
        (p.options || []).map((o) => o.nameJa).join(' / '), p.total, r.total, r.contact,
        r.status === 'confirmed' ? '確定' : 'キャンセル',
      ]));
    }
    const lines = out.map((cols) => cols.map(csvCell).join(','));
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
// 予約確認メール（Resend）

async function sendConfirmation(bk, opts = {}) {
  const smtp = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS;
  const key = process.env.RESEND_API_KEY;
  // SMTP（NAVER・Gmail など）では送信元はログインしたアドレス。表示名は MAIL_FROM_NAME で変更可
  const from = smtp
    ? `"${(process.env.MAIL_FROM_NAME || CONFIG.CLINIC_NAME_EN).replace(/"/g, '')}" <${process.env.SMTP_USER}>`
    : process.env.MAIL_FROM;
  if (!smtp && !(key && from)) return false;
  const W = ['일', '월', '화', '수', '목', '금', '토'];
  const d = utcDate(bk.date);
  const when = `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 (${W[d.getUTCDay()]}) ${bk.time}`;
  const yen = (n) => '¥' + Number(n).toLocaleString('ja-JP');
  const changed = !!opts.changedFrom;
  const whenOf = (key) => { const x = utcDate(key.slice(0, 10)); return `${x.getUTCMonth() + 1}월 ${x.getUTCDate()}일 (${W[x.getUTCDay()]}) ${key.slice(11, 16)}`; };
  const prevWhen = changed ? whenOf(opts.changedFrom) : '';
  const changeUrl = CONFIG.CUSTOMER_CHANGE && opts.siteUrl ? `${opts.siteUrl}/change.html?id=${encodeURIComponent(bk.bookingId)}` : '';
  const ps = peopleOf(bk);
  const rows = [];
  ps.forEach((p, i) => {
    if (ps.length > 1) rows.push([`${i === 0 ? '예약자' : '동반자 ' + i}: ${p.nameEn}`, '', 'head']);
    p.items.forEach((l) => rows.push([`마운자로 ${l.dose} × ${l.qty}개`, yen(l.amount)]));
    if (p.discount) rows.push([`${Math.round(CONFIG.DISCOUNT_RATE * 100)}% 할인 (${p.totalQty}개)`, '-' + yen(p.discount)]);
    p.options.forEach((o) => rows.push([o.nameKo, yen(o.price)]));
    if (ps.length > 1) rows.push(['소계', yen(p.total), 'sub']);
  });
  const notes = [
    '방문 시 여권을 지참해 주세요.',
    '결제는 내원 시 진행됩니다 (신용카드·현금 등). 금액은 세금 포함입니다.',
    '최종 처방 여부와 용량·수량은 진료 후 의사가 결정합니다.',
    '시간은 일본 시간 기준입니다.',
  ];
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const text = [
    changed ? `${bk.nameEn} 님, 예약 일시가 변경되었습니다.` : `${bk.nameEn} 님, 예약이 완료되었습니다.`, '',
    `예약 번호: ${bk.bookingId}`, `예약 일시: ${when}`, ...(changed ? [`(변경 전: ${prevWhen})`] : []), ...(ps.length > 1 ? [`인원: ${ps.length}명`] : []), '',
    ...rows.map(([a, b, k]) => (k === 'head' ? '\n[' + a + ']' : `${a}  ${b}`)), `합계 (세금 포함)  ${yen(bk.total)}`, '',
    ...(CONFIG.CLINIC_ADDRESS ? [`주소: ${CONFIG.CLINIC_ADDRESS}`, ''] : []),
    ...notes.map((n) => '※ ' + n),
    ...(CONFIG.MAP_URL || CONFIG.ACCESS_KO ? ['', '[오시는 길]', ...(CONFIG.ACCESS_KO ? [CONFIG.ACCESS_KO] : []), ...(CONFIG.MAP_URL ? ['Google 지도: ' + CONFIG.MAP_URL] : [])] : []),
    ...(changeUrl ? ['', '[예약 변경]', '예약 일시 변경은 아래 페이지에서 예약 번호와 이메일 주소로 하실 수 있습니다.', changeUrl] : []),
    ...(CONFIG.MAIL_FOOTER_KO ? ['', CONFIG.MAIL_FOOTER_KO] : []),
    '', CONFIG.CLINIC_NAME_EN,
  ].join('\n');
  const td = 'padding:6px 0;border-bottom:1px solid #eee';
  const html = `<div style="font-family:-apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;max-width:520px;margin:0 auto;color:#1d2129;line-height:1.6">
<div style="background:#1f2d4f;color:#fff;padding:18px 20px;border-radius:12px 12px 0 0"><div style="font-size:12px;letter-spacing:.12em;opacity:.8">${esc(CONFIG.CLINIC_NAME_EN)}</div><div style="font-size:20px;font-weight:700">${changed ? '예약이 변경되었습니다' : '예약이 완료되었습니다'}</div></div>
<div style="border:1px solid #e3e6ec;border-top:0;border-radius:0 0 12px 12px;padding:20px">
<p style="margin:0 0 14px">${esc(bk.nameEn)} 님, ${changed ? '예약 일시가 아래와 같이 변경되었습니다.' : '마운자로 처방 진료 예약이 확정되었습니다.'}</p>
<div style="background:#f6f4f0;border-radius:10px;padding:14px;margin-bottom:16px"><div style="font-size:12px;color:#6b7280">예약 번호</div><div style="font-size:22px;font-weight:800;letter-spacing:.05em;color:#1f2d4f">${esc(bk.bookingId)}</div><div style="font-size:17px;font-weight:700;margin-top:6px">${esc(when)}${ps.length > 1 ? ' · ' + ps.length + '명' : ''}</div>${changed ? `<div style="font-size:13px;color:#6b7280;margin-top:2px">변경 전: <s>${esc(prevWhen)}</s></div>` : ''}</div>
<table style="width:100%;border-collapse:collapse;font-size:14px">${rows.map(([a, b, k]) => k === 'head' ? `<tr><td colspan="2" style="padding:12px 0 4px;font-weight:800">${esc(a)}</td></tr>` : `<tr><td style="${td};color:#6b7280${k === 'sub' ? ';font-weight:700' : ''}">${esc(a)}</td><td style="${td};text-align:right${k === 'sub' ? ';font-weight:700' : ''}">${esc(b)}</td></tr>`).join('')}
<tr><td style="padding:10px 0;font-weight:800;font-size:16px">합계 (세금 포함)</td><td style="padding:10px 0;text-align:right;font-weight:800;font-size:16px">${esc(yen(bk.total))}</td></tr></table>
${CONFIG.CLINIC_ADDRESS ? `<p style="margin:12px 0 0;font-size:14px">주소: ${esc(CONFIG.CLINIC_ADDRESS)}</p>` : ''}
<ul style="font-size:13px;color:#6b7280;padding-left:18px;margin:14px 0 0">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
${CONFIG.MAP_URL || CONFIG.ACCESS_KO ? `<div style="margin:18px 0 0;background:#eef1f8;border-radius:10px;padding:14px">
<div style="font-weight:800;font-size:15px;margin-bottom:4px">📍 오시는 길</div>
${CONFIG.ACCESS_KO ? `<div style="font-size:14px">${esc(CONFIG.ACCESS_KO)}</div>` : ''}
${CONFIG.MAP_URL ? `<a href="${esc(CONFIG.MAP_URL)}" style="display:inline-block;margin-top:10px;background:#1f2d4f;color:#fff;text-decoration:none;font-weight:700;font-size:14px;padding:10px 16px;border-radius:8px">Google 지도에서 보기</a>` : ''}
</div>` : ''}
${changeUrl ? `<div style="margin:14px 0 0;border:1px solid #e3e6ec;border-radius:10px;padding:14px;font-size:13.5px">
<div style="font-weight:800;margin-bottom:4px">예약 일시 변경</div>
<div style="color:#6b7280">다른 시간으로 변경하시려면 예약 번호와 이메일 주소로 직접 변경하실 수 있습니다 (예약 가능한 시간이 있는 경우).</div>
<a href="${esc(changeUrl)}" style="display:inline-block;margin-top:10px;border:1.5px solid #1f2d4f;color:#1f2d4f;text-decoration:none;font-weight:700;font-size:14px;padding:9px 16px;border-radius:8px">예약 변경하기</a>
</div>` : ''}
${CONFIG.MAIL_FOOTER_KO ? `<p style="font-size:13px;margin:14px 0 0">${esc(CONFIG.MAIL_FOOTER_KO)}</p>` : ''}
</div></div>`;
  const subject = `[${CONFIG.CLINIC_NAME_EN}] ${changed ? '예약 변경 확인' : '예약 확인'} – ${when}`;
  try {
    if (smtp) {
      const { default: nodemailer } = await import('nodemailer');
      const port = Number(process.env.SMTP_PORT) || 465;
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure: port === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 8000,
      });
      await transporter.sendMail({
        from, to: bk.contact, subject, html, text,
        ...(process.env.MAIL_BCC ? { bcc: process.env.MAIL_BCC } : {}),
        ...(process.env.MAIL_REPLY_TO ? { replyTo: process.env.MAIL_REPLY_TO } : {}),
      });
      return true;
    }
    const payload = { from, to: [bk.contact], subject, html, text };
    if (process.env.MAIL_BCC) payload.bcc = [process.env.MAIL_BCC];
    if (process.env.MAIL_REPLY_TO) payload.reply_to = process.env.MAIL_REPLY_TO;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) console.error('mail failed', res.status, await res.text());
    return res.ok;
  } catch (e) {
    console.error('mail error', e && e.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// お客様による予約の呼び出し・変更

const BOOKING_ID = /^K\d{4}-[A-Z0-9]{6}$/;
/** 連絡先の照合用（メールは小文字、旧予約の電話番号は数字だけで比べる） */
function normContact(v) {
  const t = String(v || '').trim().toLowerCase();
  return t.includes('@') ? t : t.replace(/\D/g, '');
}

function siteUrl(req, context) {
  const u = (context && context.site && context.site.url) || process.env.URL || new URL(req.url).origin;
  return String(u).replace(/\/$/, '');
}

/** 予約番号から予約を探す（索引が無い古い予約は一度だけ全件を見て索引を作る） */
async function findBooking(s, bookingId) {
  const cid = await s.get('bid/' + bookingId);
  if (cid && CLAIM_ID.test(cid)) {
    const data = await s.get('claim/' + cid, { type: 'json' });
    if (data && data.bookingId === bookingId) return { cid, data };
  }
  if (await s.getMetadata('meta/bid-backfill')) return null;
  const months = monthPrefixes(dateOffset(-31), dateOffset(CONFIG.ADMIN_MONTHS_AHEAD * 31));
  const ids = await listIds(s, 'claim/', months);
  let hit = null;
  await mapLimit(ids, 20, async (id) => {
    const data = await s.get('claim/' + id, { type: 'json' });
    if (!data || !data.bookingId) return;
    await s.set('bid/' + data.bookingId, id, { onlyIfNew: true });
    if (data.bookingId === bookingId) hit = { cid: id, data };
  });
  await s.set('meta/bid-backfill', nowKey(0, true));
  return hit;
}

/** 予約番号＋連絡先の確認。失敗が続く IP は15分止める */
async function verifyCustomer(s, b, req, context) {
  const bookingId = String(b.bookingId || '').trim().toUpperCase().replace(/\s+/g, '');
  const contact = normContact(b.contact);
  const ip = (context && context.ip) || req.headers.get('x-nf-client-connection-ip') || 'unknown';
  const failKey = 'lookfail/' + ip.replace(/[^0-9a-fA-F.:]/g, '_');
  const now = Date.now();
  let fail = await s.get(failKey, { type: 'json' });
  if (fail && now - fail.since > 15 * 60000) fail = null;
  if (fail && fail.count >= 20) throw new ApiError('TOO_MANY', 429);

  const found = BOOKING_ID.test(bookingId) && contact ? await findBooking(s, bookingId) : null;
  if (!found || normContact(found.data.contact) !== contact) {
    await s.setJSON(failKey, { count: (fail ? fail.count : 0) + 1, since: fail ? fail.since : now });
    await new Promise((r) => setTimeout(r, 500));
    throw new ApiError('NOT_FOUND', 404);
  }
  return { found, bookingId };
}

/** 変更できない理由（変更できるなら空文字） */
function changeBlockedReason(bk) {
  if (!CONFIG.CUSTOMER_CHANGE) return 'CHANGE_DISABLED';
  if (bk.date + ' ' + bk.time <= nowKey(CONFIG.CHANGE_LEAD_MINUTES)) return 'CHANGE_TOO_LATE';
  return '';
}

/** お客様に返す予約内容（連絡先などは返さない） */
function customerView(bk) {
  const reason = changeBlockedReason(bk) || (isBookingClosed() ? 'BOOKING_CLOSED' : '');
  return {
    bookingId: bk.bookingId,
    date: bk.date,
    time: bk.time,
    slotId: bk.date + '/' + bk.time.replace(':', ''),
    partySize: peopleOf(bk).length,
    people: peopleOf(bk),
    total: bk.total,
    changeable: !reason,
    reason,
    changeLeadMinutes: CONFIG.CHANGE_LEAD_MINUTES,
  };
}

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

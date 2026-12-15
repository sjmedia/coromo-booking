/**
 * 前日リマインドメール
 *   明日（日本時間）の予約で、まだ送っていないものにメールを送る。
 *   1時間ごとに実行（netlify/functions/reminder.mjs）。送れなかったものは次の回にもう一度（最大3回）。
 *
 *   reminded/<日付>/<予約番号>     送信済み
 *   remindfail/<日付>/<予約番号>   送信失敗の回数
 */
import { getStore } from '@netlify/blobs';
import { CONFIG } from './config.mjs';
import { sendConfirmation } from './mail.mjs';

function jst(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: CONFIG.TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}
/** 'YYYY-MM-DD HH:mm[:ss]'（日本時間）→ ミリ秒 */
const jstMs = (s) => Date.parse(String(s).replace(' ', 'T').slice(0, 19) + (String(s).length <= 16 ? ':00' : '') + '+09:00');

/** force=true（管理ページの「今すぐ送る」）なら時刻に関係なく送る */
export async function runReminders({ force = false, siteUrl = '' } = {}) {
  if (!CONFIG.REMINDER_ENABLED) return { skipped: 'disabled' };
  const started = Date.now();
  const now = jst(started);
  if (!force && now.hour < CONFIG.REMINDER_HOUR) return { skipped: 'too_early' };
  const date = jst(started + 86400000).date;

  const s = getStore({ name: 'kororo-booking', consistency: 'strong' });
  const [claims, done, fails] = await Promise.all([
    s.list({ prefix: 'claim/' + date + '/' }),
    s.list({ prefix: 'reminded/' + date + '/' }),
    s.list({ prefix: 'remindfail/' + date + '/' }),
  ]);
  const sentIds = new Set(done.blobs.map((x) => x.key.split('/').pop()));
  const failCount = {};
  await Promise.all(fails.blobs.map(async (x) => { failCount[x.key.split('/').pop()] = Number(await s.get(x.key)) || 0; }));

  const result = { date, sent: 0, failed: 0, skipped: 0, pending: 0 };
  for (const c of claims.blobs) {
    if (Date.now() - started > 20000) { result.pending++; continue; } // 時間切れ分は次の回に
    const bk = await s.get(c.key, { type: 'json' });
    if (!bk || !bk.bookingId || bk.status !== 'confirmed') continue;
    if (sentIds.has(bk.bookingId)) continue;
    // メールアドレスが無い（旧予約の電話番号など）・3回失敗・6時間以内に予約/変更した人（確認メール直後）は送らない
    const recent = Math.max(jstMs(bk.createdAt || '2000-01-01 00:00'), bk.changedAt ? jstMs(bk.changedAt) : 0);
    if (!String(bk.contact || '').includes('@') || (failCount[bk.bookingId] || 0) >= 3 || (!force && started - recent < 6 * 3600000)) { result.skipped++; continue; }

    const ok = await sendConfirmation(bk, { reminder: true, siteUrl });
    if (ok) {
      await s.set(`reminded/${date}/${bk.bookingId}`, new Date().toISOString());
      result.sent++;
    } else {
      await s.set(`remindfail/${date}/${bk.bookingId}`, String((failCount[bk.bookingId] || 0) + 1));
      result.failed++;
    }
    sentIds.add(bk.bookingId); // 同じ予約が2席に入っている場合の二重送信防止
  }
  return result;
}

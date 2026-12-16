/**
 * お客様へのメール（予約確認・変更確認・前日リマインド）
 *   SMTP（NAVER など）: SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS
 *   または Resend: RESEND_API_KEY / MAIL_FROM
 */
import { CONFIG } from './config.mjs';

/** 旧形式の予約（1人分）も people 形式で扱う */
export function peopleOf(bk) {
  if (Array.isArray(bk.people) && bk.people.length) return bk.people;
  return [{ nameEn: bk.nameEn, items: bk.items || [], totalQty: bk.totalQty, subtotal: bk.subtotal, discount: bk.discount, options: bk.options || [], total: bk.total }];
}
const utcDate = (s) => new Date(s + 'T00:00:00Z');

let transporter = null; // 定期実行で何通も送るときは接続を使い回す

/** opts: { changedFrom: 'YYYY-MM-DD HH:mm' } で変更確認、{ reminder: true } で前日リマインド */
export async function sendConfirmation(bk, opts = {}) {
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
  const reminder = !!opts.reminder;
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
  const shift = (t, m) => { const [h, mi] = t.split(':').map(Number); const x = h * 60 + mi + m; return `${Math.floor(x / 60)}:${String(x % 60).padStart(2, '0')}`; };
  const ruleLines = ['예약 시간보다 15분 이상 늦으시면 예약은 자동으로 취소됩니다.', '예약 시간 15분 이상 전의 방문은 삼가 주세요.'];
  const ruleEx = `예약 시간 ${bk.time} → ${shift(bk.time, -15)} 이전 방문 ✕ · ${shift(bk.time, 15)} 이후 도착 시 자동 취소`;
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const text = [
    reminder ? `${bk.nameEn} 님, 내일 진료 예약을 안내드립니다.` : changed ? `${bk.nameEn} 님, 예약 일시가 변경되었습니다.` : `${bk.nameEn} 님, 예약이 완료되었습니다.`, '',
    `예약 번호: ${bk.bookingId}`, `예약 일시: ${when}`, ...(changed ? [`(변경 전: ${prevWhen})`] : []), ...(ps.length > 1 ? [`인원: ${ps.length}명`] : []), '',
    ...rows.map(([a, b, k]) => (k === 'head' ? '\n[' + a + ']' : `${a}  ${b}`)), `합계 (세금 포함)  ${yen(bk.total)}`, '',
    '[⏰ 예약 시간을 꼭 지켜 주세요]', ...ruleLines.map((n) => '■ ' + n), ruleEx, '',
    ...(CONFIG.CLINIC_ADDRESS ? [`주소: ${CONFIG.CLINIC_ADDRESS}`, ''] : []),
    ...notes.map((n) => '※ ' + n),
    ...(CONFIG.MAP_URL || CONFIG.ACCESS_KO ? ['', '[오시는 길]', ...(CONFIG.ACCESS_KO ? [CONFIG.ACCESS_KO] : []), ...(CONFIG.MAP_URL ? ['Google 지도: ' + CONFIG.MAP_URL] : [])] : []),
    ...(changeUrl ? ['', '[예약 변경]', '예약 일시 변경은 아래 페이지에서 예약 번호와 이메일 주소로 하실 수 있습니다.', changeUrl] : []),
    ...(CONFIG.MAIL_FOOTER_KO ? ['', CONFIG.MAIL_FOOTER_KO] : []),
    '', CONFIG.CLINIC_NAME_EN,
  ].join('\n');
  const td = 'padding:6px 0;border-bottom:1px solid #eee';
  const html = `<div style="font-family:-apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;max-width:520px;margin:0 auto;color:#1d2129;line-height:1.6">
<div style="background:#1f2d4f;color:#fff;padding:18px 20px;border-radius:12px 12px 0 0"><div style="font-size:12px;letter-spacing:.12em;opacity:.8">${esc(CONFIG.CLINIC_NAME_EN)}</div><div style="font-size:20px;font-weight:700">${reminder ? '내일 예약 안내' : changed ? '예약이 변경되었습니다' : '예약이 완료되었습니다'}</div></div>
<div style="border:1px solid #e3e6ec;border-top:0;border-radius:0 0 12px 12px;padding:20px">
<p style="margin:0 0 14px">${esc(bk.nameEn)} 님, ${reminder ? '내일 마운자로 처방 진료 예약이 있습니다. 예약 시간에 맞춰 방문해 주세요.' : changed ? '예약 일시가 아래와 같이 변경되었습니다.' : '마운자로 처방 진료 예약이 확정되었습니다.'}</p>
<div style="background:#f6f4f0;border-radius:10px;padding:14px;margin-bottom:16px"><div style="font-size:12px;color:#6b7280">예약 번호</div><div style="font-size:22px;font-weight:800;letter-spacing:.05em;color:#1f2d4f">${esc(bk.bookingId)}</div><div style="font-size:17px;font-weight:700;margin-top:6px">${esc(when)}${ps.length > 1 ? ' · ' + ps.length + '명' : ''}</div>${changed ? `<div style="font-size:13px;color:#6b7280;margin-top:2px">변경 전: <s>${esc(prevWhen)}</s></div>` : ''}</div>
<div style="background:#fdeceb;border:2px solid #d93025;border-radius:10px;padding:12px 14px;margin-bottom:16px">
<div style="color:#d93025;font-weight:800;font-size:16px;margin-bottom:4px">⏰ 예약 시간을 꼭 지켜 주세요</div>
<ul style="margin:0;padding-left:18px;font-size:14px">${ruleLines.map((n) => `<li style="font-weight:700">${esc(n)}</li>`).join('')}</ul>
<div style="margin-top:8px;background:#fff;border-radius:8px;padding:7px 10px;font-size:13px;font-weight:700">${esc(ruleEx)}</div>
</div>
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
  const subject = `[${CONFIG.CLINIC_NAME_EN}] ${reminder ? '내일 예약 안내' : changed ? '예약 변경 확인' : '예약 확인'} – ${when}`;
  try {
    if (smtp) {
      const { default: nodemailer } = await import('nodemailer');
      const port = Number(process.env.SMTP_PORT) || 465;
      transporter = transporter || nodemailer.createTransport({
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


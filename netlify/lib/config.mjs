// ===== 設定（ここだけ編集すればOK） =====
// 管理ページのパスワードはこのファイルではなく、Netlify の環境変数 ADMIN_PASSWORD に設定します。
export const CONFIG = {
  CLINIC_NAME_EN: 'COROMO CLINIC SAPPORO',  // 予約ページ上部に表示
  CLINIC_NAME_JA: 'コロモクリニック札幌',    // 管理ページに表示
  CLINIC_ADDRESS: '',                        // 予約完了画面に表示する住所（例: '北海道札幌市中央区…'）

  // ----- 予約確認メール -----
  // 送信方法は2通り（Netlify の環境変数で設定）
  //  A) NAVER・Gmail などのメールアカウントから: SMTP_HOST（smtp.naver.com）, SMTP_PORT（465）, SMTP_USER（アドレス）, SMTP_PASS（アプリ用パスワード）
  //     任意: MAIL_FROM_NAME（差出人の表示名。既定は COROMO CLINIC SAPPORO）
  //  B) 独自ドメインから: RESEND_API_KEY と MAIL_FROM（例: COROMO CLINIC <booking@あなたのドメイン>）
  // 未設定の間はメールを送らず、予約だけ受け付けます。
  // 任意: MAIL_BCC（クリニック控えの宛先）、MAIL_REPLY_TO（お客様が返信したときの宛先）
  MAP_URL: 'https://maps.app.goo.gl/Qm1Lz9UzrZHHob3v8',      // 確認メールに載せる Google マップのリンク
  ACCESS_KO: '삿포로역 지하보도(치카호) 9번 출구에서 도보 30초', // 確認メールに載せる行き方
  MAIL_FOOTER_KO: '',                    // メール末尾に入れる問い合わせ先など（例: '문의: 카카오톡 ID coromo'）

  // ----- マンジャロ（1本あたり・税込） -----
  // 12.5mg / 15.0mg も受け付ける場合は、下の2行の先頭の // を消してください。
  // 在庫切れにするときは soldOut: true、再開するときは soldOut: false にします。
  PRODUCTS: [
    { dose: '2.5mg',  price: 3500,  color: '#4a4f55', soldOut: false },
    { dose: '5.0mg',  price: 6500,  color: '#1e88e5' },
    { dose: '7.5mg',  price: 10000, color: '#2e9e4f' },
    { dose: '10mg',   price: 14000, color: '#e53935' },
    // { dose: '12.5mg', price: 18000, color: '#7b3fa0' },
    // { dose: '15.0mg', price: 20000, color: '#b0306a' },
  ],
  MAX_PARTY: 5,           // 1件の予約で来院できる人数（本人＋同伴者）
  MIN_TOTAL_QTY: 4,       // 1人あたり、容量を混ぜて合計この本数以上から処方可能
  MAX_QTY_PER_DOSE: 20,   // 1つの容量あたりの上限本数
  DISCOUNT_MIN_QTY: 10,   // 1人あたり合計この本数以上で、その人の分を割引
  DISCOUNT_RATE: 0.10,    // 割引率（マンジャロ代に適用。オプションは対象外）

  // ----- 価格改定 -----
  // from の日時（日本時間）以降に受け付けた予約から、下の価格・オプションに切り替わる。
  PRICE_UPDATE: {
    from: '2026-12-03 23:59',
    prices: { '2.5mg': 4500, '5.0mg': 7500, '7.5mg': 11000, '10mg': 15000, '12.5mg': 19000, '15.0mg': 21000 },
    hideOptions: ['coolbag'],                   // ネット予約で選べなくするオプション（保冷バッグは無料プレゼント）
    noticesKo: ['보냉백 무료 증정'],
  },

  // ----- オプション（税込） -----
  OPTIONS: [
    { id: 'prescription', nameKo: '영문 처방전 발급', nameJa: '処方箋（英語）', price: 3000 },
    { id: 'coolbag', nameKo: '보냉제 + 보냉백 세트', nameJa: '保冷バッグ＋保冷剤', price: 500, regularPrice: 1300 },
  ],

  // ----- 予約枠 -----
  SLOT_CAPACITY: 1,                      // 1つの時間帯（15分枠）に入れる予約の数（SLOT_CAPACITY_FROM 以降）
  SLOT_CAPACITY_FROM: '2027-01-03',      // この日から SLOT_CAPACITY 名。それより前の日は1名

  // 管理ページ「定型スケジュールで一括登録」の内容（曜日ごと。時刻は「最初の枠〜最後の枠」の開始時刻）
  // 0=日 1=月 2=火 3=水 4=木 5=金 6=土。書いていない曜日（月・火）は休診。
  WEEKLY_SCHEDULE: {
    0: [['09:30', '14:45']],
    3: [['09:45', '14:45'], ['16:15', '18:00']],
    4: [['09:45', '14:45'], ['16:15', '18:00']],
    5: [['09:45', '14:45'], ['16:15', '18:00']],
    6: [['09:30', '14:45']],
  },
  SCHEDULE_FROM: '2027-01-03',           // 定型スケジュールを使い始める日

  TIMEZONE: 'Asia/Tokyo',
  SLOT_MINUTES: 15,                      // 1枠の長さ（分）
  OPEN_TIME: '10:00',                    // 受付開始
  CLOSE_TIME: '18:00',                   // 受付終了（最終枠は 17:45）
  CLOSED_WEEKDAYS: [1, 2],               // 休診日（0=日 1=月 2=火 3=水 4=木 5=金 6=土）
  DAYS_AHEAD: 92,                        // 予約ページに何日先まで表示するか
  BOOKING_CLOSE_AT: '',                  // この日時（日本時間）で新規予約の受付を終了。予約ページにカウントダウンを表示。空欄 '' で無効
  MIN_LEAD_MINUTES: 15,                  // 開始の何分前まで予約を受け付けるか（当日も可）
  CUSTOMER_CHANGE: true,                 // お客様が予約番号＋メールで自分の予約日時を変更できるか
  CHANGE_LEAD_MINUTES: 15,               // 元の予約時刻の何分前まで変更できるか
  MED_CONSENT_VERSION: '2026-12-16',     // 予約ページの「マンジャロの使用に関する同意事項」の版（文面を変えたら日付を更新）
  REMINDER_ENABLED: true,                // 予約日の前日にリマインドメールを送るか
  REMINDER_HOUR: 10,                     // 前日の何時（日本時間）以降に送るか
  ADMIN_MONTHS_AHEAD: 6,                 // 管理ページに何か月先まで表示するか
};

/** その時点で有効な価格表（now: 'YYYY-MM-DD HH:mm'、日本時間） */
export function pricingAt(now) {
  const u = CONFIG.PRICE_UPDATE;
  if (!u || !now || now < u.from) return { products: CONFIG.PRODUCTS, options: CONFIG.OPTIONS, notices: [] };
  return {
    products: CONFIG.PRODUCTS.map((p) => (u.prices && u.prices[p.dose] ? { ...p, price: u.prices[p.dose] } : p)),
    options: CONFIG.OPTIONS.filter((o) => !(u.hideOptions || []).includes(o.id)),
    notices: u.noticesKo || [],
  };
}

/** 料金計算（予約ページと同じ計算をサーバーでも行い、こちらを正とする） */
export function calcPrice(items, optionIds, pricing = pricingAt(null)) {
  const lines = pricing.products
    .map((p) => ({ dose: p.dose, qty: items[p.dose] || 0, unitPrice: p.price }))
    .filter((l) => l.qty > 0)
    .map((l) => ({ ...l, amount: l.qty * l.unitPrice }));
  const totalQty = lines.reduce((s, l) => s + l.qty, 0);
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const discount = totalQty >= CONFIG.DISCOUNT_MIN_QTY ? Math.round(subtotal * CONFIG.DISCOUNT_RATE) : 0;
  const options = pricing.options
    .filter((o) => optionIds.includes(o.id))
    .map((o) => ({ id: o.id, nameKo: o.nameKo, nameJa: o.nameJa, price: o.price }));
  const optionTotal = options.reduce((s, o) => s + o.price, 0);
  return { lines, totalQty, subtotal, discount, options, optionTotal, total: subtotal - discount + optionTotal };
}

/** その日の1枠あたりの定員 */export function capacityFor(date) {
  return date >= CONFIG.SLOT_CAPACITY_FROM ? CONFIG.SLOT_CAPACITY : 1;
}

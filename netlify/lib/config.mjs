// ===== 設定（ここだけ編集すればOK） =====
// 管理ページのパスワードはこのファイルではなく、Netlify の環境変数 ADMIN_PASSWORD に設定します。
export const CONFIG = {
  CLINIC_NAME_KO: '코로로 클리닉',      // 予約ページ（韓国語）に表示するクリニック名
  CLINIC_NAME_JA: 'コロロクリニック',    // 管理ページに表示するクリニック名
  CLINIC_ADDRESS: '',                    // 予約完了画面に表示する住所（例: '北海道札幌市中央区…'）

  TIMEZONE: 'Asia/Tokyo',
  DOSES: ['2.5mg', '5.0mg', '7.5mg', '10mg'], // 選択できる希望容量
  MAX_QTY: 12,                           // 本数の上限
  SLOT_MINUTES: 15,                      // 1枠の長さ（分）
  OPEN_TIME: '10:00',                    // 受付開始
  CLOSE_TIME: '18:00',                   // 受付終了（最終枠は 17:45）
  CLOSED_WEEKDAYS: [1, 2],               // 休診日（0=日 1=月 2=火 3=水 4=木 5=金 6=土）
  DAYS_AHEAD: 60,                        // 予約ページに何日先まで表示するか
  MIN_LEAD_MINUTES: 60,                  // 開始の何分前まで予約を受け付けるか
  ADMIN_MONTHS_AHEAD: 6,                 // 管理ページに何か月先まで表示するか
};

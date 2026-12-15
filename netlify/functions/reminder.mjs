// 前日リマインドメール（1時間ごとに自動実行。送るのは前日 REMINDER_HOUR 時以降）
import { runReminders } from '../lib/reminder.mjs';

export default async () => {
  const r = await runReminders({ siteUrl: String(process.env.URL || '').replace(/\/$/, '') });
  console.log('reminder', JSON.stringify(r));
};

export const config = { schedule: '@hourly' };

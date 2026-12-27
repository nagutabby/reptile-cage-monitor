/** 異常・途絶の記録を画面に表示するための計算 */
export interface EventPeriod {
  started_at: string;
  ended_at: string | null;
}

export const EVENT_LABELS = {
  environment: "温湿度の異常",
  "offline-sensor": "センサーの途絶",
  "offline-controller": "コントローラーの途絶",
} as const;

const MINUTE_MS = 60_000;
/** 記録の前後に表示する余白 */
const MARGIN_MS = 30 * MINUTE_MS;
/** 履歴 API で一度に取得できる長さ */
const MIN_MINUTES = 30;
const MAX_MINUTES = 4320;

/** 記録を中心にした表示範囲。3日を超える記録は開始側から3日分を表示する */
export function eventWindow(event: EventPeriod, now: number): { start: number; end: number } {
  const start = Date.parse(event.started_at) - MARGIN_MS;
  const end = Math.min(now, (event.ended_at === null ? now : Date.parse(event.ended_at)) + MARGIN_MS);
  const minutes = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.ceil((end - start) / MINUTE_MS)));
  return { start, end: start + minutes * MINUTE_MS };
}

export function formatDuration(minutes: number): string {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  return `${days ? `${days}日` : ""}${hours ? `${hours}時間` : ""}${mins ? `${mins}分` : ""}` || "1分未満";
}

const timeFormat = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

export function formatPeriod(event: EventPeriod): string {
  const start = Date.parse(event.started_at);
  if (event.ended_at === null) return `${timeFormat.format(start)} 〜 継続中`;
  const end = Date.parse(event.ended_at);
  return `${timeFormat.format(start)} 〜 ${timeFormat.format(end)}（${formatDuration(Math.floor((end - start) / MINUTE_MS))}）`;
}

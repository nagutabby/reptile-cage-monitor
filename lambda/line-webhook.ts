import { createHmac, timingSafeEqual } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { formatJst, getChannelSecret, getLineConfig, replyText } from "./line";
import { ALERT_TYPES, isAlertType, mute, MUTE_DAYS } from "./mute";

interface LineEvent {
  type?: string;
  timestamp?: number;
  replyToken?: string;
  source?: { userId?: string; groupId?: string; roomId?: string };
  postback?: { data?: string };
}

export function verifySignature(body: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const actual = Buffer.from(signature, "base64");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function handleEvent(event: LineEvent, destination: string): Promise<void> {
  if (event.type !== "postback" || typeof event.timestamp !== "number") return;
  // 通知の送信先（ユーザーまたはグループ）からの操作だけを受け付ける
  const source = event.source?.groupId ?? event.source?.roomId ?? event.source?.userId;
  if (source !== destination) return;

  const data = new URLSearchParams(event.postback?.data ?? "");
  const type = data.get("type");
  const days = Number(data.get("days"));
  if (data.get("action") !== "mute" || !isAlertType(type) || !MUTE_DAYS.some((value) => value === days)) return;

  const mutedUntil = await mute(type, days, event.timestamp);
  if (mutedUntil === null || !event.replyToken) return;
  try {
    await replyText(event.replyToken, [
      `「${ALERT_TYPES[type]}」の通知を${days}日間ミュートしました。`,
      `${formatJst(mutedUntil)} まで通知しません。`,
    ].join("\n"));
  } catch (error) {
    // ミュート自体は保存済み。返信トークンは再利用できないので再配信は求めない
    console.error("Could not reply to the mute request", error);
  }
}

export async function handler(event: APIGatewayProxyEventV2): Promise<{ statusCode: number }> {
  const body = Buffer.from(event.body ?? "", event.isBase64Encoded ? "base64" : "utf8");
  if (!verifySignature(body, event.headers["x-line-signature"], await getChannelSecret())) {
    return { statusCode: 401 };
  }
  const { events } = JSON.parse(body.toString("utf8")) as { events?: LineEvent[] };
  const { to } = await getLineConfig();
  for (const lineEvent of events ?? []) await handleEvent(lineEvent, to);
  return { statusCode: 200 };
}

import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, requireTableName } from "./database";
import { eventUrl, openEvent } from "./events";
import { DEVICES, heartbeatKey, OFFLINE_AFTER_MS, type Device } from "./heartbeat";
import { formatJst, pushAlert } from "./line";
import { isMuted } from "./mute";

export const OFFLINE_RESEND_MS = 2 * 60 * 60 * 1000;

const DEVICE_NAMES: Record<Device, string> = { sensor: "センサー", controller: "コントローラー" };

interface Heartbeat {
  received_at?: number;
  /** 一度も受信していない機器の、監視を始めた時刻 */
  watched_since?: number;
  last_alert_at?: number;
}

function offlineMessage(device: Device, receivedAt: number | undefined): string {
  return [
    "[データ途絶] ヒョウモントカゲモドキ ケージ",
    `${DEVICE_NAMES[device]}(M5Stack)から30分以上データが届いていません`,
    `最終受信: ${receivedAt === undefined ? "記録なし" : formatJst(receivedAt)}`,
  ].join("\n");
}

async function check(device: Device, now: number): Promise<void> {
  const Key = heartbeatKey(device);
  const { Item } = await ddb.send(new GetCommand({ TableName: requireTableName(), Key, ConsistentRead: true }));
  const heartbeat = Item as Heartbeat | undefined;
  const lastSeen = heartbeat?.received_at ?? heartbeat?.watched_since;
  if (lastSeen === undefined) {
    // 監視開始直後は通知せず、ここから30分を数える
    await ddb.send(new UpdateCommand({
      TableName: requireTableName(),
      Key,
      UpdateExpression: "SET watched_since = if_not_exists(watched_since, :now)",
      ExpressionAttributeValues: { ":now": now },
    }));
    return;
  }
  if (now - lastSeen < OFFLINE_AFTER_MS) return;
  const type = `offline-${device}` as const;
  try {
    await openEvent(type, lastSeen);
  } catch (error) {
    // 記録に失敗しても通知は送る
    console.error("Could not record the offline event", error);
  }
  if (await isMuted(type, now)) return;

  // 送信前に通知時刻を予約し、同時実行や2時間以内の再通知を防ぐ
  try {
    await ddb.send(new UpdateCommand({
      TableName: requireTableName(),
      Key,
      UpdateExpression: "SET last_alert_at = :now",
      ConditionExpression: "attribute_not_exists(last_alert_at) OR last_alert_at <= :resendBefore",
      ExpressionAttributeValues: { ":now": now, ":resendBefore": now - OFFLINE_RESEND_MS },
    }));
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return;
    throw error;
  }

  try {
    await pushAlert(type, offlineMessage(device, heartbeat?.received_at), eventUrl(type, lastSeen));
  } catch (error) {
    // 送れなかった場合は予約を戻し、次の確認で再送する
    const previous = heartbeat?.last_alert_at;
    await ddb.send(new UpdateCommand({
      TableName: requireTableName(),
      Key,
      UpdateExpression: previous === undefined ? "REMOVE last_alert_at" : "SET last_alert_at = :previous",
      ConditionExpression: "last_alert_at = :now",
      ExpressionAttributeValues: { ":now": now, ...(previous === undefined ? {} : { ":previous": previous }) },
    }));
    throw error;
  }
}

export async function handler(): Promise<{ status: string }> {
  const now = Date.now();
  const results = await Promise.allSettled(DEVICES.map((device) => check(device, now)));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return { status: "ok" };
}

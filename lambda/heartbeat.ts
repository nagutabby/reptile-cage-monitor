import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, requireTableName } from "./database";
import { closeEvent } from "./events";

/** 定期的にデータを送る M5Stack。IR コントローラーは操作時しか送信しないので含めない */
export const DEVICES = ["sensor", "controller"] as const;

export type Device = (typeof DEVICES)[number];

/** この時間データが届かなければ途絶とみなす */
export const OFFLINE_AFTER_MS = 30 * 60 * 1000;

export const heartbeatKey = (device: Device) => ({ pk: "HEARTBEAT", sk: device });

// 時刻は機器の時計ではなく AWS 側の受信時刻を使う
export async function recordHeartbeat(device: Device, receivedAt: number): Promise<void> {
  let previous: { received_at?: number; watched_since?: number } | undefined;
  try {
    const result = await ddb.send(new UpdateCommand({
      TableName: requireTableName(),
      Key: heartbeatKey(device),
      UpdateExpression: "SET #received = :received",
      ConditionExpression: "attribute_not_exists(#received) OR #received < :received",
      ExpressionAttributeNames: { "#received": "received_at" },
      ExpressionAttributeValues: { ":received": receivedAt },
      ReturnValues: "ALL_OLD",
    }));
    previous = result.Attributes;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return;
    throw error;
  }
  // 30分以上空いて再び届いたら、途絶の記録に復旧時刻を入れる
  const lastSeen = previous?.received_at ?? previous?.watched_since;
  if (lastSeen === undefined || receivedAt - lastSeen < OFFLINE_AFTER_MS) return;
  try {
    await closeEvent(`offline-${device}`, lastSeen, receivedAt);
  } catch (error) {
    // 記録に失敗しても、受信したデータの保存は続ける
    console.error("Could not close the offline event", error);
  }
}

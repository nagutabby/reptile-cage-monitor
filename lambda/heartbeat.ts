import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, requireTableName } from "./database";

/** 定期的にデータを送る M5Stack。IR コントローラーは操作時しか送信しないので含めない */
export const DEVICES = ["sensor", "controller"] as const;

export type Device = (typeof DEVICES)[number];

export const heartbeatKey = (device: Device) => ({ pk: "HEARTBEAT", sk: device });

// 時刻は機器の時計ではなく AWS 側の受信時刻を使う
export async function recordHeartbeat(device: Device, receivedAt: number): Promise<void> {
  try {
    await ddb.send(new UpdateCommand({
      TableName: requireTableName(),
      Key: heartbeatKey(device),
      UpdateExpression: "SET #received = :received",
      ConditionExpression: "attribute_not_exists(#received) OR #received < :received",
      ExpressionAttributeNames: { "#received": "received_at" },
      ExpressionAttributeValues: { ":received": receivedAt },
    }));
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}

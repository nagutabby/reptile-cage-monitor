import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, requireTableName } from "./database";

/** 通知の種類。ミュートはこの単位で設定する */
export const ALERT_TYPES = {
  environment: "温湿度の異常",
  "offline-sensor": "センサーのデータ途絶",
  "offline-controller": "コントローラーのデータ途絶",
  battery: "電池残量の低下",
} as const;

export type AlertType = keyof typeof ALERT_TYPES;

export const MUTE_DAYS = [1, 3, 5] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const muteKey = (type: AlertType) => ({ pk: "MUTE", sk: type });

export function isAlertType(value: unknown): value is AlertType {
  return typeof value === "string" && Object.hasOwn(ALERT_TYPES, value);
}

export async function isMuted(type: AlertType, now: number): Promise<boolean> {
  const { Item } = await ddb.send(new GetCommand({ TableName: requireTableName(), Key: muteKey(type) }));
  return typeof Item?.muted_until === "number" && now < Item.muted_until;
}

/**
 * pressedAt から days 日間ミュートし、解除時刻を返す。
 * 後から押したボタンを優先し、再配信された古い操作は null を返して無視する。
 */
export async function mute(type: AlertType, days: number, pressedAt: number): Promise<number | null> {
  const mutedUntil = pressedAt + days * DAY_MS;
  try {
    await ddb.send(new PutCommand({
      TableName: requireTableName(),
      Item: { ...muteKey(type), muted_until: mutedUntil, pressed_at: pressedAt },
      ConditionExpression: "attribute_not_exists(#pressed) OR #pressed <= :pressed",
      ExpressionAttributeNames: { "#pressed": "pressed_at" },
      ExpressionAttributeValues: { ":pressed": pressedAt },
    }));
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return null;
    throw error;
  }
  return mutedUntil;
}

import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, requireTableName } from "./database";
import { pushAlert } from "./line";
import { isMuted } from "./mute";

const BATTERY_LOW_PCT = 20;
/** 20% 前後の揺れで通知を繰り返さないよう、交換済みとみなす値は高くする */
const BATTERY_RECOVERED_PCT = 30;
export const BATTERY_RESEND_MS = 24 * 60 * 60 * 1000;

const KEY = { pk: "ALERT", sk: "BATTERY" };

interface BatteryState {
  is_low?: boolean;
  last_alert_at?: number;
  evaluated_at?: string;
}

export function isBatteryLow(battery: number, wasLow: boolean): boolean {
  return battery <= BATTERY_LOW_PCT || (wasLow && battery < BATTERY_RECOVERED_PCT);
}

function batteryMessage(battery: number): string {
  return [
    "[電池残量の低下] ヒョウモントカゲモドキ ケージ",
    `温湿度計の電池残量: ${battery}%`,
    "電池を交換してください",
  ].join("\n");
}

/** 温湿度計の電池が少なければ通知し、交換されるまで1日1回再通知する */
export async function evaluateBattery(battery: number, recordedAt: string): Promise<void> {
  const now = Date.now();

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await ddb.send(new GetCommand({ TableName: requireTableName(), Key: KEY }));
    const previous = current.Item as BatteryState | undefined;
    if (previous?.evaluated_at && previous.evaluated_at >= recordedAt) return;

    const isLow = isBatteryLow(battery, previous?.is_low === true);
    // 交換後に再び低下したらすぐ通知できるよう、通知時刻は低下している間だけ持つ
    const lastAlertAt = isLow ? previous?.last_alert_at : undefined;
    const notify = isLow &&
      (lastAlertAt === undefined || now - lastAlertAt >= BATTERY_RESEND_MS) &&
      !(await isMuted("battery", now));
    const notifiedAt = notify ? now : lastAlertAt;
    try {
      await ddb.send(new PutCommand({
        TableName: requireTableName(),
        Item: {
          ...KEY,
          is_low: isLow,
          evaluated_at: recordedAt,
          ...(notifiedAt === undefined ? {} : { last_alert_at: notifiedAt }),
        },
        ConditionExpression: previous?.evaluated_at
          ? "#evaluated = :previous"
          : "attribute_not_exists(#pk)",
        ExpressionAttributeNames: previous?.evaluated_at
          ? { "#evaluated": "evaluated_at" }
          : { "#pk": "pk" },
        ...(previous?.evaluated_at ? { ExpressionAttributeValues: { ":previous": previous.evaluated_at } } : {}),
      }));
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) continue;
      throw error;
    }

    if (!notify) return;
    try {
      await pushAlert("battery", batteryMessage(battery), process.env.DASHBOARD_URL);
    } catch (error) {
      // 送れなかった場合は予約を戻し、次の受信で再送する
      try {
        await ddb.send(new UpdateCommand({
          TableName: requireTableName(),
          Key: KEY,
          UpdateExpression: lastAlertAt === undefined ? "REMOVE last_alert_at" : "SET last_alert_at = :previous",
          ConditionExpression: "last_alert_at = :now",
          ExpressionAttributeValues: { ":now": now, ...(lastAlertAt === undefined ? {} : { ":previous": lastAlertAt }) },
        }));
      } catch (rollbackError) {
        console.error("Could not release failed LINE alert reservation", rollbackError);
      }
      throw error;
    }
    return;
  }
  throw new Error("Battery alert state changed repeatedly during update");
}

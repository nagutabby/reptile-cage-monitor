import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, requireTableName } from "./database";
import type { AlertType } from "./mute";

/** 画面に表示する、温湿度の異常とデータ途絶の記録。ミュート中も残す */
export interface EventRecord {
  id: string;
  type: AlertType;
  /** 異常は最初の異常値、途絶は最後に受信した時刻 */
  started_at: number;
  /** 復旧した時刻。継続中は持たない */
  ended_at?: number;
  /** 異常が始まったときの値 */
  temp_c?: number;
  humidity?: number;
}

const EVENT_ID = /^\d{13}-(environment|offline-sensor|offline-controller)$/;

// 先頭が13桁の時刻なので、ソートキーの順がそのまま発生順になる
export const eventId = (type: AlertType, startedAt: number) => `${startedAt}-${type}`;

const eventKey = (id: string) => ({ pk: "EVENT", sk: id });

/** 通知に載せる、該当の記録を開くリンク */
export function eventUrl(type: AlertType, startedAt: number): string | undefined {
  const base = process.env.DASHBOARD_URL;
  return base ? `${base}/?event=${eventId(type, startedAt)}` : undefined;
}

export async function openEvent(
  type: AlertType,
  startedAt: number,
  values: Pick<EventRecord, "temp_c" | "humidity"> = {},
): Promise<void> {
  const id = eventId(type, startedAt);
  try {
    await ddb.send(new PutCommand({
      TableName: requireTableName(),
      Item: { ...eventKey(id), id, type, started_at: startedAt, ...values },
      ConditionExpression: "attribute_not_exists(pk)",
    }));
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}

/** 開始の記録がなくても、期間が分かる記録を作る */
export async function closeEvent(type: AlertType, startedAt: number, endedAt: number): Promise<void> {
  const id = eventId(type, startedAt);
  await ddb.send(new UpdateCommand({
    TableName: requireTableName(),
    Key: eventKey(id),
    UpdateExpression: "SET #id = :id, #type = :type, started_at = :started, ended_at = :ended",
    ExpressionAttributeNames: { "#id": "id", "#type": "type" },
    ExpressionAttributeValues: { ":id": id, ":type": type, ":started": startedAt, ":ended": endedAt },
  }));
}

export async function getEvent(id: string): Promise<EventRecord | null> {
  if (!EVENT_ID.test(id)) return null;
  const { Item } = await ddb.send(new GetCommand({ TableName: requireTableName(), Key: eventKey(id) }));
  return (Item as EventRecord | undefined) ?? null;
}

/** 新しい順 */
export async function listEvents(limit = 50): Promise<EventRecord[]> {
  const { Items } = await ddb.send(new QueryCommand({
    TableName: requireTableName(),
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": "EVENT" },
    ScanIndexForward: false,
    Limit: limit,
  }));
  return (Items ?? []) as EventRecord[];
}

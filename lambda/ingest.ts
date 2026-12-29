import {
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import type { IoTEvent } from "aws-lambda";
import { evaluateBattery } from "./battery";
import { ddb, requireTableName } from "./database";
import { closeEvent, eventUrl, openEvent } from "./events";
import { recordHeartbeat } from "./heartbeat";
import { pushAlert } from "./line";
import { isMuted } from "./mute";

const TEMP_MIN_C = 24;
const TEMP_MAX_C = 32;
const HUMIDITY_MIN = 30;
const HUMIDITY_MAX = 70;
const ALERT_RESEND_MS = 2 * 60 * 60 * 1000;
export function normalizeRecordedAt(value: string): string | null {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  return `${parsed.toISOString().slice(0, 19)}Z`;
}

export interface Telemetry {
  event_id: string;
  observed_at: string;
  temp_c?: number;
  humidity?: number;
  battery?: number;
}

export function parseTelemetry(value: unknown): (Telemetry & { recorded_at: string }) | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const recordedAt = typeof item.observed_at === "string" ? normalizeRecordedAt(item.observed_at) : null;
  if (
    typeof item.event_id !== "string" ||
    item.event_id.length < 1 || item.event_id.length > 80 ||
    !/^[A-Za-z0-9:_-]+$/.test(item.event_id) ||
    recordedAt === null ||
    (item.temp_c !== undefined && (typeof item.temp_c !== "number" || !Number.isFinite(item.temp_c) || item.temp_c < -20 || item.temp_c > 60)) ||
    (item.humidity !== undefined && (typeof item.humidity !== "number" || !Number.isFinite(item.humidity) || item.humidity < 0 || item.humidity > 100)) ||
    (item.battery !== undefined && (!Number.isInteger(item.battery) || (item.battery as number) < 0 || (item.battery as number) > 100)) ||
    (item.temp_c === undefined && item.humidity === undefined && item.battery === undefined)
  ) return null;
  return {
    event_id: item.event_id,
    observed_at: item.observed_at as string,
    ...(item.temp_c === undefined ? {} : { temp_c: item.temp_c as number }),
    ...(item.humidity === undefined ? {} : { humidity: item.humidity as number }),
    ...(item.battery === undefined ? {} : { battery: item.battery as number }),
    recorded_at: recordedAt,
  };
}

interface AlertState {
  is_abnormal?: boolean;
  last_alert_at?: number;
  evaluated_at?: string;
  /** 異常が続いている間だけ持つ、画面の記録の開始時刻 */
  event_started_at?: number;
}

export function isAbnormal(telemetry: Pick<Telemetry, "temp_c" | "humidity">): boolean {
  const { temp_c, humidity } = telemetry;
  return (temp_c !== undefined && (temp_c < TEMP_MIN_C || temp_c > TEMP_MAX_C)) ||
    (humidity !== undefined && (humidity < HUMIDITY_MIN || humidity > HUMIDITY_MAX));
}

export function shouldNotify(
  abnormalNow: boolean,
  previous: Pick<AlertState, "is_abnormal" | "last_alert_at"> | undefined,
  now: number,
): boolean {
  return abnormalNow && (
    previous?.is_abnormal !== true ||
    previous.last_alert_at === undefined ||
    now - previous.last_alert_at >= ALERT_RESEND_MS
  );
}

function environmentMessage(telemetry: Telemetry): string {
  return [
    "[異常値検知] ヒョウモントカゲモドキ ケージ",
    `温度: ${telemetry.temp_c?.toFixed(1) ?? "--"}C / 湿度: ${telemetry.humidity?.toFixed(0) ?? "--"}%`,
    `許容範囲: 温度${TEMP_MIN_C}-${TEMP_MAX_C}C, 湿度${HUMIDITY_MIN}-${HUMIDITY_MAX}%`,
  ].join("\n");
}

async function recordEnvironmentEvent(
  openSince: number | undefined,
  startedAt: number | undefined,
  telemetry: Telemetry & { recorded_at: string },
): Promise<void> {
  try {
    if (startedAt !== undefined && openSince === undefined) {
      await openEvent("environment", startedAt, {
        ...(telemetry.temp_c === undefined ? {} : { temp_c: telemetry.temp_c }),
        ...(telemetry.humidity === undefined ? {} : { humidity: telemetry.humidity }),
      });
    } else if (startedAt === undefined && openSince !== undefined) {
      await closeEvent("environment", openSince, Date.parse(telemetry.recorded_at));
    }
  } catch (error) {
    // 記録に失敗しても通知は送る
    console.error("Could not record the environment event", error);
  }
}

async function evaluateAndNotify(telemetry: Telemetry & { recorded_at: string }): Promise<void> {
  const key = { pk: "ALERT", sk: "ENVIRONMENT" };
  const abnormalNow = isAbnormal(telemetry);
  const now = Date.now();

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await ddb.send(new GetCommand({ TableName: requireTableName(), Key: key }));
    const previous = current.Item as AlertState | undefined;
    if (previous?.evaluated_at && previous.evaluated_at >= telemetry.recorded_at) return;

    const lastAlertAt = previous?.last_alert_at;
    // ミュート中は通知時刻を更新せず、解除後の最初の異常値で通知できるようにする
    const notify = shouldNotify(abnormalNow, previous, now) && !(await isMuted("environment", now));
    const startedAt = abnormalNow ? previous?.event_started_at ?? Date.parse(telemetry.recorded_at) : undefined;
    const event = startedAt === undefined ? {} : { event_started_at: startedAt };
    const next: AlertState & { pk: string; sk: string } = {
      ...event,
      ...key,
      is_abnormal: abnormalNow,
      evaluated_at: telemetry.recorded_at,
      ...(notify ? { last_alert_at: now } : lastAlertAt === undefined ? {} : { last_alert_at: lastAlertAt }),
    };
    try {
      await ddb.send(new PutCommand({
        TableName: requireTableName(),
        Item: next,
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

    await recordEnvironmentEvent(previous?.event_started_at, startedAt, telemetry);
    if (!notify || startedAt === undefined) return;
    try {
      await pushAlert("environment", environmentMessage(telemetry), eventUrl("environment", startedAt));
    } catch (error) {
      try {
        await ddb.send(new PutCommand({
          TableName: requireTableName(),
          Item: {
            ...key,
            ...event,
            is_abnormal: previous?.is_abnormal ?? false,
            evaluated_at: telemetry.recorded_at,
            ...(lastAlertAt === undefined ? {} : { last_alert_at: lastAlertAt }),
          },
          ConditionExpression: "#evaluated = :current",
          ExpressionAttributeNames: { "#evaluated": "evaluated_at" },
          ExpressionAttributeValues: { ":current": telemetry.recorded_at },
        }));
      } catch (rollbackError) {
        console.error("Could not release failed LINE alert reservation", rollbackError);
      }
      throw error;
    }
    return;
  }
  throw new Error("Alert state changed repeatedly during update");
}

async function saveTelemetry(value: unknown): Promise<void> {
  const telemetry = parseTelemetry(value);
  if (!telemetry) throw new Error("Invalid telemetry event");
  await recordHeartbeat("sensor", Date.now());
  const key = {
    pk: "READINGS",
    sk: `R#${telemetry.recorded_at}#${telemetry.event_id}`,
  };
  try {
    await ddb.send(new PutCommand({
      TableName: requireTableName(),
      Item: {
        ...key,
        id: telemetry.event_id,
        event_id: telemetry.event_id,
        ...(telemetry.temp_c === undefined ? {} : { temp_c: telemetry.temp_c }),
        ...(telemetry.humidity === undefined ? {} : { humidity: telemetry.humidity }),
        ...(telemetry.battery === undefined ? {} : { battery: telemetry.battery }),
        recorded_at: `${telemetry.recorded_at.slice(0, 19)}+00:00`,
      },
      ConditionExpression: "attribute_not_exists(#pk) AND attribute_not_exists(#sk)",
      ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk" },
    }));
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
  await saveLatest(telemetry);
  if (telemetry.temp_c !== undefined || telemetry.humidity !== undefined) await evaluateAndNotify(telemetry);
  if (telemetry.battery !== undefined) await evaluateBattery(telemetry.battery, telemetry.recorded_at);
}

// 項目ごとの最新値を 1 項目に保持し、API が履歴を遡らずに GetItem 1 回で返せるようにする
async function saveLatest(telemetry: Telemetry & { recorded_at: string }): Promise<void> {
  const recordedAt = `${telemetry.recorded_at.slice(0, 19)}+00:00`;
  const sets = ["#recorded = :recorded"];
  const names: Record<string, string> = { "#recorded": "recorded_at" };
  const values: Record<string, unknown> = { ":recorded": recordedAt };
  for (const field of ["temp_c", "humidity", "battery"] as const) {
    if (telemetry[field] === undefined) continue;
    sets.push(`#${field} = :${field}`, `#${field}_at = :recorded`);
    names[`#${field}`] = field;
    names[`#${field}_at`] = `${field}_recorded_at`;
    values[`:${field}`] = telemetry[field];
  }
  try {
    await ddb.send(new UpdateCommand({
      TableName: requireTableName(),
      Key: { pk: "STATE", sk: "LATEST" },
      UpdateExpression: `SET ${sets.join(", ")}`,
      ConditionExpression: "attribute_not_exists(#recorded) OR #recorded <= :recorded",
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }));
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}

async function saveState(value: unknown): Promise<void> {
  if (!value || typeof value !== "object") throw new Error("Invalid device state event");
  const state = value as Record<string, unknown>;
  const recordedAt = typeof state.observed_at === "string" ? normalizeRecordedAt(state.observed_at) : null;
  if (
    recordedAt === null ||
    typeof state.event_id !== "string" ||
    typeof state.is_light_on !== "boolean" ||
    typeof state.is_heater_on !== "boolean"
  ) throw new Error("Invalid device state event");
  await recordHeartbeat("controller", Date.now());

  try {
    await ddb.send(new PutCommand({
      TableName: requireTableName(),
      Item: {
        pk: "STATE",
        sk: "DEVICE",
        is_light_on: state.is_light_on,
        is_heater_on: state.is_heater_on,
        reported_at: `${recordedAt.slice(0, 19)}+00:00`,
        event_id: state.event_id,
      },
      ConditionExpression: "attribute_not_exists(#reported) OR #reported < :reported",
      ExpressionAttributeNames: { "#reported": "reported_at" },
      ExpressionAttributeValues: { ":reported": `${recordedAt.slice(0, 19)}+00:00` },
    }));
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}

export function reportedTimestamp(metadata: unknown): number | null {
  const reported = (metadata as { reported?: Record<string, { timestamp?: unknown }> } | undefined)?.reported;
  const seconds = Object.values(reported ?? {})
    .map((field) => field?.timestamp)
    .filter((timestamp): timestamp is number => Number.isInteger(timestamp));
  return seconds.length === 0 ? null : Math.max(...seconds) * 1000;
}

async function saveShadow(value: unknown): Promise<void> {
  if (!value || typeof value !== "object") throw new Error("Invalid shadow document");
  const document = value as Record<string, unknown>;
  const current = document.current as Record<string, unknown> | undefined;
  const state = current?.state as Record<string, unknown> | undefined;
  const desired = state?.desired as Record<string, unknown> | undefined;
  const reported = state?.reported as Record<string, unknown> | undefined;
  const version = current?.version;
  const timestamp = document.timestamp;
  if (!Number.isInteger(version) || !Number.isInteger(timestamp)) throw new Error("Invalid shadow document");

  const fields = [
    desired?.is_light_on,
    desired?.is_heater_on,
    reported?.is_light_on,
    reported?.is_heater_on,
  ];
  if (fields.some((field) => field !== undefined && typeof field !== "boolean")) {
    throw new Error("Invalid shadow state values");
  }
  // Lambda が desired を書いても届いた扱いにしないよう、機器が更新する reported の時刻だけを見る
  const reportedAt = reportedTimestamp(current?.metadata);
  if (reportedAt !== null) await recordHeartbeat("controller", reportedAt);
  try {
    await ddb.send(new PutCommand({
      TableName: requireTableName(),
      Item: {
        pk: "SHADOW",
        sk: "DEVICE",
        version,
        desired_light: desired?.is_light_on ?? null,
        desired_heater: desired?.is_heater_on ?? null,
        reported_light: reported?.is_light_on ?? null,
        reported_heater: reported?.is_heater_on ?? null,
        updated_at: new Date(Number(timestamp) * 1000).toISOString(),
      },
      ConditionExpression: "attribute_not_exists(#version) OR #version < :version",
      ExpressionAttributeNames: { "#version": "version" },
      ExpressionAttributeValues: { ":version": version },
    }));
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}

export async function handler(event: IoTEvent | Record<string, unknown>): Promise<{ status: string }> {
  const value = event as Record<string, unknown>;
  // BLE の受信内容によって、温湿度だけ・電池残量だけのテレメトリも届く
  const hasReading = "temp_c" in value || "humidity" in value || "battery" in value;
  if ("event_id" in value && hasReading) {
    await saveTelemetry(value);
  } else if ("event_id" in value && "is_light_on" in value && "is_heater_on" in value) {
    await saveState(value);
  } else if ("current" in value && "timestamp" in value) {
    await saveShadow(value);
  } else {
    throw new Error("Unsupported IoT rule event");
  }
  return { status: "ok" };
}

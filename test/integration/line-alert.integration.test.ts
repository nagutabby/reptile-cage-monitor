import { PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMonitorTable } from "./helpers";

const TABLE_NAME = "integration-alert-data";
const LINE_TOKEN = "integration-line-token";
const LINE_TO = "integration-line-destination";
const ALERT_KEY = { pk: "ALERT", sk: "ENVIRONMENT" };
const RESEND_MS = 2 * 60 * 60 * 1000;
const BATTERY_KEY = { pk: "ALERT", sk: "BATTERY" };
const DAY_MS = 24 * 60 * 60 * 1000;

type Ingest = typeof import("../../lambda/ingest");
type Database = typeof import("../../lambda/database");
let ingest: Ingest;
let ddb: Database["ddb"];
let lineRequests: Array<{ url: string; init: RequestInit }>;
let lineStatus = 200;

// イベントごとに observed_at を進める。ingest は評価済みより古い observed_at を無視するため
let tick = 0;
const BASE_MS = Date.now();
const event = (tempC: number, humidity = 60) => ({
  event_id: `e-${tick}`,
  observed_at: new Date(BASE_MS + 1_000 * ++tick).toISOString(),
  temp_c: tempC,
  humidity,
});

// 温湿度を含まない、電池残量だけの受信
const batteryEvent = (battery: number) => ({
  event_id: `b-${tick}`,
  observed_at: new Date(BASE_MS + 1_000 * ++tick).toISOString(),
  battery,
});

const batteryState = async () => (await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: BATTERY_KEY }))).Item;

const alertState = async () => (await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: ALERT_KEY }))).Item;

beforeAll(async () => {
  process.env.TABLE_NAME = TABLE_NAME;
  process.env.LINE_TOKEN_PARAMETER = "/integration/line/token";
  process.env.LINE_TO_ID_PARAMETER = "/integration/line/to";
  process.env.DASHBOARD_URL = "https://monitor.example.com";
  ingest = await import("../../lambda/ingest");
  ({ ddb } = await import("../../lambda/database"));

  await createMonitorTable(TABLE_NAME);
  const ssm = new SSMClient({});
  for (const [name, value] of [[process.env.LINE_TOKEN_PARAMETER, LINE_TOKEN], [process.env.LINE_TO_ID_PARAMETER, LINE_TO]]) {
    await ssm.send(new PutParameterCommand({ Name: name, Value: value, Type: "SecureString" }));
  }

  // LINE の API だけを差し替える。AWS SDK は fetch を使わないので、エミュレータとの通信には影響しない
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.line.me/")) return realFetch(input, init);
    lineRequests.push({ url, init: init ?? {} });
    return new Response("{}", { status: lineStatus });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  lineRequests = [];
  lineStatus = 200;
  await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: ALERT_KEY }));
  await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { pk: "MUTE", sk: "environment" } }));
  await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: BATTERY_KEY }));
  await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { pk: "MUTE", sk: "battery" } }));
});

describe("LINE alerts against AWS Emulator", () => {
  it("sends one push with the SSM credentials on the first abnormal reading", async () => {
    await ingest.handler(event(35));

    expect(lineRequests).toHaveLength(1);
    const [{ url, init }] = lineRequests;
    expect(url).toBe("https://api.line.me/v2/bot/message/push");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${LINE_TOKEN}`);
    const body = JSON.parse(init.body as string);
    expect(body.to).toBe(LINE_TO);
    expect(body.messages[0].altText).toContain("温度: 35.0C");

    expect(await alertState()).toMatchObject({ is_abnormal: true });
    expect((await alertState())?.last_alert_at).toBeGreaterThan(Date.now() - 60_000);
  });

  it("does not notify for readings inside the limits", async () => {
    await ingest.handler(event(27, 50));

    expect(lineRequests).toHaveLength(0);
    expect(await alertState()).toMatchObject({ is_abnormal: false });
  });

  it("suppresses repeats within two hours and resends after that", async () => {
    await ingest.handler(event(35));
    const firstAlertAt = (await alertState())?.last_alert_at as number;
    await ingest.handler(event(36));
    expect(lineRequests).toHaveLength(1);
    expect((await alertState())?.last_alert_at).toBe(firstAlertAt);

    // 前回の通知を 2 時間前にずらす
    await ddb.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: { ...(await alertState()), last_alert_at: Date.now() - RESEND_MS - 1_000 },
    }));
    await ingest.handler(event(37));
    expect(lineRequests).toHaveLength(2);
    expect((await alertState())?.last_alert_at).toBeGreaterThan(firstAlertAt);
  });

  it("keeps suppressing just inside the two-hour window", async () => {
    await ingest.handler(event(35));
    await ddb.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: { ...(await alertState()), last_alert_at: Date.now() - RESEND_MS + 30_000 },
    }));

    await ingest.handler(event(36));
    expect(lineRequests).toHaveLength(1);
  });

  it("notifies again right away when a recovered environment turns abnormal again", async () => {
    await ingest.handler(event(35));
    await ingest.handler(event(27, 50));
    expect(await alertState()).toMatchObject({ is_abnormal: false });
    await ingest.handler(event(35));

    expect(lineRequests).toHaveLength(2);
  });

  it("records one event per episode and links to it from the message", async () => {
    const { listEvents } = await import("../../lambda/events");
    const first = event(35);
    await ingest.handler(first);
    await ingest.handler(event(36));
    const startedAt = Date.parse(`${first.observed_at.slice(0, 19)}Z`);
    const id = `${startedAt}-environment`;
    const newest = async () => (await listEvents(1))[0];
    expect(await newest()).toMatchObject({ id, temp_c: 35, humidity: 60 });
    expect((await newest()).ended_at).toBeUndefined();

    const message = JSON.parse(lineRequests[0].init.body as string).messages[0];
    expect(message.contents.footer.contents[0].action).toEqual({
      type: "uri", label: "Webで確認", uri: `https://monitor.example.com/?event=${id}`,
    });

    const recovered = event(27, 50);
    await ingest.handler(recovered);
    expect((await newest()).ended_at).toBe(Date.parse(`${recovered.observed_at.slice(0, 19)}Z`));
  });

  it("alerts on humidity alone", async () => {
    await ingest.handler(event(27, 95));

    expect(lineRequests).toHaveLength(1);
    expect(JSON.parse(lineRequests[0].init.body as string).messages[0].altText).toContain("湿度: 95%");
  });

  it("sends nothing while muted and notifies again once the mute has expired", async () => {
    const { mute } = await import("../../lambda/mute");
    await mute("environment", 1, Date.now());
    await ingest.handler(event(35));
    expect(lineRequests).toHaveLength(0);
    expect(await alertState()).toMatchObject({ is_abnormal: true });

    await mute("environment", 1, Date.now() + 1);
    await ddb.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: { pk: "MUTE", sk: "environment", muted_until: Date.now() - 1, pressed_at: 0 },
    }));
    await ingest.handler(event(36));
    expect(lineRequests).toHaveLength(1);
  });

  it("ignores a reading older than the one already evaluated", async () => {
    const newer = event(27, 50);
    const older = event(35);
    await ingest.handler(newer);
    // older は newer より前の observed_at を持つ
    await ingest.handler({ ...older, observed_at: new Date(Date.parse(newer.observed_at) - 5_000).toISOString() });

    expect(lineRequests).toHaveLength(0);
    expect(await alertState()).toMatchObject({ is_abnormal: false, evaluated_at: expect.any(String) });
  });

  it("releases the reservation when LINE fails so the next reading notifies", async () => {
    lineStatus = 500;
    await expect(ingest.handler(event(35))).rejects.toThrow("LINE push failed with status 500");
    expect(lineRequests).toHaveLength(1);
    const afterFailure = await alertState();
    expect(afterFailure).toMatchObject({ is_abnormal: false });
    expect(afterFailure?.last_alert_at).toBeUndefined();

    lineStatus = 200;
    await ingest.handler(event(35));
    expect(lineRequests).toHaveLength(2);
    expect(await alertState()).toMatchObject({ is_abnormal: true });
  });

  it("restores the previous alert time when a resend fails", async () => {
    await ingest.handler(event(35));
    const previous = await alertState();
    await ddb.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: { ...previous, last_alert_at: Date.now() - RESEND_MS - 1_000 },
    }));
    const staleAlertAt = (await alertState())?.last_alert_at;

    lineStatus = 500;
    await expect(ingest.handler(event(36))).rejects.toThrow("LINE push failed");

    expect(await alertState()).toMatchObject({ is_abnormal: true, last_alert_at: staleAlertAt });
  });

  it("sends a single push when several abnormal readings arrive at the same time", async () => {
    const results = await Promise.allSettled([event(35), event(36), event(37)].map((value) => ingest.handler(value)));

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(lineRequests).toHaveLength(1);
  });
});

describe("LINE battery alerts against AWS Emulator", () => {
  it("notifies once at 20% and again after a day while still low", async () => {
    await ingest.handler(batteryEvent(21));
    expect(lineRequests).toHaveLength(0);
    await ingest.handler(batteryEvent(20));
    await ingest.handler(batteryEvent(19));
    expect(lineRequests).toHaveLength(1);
    const message = JSON.parse(lineRequests[0].init.body as string).messages[0];
    expect(message.altText).toContain("温湿度計の電池残量: 20%");
    expect(message.contents.footer.contents[0].action.uri).toBe("https://monitor.example.com");

    await ddb.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: { ...(await batteryState()), last_alert_at: Date.now() - DAY_MS - 1_000 },
    }));
    await ingest.handler(batteryEvent(25));
    expect(lineRequests).toHaveLength(2);
  });

  it("notifies right away when a replaced battery runs low again", async () => {
    await ingest.handler(batteryEvent(15));
    await ingest.handler(batteryEvent(100));
    expect(await batteryState()).toMatchObject({ is_low: false });
    await ingest.handler(batteryEvent(15));
    expect(lineRequests).toHaveLength(2);
  });

  it("sends nothing while muted", async () => {
    const { mute } = await import("../../lambda/mute");
    await mute("battery", 1, Date.now());
    await ingest.handler(batteryEvent(10));
    expect(lineRequests).toHaveLength(0);
    expect(await batteryState()).toMatchObject({ is_low: true });
  });

  it("retries on the next reading when LINE fails", async () => {
    lineStatus = 500;
    await expect(ingest.handler(batteryEvent(10))).rejects.toThrow("LINE push failed");
    expect((await batteryState())?.last_alert_at).toBeUndefined();

    lineStatus = 200;
    await ingest.handler(batteryEvent(10));
    expect(lineRequests).toHaveLength(2);
  });
});

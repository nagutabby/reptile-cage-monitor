import { PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMonitorTable } from "./helpers";

const TABLE_NAME = "integration-watchdog-data";
const MINUTE_MS = 60 * 1000;

let watchdog: typeof import("../../lambda/watchdog");
let ingest: typeof import("../../lambda/ingest");
let mute: typeof import("../../lambda/mute")["mute"];
let ddb: typeof import("../../lambda/database")["ddb"];
let messages: string[];
let lineStatus = 200;

const key = (sk: string, pk = "HEARTBEAT") => ({ pk, sk });
const get = async (sk: string) => (await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: key(sk) }))).Item;
const put = (sk: string, item: Record<string, unknown>) =>
  ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: { ...key(sk), ...item } }));
const ago = (minutes: number) => Date.now() - minutes * MINUTE_MS;

beforeAll(async () => {
  process.env.TABLE_NAME = TABLE_NAME;
  process.env.LINE_TOKEN_PARAMETER = "/integration/watchdog/token";
  process.env.LINE_TO_ID_PARAMETER = "/integration/watchdog/to";
  watchdog = await import("../../lambda/watchdog");
  ingest = await import("../../lambda/ingest");
  ({ mute } = await import("../../lambda/mute"));
  ({ ddb } = await import("../../lambda/database"));

  await createMonitorTable(TABLE_NAME);
  const ssm = new SSMClient({});
  for (const Name of [process.env.LINE_TOKEN_PARAMETER, process.env.LINE_TO_ID_PARAMETER]) {
    await ssm.send(new PutParameterCommand({ Name, Value: "value", Type: "SecureString", Overwrite: true }));
  }

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.line.me/")) return realFetch(input, init);
    messages.push(JSON.parse(init?.body as string).messages[0].altText);
    return new Response("{}", { status: lineStatus });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  messages = [];
  lineStatus = 200;
  for (const device of ["sensor", "controller"]) {
    await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: key(device) }));
    await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: key(`offline-${device}`, "MUTE") }));
  }
});

describe("device watchdog against AWS Emulator", () => {
  it("starts counting without alerting when nothing has been received yet", async () => {
    await watchdog.handler();

    expect(messages).toHaveLength(0);
    expect((await get("sensor"))?.watched_since).toBeGreaterThan(ago(1));
  });

  it("alerts for a device that never sent anything once 30 minutes have passed", async () => {
    await put("sensor", { watched_since: ago(31) });
    await put("controller", { received_at: ago(1) });
    await watchdog.handler();

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("センサー(M5Stack)");
    expect(messages[0]).toContain("最終受信: 記録なし");
  });

  it("alerts only after 30 minutes without data", async () => {
    await put("sensor", { received_at: ago(29) });
    await put("controller", { received_at: ago(30) });
    await watchdog.handler();

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("コントローラー(M5Stack)");
  });

  it("does not repeat the same alert within two hours, even after a recovery", async () => {
    await put("controller", { received_at: ago(1) });
    await put("sensor", { received_at: ago(40), last_alert_at: ago(119) });
    await watchdog.handler();
    expect(messages).toHaveLength(0);

    await put("sensor", { received_at: ago(40), last_alert_at: ago(120) });
    await watchdog.handler();
    await watchdog.handler();
    expect(messages).toHaveLength(1);
  });

  it("stays quiet for a muted device but still reports the other one", async () => {
    await put("sensor", { received_at: ago(40) });
    await put("controller", { received_at: ago(40) });
    await mute("offline-sensor", 3, Date.now());
    await watchdog.handler();

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("コントローラー");
  });

  it("records the outage even while muted and closes it when data returns", async () => {
    const { getEvent } = await import("../../lambda/events");
    const { recordHeartbeat } = await import("../../lambda/heartbeat");
    const lastSeen = ago(45);
    await put("sensor", { received_at: lastSeen });
    await put("controller", { received_at: ago(1) });
    await mute("offline-sensor", 1, Date.now());
    await watchdog.handler();
    await watchdog.handler();

    const id = `${lastSeen}-offline-sensor`;
    expect(messages).toHaveLength(0);
    expect(await getEvent(id)).toMatchObject({ type: "offline-sensor", started_at: lastSeen });
    expect((await getEvent(id))?.ended_at).toBeUndefined();

    const back = Date.now();
    await recordHeartbeat("sensor", back);
    await recordHeartbeat("sensor", back + MINUTE_MS);
    expect((await getEvent(id))?.ended_at).toBe(back);
  });

  it("releases the reservation when LINE fails so the next check resends", async () => {
    await put("controller", { received_at: ago(1) });
    await put("sensor", { received_at: ago(40) });
    lineStatus = 500;
    await expect(watchdog.handler()).rejects.toThrow("LINE push failed with status 500");
    expect((await get("sensor"))?.last_alert_at).toBeUndefined();

    lineStatus = 200;
    await watchdog.handler();
    expect(messages).toHaveLength(2);
  });

  it("records the sensor from telemetry and the controller from reported shadow updates only", async () => {
    const observedAt = new Date().toISOString();
    await ingest.handler({ event_id: "hb-1", observed_at: observedAt, temp_c: 27, humidity: 50 });
    expect((await get("sensor"))?.received_at).toBeGreaterThan(ago(1));

    const reportedAt = Math.floor(ago(45) / 1000);
    const document = (version: number) => ({
      timestamp: Math.floor(Date.now() / 1000),
      current: {
        version,
        state: { desired: { is_light_on: true }, reported: { is_light_on: true } },
        metadata: {
          desired: { is_light_on: { timestamp: Math.floor(Date.now() / 1000) } },
          reported: { is_light_on: { timestamp: reportedAt } },
        },
      },
    });
    await ingest.handler(document(1));
    await ingest.handler(document(2));

    expect((await get("controller"))?.received_at).toBe(reportedAt * 1000);
  });
});

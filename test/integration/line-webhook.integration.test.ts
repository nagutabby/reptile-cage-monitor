import { createHmac } from "node:crypto";
import { PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DeleteCommand, GetCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMonitorTable } from "./helpers";

const TABLE_NAME = "integration-webhook-data";
const SECRET = "integration-channel-secret";
const OWNER = "U-owner";
const DAY_MS = 24 * 60 * 60 * 1000;
const PRESSED_AT = Date.now();

let webhook: typeof import("../../lambda/line-webhook");
let ddb: typeof import("../../lambda/database")["ddb"];
let replies: Array<{ replyToken: string; messages: Array<{ text: string }> }>;
let replyStatus = 200;

const postback = (data: string, overrides: Record<string, unknown> = {}) => ({
  type: "postback",
  timestamp: PRESSED_AT,
  replyToken: "reply-token",
  source: { type: "user", userId: OWNER },
  postback: { data },
  ...overrides,
});

function request(events: unknown[], secret = SECRET): APIGatewayProxyEventV2 {
  const body = JSON.stringify({ destination: "bot", events });
  return {
    body,
    isBase64Encoded: false,
    headers: { "x-line-signature": createHmac("sha256", secret).update(body).digest("base64") },
  } as unknown as APIGatewayProxyEventV2;
}

const muteItem = async (type: string) =>
  (await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { pk: "MUTE", sk: type } }))).Item;

beforeAll(async () => {
  process.env.TABLE_NAME = TABLE_NAME;
  process.env.LINE_TOKEN_PARAMETER = "/integration/webhook/token";
  process.env.LINE_TO_ID_PARAMETER = "/integration/webhook/to";
  process.env.LINE_CHANNEL_SECRET_PARAMETER = "/integration/webhook/secret";
  webhook = await import("../../lambda/line-webhook");
  ({ ddb } = await import("../../lambda/database"));

  await createMonitorTable(TABLE_NAME);
  const ssm = new SSMClient({});
  for (const [Name, Value] of [
    [process.env.LINE_TOKEN_PARAMETER, "token"],
    [process.env.LINE_TO_ID_PARAMETER, OWNER],
    [process.env.LINE_CHANNEL_SECRET_PARAMETER, SECRET],
  ]) {
    await ssm.send(new PutParameterCommand({ Name, Value, Type: "SecureString", Overwrite: true }));
  }

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.line.me/")) return realFetch(input, init);
    expect(url).toBe("https://api.line.me/v2/bot/message/reply");
    replies.push(JSON.parse(init?.body as string));
    return new Response("{}", { status: replyStatus });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  replies = [];
  replyStatus = 200;
  await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { pk: "MUTE", sk: "environment" } }));
});

describe("LINE webhook against AWS Emulator", () => {
  it("mutes the pressed type for the chosen days and replies", async () => {
    const response = await webhook.handler(request([postback("action=mute&type=environment&days=3")]));

    expect(response.statusCode).toBe(200);
    expect((await muteItem("environment"))?.muted_until).toBe(PRESSED_AT + 3 * DAY_MS);
    expect(await muteItem("offline-sensor")).toBeUndefined();
    expect(replies).toHaveLength(1);
    expect(replies[0].replyToken).toBe("reply-token");
    expect(replies[0].messages[0].text).toContain("「温湿度の異常」の通知を3日間ミュートしました");
  });

  it("lets a later press replace the mute and ignores an older redelivery", async () => {
    await webhook.handler(request([postback("action=mute&type=environment&days=5")]));
    await webhook.handler(request([postback("action=mute&type=environment&days=1", { timestamp: PRESSED_AT + 1 })]));
    await webhook.handler(request([postback("action=mute&type=environment&days=5")]));

    expect((await muteItem("environment"))?.muted_until).toBe(PRESSED_AT + 1 + DAY_MS);
    expect(replies).toHaveLength(2);
  });

  it("rejects a request signed with another secret", async () => {
    const response = await webhook.handler(request([postback("action=mute&type=environment&days=1")], "wrong"));

    expect(response.statusCode).toBe(401);
    expect(await muteItem("environment")).toBeUndefined();
    expect(replies).toHaveLength(0);
  });

  it("ignores other senders and values that are not offered by the buttons", async () => {
    await webhook.handler(request([
      postback("action=mute&type=environment&days=1", { source: { type: "user", userId: "U-other" } }),
      postback("action=mute&type=environment&days=30"),
      postback("action=mute&type=toString&days=1"),
      { type: "message", timestamp: PRESSED_AT },
    ]));

    expect(await muteItem("environment")).toBeUndefined();
    expect(replies).toHaveLength(0);
  });

  it("answers the console verification request and keeps the mute when the reply fails", async () => {
    expect((await webhook.handler(request([]))).statusCode).toBe(200);

    replyStatus = 400;
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    const response = await webhook.handler(request([postback("action=mute&type=environment&days=1")]));
    expect(response.statusCode).toBe(200);
    expect(await muteItem("environment")).toBeDefined();
  });
});

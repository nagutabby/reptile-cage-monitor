import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { ALERT_TYPES, MUTE_DAYS, type AlertType } from "./mute";

const ssm = new SSMClient({ region: process.env.AWS_REGION });

let lineConfig: { token: string; to: string } | undefined;
let channelSecret: string | undefined;

async function parameter(environmentName: string): Promise<string> {
  const name = process.env[environmentName];
  if (!name) throw new Error(`Missing environment variable: ${environmentName}`);
  const response = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  const value = response.Parameter?.Value;
  if (!value) throw new Error("LINE notification settings are missing");
  return value;
}

export async function getLineConfig(): Promise<{ token: string; to: string }> {
  if (lineConfig) return lineConfig;
  const [token, to] = await Promise.all([parameter("LINE_TOKEN_PARAMETER"), parameter("LINE_TO_ID_PARAMETER")]);
  lineConfig = { token, to };
  return lineConfig;
}

export async function getChannelSecret(): Promise<string> {
  channelSecret ??= await parameter("LINE_CHANNEL_SECRET_PARAMETER");
  return channelSecret;
}

export function formatJst(time: number): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(new Date(time));
}

/** 本文の下に、その種類の通知をミュートするボタンを並べたメッセージ */
export function alertMessage(type: AlertType, text: string, link?: string) {
  return {
    type: "flex",
    altText: text.slice(0, 400),
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        contents: [{ type: "text", text, wrap: true, size: "sm" }],
      },
      footer: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          ...(link ? [{ type: "button", style: "primary", height: "sm", action: { type: "uri", label: "Webで確認", uri: link } }] : []),
          { type: "text", text: `「${ALERT_TYPES[type]}」の通知をミュート`, wrap: true, size: "xs", color: "#888888" },
          {
            type: "box",
            layout: "horizontal",
            spacing: "sm",
            contents: MUTE_DAYS.map((days) => ({
              type: "button",
              style: "secondary",
              height: "sm",
              action: {
                type: "postback",
                label: `${days}日`,
                data: new URLSearchParams({ action: "mute", type, days: String(days) }).toString(),
                displayText: `「${ALERT_TYPES[type]}」を${days}日ミュート`,
              },
            })),
          },
        ],
      },
    },
  };
}

async function send(endpoint: "push" | "reply", body: (to: string) => object): Promise<void> {
  const config = await getLineConfig();
  const response = await fetch(`https://api.line.me/v2/bot/message/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body(config.to)),
  });
  if (!response.ok) throw new Error(`LINE ${endpoint} failed with status ${response.status}`);
}

export async function pushAlert(type: AlertType, text: string, link?: string): Promise<void> {
  await send("push", (to) => ({ to, messages: [alertMessage(type, text, link)] }));
}

export async function replyText(replyToken: string, text: string): Promise<void> {
  await send("reply", () => ({ replyToken, messages: [{ type: "text", text }] }));
}

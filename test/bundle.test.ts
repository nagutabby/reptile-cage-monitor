import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ReptileCageMonitorStack } from "../lib/reptile-cage-monitor-stack";

// デプロイされるバンドル(esbuildが出力するCommonJS)そのものを読み込んで確認する。
// ソースを直接importするテストでは、ESM専用の依存やバンドル時の問題を検出できない。
// バンドルに含まれない @aws-sdk/* を解決できるように、出力先はプロジェクト内に置く。
const cacheRoot = resolve(__dirname, "../node_modules/.cache");
let outdir: string;
const handlers = new Map<string, unknown>();

type ApiHandler = (event: APIGatewayProxyEventV2, context: object) => Promise<APIGatewayProxyStructuredResultV2>;

beforeAll(() => {
  mkdirSync(cacheRoot, { recursive: true });
  outdir = mkdtempSync(join(cacheRoot, "bundle-test-"));
  const app = new App({ outdir });
  const stack = new ReptileCageMonitorStack(app, "ReptileCageMonitor", {
    env: { account: "111111111111", region: "ap-northeast-1" },
    cognitoDomainPrefix: "reptile-cage-monitor-review",
    iotEndpoint: "example-ats.iot.ap-northeast-1.amazonaws.com",
  });
  const functions = Template.fromStack(stack).findResources("AWS::Lambda::Function");
  app.synth();

  const load = createRequire(__filename);
  const assets = new Set(readdirSync(outdir));
  for (const [logicalId, resource] of Object.entries(functions)) {
    const { S3Key } = resource.Properties.Code as { S3Key?: string };
    const directory = `asset.${S3Key?.replace(/\.zip$/, "")}`;
    // BucketDeploymentなどCDK内蔵のPython関数は対象外
    if (!String(resource.Properties.Runtime).startsWith("nodejs") || !assets.has(directory)) continue;
    handlers.set(logicalId.replace(/[0-9A-F]{8}$/, ""), load(join(outdir, directory, "index.js")).handler);
  }
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(outdir, { recursive: true, force: true });
});

function request(method: string, path: string, body?: string): APIGatewayProxyEventV2 {
  const [rawPath, rawQueryString = ""] = path.split("?");
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath,
    rawQueryString,
    headers: { "content-type": "application/json", host: "example.com" },
    requestContext: { domainName: "example.com", http: { method, path: rawPath, sourceIp: "127.0.0.1" } },
    ...(body === undefined ? {} : { body: Buffer.from(body).toString("base64") }),
    isBase64Encoded: body !== undefined,
  } as unknown as APIGatewayProxyEventV2;
}

const invokeApi = (event: APIGatewayProxyEventV2) => (handlers.get("ApiFunction") as ApiHandler)(event, {});

describe("bundled Lambda functions", () => {
  it("loads every function and exposes a handler", () => {
    expect([...handlers.keys()].sort()).toEqual(expect.arrayContaining(["ApiFunction", "Ingest", "ViewerSession"]));
    expect(handlers.size).toBeGreaterThanOrEqual(7);
    for (const [name, handler] of handlers) expect(handler, name).toBeTypeOf("function");
  });

  it("serves API Gateway events through the bundled Hono adapter", async () => {
    const health = await invokeApi(request("GET", "/healthz"));
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body!)).toEqual({ status: "ok" });

    const invalidQuery = await invokeApi(request("GET", "/api/readings?minutes=1"));
    expect(invalidQuery.statusCode).toBe(400);
    expect(JSON.parse(invalidQuery.body!)).toEqual({ error: "minutes must be between 30 and 4320" });

    expect((await invokeApi(request("GET", "/unknown"))).statusCode).toBe(404);
  });

  it("decodes a base64 request body and keeps response headers", async () => {
    const invalidJson = await invokeApi(request("POST", "/control/air-conditioner", "{"));
    expect(JSON.parse(invalidJson.body!)).toEqual({ error: "invalid JSON body" });
    const invalidSettings = await invokeApi(request("POST", "/control/air-conditioner", "{}"));
    expect(JSON.parse(invalidSettings.body!)).toEqual({ error: "invalid air-conditioner settings" });

    vi.stubEnv("IOT_ENDPOINT", "example-ats.iot.ap-northeast-1.amazonaws.com");
    vi.stubEnv("IDENTITY_POOL_ID", "ap-northeast-1:identity-pool");
    vi.stubEnv("USER_POOL_ID", "ap-northeast-1_user-pool");
    vi.stubEnv("ASTRO_CLIENT_ID", "public-client");
    vi.stubEnv("COGNITO_DOMAIN", "login.example.com");
    const config = await invokeApi(request("GET", "/api/config"));
    expect(config.statusCode).toBe(200);
    expect(config.headers?.["cache-control"]).toBe("public, max-age=300");
    expect(JSON.parse(config.body!)).toMatchObject({ clientId: "public-client" });
  });
});

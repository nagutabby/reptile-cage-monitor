import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLiveClient } from "../frontend/site/src/live/load-live-client";

interface FakeScript {
  src: string;
  onload?: () => void;
  onerror?: () => void;
  remove: () => void;
}

let scripts: FakeScript[];
let page: { ReptileLive?: unknown };

beforeEach(() => {
  vi.useFakeTimers();
  scripts = [];
  page = {};
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", {
    createElement: () => ({ src: "", remove: vi.fn() }),
    head: { append: (script: FakeScript) => scripts.push(script) },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("live client loader", () => {
  it("resolves only after the bundle has loaded", async () => {
    const resolved = vi.fn();
    void loadLiveClient().then(resolved);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(resolved).not.toHaveBeenCalled();
    expect(scripts.map((script) => script.src)).toEqual(["/live-client.bundle.js"]);

    const client = { start: vi.fn() };
    page.ReptileLive = client;
    scripts[0].onload!();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toHaveBeenCalledWith(client);
  });

  it("loads the bundle again after a failure", async () => {
    const loaded = loadLiveClient();
    scripts[0].onerror!();
    expect(scripts[0].remove).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scripts).toHaveLength(2);

    // 読み込めても中身が実行できていなければ、もう一度読み込む
    scripts[1].onload!();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scripts).toHaveLength(3);

    const client = { start: vi.fn() };
    page.ReptileLive = client;
    scripts[2].onload!();
    await expect(loaded).resolves.toBe(client);
  });
});

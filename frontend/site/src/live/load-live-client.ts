import type { LiveClientConfig } from "./live-client";

export interface LiveClient {
  start: (config: LiveClientConfig) => Promise<void>;
}

declare global {
  interface Window {
    ReptileLive?: LiveClient;
  }
}

const RETRY_MS = 5_000;

// ライブ受信のバンドルは別ファイルなので、読み込みが終わってから使う。失敗したら読み込み直す
export function loadLiveClient(): Promise<LiveClient> {
  return new Promise((resolve) => {
    const load = () => {
      const script = document.createElement("script");
      const retry = () => {
        script.remove();
        setTimeout(load, RETRY_MS);
      };
      script.src = "/live-client.bundle.js";
      script.onload = () => (window.ReptileLive ? resolve(window.ReptileLive) : retry());
      script.onerror = retry;
      document.head.append(script);
    };
    load();
  });
}

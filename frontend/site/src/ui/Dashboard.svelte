<script lang="ts">
  import type { InferResponseType } from "hono/client";
  import { onMount, tick } from "svelte";
  import { apiClient } from "../api-client";
  import { EVENT_LABELS, eventWindow, formatDuration, formatPeriod } from "../event-view";
  import type { LiveClientConfig } from "../live/live-client";
  import EventList from "./EventList.svelte";
  import HistoryChart, { type Point } from "./HistoryChart.svelte";

  declare global {
    interface Window {
      ReptileLive?: {
        start: (config: LiveClientConfig) => Promise<void>;
      };
    }
  }

  type PublicConfig = InferResponseType<typeof apiClient.api.config.$get, 200>;
  type Reading = InferResponseType<typeof apiClient.api.readings.$get, 200>[number] & Point;
  type DeviceState = InferResponseType<typeof apiClient.api.device_state.$get, 200>;
  type LatestReading = InferResponseType<typeof apiClient.api.latest_reading.$get, 200>;
  type EventSummary = InferResponseType<typeof apiClient.api.events.$get, 200>[number];
  type Latest = { temp_c?: number; humidity?: number; battery?: number; observed_at: string };

  const rangeMin = 30;
  const rangeMax = 4320;
  const rangeStep = 30;
  const rangeDebounceMs = 500;
  const tempMin = 24;
  const tempMax = 32;
  const humidityMin = 30;
  const humidityMax = 70;
  let config = $state<PublicConfig | null>(null);
  let idToken = $state<string | null>(null);
  let email = $state<string | null>(null);
  let readings = $state<Reading[]>([]);
  let device = $state<DeviceState>({
    is_light_on: null,
    is_light_on_changed_at: null,
    is_heater_on: null,
    is_heater_on_changed_at: null,
  });
  let rangeMinutes = $state(360);
  let sliderMinutes = $state(360);
  let historyWindow = $state({ start: 0, end: 0 });
  let historyRequestId = 0;
  let rangeTimer: ReturnType<typeof setTimeout> | undefined;
  let latestTelemetry = $state<Latest | null>(null);
  let telemetryIsLive = $state(false);
  let message = $state("接続中…");
  let loadingHistory = $state(false);
  let events = $state<EventSummary[]>([]);
  // ?event=<id> で指定された記録。指定がなければ直近の履歴を表示する
  let focused = $state<EventSummary | null>(null);
  let focusError = $state("");

  let highlight = $derived(focused
    ? { start: Date.parse(focused.started_at), end: focused.ended_at === null ? historyWindow.end : Date.parse(focused.ended_at) }
    : undefined);

  // 異常の記録を表示中は、期間内の最小値と最大値を示す
  let focusedRange = $derived.by(() => {
    if (focused?.type !== "environment" || !highlight) return "";
    const { start, end } = highlight;
    // 終了時刻の値は復旧後の正常値なので、復旧した記録では含めない
    const ongoing = focused.ended_at === null;
    const rows = readings.filter((row) => {
      const time = Date.parse(row.recorded_at);
      return time >= start && (ongoing || time < end);
    });
    const range = (key: "temp_c" | "humidity", digits: number, unit: string) => {
      const values = rows.map((row) => row[key]).filter((value): value is number => typeof value === "number");
      return values.length ? `${Math.min(...values).toFixed(digits)}〜${Math.max(...values).toFixed(digits)}${unit}` : "--";
    };
    return `期間中の温度 ${range("temp_c", 1, "℃")} / 湿度 ${range("humidity", 0, "%")}`;
  });

  // スライダー操作が止まってから一定時間後にだけ履歴を取得する
  function onRangeInput() {
    clearTimeout(rangeTimer);
    rangeTimer = setTimeout(() => {
      if (focused) {
        focused = null;
        window.history.pushState({}, "", "/");
      }
      rangeMinutes = sliderMinutes;
      void loadHistory();
    }, rangeDebounceMs);
  }

  function formatObservedAt(value: string): string {
    return new Date(value).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
  }

  function tokenPayload(token: string): Record<string, unknown> | null {
    try {
      const encoded = token.split(".")[1];
      return JSON.parse(atob(encoded.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  function useSavedLogin() {
    const saved = sessionStorage.getItem("reptile-cage-monitor.idToken");
    if (!saved) return;
    const payload = tokenPayload(saved);
    if (!payload || Number(payload.exp) <= Date.now() / 1000) {
      sessionStorage.removeItem("reptile-cage-monitor.idToken");
      sessionStorage.removeItem("reptile-cage-monitor.email");
      return;
    }
    idToken = saved;
    email = typeof payload.email === "string" ? payload.email : sessionStorage.getItem("reptile-cage-monitor.email");
  }

  async function finishLogin() {
    if (!config || window.location.pathname !== "/oauth2callback") return;
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const returnedState = params.get("state");
    const savedState = sessionStorage.getItem("reptile-cage-monitor.oauthState");
    const verifier = sessionStorage.getItem("reptile-cage-monitor.pkceVerifier");
    if (!code || !returnedState || !savedState || returnedState !== savedState || !verifier) {
      message = params.get("error_description") ?? "ログインの確認に失敗しました。もう一度ログインしてください。";
      return;
    }
    message = "ログインを確認しています…";
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: config.clientId,
      code,
      redirect_uri: `${window.location.origin}/oauth2callback`,
      code_verifier: verifier,
    });
    const response = await fetch(`https://${config.cognitoDomain}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!response.ok) throw new Error(`トークン交換に失敗しました (${response.status})`);
    const tokens = await response.json() as { id_token?: string };
    if (!tokens.id_token) throw new Error("CognitoからIDトークンが返りませんでした");
    const payload = tokenPayload(tokens.id_token);
    if (!payload || Number(payload.exp) <= Date.now() / 1000) throw new Error("IDトークンの有効期限を確認できません");
    idToken = tokens.id_token;
    email = typeof payload.email === "string" ? payload.email : null;
    sessionStorage.setItem("reptile-cage-monitor.idToken", idToken);
    if (email) sessionStorage.setItem("reptile-cage-monitor.email", email);
    sessionStorage.removeItem("reptile-cage-monitor.oauthState");
    sessionStorage.removeItem("reptile-cage-monitor.pkceVerifier");
    window.history.replaceState({}, "", "/");
  }

  async function login() {
    if (!config) return;
    const random = (size: number) => {
      const bytes = crypto.getRandomValues(new Uint8Array(size));
      return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };
    const verifier = random(48);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const state = random(24);
    sessionStorage.setItem("reptile-cage-monitor.pkceVerifier", verifier);
    sessionStorage.setItem("reptile-cage-monitor.oauthState", state);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: config.clientId,
      redirect_uri: `${window.location.origin}/oauth2callback`,
      scope: "openid email profile",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    window.location.assign(`https://${config.cognitoDomain}/oauth2/authorize?${query}`);
  }

  function logout() {
    if (!config) return;
    sessionStorage.removeItem("reptile-cage-monitor.idToken");
    sessionStorage.removeItem("reptile-cage-monitor.email");
    const query = new URLSearchParams({ client_id: config.clientId, logout_uri: `${window.location.origin}/` });
    window.location.assign(`https://${config.cognitoDomain}/logout?${query}`);
  }

  async function getJson<T>(request: Promise<{ ok: boolean; status: number; json(): Promise<T> }>): Promise<T> {
    const response = await request;
    if (!response.ok) throw new Error(`API ${response.status}`);
    return response.json();
  }

  async function loadHistory() {
    const requestId = ++historyRequestId;
    const now = Date.now();
    const period = focused ? eventWindow(focused, now) : { start: now - rangeMinutes * 60_000, end: now };
    const query = {
      minutes: String(Math.round((period.end - period.start) / 60_000)),
      ...(focused ? { end: new Date(period.end).toISOString() } : {}),
    };
    loadingHistory = true;
    try {
      const rows = await getJson(apiClient.api.readings.$get(
        { query },
        { init: { cache: "no-store" } },
      ));
      if (requestId !== historyRequestId) return;
      readings = rows;
      historyWindow = period;
      message = telemetryIsLive
        ? ""
        : latestTelemetry
          ? "ライブ更新を待っています。保存済みの最新値を表示中です。"
          : "ライブ値と保存済み履歴を待っています…";
    } catch (error) {
      message = error instanceof Error ? `履歴を読み込めません: ${error.message}` : "履歴を読み込めません";
    } finally {
      if (requestId === historyRequestId) loadingHistory = false;
    }
  }

  // 項目ごとに最後に取得できた値を使う。ライブ受信済みの項目は上書きしない
  async function loadLatest() {
    try {
      const latest: LatestReading = await getJson(apiClient.api.latest_reading.$get({}, { init: { cache: "no-store" } }));
      if (telemetryIsLive) return;
      const observedAt = [latest.temp_c_recorded_at, latest.humidity_recorded_at, latest.battery_recorded_at]
        .filter((value): value is string => value !== null)
        .sort()
        .at(-1);
      if (!observedAt) return;
      latestTelemetry = {
        ...(latest.temp_c === null ? {} : { temp_c: latest.temp_c }),
        ...(latest.humidity === null ? {} : { humidity: latest.humidity }),
        ...(latest.battery === null ? {} : { battery: latest.battery }),
        observed_at: observedAt,
      };
      message = "ライブ更新を待っています。保存済みの最新値を表示中です。";
    } catch (error) {
      console.warn("Could not load latest reading", error);
    }
  }

  async function loadState() {
    try {
      device = await getJson(apiClient.api.device_state.$get({}, { init: { cache: "no-store" } }));
    } catch (error) {
      console.warn("Could not load device state", error);
    }
  }

  async function loadEvents() {
    try {
      events = await getJson(apiClient.api.events.$get({}, { init: { cache: "no-store" } }));
      // 表示中の記録が復旧したら反映する
      focused = events.find((event) => event.id === focused?.id) ?? focused;
    } catch (error) {
      console.warn("Could not load events", error);
    }
  }

  const eventIdFromUrl = () => new URLSearchParams(window.location.search).get("event");

  // 記録を選び、その前後の履歴を表示して該当箇所まで移動する
  async function showEvent(id: string | null) {
    focusError = "";
    focused = null;
    if (id) {
      try {
        focused = events.find((event) => event.id === id)
          ?? await getJson(apiClient.api.events[":id"].$get({ param: { id } }, { init: { cache: "no-store" } }));
      } catch (error) {
        console.warn("Could not load the event", error);
        focusError = "指定された記録を読み込めません。直近の履歴を表示しています。";
      }
    }
    await loadHistory();
    if (!focused) return;
    await tick();
    const outOfTemperature = focused.temp_c !== null && (focused.temp_c < tempMin || focused.temp_c > tempMax);
    const target = focused.type !== "environment" ? "history" : outOfTemperature ? "chart-temp" : "chart-humidity";
    document.getElementById(target)?.scrollIntoView({ behavior: "smooth", block: target === "history" ? "start" : "center" });
  }

  function selectEvent(id: string) {
    window.history.pushState({}, "", `?event=${id}`);
    void showEvent(id);
  }

  async function startLive() {
    if (!config || !window.ReptileLive) return;
    const liveConfig = {
      region: config.region,
      endpoint: config.endpoint,
      identityPoolId: config.identityPoolId,
      ...(idToken ? { auth: { token: idToken } } : {}),
    };
    try {
      await window.ReptileLive.start(liveConfig);
    } catch (error) {
      console.warn("IoT live startup failed", error);
    }
  }

  onMount(() => {
    let stopped = false;
    let stateTimer: ReturnType<typeof setInterval>;
    let historyTimer: ReturnType<typeof setInterval>;
    const onTelemetry = (event: Event) => {
      const detail = (event as CustomEvent<Latest>).detail;
      latestTelemetry = { ...latestTelemetry, ...detail };
      telemetryIsLive = true;
      message = "";
    };
    window.addEventListener("reptile-cage-monitor:telemetry", onTelemetry);
    const onPopState = () => void showEvent(eventIdFromUrl());
    window.addEventListener("popstate", onPopState);
    const linkedEventId = eventIdFromUrl();
    void (async () => {
      try {
        config = await getJson(apiClient.api.config.$get({}, { init: { cache: "no-store" } }));
        if (stopped) return;
        useSavedLogin();
        await finishLogin();
        if (stopped) return;
        await Promise.all([loadState(), loadLatest(), loadEvents()]);
        await showEvent(linkedEventId);
        await startLive();
        historyTimer = setInterval(() => void loadHistory(), 60_000);
        stateTimer = setInterval(() => {
          void loadState();
          void loadLatest();
          void loadEvents();
        }, 60_000);
        if (!latestTelemetry) message = message || "AWS IoT Coreからのライブ値を待っています…";
      } catch (error) {
        message = error instanceof Error ? error.message : "設定を読み込めません";
      }
    })();
    return () => {
      stopped = true;
      window.removeEventListener("reptile-cage-monitor:telemetry", onTelemetry);
      window.removeEventListener("popstate", onPopState);
      clearTimeout(rangeTimer);
      clearInterval(historyTimer);
      clearInterval(stateTimer);
    };
  });

</script>

<svelte:head>
  <script is:inline src="/live-client.bundle.js"></script>
</svelte:head>

<main class="mx-auto max-w-6xl px-4 py-6 sm:px-7 sm:py-9">
  <header class="navbar mb-8 flex-col items-start gap-3 p-0 sm:flex-row sm:items-center sm:justify-between">
    <div>
      <p class="text-xs font-bold tracking-widest text-secondary">REPTILE HABITAT</p>
      <h1 class="text-2xl font-bold sm:text-3xl">レオパ温湿度モニター</h1>
    </div>
    <div class="flex w-full items-center justify-between gap-3 sm:w-auto">
      {#if idToken}
        <span class="text-sm text-base-content/70">{email ?? "ログイン中"}</span>
        <button class="btn btn-outline" onclick={logout}>ログアウト</button>
      {:else}
        <button class="btn btn-primary" onclick={login} disabled={!config}>ログイン</button>
      {/if}
    </div>
  </header>

  <section aria-label="ライブ状態">
    <div class="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <div><p class="text-xs font-bold tracking-widest text-secondary">LIVE NOW</p><h2 class="text-xl font-semibold">ケージの状態</h2></div>
      <p class="text-sm text-base-content/70 sm:text-right" id="updated">
        {#if latestTelemetry}
          {telemetryIsLive ? "AWS IoT Coreから受信:" : "保存済みの最終測定:"} {formatObservedAt(latestTelemetry.observed_at)}
        {:else}
          AWS IoT Coreと最後に同期した時刻: --
        {/if}
      </p>
    </div>
    <div class="grid grid-cols-2 gap-3 lg:grid-cols-5">
      <article class="stat rounded-box border border-base-300 bg-base-200"><div class="stat-title">最新温度</div><div class="stat-value text-warning" id="temperature">{latestTelemetry?.temp_c === undefined ? "-- ℃" : `${latestTelemetry.temp_c.toFixed(1)} ℃`}</div></article>
      <article class="stat rounded-box border border-base-300 bg-base-200"><div class="stat-title">最新湿度</div><div class="stat-value text-info" id="humidity">{latestTelemetry?.humidity === undefined ? "-- %" : `${latestTelemetry.humidity.toFixed(0)} %`}</div></article>
      <article class="stat rounded-box border border-base-300 bg-base-200"><div class="stat-title">バッテリー残量</div><div class="stat-value" id="battery">{latestTelemetry?.battery === undefined ? "-- %" : `${latestTelemetry.battery} %`}</div></article>
      <article class="stat rounded-box border border-base-300 bg-base-200"><div class="stat-title">ライト</div><div class="stat-value" id="light">不明</div></article>
      <article class="stat rounded-box border border-base-300 bg-base-200"><div class="stat-title">パネルヒーター</div><div class="stat-value" id="heater">不明</div></article>
    </div>
    <article class="card card-border mt-3 border-base-300 bg-base-200">
      <div class="card-body">
        <form id="air-conditioner-form">
          <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h3 class="card-title text-base">エアコン</h3>
            <div class="flex items-center gap-3">
              <small id="ac-availability" class="text-base-content/70" aria-live="polite">{idToken === null ? "ログインするとエアコンを操作できます" : ""}</small>
              <button type="button" id="air-conditioner-send" class="btn btn-primary" disabled={idToken === null}>データを送信</button>
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <label class="form-control flex flex-col gap-1 text-sm">電源
              <select id="ac-power" class="select w-full"><option value="on" selected>ON</option><option value="off">OFF</option></select>
            </label>
            <label class="form-control flex flex-col gap-1 text-sm">運転モード
              <select id="ac-mode" class="select w-full"><option value="cool" selected>冷房</option><option value="heat">暖房</option><option value="dry">ドライ</option></select>
            </label>
            <label class="form-control flex flex-col gap-1 text-sm">設定温度
              <input id="ac-temp" class="input w-full" type="number" min="18" max="32" step="0.5" value="27" required />
            </label>
            <label class="form-control flex flex-col gap-1 text-sm">上下の風向
              <select id="ac-swing-v" class="select w-full">
                <option value="off">固定（現在位置）</option><option value="swing">スイング</option><option value="highest">一番上</option><option value="high">上</option><option value="upper_middle">上中</option><option value="lower_middle">下中</option><option value="low">下</option><option value="lowest">一番下</option><option value="breeze">そよ風</option><option value="circulate">循環</option>
              </select>
            </label>
            <label class="form-control flex flex-col gap-1 text-sm">風量
              <select id="ac-fan" class="select w-full"><option value="auto" selected>自動</option><option value="quiet">静音</option><option value="1">1（弱）</option><option value="2">2</option><option value="3">3</option><option value="4">4</option><option value="5">5（強）</option></select>
            </label>
          </div>
        </form>
        <small id="air-conditioner-control-status" class="control-status min-h-4 text-warning" role="status" aria-live="polite"></small>
      </div>
    </article>
    {#if message}<p class="mt-4 text-sm text-warning" role="status">{message}</p>{/if}
  </section>

  <section class="mt-10 scroll-mt-4" id="history" aria-label="温湿度の履歴">
    <div class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div><p class="text-xs font-bold tracking-widest text-secondary">HISTORY</p><h2 class="text-xl font-semibold">温湿度の推移</h2></div>
      <div class="w-full sm:w-80">
        <label class="flex items-center justify-between text-sm" for="history-range">
          <span>表示範囲</span><output class="font-semibold" for="history-range">{focused ? "記録の前後" : `直近 ${formatDuration(sliderMinutes)}`}</output>
        </label>
        <input id="history-range" class="range range-primary range-sm w-full" type="range" min={rangeMin} max={rangeMax} step={rangeStep} bind:value={sliderMinutes} oninput={onRangeInput} aria-valuetext={`直近${formatDuration(sliderMinutes)}`} />
        <div class="flex justify-between text-xs text-base-content/60"><span>30分</span><span>3日</span></div>
      </div>
    </div>
    {#if focused}
      <div class="alert alert-soft alert-error flex flex-wrap justify-between gap-2" role="status">
        <div>
          <p class="font-semibold">{EVENT_LABELS[focused.type]}: {formatPeriod(focused)}</p>
          {#if focusedRange}<p class="text-sm">{focusedRange}</p>{/if}
        </div>
        <button class="btn btn-sm btn-outline" onclick={() => { window.history.pushState({}, "", "/"); void showEvent(null); }}>直近の表示に戻る</button>
      </div>
    {:else if focusError}
      <p class="text-sm text-warning" role="alert">{focusError}</p>
    {/if}
    <div class="card card-border mt-3 border-base-300 bg-base-200" id="chart-temp">
      <div class="card-body p-4">
        <div class="flex items-center justify-between"><h3 class="font-semibold">温度</h3><span class="badge badge-warning badge-outline">温度</span></div>
        <HistoryChart data={readings} window={historyWindow} valueKey="temp_c" min={tempMin} max={tempMax} color="#ffb86c" title="温度" {highlight} />
      </div>
    </div>
    <div class="card card-border mt-3 border-base-300 bg-base-200" id="chart-humidity">
      <div class="card-body p-4">
        <div class="flex items-center justify-between"><h3 class="font-semibold">湿度</h3><span class="badge badge-info badge-outline">湿度</span></div>
        <HistoryChart data={readings} window={historyWindow} valueKey="humidity" min={humidityMin} max={humidityMax} color="#8be9fd" title="湿度" {highlight} />
      </div>
    </div>
    {#if loadingHistory}<footer class="mt-3 text-right text-sm text-base-content/70">履歴を更新しています…</footer>{/if}
  </section>

  <section class="mt-10" aria-label="異常と途絶の記録">
    <div class="mb-4"><p class="text-xs font-bold tracking-widest text-secondary">EVENTS</p><h2 class="text-xl font-semibold">異常・途絶の記録</h2></div>
    <EventList {events} selectedId={focused?.id ?? null} onselect={selectEvent} />
  </section>
</main>

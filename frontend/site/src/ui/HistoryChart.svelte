<script lang="ts">
  import { Chart, LineController, LineElement, PointElement, LinearScale, Tooltip, Filler } from "chart.js";
  import { onMount } from "svelte";

  export interface Point {
    recorded_at: string;
    temp_c?: number;
    humidity?: number;
  }

  interface Props {
    data: Point[];
    window: { start: number; end: number };
    valueKey: "temp_c" | "humidity";
    min: number;
    max: number;
    color: string;
    title: string;
    /** 色を付ける期間 */
    highlight?: { start: number; end: number };
  }

  Chart.register(LineController, LineElement, PointElement, LinearScale, Tooltip, Filler);

  let { data, window, valueKey, min, max, color, title, highlight }: Props = $props();
  let canvas: HTMLCanvasElement;
  let chart: Chart<"line", { x: number; y: number }[]> | undefined;

  const timeFormat = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit" });
  const fullFormat = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "medium" });

  // この間隔を超えてデータがない区間は線をつながない
  const GAP_MS = 30 * 60 * 1000;

  function breakAtGaps(rows: { x: number; y: number }[]) {
    return rows.flatMap((row, index) => index > 0 && row.x - rows[index - 1].x > GAP_MS
      ? [{ x: rows[index - 1].x + 1, y: NaN }, row]
      : [row]);
  }

  let points = $derived(data
    .map((row) => ({ x: Date.parse(row.recorded_at), y: row[valueKey] ?? NaN }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));

  onMount(() => {
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    // Webフォントの読み込み完了前に描画された目盛りを再描画する
    void document.fonts.ready.then(() => chart?.update());
    chart = new Chart(canvas, {
      type: "line",
      plugins: [{
        id: "eventBand",
        beforeDatasetsDraw({ ctx, chartArea, scales }) {
          if (!highlight) return;
          const left = Math.max(chartArea.left, scales.x.getPixelForValue(highlight.start));
          const right = Math.min(chartArea.right, scales.x.getPixelForValue(highlight.end));
          if (right < left) return;
          ctx.save();
          ctx.fillStyle = "rgba(255, 85, 85, .2)";
          ctx.fillRect(left, chartArea.top, Math.max(2, right - left), chartArea.height);
          ctx.restore();
        },
      }],
      data: { datasets: [{ data: [], borderColor: color, backgroundColor: color, borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, tension: 0.2 }] },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        parsing: false,
        interaction: { mode: "nearest", axis: "x", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { title: (items) => fullFormat.format(items[0].parsed.x ?? 0) } },
        },
        scales: {
          x: {
            type: "linear",
            ticks: { color: "#a0a4b8", maxTicksLimit: 6, callback: (value) => timeFormat.format(Number(value)) },
            grid: { color: "rgba(98, 114, 164, .25)" },
          },
          y: { ticks: { color: "#a0a4b8" }, grid: { color: "rgba(98, 114, 164, .25)" } },
        },
      },
    });
    return () => chart?.destroy();
  });

  $effect(() => {
    if (!chart) return;
    const values = points.map((p) => p.y);
    void highlight; // 期間だけが変わっても描き直す
    chart.data.datasets[0].data = breakAtGaps(points);
    chart.options.scales!.x!.min = window.start;
    chart.options.scales!.x!.max = window.end;
    chart.options.scales!.y!.min = Math.min(min, ...values);
    chart.options.scales!.y!.max = Math.max(max, ...values);
    chart.update();
  });
</script>

<div class="relative h-56 w-full sm:h-64" role="img" aria-label={`${title}の履歴グラフ、${data.length}件`}>
  <canvas bind:this={canvas}></canvas>
  {#if points.length === 0}
    <div class="absolute inset-0 grid place-items-center text-base-content/60">選択期間のデータはありません</div>
  {/if}
</div>

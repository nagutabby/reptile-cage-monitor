<script lang="ts">
  import type { InferResponseType } from "hono/client";
  import type { apiClient } from "../api-client";
  import { EVENT_LABELS, formatPeriod } from "../event-view";

  type EventSummary = InferResponseType<typeof apiClient.api.events.$get, 200>[number];

  interface Props {
    events: EventSummary[];
    selectedId: string | null;
    onselect: (id: string) => void;
  }

  let { events, selectedId, onselect }: Props = $props();

  // 新しいタブで開く操作はブラウザに任せる
  function select(click: MouseEvent, id: string) {
    if (click.metaKey || click.ctrlKey || click.shiftKey) return;
    click.preventDefault();
    onselect(id);
  }
</script>

{#if events.length === 0}
  <p class="text-sm text-base-content/70">記録はありません</p>
{:else}
  <ul class="max-h-96 space-y-2 overflow-y-auto p-0.5">
    {#each events as event (event.id)}
      <li>
        <a
          class="flex flex-col gap-1 rounded-box border bg-base-200 p-3 hover:border-primary sm:flex-row sm:items-center sm:justify-between {event.id === selectedId ? 'border-primary ring-1 ring-primary' : 'border-base-300'}"
          href={`?event=${event.id}`}
          aria-current={event.id === selectedId ? "true" : undefined}
          onclick={(click) => select(click, event.id)}
        >
          <span class="flex items-center gap-2">
            <span class="badge badge-outline {event.type === 'environment' ? 'badge-warning' : 'badge-error'}">{EVENT_LABELS[event.type]}</span>
            {#if event.temp_c !== null || event.humidity !== null}
              <span class="text-sm">開始時 {event.temp_c === null ? "--" : event.temp_c.toFixed(1)}℃ / {event.humidity === null ? "--" : event.humidity.toFixed(0)}%</span>
            {/if}
          </span>
          <span class="text-sm text-base-content/70">{formatPeriod(event)}</span>
        </a>
      </li>
    {/each}
  </ul>
{/if}

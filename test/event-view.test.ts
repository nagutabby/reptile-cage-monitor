import { describe, expect, it } from "vitest";
import { eventWindow, formatPeriod } from "../frontend/site/src/event-view";

const at = (time: string) => Date.parse(`2026-12-27T${time}Z`);

describe("event view", () => {
  it("shows 30 minutes on both sides of a finished event", () => {
    const window = eventWindow({ started_at: "2026-12-27T01:00:00Z", ended_at: "2026-12-27T02:00:00Z" }, at("10:00:00"));
    expect(window).toEqual({ start: at("00:30:00"), end: at("02:30:00") });
  });

  it("ends at the present while the event continues", () => {
    const window = eventWindow({ started_at: "2026-12-27T01:00:00Z", ended_at: null }, at("01:45:00"));
    expect(window).toEqual({ start: at("00:30:00"), end: at("01:45:00") });
  });

  it("shows the first three days of a longer event", () => {
    const window = eventWindow({ started_at: "2026-12-01T00:00:00Z", ended_at: null }, at("00:00:00"));
    expect(window.end - window.start).toBe(4320 * 60_000);
    expect(window.start).toBe(Date.parse("2026-11-30T23:30:00Z"));
  });

  it("formats the period in Japan time", () => {
    expect(formatPeriod({ started_at: "2026-12-27T01:00:00Z", ended_at: "2026-12-27T02:30:00Z" }))
      .toBe("12/27 10:00 〜 12/27 11:30（1時間30分）");
    expect(formatPeriod({ started_at: "2026-12-27T01:00:00Z", ended_at: null })).toContain("継続中");
  });
});

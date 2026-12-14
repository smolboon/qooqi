// FILE: usageStats.test.ts
// Purpose: Unit tests for readUsageStats row partitioning and publicPeakDay tie breaking.

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";
import type * as schema from "./db/schema";
import { publicPeakDay, readUsageStats } from "./usageStats";

describe("usageStats", () => {
  it("partitions GROUPING SETS rows cleanly without mutating or leaking null rollup rows", async () => {
    const fakeDb = {
      execute: vi.fn(async () => ({
        rows: [
          {
            provider: "anthropic",
            model: "claude-sonnet",
            reasoning: "",
            environment_id: null,
            day: null,
            hour: null,
            tokens: "1200",
            turns: "4",
            prompts: "3",
          },
          {
            provider: null,
            model: null,
            reasoning: null,
            environment_id: null,
            day: "2026-12-14",
            hour: null,
            tokens: "1200",
            turns: "4",
            prompts: "3",
          },
          {
            provider: null,
            model: null,
            reasoning: null,
            environment_id: null,
            day: null,
            hour: 15,
            tokens: "1200",
            turns: "4",
            prompts: "3",
          },
          {
            provider: null,
            model: null,
            reasoning: null,
            environment_id: "env-laptop",
            day: null,
            hour: null,
            tokens: "1200",
            turns: "4",
            prompts: "3",
          },
          {
            // All-null rollup row (days outside heatmap window) must be ignored.
            provider: null,
            model: null,
            reasoning: null,
            environment_id: null,
            day: null,
            hour: null,
            tokens: "50",
            turns: "1",
            prompts: "1",
          },
        ],
      })),
    } as unknown as NodePgDatabase<typeof schema>;

    const result = await readUsageStats(fakeDb, "user-1", 60, "owner");
    expect(result).toEqual({
      models: [
        {
          provider: "anthropic",
          model: "claude-sonnet",
          reasoning: null,
          tokens: 1200,
          prompts: 3,
          turns: 4,
        },
      ],
      days: [{ day: "2026-12-14", tokens: 1200, prompts: 3, turns: 4 }],
      hours: [{ hour: 15, prompts: 3 }],
      environments: [{ environmentId: "env-laptop", tokens: 1200, prompts: 3 }],
    });
  });

  it("resolves publicPeakDay without querying on single peaks and breaks positive ties via DB order", async () => {
    const groupBy = vi.fn(async () => [
      { day: "2026-12-10", tokens: "500", prompts: "2" },
      { day: "2026-12-12", tokens: "500", prompts: "2" },
    ]);
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            groupBy,
          }),
        }),
      }),
    } as unknown as NodePgDatabase<typeof schema>;

    expect(await publicPeakDay(fakeDb, "u1", 0, [])).toBeNull();
    expect(
      await publicPeakDay(fakeDb, "u1", 0, [
        { day: "2026-12-14", tokens: 0, prompts: 0, turns: 0 },
      ]),
    ).toBeNull();

    const single = await publicPeakDay(fakeDb, "u1", 0, [
      { day: "2026-12-14", tokens: 800, prompts: 5, turns: 5 },
      { day: "2026-12-13", tokens: 200, prompts: 2, turns: 2 },
    ]);
    expect(single).toEqual({ day: "2026-12-14", tokens: 800 });
    expect(groupBy).not.toHaveBeenCalled();

    const tied = await publicPeakDay(fakeDb, "u1", 0, [
      { day: "2026-12-12", tokens: 500, prompts: 2, turns: 2 },
      { day: "2026-12-10", tokens: 500, prompts: 2, turns: 2 },
      { day: "2026-12-09", tokens: 100, prompts: 1, turns: 1 },
    ]);
    expect(tied).toEqual({ day: "2026-12-10", tokens: 500 });
    expect(groupBy).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it } from "vitest";

import { matchToolsForQuery } from "./toolFallback.ts";

const definition = (name: string, description: string) => ({
  name,
  description,
  inputSchema: { type: "object" },
});

describe("matchToolsForQuery", () => {
  const tools = [
    definition("qooqi_create_threads", "Create an exact batch of threads."),
    definition("qooqi_create_thread", "Create one thread."),
    definition("qooqi_read_thread", "Read a thread transcript."),
  ];

  it("returns an exact name alone", () => {
    expect(matchToolsForQuery(tools, " QOOQI_CREATE_THREAD ").map((tool) => tool.name)).toEqual([
      "qooqi_create_thread",
    ]);
  });

  it("requires every word and ranks name hits first", () => {
    expect(matchToolsForQuery(tools, "create batch").map((tool) => tool.name)).toEqual([
      "qooqi_create_threads",
    ]);
    expect(matchToolsForQuery(tools, "transcript thread").map((tool) => tool.name)).toEqual([
      "qooqi_read_thread",
    ]);
  });

  it("returns nothing for a blank or unmatched query", () => {
    expect(matchToolsForQuery(tools, "  ")).toEqual([]);
    expect(matchToolsForQuery(tools, "kanban")).toEqual([]);
  });
});

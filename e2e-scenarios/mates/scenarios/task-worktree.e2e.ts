import { ENGINE, expect, test } from "./mates.ts";

test("A delegated mate starts a task in a worktree and Mates reports when it ends", async ({
  mates,
  screen,
  browser,
  app,
}) => {
  const builder = await mates.mate({ name: `Builder ${Date.now() % 100000}` });
  mates.script({
    rules: [
      { match: "Mates report for work you delegated", steps: [{ say: "Recap: TASK-1 shipped." }] },
      // The worker thread the builder started.
      {
        match: "Qooqi Hub delegation.*TASK-1 worker brief",
        steps: [{ say: "Worker: TASK-1 implemented in the worktree." }],
      },
      // The builder's wake turns after its worker finishes.
      {
        match: `You are ${builder.name}, a mate.*A task you started has ended`,
        steps: [{ say: "SILENT" }],
      },
      {
        match: `You are ${builder.name}, a mate.*Mates delegation`,
        steps: [
          {
            tool: "qooqi_create_threads",
            args: {
              requestId: "task-1",
              threads: [
                {
                  prompt: "TASK-1 worker brief: add a line to README.",
                  target: ENGINE,
                  title: "TASK-1 README line",
                  projectId: mates.projectId,
                },
              ],
            },
          },
          { say: "Builder started a task for TASK-1." },
        ],
      },
      {
        match: "You are QooMate, the main mate.*TASK-1",
        steps: [
          {
            tool: "qooqi_mate_delegate",
            args: { mateId: builder.id, brief: "Ship TASK-1.", requestId: "task-1-deleg" },
          },
          { say: "Handed TASK-1 to Builder." },
        ],
      },
    ],
    fallback: [{ say: "SILENT" }],
  });

  await mates.open();
  await mates.send("TASK-1 please build it");

  const [created] = await mates.waitForLog(
    (e) => e.event === "tool_result" && e.tool === "qooqi_create_threads",
    { timeoutMs: 60_000 },
  );
  expect(created!.failed, JSON.stringify(created!.result)).toBe(false);

  const [worker] = await mates.waitForLog(
    (e) => e.event === "prompt" && (e.text ?? "").includes("TASK-1 worker brief"),
    { timeoutMs: 90_000 },
  );
  // The task ran in its own worktree, not in the demo checkout.
  expect(worker!.cwd).toContain("worktrees");

  await mates.open(builder);
  const task = browser.locator("article.task-card").last();
  await expect(task).toBeVisible({ timeout: 60_000 });
  await app.screenshot("builder-task-card");

  // After the worker settles, the 60 s grace window ends and QooMate gets one report.
  await mates.open();
  await expect(screen.getByText("Recap: TASK-1 shipped.").last()).toBeVisible({
    timeout: 180_000,
  });
  await expect(
    browser.locator(".from-line").filter({ hasText: builder.name }).last(),
  ).toBeVisible();
  await app.screenshot("task-report");
});

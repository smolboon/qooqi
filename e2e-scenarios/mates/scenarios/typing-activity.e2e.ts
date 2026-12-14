import { expect, test } from "./mates.ts";

interface TypingTraceSnapshot {
  readonly labels: string[];
  readonly sawRow: boolean;
  readonly remounted: boolean;
  readonly initialRowStamped: boolean;
}

interface TypingTraceHandle {
  read: () => TypingTraceSnapshot;
  disconnect: () => void;
}

const EXPECTED_TYPING_LABELS = [
  "Reading your message",
  "Reviewing the context",
  "Working on your request",
  "Reading preferences.ts",
  "Searching for “theme”",
  "Editing preferences.ts",
  "Running the tests",
];

const ALLOWED_TOOL_GAP_LABELS = new Set(["Reviewing the result", "Preparing a reply"]);

test("QooMate's typing row follows its live activity until the answer streams", async ({
  app,
  browser,
  mates,
  screen,
}) => {
  const file = "src/preferences.ts";
  const holdMs = 4_000;
  mates.script({
    rules: [
      {
        match: "TYPING-ACTIVITY",
        steps: [
          { sleepMs: 5_000 },
          { work: { title: "Read File", kind: "read", holdMs, locations: [{ path: file }] } },
          { work: { title: "Find", kind: "search", holdMs, rawInput: { pattern: "theme" } } },
          { work: { title: "Edit File", kind: "edit", holdMs, locations: [{ path: file }] } },
          {
            work: {
              title: "Terminal",
              kind: "execute",
              holdMs,
              rawInput: { command: "bun run test" },
            },
          },
          { say: "The theme preference is updated." },
          { sleepMs: holdMs },
          { say: " The checks passed." },
        ],
      },
    ],
    fallback: [{ say: "SILENT" }],
  });

  await browser.evaluate(() => {
    localStorage.setItem("qooqi:mates-intro:v1", JSON.stringify({ seen: true }));
  });
  await mates.open();

  const typing = browser.locator('.mates-shell .typing[role="status"]');
  await expect(typing).not.toBeVisible();

  // Observe typing narration transitions in-page so slow screenshot capture on
  // busy CI hosts cannot miss the 1.3s/2.2s initial narration windows while
  // still proving every rendered transition and single-row DOM identity.
  await browser.evaluate(() => {
    const shell = document.querySelector(".mates-shell");
    if (!shell) throw new Error("Missing .mates-shell root");

    let initialRow: Element | null = null;
    let disappeared = false;
    let remounted = false;
    let initialRowStamped = false;
    const labels: string[] = [];

    const sample = () => {
      const row = shell.querySelector('.typing[role="status"]');
      if (!row) {
        if (initialRow !== null) disappeared = true;
        return;
      }
      if (initialRow === null) {
        initialRow = row;
        row.setAttribute("data-initial-row", "true");
        initialRowStamped = row.getAttribute("data-initial-row") === "true";
      } else if (row !== initialRow || disappeared) {
        remounted = true;
      }
      const doing = row.querySelector(".typing__doing");
      if (!doing) return;
      let text = "";
      for (const child of doing.childNodes) {
        if (
          child.nodeType === Node.ELEMENT_NODE &&
          (child as Element).getAttribute("aria-hidden") === "true"
        ) {
          continue;
        }
        text += child.textContent ?? "";
      }
      const label = text.trim();
      if (label.length > 0 && labels[labels.length - 1] !== label) {
        labels.push(label);
      }
    };

    const observer = new MutationObserver(() => sample());
    observer.observe(shell, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["role", "class"],
    });
    sample();

    const win = window as unknown as { __qooqiTypingActivityTrace?: TypingTraceHandle };
    win.__qooqiTypingActivityTrace?.disconnect();
    win.__qooqiTypingActivityTrace = {
      read: () => {
        sample();
        return {
          labels: [...labels],
          sawRow: initialRow !== null,
          remounted,
          initialRowStamped,
        };
      },
      disconnect: () => observer.disconnect(),
    };
  });

  const readTrace = () =>
    browser.evaluate(() => {
      const trace = (window as unknown as { __qooqiTypingActivityTrace?: TypingTraceHandle })
        .__qooqiTypingActivityTrace;
      if (!trace) throw new Error("Missing typing activity trace");
      return trace.read();
    });

  try {
    await mates.send("TYPING-ACTIVITY Please update the theme preference and verify it.");

    await expect.poll(async () => (await readTrace()).labels).toContain("Reading your message");
    await app.screenshot("mate-typing-reading-message");

    await expect.poll(async () => (await readTrace()).labels).toContain("Reading preferences.ts");
    await expect(typing).toHaveAttribute("data-initial-row", "true");
    await app.screenshot("mate-typing-reading-file");

    await expect.poll(async () => (await readTrace()).labels).toContain("Running the tests");
    await app.screenshot("mate-typing-running-tests");

    await expect(
      screen.getByText("The theme preference is updated.", { exact: true }),
    ).toBeVisible();
    await expect(typing).not.toBeVisible();
    await app.screenshot("mate-typing-streaming-answer");
    await expect(
      screen.getByText("The theme preference is updated. The checks passed."),
    ).toBeVisible();

    const trace = await readTrace();
    expect(trace.sawRow).toBe(true);
    expect(trace.remounted).toBe(false);
    expect(trace.initialRowStamped).toBe(true);
    expect(trace.labels.slice(0, 3)).toEqual(EXPECTED_TYPING_LABELS.slice(0, 3));
    expect(trace.labels.filter((label) => !ALLOWED_TOOL_GAP_LABELS.has(label))).toEqual(
      EXPECTED_TYPING_LABELS,
    );
  } finally {
    await browser
      .evaluate(() => {
        const win = window as unknown as { __qooqiTypingActivityTrace?: TypingTraceHandle };
        win.__qooqiTypingActivityTrace?.disconnect();
        delete win.__qooqiTypingActivityTrace;
      })
      .catch(() => {});
  }
});

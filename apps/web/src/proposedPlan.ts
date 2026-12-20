const HEADING_PREFIX_REGEX = /^\s{0,3}#{1,6}\s+/;
const HEADING_CAPTURE_REGEX = /^\s{0,3}#{1,6}\s+(.+)$/;
const HEADING_MULTILINE_REGEX = /^\s{0,3}#{1,6}\s+(.+)$/m;
const LINE_SPLIT_REGEX = /\r?\n/;

export function proposedPlanTitle(planMarkdown: string): string | null {
  const heading = planMarkdown.match(HEADING_MULTILINE_REGEX)?.[1]?.trim();
  return heading && heading.length > 0 ? heading : null;
}

export function stripDisplayedPlanMarkdown(planMarkdown: string): string {
  const lines = planMarkdown.trimEnd().split(LINE_SPLIT_REGEX);
  let start = lines[0] && HEADING_PREFIX_REGEX.test(lines[0]) ? 1 : 0;
  while (start < lines.length && lines[start]!.trim().length === 0) {
    start += 1;
  }
  const firstHeadingMatch =
    start < lines.length ? lines[start]!.match(HEADING_CAPTURE_REGEX) : null;
  if (firstHeadingMatch?.[1]?.trim().toLowerCase() === "summary") {
    start += 1;
    while (start < lines.length && lines[start]!.trim().length === 0) {
      start += 1;
    }
  }
  return start === 0 ? lines.join("\n") : lines.slice(start).join("\n");
}

export function buildCollapsedProposedPlanPreviewMarkdown(
  planMarkdown: string,
  options?: {
    maxLines?: number;
  },
): string {
  const maxLines = options?.maxLines ?? 8;
  const lines = stripDisplayedPlanMarkdown(planMarkdown)
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  const previewLines: string[] = [];
  let visibleLineCount = 0;
  let hasMoreContent = false;

  for (const line of lines) {
    const isVisibleLine = line.trim().length > 0;
    if (isVisibleLine && visibleLineCount >= maxLines) {
      hasMoreContent = true;
      break;
    }
    previewLines.push(line);
    if (isVisibleLine) {
      visibleLineCount += 1;
    }
  }

  while (previewLines.length > 0 && previewLines.at(-1)?.trim().length === 0) {
    previewLines.pop();
  }

  if (previewLines.length === 0) {
    return proposedPlanTitle(planMarkdown) ?? "Plan preview unavailable.";
  }

  if (hasMoreContent) {
    previewLines.push("", "...");
  }

  return previewLines.join("\n");
}

function sanitizePlanFileSegment(input: string): string {
  const sanitized = input
    .toLowerCase()
    .replace(/[`'".,!?()[\]{}]+/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "plan";
}

export function buildPlanImplementationPrompt(planMarkdown: string): string {
  return `PLEASE IMPLEMENT THIS PLAN:\n${planMarkdown.trim()}`;
}

export function resolvePlanFollowUpSubmission(input: { draftText: string; planMarkdown: string }): {
  text: string;
  interactionMode: "default" | "plan";
} {
  const trimmedDraftText = input.draftText.trim();
  if (trimmedDraftText.length > 0) {
    return {
      text: trimmedDraftText,
      interactionMode: "plan",
    };
  }

  return {
    text: buildPlanImplementationPrompt(input.planMarkdown),
    interactionMode: "default",
  };
}

export function buildPlanImplementationThreadTitle(planMarkdown: string): string {
  const title = proposedPlanTitle(planMarkdown);
  if (!title) {
    return "Implement plan";
  }
  return `Implement ${title}`;
}

export function buildProposedPlanMarkdownFilename(planMarkdown: string): string {
  const title = proposedPlanTitle(planMarkdown);
  return `${sanitizePlanFileSegment(title ?? "plan")}.md`;
}

export function normalizePlanMarkdownForExport(planMarkdown: string): string {
  return `${planMarkdown.trimEnd()}\n`;
}

const PROPOSED_PLAN_BLOCK_GLOBAL_REGEX = /<proposed_plan>\s*[\s\S]*?\s*<\/proposed_plan>/gi;

export function stripProposedPlanBlocksFromText(text: string): string {
  if (!text.includes("<")) {
    return text.trim();
  }
  return text.replace(PROPOSED_PLAN_BLOCK_GLOBAL_REGEX, "").trim();
}

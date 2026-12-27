export const PULL_REQUEST_ATTRIBUTION_FOOTER = "Created with [Qooqi](https://qooqi.si/)";

const PULL_REQUEST_FOOTER_PATTERN =
  /^created with (?:qooqi|\[qooqi\]\(https?:\/\/qooqi\.si\/?\))$/i;

export function appendPullRequestAttribution(body: string): string {
  if (body.split(/\r?\n/).some((line) => PULL_REQUEST_FOOTER_PATTERN.test(line.trim()))) {
    return body;
  }
  const trimmed = body.trimEnd();
  return trimmed.length > 0
    ? `${trimmed}\n\n${PULL_REQUEST_ATTRIBUTION_FOOTER}`
    : PULL_REQUEST_ATTRIBUTION_FOOTER;
}

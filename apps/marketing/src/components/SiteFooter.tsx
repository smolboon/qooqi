// FILE: SiteFooter.tsx
// Purpose: Shared page footer (credits + attribution + privacy link) used across routes.
// Layer: Presentational component
// Depends on: next/link, design tokens in globals.css

import Link from "next/link";
import { CREATOR_NAME, CREATOR_URL, GITHUB_REPO_URL } from "@/lib/seo";

export default function SiteFooter() {
  return (
    <footer className="mt-auto border-t border-[var(--divide)] py-8">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-4 text-[12px] text-[var(--text-tertiary)] sm:flex-row sm:items-center sm:justify-between sm:gap-0 sm:px-6">
        <span>
          Open source on{" "}
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--accent-link)] underline decoration-[var(--accent-link)]/60 underline-offset-2 transition-colors hover:text-[var(--accent-link-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-link)]"
          >
            GitHub
          </a>{" "}
          · maintained by{" "}
          <a
            href={CREATOR_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--accent-link)] underline decoration-[var(--accent-link)]/60 underline-offset-2 transition-colors hover:text-[var(--accent-link-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-link)]"
          >
            {CREATOR_NAME}
          </a>
        </span>
        <div className="flex items-center gap-4 sm:gap-6">
          <Link
            href="/docs"
            className="transition-colors hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-link)]"
          >
            Docs
          </Link>
          <Link
            href="/changelog"
            className="transition-colors hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-link)]"
          >
            Changelog
          </Link>
          <Link href="/sponsor" className="transition-colors hover:text-[var(--text-primary)]">
            Sponsor
          </Link>
          <Link
            href="/privacy"
            className="transition-colors hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-link)]"
          >
            Privacy
          </Link>
        </div>
      </div>
    </footer>
  );
}

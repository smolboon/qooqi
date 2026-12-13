// FILE: sponsor/page.tsx
// Purpose: Support and sponsorship page for Qooqi — how to support the open-source
//          project on GitHub and the current sponsor roll. Linked from navbar and footer.
// Layer: App Router page (static)
// Depends on: Navbar, SiteFooter, SectionEyebrow, data/sponsorTiers, react-icons/lu

import Link from "next/link";
import { LuArrowDownToLine, LuArrowUpRight } from "react-icons/lu";
import { SiGithub } from "react-icons/si";
import Navbar from "@/components/Navbar";
import { SectionEyebrow } from "@/components/SectionEyebrow";
import SiteFooter from "@/components/SiteFooter";
import { SponsorRow } from "@/components/SponsorRow";
import { SPONSORS } from "@/data/sponsors";
import { SPONSOR_FUNDING_USES, SPONSOR_TIERS } from "@/data/sponsorTiers";
import { ctaButtonClass } from "@/lib/ctaButton";
import { orderedSponsors } from "@/lib/sponsors";
import {
  GITHUB_ISSUES_URL,
  GITHUB_REPO_URL,
  breadcrumbJsonLd,
  jsonLdScript,
  pageMetadata,
  sponsorJsonLd,
} from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Sponsor — Qooqi",
  description:
    "Support Qooqi, a free and open-source desktop workspace for coding agents. Follow development, report issues, and contribute on GitHub.",
  path: "/sponsor",
});

const SPONSOR_JSONLD = [
  sponsorJsonLd(SPONSOR_TIERS),
  breadcrumbJsonLd([
    { name: "Qooqi", path: "/" },
    { name: "Sponsor", path: "/sponsor" },
  ]),
];

export default function SponsorPage() {
  const sponsors = orderedSponsors(SPONSORS);

  return (
    <div className="flex min-h-screen flex-col bg-[var(--page-bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdScript(SPONSOR_JSONLD) }}
      />
      <Navbar />

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pt-10 pb-20 sm:px-6 sm:pt-14">
        <header>
          <SectionEyebrow as="p">Sponsor</SectionEyebrow>
          <h1 className="mt-2.5 text-[1.35rem] font-medium leading-[1.2] tracking-[-0.03em] sm:text-[1.5rem]">
            Qooqi is free and open source.
          </h1>
          <p className="mt-3 max-w-3xl text-[13.5px] leading-[1.65] text-[var(--text-secondary)]">
            Qooqi Desktop is open source under the MIT license and maintained on GitHub. Direct
            sponsorship tiers are not yet configured for Qooqi — the most helpful ways to support
            the project today are starring the repository, reporting reproducible bugs, and
            contributing code or documentation.
          </p>
          <div className="mt-5 flex flex-col gap-2.5 sm:flex-row">
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={ctaButtonClass({ variant: "primary", width: "responsive" })}
            >
              <SiGithub className="size-4" aria-hidden="true" />
              View on GitHub
            </a>
            <a
              href={GITHUB_ISSUES_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={ctaButtonClass({ variant: "secondary", width: "responsive" })}
            >
              Report an issue
              <LuArrowUpRight className="size-4" aria-hidden="true" />
            </a>
          </div>
        </header>

        <section className="mt-12">
          <SectionEyebrow>What contributions support</SectionEyebrow>
          <div className="mt-4 grid gap-6 sm:grid-cols-3 sm:gap-8">
            {SPONSOR_FUNDING_USES.map((use) => (
              <div key={use.title}>
                <h2 className="text-[13px] font-medium text-[var(--text-primary)]">{use.title}</h2>
                <p className="mt-1.5 text-[13px] leading-[1.65] text-[var(--text-secondary)]">
                  {use.body}
                </p>
              </div>
            ))}
          </div>
        </section>

        <section className="mt-12">
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-baseline sm:justify-between">
            <SectionEyebrow>
              {sponsors.length === 1 ? "Current sponsor" : "Current sponsors"}
            </SectionEyebrow>
            {sponsors.length > 0 ? (
              <Link
                href="/sponsors"
                className="inline-flex items-center gap-1 text-[12px] text-[var(--accent-link)] transition-colors hover:text-[var(--accent-link-hover)]"
              >
                See the full sponsor wall
                <LuArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            ) : null}
          </div>

          {sponsors.length > 0 ? (
            <ul className="mt-3 flex max-w-lg flex-col">
              {sponsors.slice(0, 6).map((sponsor) => (
                <li key={sponsor.login}>
                  <SponsorRow sponsor={sponsor} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-[13px] text-[var(--text-tertiary)]">
              No public sponsors listed yet. Follow{" "}
              <a
                href={GITHUB_REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--accent-link)] transition-colors hover:text-[var(--accent-link-hover)]"
              >
                smolboon/qooqi
              </a>{" "}
              for project updates.
            </p>
          )}
        </section>

        <section className="mt-12">
          <SectionEyebrow>Questions</SectionEyebrow>
          <div className="mt-4 space-y-5">
            <QA question="Are local desktop features gated behind a paid plan?">
              No. Qooqi Desktop is MIT-licensed and local desktop workflows are free for everyone.
            </QA>
            <QA question="How can I contribute or get in touch?">
              Open an issue or pull request in{" "}
              <a
                href={GITHUB_ISSUES_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--accent-link)] transition-colors hover:text-[var(--accent-link-hover)]"
              >
                the GitHub repository
              </a>
              .
            </QA>
          </div>
        </section>

        <div className="mt-12 flex flex-col gap-4 border-t border-[var(--divide)] pt-8 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[12px] text-[var(--text-tertiary)]">
            Starring the repo and sharing reproducible feedback genuinely helps move Qooqi forward.
          </p>
          <Link href="/install" className={ctaButtonClass({ variant: "secondary", width: "fit" })}>
            Download Qooqi
            <LuArrowDownToLine className="size-4" aria-hidden="true" />
          </Link>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}

function QA({ question, children }: { question: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="text-[13px] font-medium text-[var(--text-primary)]">{question}</h3>
      <p className="mt-1.5 max-w-3xl text-[13px] leading-[1.65] text-[var(--text-secondary)]">
        {children}
      </p>
    </div>
  );
}

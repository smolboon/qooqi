// FILE: sponsors/page.tsx
// Purpose: The sponsor wall — a public thank-you listing everyone supporting
//          Qooqi, grouped by tier. Support details live at /sponsor.
// Layer: App Router page (static)
// Depends on: Navbar, SiteFooter, SectionEyebrow, SponsorRow, data/sponsors, lib/sponsors
// Note: Only public sponsors belong in data/sponsors.ts — see the note
//       there before adding anyone.

import Link from "next/link";
import { LuArrowUpRight } from "react-icons/lu";
import { SiGithub } from "react-icons/si";
import Navbar from "@/components/Navbar";
import { SectionEyebrow } from "@/components/SectionEyebrow";
import SiteFooter from "@/components/SiteFooter";
import { SponsorRow } from "@/components/SponsorRow";
import { SPONSORS } from "@/data/sponsors";
import { ctaButtonClass } from "@/lib/ctaButton";
import { groupSponsors, orderedSponsors, sponsorLink } from "@/lib/sponsors";
import {
  GITHUB_REPO_URL,
  breadcrumbJsonLd,
  jsonLdScript,
  pageMetadata,
  sponsorsPageJsonLd,
} from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Sponsors — Qooqi",
  description:
    "The people and organizations supporting Qooqi, the free and open-source workspace for coding agents.",
  path: "/sponsors",
});

const ORDERED_SPONSORS = orderedSponsors(SPONSORS);

const SPONSORS_JSONLD = [
  sponsorsPageJsonLd(
    ORDERED_SPONSORS.map((sponsor) => ({
      name: sponsor.name,
      url: sponsorLink(sponsor),
    })),
  ),
  breadcrumbJsonLd([
    { name: "Qooqi", path: "/" },
    { name: "Sponsors", path: "/sponsors" },
  ]),
];

export default function SponsorsPage() {
  const groups = groupSponsors(ORDERED_SPONSORS);
  const count = ORDERED_SPONSORS.length;

  return (
    <div className="flex min-h-screen flex-col bg-[var(--page-bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdScript(SPONSORS_JSONLD) }}
      />
      <Navbar />

      {/* Same container as the landing page, Navbar, and SiteFooter, so the
          heading starts flush under the logo. The sponsor list itself stays
          narrow inside it — a short list of names shouldn't stretch to 6xl. */}
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pt-10 pb-20 sm:px-6 sm:pt-14">
        <header>
          <SectionEyebrow as="p">Sponsors</SectionEyebrow>
          <h1 className="mt-2.5 text-[1.35rem] font-medium leading-[1.2] tracking-[-0.03em] sm:text-[1.5rem]">
            The people supporting Qooqi
          </h1>
          <p className="mt-3 max-w-3xl text-[13.5px] leading-[1.65] text-[var(--text-secondary)]">
            {count === 0
              ? "Qooqi is open-source software maintained on GitHub. This page will recognize public sponsors once sponsorship is configured."
              : "Everyone below chose to support open-source work they could otherwise use for free. Thank you."}
          </p>
        </header>

        {groups.length > 0 ? (
          <div className="mt-10 space-y-9">
            {groups.map((group) => (
              <section key={group.id}>
                <SectionEyebrow>{group.title}</SectionEyebrow>
                <ul className="mt-3 flex max-w-lg flex-col">
                  {group.sponsors.map((sponsor) => (
                    <li key={sponsor.login}>
                      <SponsorRow sponsor={sponsor} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        ) : (
          <p className="mt-10 text-[13px] text-[var(--text-tertiary)]">
            No public sponsors listed yet.
          </p>
        )}

        <section className="mt-12 border-t border-[var(--divide)] pt-8">
          <h2 className="text-[14px] font-medium tracking-[-0.01em]">Support Qooqi on GitHub</h2>
          <p className="mt-2 max-w-3xl text-[13px] leading-[1.65] text-[var(--text-secondary)]">
            Follow Qooqi development, star the repository, or report issues on GitHub.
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
            <Link
              href="/sponsor"
              className={ctaButtonClass({ variant: "secondary", width: "responsive" })}
            >
              Ways to support
              <LuArrowUpRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}

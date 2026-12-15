// FILE: data/sponsorTiers.ts
// Purpose: Shared support and sponsorship metadata used by /sponsor and its structured data.
// Layer: static content (server/client importable).
// Note: Keep tiers empty until Qooqi configures its own GitHub Sponsors profile on smolboon.

export type SponsorTier = {
  /** Stable key for a configured sponsorship tier. */
  id: string;
  /** Monthly price in whole USD. */
  amount: number;
  label: string;
  /** Group heading on /sponsors, e.g. "Backers". */
  plural: string;
  tagline: string;
  perks: string[];
  /** Gives the tier a subtle fill in the grid to mark it as the top tier. */
  featured?: boolean;
};

export const SPONSOR_TIERS: readonly SponsorTier[] = [];

export const SPONSOR_FUNDING_USES = [
  {
    title: "Development time",
    body: "The hours that go into new providers, worktree flows, and the parts of Qooqi that are tedious to get right.",
  },
  {
    title: "Reliable releases",
    body: "Signed installers, release testing across macOS, Windows, and Linux, and the fixes that follow a bad build.",
  },
  {
    title: "Docs and support",
    body: "Written guides, changelog entries, and answering the issues that come in after every release.",
  },
];

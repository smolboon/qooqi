export type SponsorTier = {
  id: string;
  amount: number;
  label: string;
  plural: string;
  tagline: string;
  perks: string[];
  featured?: boolean;
};

// Keep empty until Qooqi configures its own GitHub Sponsors profile on smolboon.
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

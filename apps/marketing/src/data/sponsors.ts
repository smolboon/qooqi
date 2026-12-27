// List only public GitHub sponsors and never store contribution amounts, which GitHub does not publish.

export type Sponsor = {
  login: string;
  name: string;
  avatarUrl: string;
  top?: boolean;
  since?: string;
  websiteUrl?: string;
  logoUrl?: string;
};

export const SPONSORS: readonly Sponsor[] = [];

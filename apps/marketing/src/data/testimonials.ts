export type TestimonialTier = 1 | 2 | 3;

export interface TestimonialSeed {
  id: string;
  tier: TestimonialTier;
  fallbackHandle: string;
  fallbackText: string;
  fallbackUrl: string;
  translation?: string;
  translationLang?: string;
}

// Keep empty until Qooqi has verified community posts; Testimonials hides itself when empty.
export const TESTIMONIALS: TestimonialSeed[] = [];

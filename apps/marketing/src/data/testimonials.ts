// FILE: data/testimonials.ts
// Purpose: Canonical list of Qooqi testimonials sourced from public posts.
// Layer: Static data
// Notes: Keep empty until Qooqi has verified community posts of its own. The
//        Testimonials section hides itself cleanly when this array is empty.

export type TestimonialTier = 1 | 2 | 3;

export interface TestimonialSeed {
  /** Numeric X status id — the only thing react-tweet needs to resolve a post. */
  id: string;
  /** Curation tier (1 = strongest social proof). Drives ordering. */
  tier: TestimonialTier;
  /** Handle to show if the live tweet cannot be fetched. */
  fallbackHandle: string;
  /** Text to show if the live tweet cannot be fetched. */
  fallbackText: string;
  /** Permalink, used for the fallback "view on X" link. */
  fallbackUrl: string;
  /**
   * Optional English translation, shown (with a "Translated from …" label) in
   * place of the original. react-tweet returns only the original-language text,
   * so the translation is supplied here.
   */
  translation?: string;
  /** Source language code of the original tweet (e.g. "zh"), for the label. */
  translationLang?: string;
}

// Ordered strongest-first; the section renders them as a single masonry wall.
export const TESTIMONIALS: TestimonialSeed[] = [];

// The content studio making ads for a creative test: Claude writes several different ads for the
// test's audience and offer, each with its own design, saved as a studio post so it can be edited.
import type { Post, ShotInput } from './content.ts';

export interface AdIdeasInput {
  test_id: number;
  count: number;
  /** The product to advertise, or null to let Claude choose. */
  sku: string | null;
  brief: string;
}

export interface AdIdea {
  /** The design, as a draft in the studio. */
  post: Post;
  /** Short name for the creative: the reason to buy it leads on. */
  label: string;
  primary_text: string;
  headline: string;
  description: string | null;
  /** Wording to check before it runs (brand rules and claims). */
  issues: string[];
  pack_id: number | null;
  /** What to photograph, for an AI picture behind the real pack; null when there is no pack shot. */
  shot: ShotInput | null;
}

export interface AdIdeasResult {
  /** For the owner: what is being compared and why. */
  summary: string;
  ideas: AdIdea[];
}

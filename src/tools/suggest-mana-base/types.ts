export interface SuggestManaBaseInput {
  color_requirements?: string;
  deck_list?: string;
  named_lands?: boolean;
  max_price?: number;
  deck_size?: number;
  format?: string;
  strategy?: string;
  average_cmc?: number;
  cheap_draw_ramp_count?: number;
  budget?: string;
  color_intensity?: Record<string, number>;
  special_requirements?: string[];
}

export interface ManaBaseParams {
  color_requirements: string;
  deck_size: number;
  named_lands?: boolean;
  max_price?: number;
  format?: string;
  strategy: string;
  average_cmc?: number;
  cheap_draw_ramp_count?: number;
  budget: string;
  color_intensity?: Record<string, number>;
  special_requirements: readonly string[];
}

export interface LandRecommendation {
  name: string;
  count: number;
  reason: string;
  unfilled?: boolean;
  usd?: number;
  set?: string;
  collector_number?: string;
  scryfall_uri?: string;
  price_fetched_at?: string;
  produces?: string[];
  tapped?: boolean;
}

export interface ManaBaseRecommendations {
  basics: LandRecommendation[];
  duals: LandRecommendation[];
  utility: LandRecommendation[];
  budget_alternatives: LandRecommendation[];
}

export type DualCyclePlan = Omit<LandRecommendation, 'count'>;

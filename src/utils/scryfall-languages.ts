export const SCRYFALL_LANGUAGE_CODES = [
  'en',
  'es',
  'fr',
  'de',
  'it',
  'pt',
  'ja',
  'ko',
  'ru',
  'zhs',
  'zht',
  'he',
  'la',
  'grc',
  'ar',
  'sa',
  'ph',
  'qya',
  'dw',
  'tlh',
] as const;

export function isSupportedScryfallLanguage(value: string): boolean {
  return (SCRYFALL_LANGUAGE_CODES as readonly string[]).includes(value.trim().toLowerCase());
}

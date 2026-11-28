export function defaultDeckSize(format?: string): number {
  return format === 'commander' || format === 'brawl' ? 100 : 60;
}

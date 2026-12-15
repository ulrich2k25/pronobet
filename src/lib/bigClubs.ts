// Poids 2 : tres grands clubs. Poids 1 : grands clubs.
const TIER_1 = [33, 34, 40, 42, 47, 49, 50, 66, 529, 530, 541, 157, 165, 168, 489, 492, 496, 497, 505, 81, 85, 91];
const TIER_2 = [
  536, 532, 533, 548, 531, 543, 487, 499, 502, 80, 79, 84, 116, 194, 197, 209, 211, 212, 228,
  48, 45, 51, 173, 169, 172, 247, 645, 611, 550, 569, 571, 257, 36, 52, 39, 549,
];

const WEIGHTS = new Map<number, number>();
for (const id of TIER_2) WEIGHTS.set(id, 1);
for (const id of TIER_1) WEIGHTS.set(id, 2);
// Le Barca et le Real passent toujours en tete.
for (const id of [529, 541]) WEIGHTS.set(id, 3);

export function clubWeight(id: number): number {
  return WEIGHTS.get(id) ?? 0;
}

// Jeunes, reserves, amicaux et football feminin sont ecartes d'apres le nom de la competition.
const EXCLUDED = /\bU-?\d{2}\b|youth|junior|reserve|friendl|amateur|primavera|women|feminin|femenin/i;

export function isExcludedCompetition(name?: string): boolean {
  return Boolean(name) && EXCLUDED.test(name as string);
}
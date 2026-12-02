// Helpers for product search (similarity score and synonyms).
export function calculateSimilarity(str1: string, str2: string): number {
  const matrix = [];
  const len1 = str1.length;
  const len2 = str2.length;

  for (let i = 0; i <= len2; i++) {
    matrix[i] = [i];
  }

  for (let j = 0; j <= len1; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= len2; i++) {
    for (let j = 1; j <= len1; j++) {
      if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1,
        );
      }
    }
  }

  const maxLen = Math.max(len1, len2);
  return ((maxLen - matrix[len2][len1]) / maxLen) * 100;
}

const synonymsMap: Record<string, string[]> = {
  handmade: ["artisan", "craft", "handcrafted", "homemade", "custom"],
  jewelry: ["jewellery", "accessories", "ornaments"],
  clothing: ["apparel", "garments", "wear", "fashion"],
  art: ["artwork", "painting", "drawing", "creative"],
  home: ["house", "decor", "decoration", "interior"],
  vintage: ["retro", "antique", "classic", "old"],
  wooden: ["wood", "timber", "oak", "pine"],
  ceramic: ["pottery", "clay", "porcelain"],
};

export function expandQueryWithSynonyms(query: string): string[] {
  const words = query.toLowerCase().split(" ");
  const expandedTerms = [query.toLowerCase()];

  words.forEach((word) => {
    Object.entries(synonymsMap).forEach(([key, synonyms]) => {
      if (synonyms.includes(word) || key === word) {
        expandedTerms.push(...synonyms, key);
      }
    });
  });

  return [...new Set(expandedTerms)];
}

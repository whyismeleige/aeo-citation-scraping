/**
 * build-prompts.js
 * ----------------
 * Parses prompts.md and outputs prompts.json with full metadata:
 * { query, brand, category, type, typeLabel }
 *
 * Usage: node build-prompts.js
 */

const fs = require("fs");
const path = require("path");

const MD_PATH  = path.resolve(__dirname, "prompts.md");
const OUT_PATH = path.resolve(__dirname, "prompts.json");

const TYPE_LABELS = {
  1: "Category Discovery",
  2: "Brand Comparison",
  3: "Brand Direct",
  4: "Problem/Solution",
  5: "High Intent Decision",
};

// Matches: ## boAt — Consumer Electronics
const BRAND_RE = /^## (.+?) — (.+)$/;
// Matches: ### Type 1 — Category Discovery (20)
const TYPE_RE  = /^### Type (\d) —/;
// Matches: 1. some prompt text
const PROMPT_RE = /^\d+\.\s+(.+)$/;

const lines  = fs.readFileSync(MD_PATH, "utf8").split("\n");
const output = [];

let currentBrand    = null;
let currentCategory = null;
let currentType     = null;

for (const raw of lines) {
  const line = raw.trim();

  const brandMatch = line.match(BRAND_RE);
  if (brandMatch) {
    currentBrand    = brandMatch[1].trim();
    currentCategory = brandMatch[2].trim();
    currentType     = null;
    continue;
  }

  const typeMatch = line.match(TYPE_RE);
  if (typeMatch) {
    currentType = parseInt(typeMatch[1], 10);
    continue;
  }

  const promptMatch = line.match(PROMPT_RE);
  if (promptMatch && currentBrand && currentType) {
    output.push({
      query:      promptMatch[1].trim(),
      brand:      currentBrand,
      category:   currentCategory,
      type:       currentType,
      typeLabel:  TYPE_LABELS[currentType],
    });
  }
}

fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2), "utf8");

// Verify counts
const byBrand = {};
for (const p of output) {
  byBrand[p.brand] = (byBrand[p.brand] || 0) + 1;
}

console.log(`✅ Built ${output.length} prompts → prompts.json\n`);
console.log("Per brand:");
for (const [brand, count] of Object.entries(byBrand)) {
  const ok = count === 100 ? "✓" : "✗";
  console.log(`  ${ok} ${brand.padEnd(20)} ${count}`);
}
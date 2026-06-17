"""
normalizer.py
-------------
Reads all batch_*.json files from ./results/, normalizes them,
extracts brand mentions + positions + citations, classifies intent,
and upserts into MongoDB.

Designed to be run after every batch by orchestrator.js,
so it's idempotent — re-running it is safe.
"""

from pathlib import Path
from datetime import datetime
from transformers import pipeline
import re, uuid, json, logging
import pymongo

# =============================================================================
# CONFIG
# =============================================================================
RESULTS_DIR  = Path(__file__).parent / "results"
MONGO_URI    = "mongodb://localhost:27017"
DB_NAME      = "aeo_citation_analysis"
COLLECTION   = "query_records"

BRANDS = [
    "boAt", "Minimalist", "Cult.fit", "Physics Wallah",
    "Zerodha", "Zoho", "Policybazaar", "Oziva",
    "MakeMyTrip", "IndiaHikes",
]

INTENT_LABELS = ["informational", "transactional", "commercial", "navigational"]

# =============================================================================
# LOGGING
# =============================================================================
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    handlers=[
        logging.StreamHandler(),
        logging.FileHandler("normalizer.log", encoding="utf-8"),
    ],
)
log = logging.getLogger(__name__)

# =============================================================================
# MONGO
# =============================================================================
client     = pymongo.MongoClient(MONGO_URI)
db         = client[DB_NAME]
collection = db[COLLECTION]

# Index on queryText so upserts are fast
collection.create_index([("queryText", 1), ("platform", 1)], unique=True)

# =============================================================================
# MODEL — load once
# =============================================================================
log.info("Loading intent classifier…")
intent_classifier = pipeline(
    "zero-shot-classification",
    model="facebook/bart-large-mnli",
    device=-1,   # CPU; change to 0 for GPU
)
log.info("Model loaded.")

# =============================================================================
# HELPERS
# =============================================================================
def get_query_intent(query: str) -> str:
    result = intent_classifier(query, INTENT_LABELS)
    return result["labels"][0]

def extract_brand_mentions(response_text: str) -> list[dict]:
    """
    Returns a list of {brand, position, paragraph} dicts.
    Position is the paragraph number (1-indexed) where the brand first appears.
    """
    mentions = []
    seen     = set()
    paragraphs = [p.strip() for p in response_text.split("\n") if p.strip()]

    for pos, para in enumerate(paragraphs, start=1):
        for brand in BRANDS:
            if brand.lower() in seen:
                continue
            if re.search(r'\b' + re.escape(brand) + r'\b', para, re.IGNORECASE):
                mentions.append({
                    "brand":     brand,
                    "position":  pos,
                    "paragraph": para[:200],   # first 200 chars for context
                })
                seen.add(brand.lower())

    return mentions

def extract_top_domains(citations: list[dict], n: int = 3) -> list[str]:
    seen   = []
    result = []
    for c in citations:
        domain = c.get("domain", "").replace("www.", "")
        if domain and domain not in seen:
            seen.append(domain)
            result.append(domain)
        if len(result) >= n:
            break
    return result

def is_own_site_cited(citations: list[dict], brand: str) -> bool:
    """Checks if the brand's own domain appears in citations."""
    brand_domain_map = {
        "boAt":           "boat-lifestyle.com",
        "Minimalist":     "beminimalist.co",
        "Cult.fit":       "cult.fit",
        "Physics Wallah": "physicswallah.live",
        "Zerodha":        "zerodha.com",
        "Zoho":           "zoho.com",
        "Policybazaar":   "policybazaar.com",
        "Oziva":          "oziva.in",
        "MakeMyTrip":     "makemytrip.com",
        "IndiaHikes":     "indiahikes.com",
    }
    own_domain = brand_domain_map.get(brand, "").lower()
    if not own_domain:
        return False
    for c in citations:
        if own_domain in c.get("domain", "").lower() or own_domain in c.get("url", "").lower():
            return True
    return False

def get_brand_position(mentions: list[dict], brand: str) -> int | None:
    """Returns the paragraph position of the first mention of the given brand."""
    for m in mentions:
        if m["brand"].lower() == brand.lower():
            return m["position"]
    return None

def check_citation_gap(mentions: list[dict], citations: list[dict], brand: str) -> bool:
    """
    Citation gap = brand is mentioned in response but own site is NOT cited.
    Returns True if there IS a citation gap.
    """
    brand_mentioned = any(m["brand"].lower() == brand.lower() for m in mentions)
    if not brand_mentioned:
        return False   # not mentioned at all, no gap to measure
    return not is_own_site_cited(citations, brand)

def normalize_record(item: dict) -> dict:
    """
    Takes a raw scraper output item and produces a normalized record
    ready for MongoDB.
    """
    query       = item.get("query", "")
    platform    = item.get("platform", "")
    brand       = item.get("brand", "")
    category    = item.get("category", "")
    type_num    = item.get("type", None)
    type_label  = item.get("typeLabel", "")
    response    = item.get("response", "")
    citations   = item.get("citations", [])
    follow_ups  = item.get("followUps", [])
    scraped_at  = item.get("scrapedAt", datetime.utcnow().isoformat())

    mentions       = extract_brand_mentions(response)
    top_domains    = extract_top_domains(citations)
    own_site_cited = is_own_site_cited(citations, brand)
    brand_position = get_brand_position(mentions, brand)
    citation_gap   = check_citation_gap(mentions, citations, brand)

    return {
        "queryId":        str(uuid.uuid4())[:8],
        "queryText":      query,
        "brand":          brand,
        "category":       category,
        "queryType":      type_num,
        "queryTypeLabel": type_label,
        "platform":       platform,
        "scrapedAt":      scraped_at,

        # ── Core AEO fields ──────────────────────────────────────────────────
        "brandMentioned":    brand_position is not None,
        "positionMentioned": brand_position,           # paragraph number or null
        "sourcesCited":      len(citations),
        "ownSiteCited":      own_site_cited,
        "top3rdPartyDomains": top_domains,
        "verbatimAIDescription": response[:500] if response else "",
        "citationGap":       citation_gap,

        # ── Full data ────────────────────────────────────────────────────────
        "allMentions":    mentions,
        "allCitations":   citations,
        "followUps":      follow_ups,
        "responseLength": len(response),
        "hasError":       bool(item.get("error")),
        "errorMessage":   item.get("error", ""),

        # Full HTML
        "pageHTML": item.get("pageHTML", ""),
    }

# =============================================================================
# MAIN
# =============================================================================
def main():
    batch_files = sorted(RESULTS_DIR.glob("batch_*.json"))
    if not batch_files:
        log.warning(f"No batch files found in {RESULTS_DIR}")
        return

    log.info(f"Found {len(batch_files)} batch file(s)")

    inserted = 0
    updated  = 0
    skipped  = 0

    for batch_path in batch_files:
        log.info(f"Processing {batch_path.name}…")
        try:
            with open(batch_path, "r", encoding="utf-8") as f:
                records = json.load(f)
        except Exception as e:
            log.error(f"  Could not read {batch_path.name}: {e}")
            continue

        for item in records:
            if not item.get("query") or not item.get("platform"):
                skipped += 1
                continue

            try:
                doc = normalize_record(item)

                # Add intent classification (slow — cached by query text)
                doc["queryIntent"] = get_query_intent(item["query"])

                # Upsert: match on queryText + platform
                result = collection.update_one(
                    {"queryText": doc["queryText"], "platform": doc["platform"]},
                    {"$set": doc},
                    upsert=True,
                )
                if result.upserted_id:
                    inserted += 1
                else:
                    updated += 1

            except Exception as e:
                log.error(f"  Error processing record: {e}")
                skipped += 1

    log.info(f"✅ Done — {inserted} inserted, {updated} updated, {skipped} skipped")
    log.info(f"Total in collection: {collection.count_documents({})}")

if __name__ == "__main__":
    main()
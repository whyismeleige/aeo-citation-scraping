/**
 * orchestrator.js
 * ---------------
 * Master controller for running 1000 prompts × 2 platforms sequentially.
 * - Reads prompts from prompts.json
 * - Checkpoints after every query so crashes lose nothing
 * - Saves results in batches of 10 to results/
 * - Logs everything to logs/run_<timestamp>.log
 * - Spawns Python normalizer after every completed batch
 *
 * Usage:
 *   node orchestrator.js                  ← runs all pending prompts
 *   node orchestrator.js --reset          ← clears checkpoint, starts fresh
 *   node orchestrator.js --start 200      ← skip to prompt index 200
 *   node orchestrator.js --dry-run        ← prints what would run, no scraping
 */

const fs = require("fs");
const path = require("path");
const { execSync, spawn } = require("child_process");
const { scrapePerplexity, scrapeChatGPT } = require("./scraper");

// =============================================================================
// CONFIG — tweak these if you're getting blocked
// =============================================================================
const CONFIG = {
  BATCH_SIZE: 10, // save results every N queries
  DELAY_BETWEEN_PLATFORMS_MS: [8_000, 14_000], // random between min/max
  DELAY_BETWEEN_QUERIES_MS: [45_000, 75_000], // longer gap between queries
  COOLDOWN_EVERY_N_QUERIES: 50, // take a longer break every N
  COOLDOWN_DURATION_MS: 5 * 60_000, // 5 minute cooldown
  MAX_RETRIES_PER_QUERY: 3, // retry failed queries
  RETRY_DELAY_MS: 15_000, // wait before retry
  RUN_PYTHON_NORMALIZER: false, // run normalizer after each batch
  PYTHON_CMD: "python3", // or "python" on Windows
  NORMALIZER_SCRIPT: "./normalizer.py",
};

// =============================================================================
// PATHS
// =============================================================================
const PROMPTS_PATH = path.resolve(__dirname, "prompts.json");
const CHECKPOINT_PATH = path.resolve(__dirname, "checkpoint.json");
const RESULTS_DIR = path.resolve(__dirname, "results");
const LOGS_DIR = path.resolve(__dirname, "logs");

for (const dir of [RESULTS_DIR, LOGS_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// =============================================================================
// LOGGER
// =============================================================================
const LOG_FILE = path.join(LOGS_DIR, `run_${Date.now()}.log`);
function log(msg, level = "INFO") {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + "\n", "utf8");
}
function logError(msg) {
  log(msg, "ERROR");
}
function logWarn(msg) {
  log(msg, "WARN");
}

// =============================================================================
// CHECKPOINT — tracks which queries are done
// =============================================================================
function loadCheckpoint() {
  if (!fs.existsSync(CHECKPOINT_PATH)) {
    return {
      completedIndices: [],
      failedIndices: [],
      startedAt: new Date().toISOString(),
    };
  }
  try {
    return JSON.parse(fs.readFileSync(CHECKPOINT_PATH, "utf8"));
  } catch {
    logWarn("Checkpoint file corrupted, starting fresh.");
    return {
      completedIndices: [],
      failedIndices: [],
      startedAt: new Date().toISOString(),
    };
  }
}

function saveCheckpoint(checkpoint) {
  fs.writeFileSync(
    CHECKPOINT_PATH,
    JSON.stringify(checkpoint, null, 2),
    "utf8",
  );
}

// =============================================================================
// BATCH FILE HELPERS
// =============================================================================
function getBatchPath(batchNumber) {
  const padded = String(batchNumber).padStart(4, "0");
  return path.join(RESULTS_DIR, `batch_${padded}.json`);
}

function loadBatch(batchNumber) {
  const p = getBatchPath(batchNumber);
  if (!fs.existsSync(p)) return [];
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return [];
  }
}

function saveBatch(batchNumber, records) {
  const p = getBatchPath(batchNumber);
  fs.writeFileSync(p, JSON.stringify(records, null, 2), "utf8");
  log(
    `  💾 Batch ${batchNumber} saved → ${path.basename(p)} (${records.length} records)`,
  );
}

// =============================================================================
// DELAY HELPERS
// =============================================================================
function randomDelay(minMs, maxMs) {
  return minMs + Math.floor(Math.random() * (maxMs - minMs));
}

async function sleep(ms, label = "") {
  const secs = (ms / 1000).toFixed(1);
  log(`  ⏳ Waiting ${secs}s${label ? " " + label : ""}…`);
  return new Promise((r) => setTimeout(r, ms));
}

// =============================================================================
// PYTHON NORMALIZER
// =============================================================================
function runNormalizer() {
  if (!CONFIG.RUN_PYTHON_NORMALIZER) return;
  if (!fs.existsSync(path.resolve(__dirname, CONFIG.NORMALIZER_SCRIPT))) {
    logWarn("normalizer.py not found, skipping.");
    return;
  }
  try {
    log("  🐍 Running Python normalizer…");
    execSync(`${CONFIG.PYTHON_CMD} ${CONFIG.NORMALIZER_SCRIPT}`, {
      cwd: __dirname,
      stdio: "pipe",
      timeout: 600_000,
    });
    log("  ✅ Normalizer finished.");
  } catch (err) {
    logWarn(`Normalizer failed: ${err.message}`);
  }
}

// =============================================================================
// SINGLE QUERY RUNNER WITH RETRY
// =============================================================================
async function runQueryWithRetry(query, queryIndex, platforms) {
  const results = [];

  for (const platform of platforms) {
    let lastError = null;

    for (let attempt = 1; attempt <= CONFIG.MAX_RETRIES_PER_QUERY; attempt++) {
      try {
        log(
          `  → [${platform.name.toUpperCase()}] attempt ${attempt}/${CONFIG.MAX_RETRIES_PER_QUERY}`,
        );
        const result = await platform.fn(query);

        if (result.error && !result.response) {
          throw new Error(result.error);
        }

        result.queryIndex = queryIndex;
        results.push(result);
        log(
          `  ✅ [${platform.name.toUpperCase()}] OK — ${result.response?.length || 0} chars, ${result.citations?.length || 0} citations`,
        );
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        logWarn(
          `  ⚠ [${platform.name.toUpperCase()}] attempt ${attempt} failed: ${err.message}`,
        );
        if (attempt < CONFIG.MAX_RETRIES_PER_QUERY) {
          // If rate limited, wait much longer before retry
          const waitMs =
            err.message === "CHATGPT_RATE_LIMITED"
              ? 5 * 60_000 // 5 minutes
              : CONFIG.RETRY_DELAY_MS;
          await sleep(
            waitMs,
            err.message === "CHATGPT_RATE_LIMITED"
              ? "(ChatGPT rate limit cooldown)"
              : "(retry backoff)",
          );
        }
      }
    }

    if (lastError) {
      logError(
        `  ✗ [${platform.name.toUpperCase()}] all retries exhausted for: "${query}"`,
      );
      results.push({
        platform: platform.name,
        query,
        queryIndex,
        response: "",
        citations: [],
        followUps: [],
        error: lastError.message,
        scrapedAt: new Date().toISOString(),
      });
    }

    // delay between platforms (not after the last one)
    if (platform !== platforms[platforms.length - 1]) {
      const wait = randomDelay(...CONFIG.DELAY_BETWEEN_PLATFORMS_MS);
      await sleep(wait, "(between platforms)");
    }
  }

  return results;
}

// =============================================================================
// PROGRESS DISPLAY
// =============================================================================
function printProgress(current, total, completed, failed, startTime) {
  const elapsed = (Date.now() - startTime) / 1000;
  const rate = completed / elapsed; // queries per second
  const remaining = total - completed - failed;
  const eta = rate > 0 ? remaining / rate : 0;
  const etaStr =
    eta > 3600 ? `${(eta / 3600).toFixed(1)}h` : `${(eta / 60).toFixed(0)}m`;

  const bar =
    "█".repeat(Math.floor((completed / total) * 20)) +
    "░".repeat(20 - Math.floor((completed / total) * 20));

  log(
    `\n  Progress: [${bar}] ${completed}/${total} done, ${failed} failed, ETA ~${etaStr}`,
  );
}

// =============================================================================
// MAIN RUNNER
// =============================================================================
async function run() {
  const args = process.argv.slice(2);
  const isDryRun = args.includes("--dry-run");
  const doReset = args.includes("--reset");
  const startIdx = args.includes("--start")
    ? parseInt(args[args.indexOf("--start") + 1], 10)
    : 0;

  // Load prompts
  if (!fs.existsSync(PROMPTS_PATH)) {
    logError(`prompts.json not found at ${PROMPTS_PATH}`);
    logError(`Run: node build-prompts.js  to generate it first.`);
    process.exit(1);
  }
  const prompts = JSON.parse(fs.readFileSync(PROMPTS_PATH, "utf8"));
  log(`📋 Loaded ${prompts.length} prompts from prompts.json`);

  // Checkpoint
  if (doReset) {
    fs.writeFileSync(
      CHECKPOINT_PATH,
      JSON.stringify({ completedIndices: [], failedIndices: [] }),
    );
    log("🔄 Checkpoint reset.");
  }
  const checkpoint = loadCheckpoint();
  const completedSet = new Set(checkpoint.completedIndices);
  const failedSet = new Set(checkpoint.failedIndices);

  // Platforms
  const platforms = [
    { name: "perplexity", fn: scrapePerplexity },
    { name: "chatgpt", fn: scrapeChatGPT },
  ];

  // Filter pending
  const pending = prompts
    .map((p, i) => ({ ...p, _index: i }))
    .filter((p) => p._index >= startIdx && !completedSet.has(p._index));

  log(
    `🚀 Pending: ${pending.length} queries (${completedSet.size} already done, ${failedSet.size} previously failed)`,
  );
  log(`📁 Results → ${RESULTS_DIR}`);
  log(`📝 Log     → ${LOG_FILE}`);

  if (isDryRun) {
    log("\n[DRY RUN] Would run these queries:");
    pending.slice(0, 10).forEach((p) => log(`  [${p._index}] ${p.query}`));
    if (pending.length > 10) log(`  … and ${pending.length - 10} more`);
    return;
  }

  const startTime = Date.now();
  let batchBuffer = [];
  let currentBatch =
    Math.floor(
      (checkpoint.completedIndices[checkpoint.completedIndices.length - 1] ??
        0) / CONFIG.BATCH_SIZE,
    ) + 1;

  for (let i = 0; i < pending.length; i++) {
    const { query, brand, category, type, _index } = pending[i];

    log(`\n${"═".repeat(70)}`);
    log(
      `[${_index + 1}/${prompts.length}] ${brand} | Type ${type} | "${query}"`,
    );
    log("═".repeat(70));

    // Cooldown every N queries
    if (i > 0 && i % CONFIG.COOLDOWN_EVERY_N_QUERIES === 0) {
      log(
        `\n🧊 COOLDOWN — taking a ${CONFIG.COOLDOWN_DURATION_MS / 60000} minute break to avoid rate limits…`,
      );
      await sleep(CONFIG.COOLDOWN_DURATION_MS, "(scheduled cooldown)");
    }

    try {
      const results = await runQueryWithRetry(query, _index, platforms);

      // Tag each result with metadata from prompts.json
      for (const r of results) {
        r.brand = brand;
        r.category = category;
        r.type = type;
      }

      batchBuffer.push(...results);

      // Mark complete
      checkpoint.completedIndices.push(_index);
      saveCheckpoint(checkpoint);

      // Save batch when full
      if (batchBuffer.length >= CONFIG.BATCH_SIZE * 2) {
        // ×2 because 2 platforms per query
        saveBatch(currentBatch, batchBuffer);
        runNormalizer();
        batchBuffer = [];
        currentBatch++;
      }
    } catch (err) {
      logError(`Unhandled error for query [${_index}]: ${err.message}`);
      checkpoint.failedIndices.push(_index);
      saveCheckpoint(checkpoint);
    }

    printProgress(
      _index + 1,
      prompts.length,
      checkpoint.completedIndices.length,
      checkpoint.failedIndices.length,
      startTime,
    );

    // Inter-query delay (skip after last)
    if (i < pending.length - 1) {
      const wait = randomDelay(...CONFIG.DELAY_BETWEEN_QUERIES_MS);
      await sleep(wait, "(between queries)");
    }
  }

  // Save any remaining buffer
  if (batchBuffer.length > 0) {
    saveBatch(currentBatch, batchBuffer);
    runNormalizer();
  }

  const elapsed = ((Date.now() - startTime) / 3600000).toFixed(2);
  log(
    `\n✅ DONE — ${checkpoint.completedIndices.length} completed, ${checkpoint.failedIndices.length} failed in ${elapsed}h`,
  );
  log(`📁 All results in: ${RESULTS_DIR}`);

  if (checkpoint.failedIndices.length > 0) {
    log(`\n⚠ Failed indices: ${checkpoint.failedIndices.join(", ")}`);
    log(`  Re-run failed ones with: node orchestrator.js --retry-failed`);
  }
}

run().catch((err) => {
  logError(`Fatal: ${err.message}`);
  process.exit(1);
});

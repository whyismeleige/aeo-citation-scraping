/**
 * scraper.js
 * ----------
 * Your original scraper, modified to:
 * 1. Export scrapePerplexity and scrapeChatGPT (so orchestrator can import them)
 * 2. NOT auto-run on require()  (removed the run() call at the bottom)
 * 3. Smarter Perplexity input detection (handles UI changes)
 * 4. chatgpt_cookies.json path resolved relative to this file
 *
 * Everything else is exactly your original logic.
 */

const { launchBrowser, delay } = require("./base-browser");
const fs   = require("fs");
const path = require("path");

// =============================================================================
// COOKIE LOADING
// =============================================================================
const CHATGPT_COOKIES_PATH = path.resolve(__dirname, "chatgpt_cookies.json");

function loadChatGPTCookies() {
  if (!fs.existsSync(CHATGPT_COOKIES_PATH)) {
    throw new Error(
      `chatgpt_cookies.json not found at: ${CHATGPT_COOKIES_PATH}\n` +
        `  → Follow the instructions in export_chatgpt_cookies.js to generate it.`,
    );
  }
  const raw = fs.readFileSync(CHATGPT_COOKIES_PATH, "utf8");
  const cookies = JSON.parse(raw);
  if (!Array.isArray(cookies) || cookies.length === 0) {
    throw new Error("chatgpt_cookies.json is empty or malformed.");
  }
  return normaliseCookies(cookies);
}

function normaliseCookies(raw) {
  return raw.map((c) => {
    let domain = c.domain ?? ".chatgpt.com";
    const isHostOnly =
      c.hostOnly === true || String(c.name).startsWith("__Host-");
    if (isHostOnly) {
      domain = domain.replace(/^\./, "");
    } else {
      if (!domain.startsWith(".")) domain = "." + domain;
    }
    const sameSite = normaliseSameSite(c.sameSite);
    const cookie = {
      name:     c.name,
      value:    c.value ?? "",
      domain,
      path:     c.path ?? "/",
      secure:   sameSite === "None" ? true : (c.secure ?? true),
      httpOnly: c.httpOnly ?? false,
      sameSite,
    };
    const expiry = c.expirationDate ?? c.expires;
    if (expiry && expiry > 0 && !c.session) {
      cookie.expires = Math.floor(expiry);
    }
    return cookie;
  });
}

function normaliseSameSite(value) {
  if (!value) return "Lax";
  const v = String(value).toLowerCase();
  if (v === "strict")        return "Strict";
  if (v === "none")          return "None";
  if (v === "no_restriction") return "None";
  if (v === "unspecified")   return "Lax";
  return "Lax";
}

async function dismissChatGPTRateLimit(page) {
  try {
    // Look for the modal by its text content
    const modal = await page.$('div[role="dialog"], .modal, [class*="modal"]').catch(() => null);
    const bodyText = await page.$eval('body', el => el.innerText).catch(() => '');
    
    if (bodyText.includes('Too many requests') || bodyText.includes('making requests too quickly')) {
      console.log('  ⚠ ChatGPT rate limit modal detected');
      
      // Click "Got it" button
      const gotItBtn = await page.$('button:has-text("Got it")').catch(() => null)
        ?? await page.$('button:has-text("OK")').catch(() => null)
        ?? await page.$('button:has-text("Dismiss")').catch(() => null);
      
      if (gotItBtn) {
        await gotItBtn.click();
        console.log('  ✓ Dismissed rate limit modal');
        await new Promise(r => setTimeout(r, 1000));
      }

      // Now throw so orchestrator retries after backoff
      throw new Error('CHATGPT_RATE_LIMITED');
    }
  } catch (err) {
    if (err.message === 'CHATGPT_RATE_LIMITED') throw err;
    // ignore other errors here
  }
}

// =============================================================================
// PERPLEXITY SCRAPER
// =============================================================================
async function scrapePerplexity(query) {
  const browser = await launchBrowser();
  const page    = await browser.newPage();
  try {
    await page.setExtraHTTPHeaders({
      "Accept-Language": "en-IN,en;q=0.9",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    });

    await page.goto("https://www.perplexity.ai", {
      waitUntil: "domcontentloaded",
      timeout:   60_000,
    });
    await delay(2000, 3000);
    await dismissCookieBanner(page);

    // Try multiple selectors — Perplexity updates their UI often
    const INPUT_SELECTORS = [
      '[id="ask-input"][contenteditable="true"]',
      'textarea[placeholder*="Ask"]',
      'textarea[placeholder*="Search"]',
      'div[contenteditable="true"]',
      "textarea",
    ];

    let inputEl = null;
    for (const sel of INPUT_SELECTORS) {
      try {
        await page.waitForSelector(sel, { timeout: 5_000 });
        inputEl = await page.$(sel);
        if (inputEl) { console.log(`  ✓ Perplexity input found: ${sel}`); break; }
      } catch { /* try next */ }
    }

    if (!inputEl) throw new Error("Could not find Perplexity search input.");

    await inputEl.click();
    await delay(300, 600);
    await page.keyboard.type(query, { delay: 55 });
    await delay(400, 700);
    await page.keyboard.press("Enter");

    await page.waitForSelector(".prose", { timeout: 30_000 });
    await waitForStableText(page, ".prose");
    await delay(1500, 2500);

    const responseText = await page
      .$eval(".prose", (el) => el.innerText.trim())
      .catch(() => "");

    const citations  = await extractPerplexityCitations(page);
    const followUps  = await extractPerplexityFollowUps(page);

    const pageHTML = await page.content().catch(() => "")

    return {
      platform:  "perplexity",
      query,
      response:  responseText,
      citations,
      followUps,
      pageHTML,
      scrapedAt: new Date().toISOString(),
    };
  } catch (err) {
    console.error(`  ✗ Perplexity error for "${query}": ${err.message}`);
    return {
      platform:  "perplexity",
      query,
      response:  "",
      citations: [],
      followUps: [],
      error:     err.message,
      scrapedAt: new Date().toISOString(),
    };
  } finally {
    await browser.close();
  }
}

async function extractPerplexityCitations(page) {
  try {
    let sourcesBtn = await page.$('button:has-text("sources")').catch(() => null);
    if (!sourcesBtn) {
      const allBtns = await page.$$('button[type="button"]');
      for (const btn of allBtns) {
        const text = await btn.evaluate((el) => el.innerText).catch(() => "");
        if (/\d+\s+source/i.test(text)) { sourcesBtn = btn; break; }
      }
    }
    if (!sourcesBtn) { console.log("  ⚠ Perplexity: no sources button found"); return []; }

    await sourcesBtn.click();
    console.log("  ✓ Perplexity: opened citations panel");

    await page
      .waitForSelector('[role="tabpanel"][id*="citation"] a[href]', { timeout: 8_000 })
      .catch(() => null);
    await new Promise((r) => setTimeout(r, 800));

    const citations = await page
      .$$eval('[role="tabpanel"][id*="citation"] a[href]', (anchors) =>
        anchors
          .filter(
            (a) => a.href && !a.href.includes("perplexity.ai") && a.href.startsWith("http"),
          )
          .map((a) => ({
            url:     a.href,
            domain:  a.querySelector("span.text-xs")?.innerText?.trim() || "",
            title:   a.querySelector("span.font-medium")?.innerText?.trim() || "",
            snippet:
              a.querySelector("span.wrap-anywhere")?.innerText?.trim() ||
              a.querySelectorAll("span.text-quiet")[1]?.innerText?.trim() ||
              "",
          }))
          .filter((c, i, arr) => arr.findIndex((x) => x.url === c.url) === i),
      )
      .catch(() => []);

    const closeBtn = await page
      .$('[role="tabpanel"] button[aria-label="Close"]')
      .catch(() => null);
    if (closeBtn) { await closeBtn.click(); await new Promise((r) => setTimeout(r, 400)); }

    return citations;
  } catch (err) {
    console.warn(`  ⚠ Perplexity citation extraction failed: ${err.message}`);
    return [];
  }
}

async function extractPerplexityFollowUps(page) {
  try {
    return await page
      .$$eval('button[type="button"] div[class*="text-start"]', (divs) =>
        divs.map((d) => d.innerText.trim()).filter((t) => t.length > 15 && t.length < 300),
      )
      .catch(() => []);
  } catch (err) {
    console.warn(`  ⚠ Perplexity follow-up extraction failed: ${err.message}`);
    return [];
  }
}

// =============================================================================
// CHATGPT SCRAPER
// =============================================================================
async function scrapeChatGPT(query) {
  let cookies;
  try {
    cookies = loadChatGPTCookies();
    console.log(`  ✓ Loaded ${cookies.length} ChatGPT cookies from disk`);
  } catch (err) {
    console.error(`  ✗ Cookie load failed: ${err.message}`);
    return {
      platform:  "chatgpt",
      query,
      response:  "",
      citations: [],
      followUps: [],
      error:     err.message,
      scrapedAt: new Date().toISOString(),
    };
  }

  const browser = await launchBrowser();
  let context = null;
  let isPlaywright = false;

  if (typeof browser.contexts === "function") {
    isPlaywright = true;
    const existing = browser.contexts();
    context = existing.length > 0 ? existing[0] : await browser.newContext();
    for (const cookie of cookies) {
      try { await context.addCookies([cookie]); }
      catch (err) { console.warn(`  ⚠ Skipping cookie "${cookie.name}": ${err.message}`); }
    }
    console.log("  ✓ Cookies injected via context.addCookies (Playwright)");
  }

  const page = isPlaywright ? await context.newPage() : await browser.newPage();

  try {
    await page.setExtraHTTPHeaders({
      "Accept-Language": "en-IN,en;q=0.9",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    });

    await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded", timeout: 60_000 });

    if (!isPlaywright) {
      await page.setCookie(...cookies);
      console.log("  ✓ Cookies injected via page.setCookie (Puppeteer)");
    }

    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    await delay(2500, 3500);

    const isLoggedIn = await checkChatGPTLoggedIn(page);
    if (!isLoggedIn) {
      throw new Error(
        "Still on login page after injecting cookies.\n" +
          "  → Your session may have expired. Re-export chatgpt_cookies.json",
      );
    }
    console.log("  ✓ ChatGPT: logged in successfully");
    await dismissCookieBanner(page);

    const INPUT_SEL = '#prompt-textarea[contenteditable="true"]';
    await page.waitForSelector(INPUT_SEL, { timeout: 15_000 }).catch(() => null);
    const inputEl =
      (await page.$(INPUT_SEL)) ??
      (await page.$("textarea[name='prompt-textarea']")) ??
      (await page.$("textarea"));
    if (!inputEl) throw new Error("Could not find ChatGPT input element.");

    await inputEl.click();
    await delay(300, 600);
    await page.keyboard.type(query, { delay: 60 });
    await delay(400, 700);

    const sendBtn = await page.$('[data-testid="send-button"]');
    if (sendBtn) { await sendBtn.click(); } else { await page.keyboard.press("Enter"); }

    const ASSISTANT_MSG_SEL = '[data-message-author-role="assistant"]';
    await page.waitForSelector(ASSISTANT_MSG_SEL, { timeout: 30_000 });
    await waitForChatGPTStreamEnd(page);
    await dismissChatGPTRateLimit(page);
    await delay(1500, 2500);

    const responseText = await page
      .$$eval('[data-message-author-role="assistant"]', (els) => {
        const last  = els[els.length - 1];
        const prose =
          last.querySelector(".markdown") ??
          last.querySelector("[class*='prose']") ??
          last;
        return prose.innerText.trim();
      })
      .catch(() => "");

    const citations = await extractChatGPTCitations(page);
    const followUps = await extractChatGPTFollowUps(page);

    const pageHTML = await page.content().catch(() => "")
    
    return {
      platform:  "chatgpt",
      query,
      response:  responseText,
      citations,
      followUps,
      pageHTML,
      scrapedAt: new Date().toISOString(),
    };
  } catch (err) {
    console.error(`  ✗ ChatGPT error for "${query}": ${err.message}`);
    return {
      platform:  "chatgpt",
      query,
      response:  "",
      citations: [],
      followUps: [],
      error:     err.message,
      scrapedAt: new Date().toISOString(),
    };
  } finally {
    await browser.close();
  }
}

async function checkChatGPTLoggedIn(page) {
  const url = page.url();
  if (
    url.includes("/auth/") ||
    url.includes("/login") ||
    url.includes("accounts.google.com") ||
    url.includes("auth0.com")
  ) return false;
  const hasComposer = await page
    .$('#prompt-textarea, [data-testid="send-button"], nav[aria-label="Chat history"]')
    .catch(() => null);
  return !!hasComposer;
}

async function waitForChatGPTStreamEnd(page, maxMs = 90_000) {
  const STOP_BTN = '[data-testid="stop-button"]';
  const start    = Date.now();
  await page.waitForSelector(STOP_BTN, { timeout: 15_000 }).catch(() => null);
  while (Date.now() - start < maxMs) {
    await new Promise((r) => setTimeout(r, 1000));
    const stillStreaming = await page.$(STOP_BTN).catch(() => null);
    if (!stillStreaming) {
      console.log("  ✓ ChatGPT: streaming finished");
      await new Promise((r) => setTimeout(r, 1200));
      return;
    }
  }
  console.warn("  ⚠ ChatGPT: stream timeout reached, proceeding anyway");
}

async function extractChatGPTCitations(page) {
  const CITATION_LINK_SEL = 'a[href*="utm_source=chatgpt.com"]';
  try {
    const allSourcesBtns = await page.$$('button[aria-label="Sources"]').catch(() => []);
    const sourcesBtn =
      allSourcesBtns.length > 0 ? allSourcesBtns[allSourcesBtns.length - 1] : null;

    if (!sourcesBtn) { console.log("  ⚠ ChatGPT: no Sources button found"); return []; }

    await sourcesBtn.evaluate((el) => el.click());
    console.log("  ✓ ChatGPT: opened Sources panel");

    await page.waitForSelector(CITATION_LINK_SEL, { timeout: 8_000 }).catch(() => null);
    await new Promise((r) => setTimeout(r, 800));

    const citations = await page
      .$$eval(CITATION_LINK_SEL, (anchors) =>
        anchors
          .filter((a) => {
            try {
              const host = new URL(a.href).hostname;
              return (
                host !== "chatgpt.com" &&
                !host.endsWith(".chatgpt.com") &&
                host !== "openai.com" &&
                !host.endsWith(".openai.com")
              );
            } catch { return false; }
          })
          .map((a) => {
            let cleanUrl = a.href;
            try {
              const u = new URL(a.href);
              u.searchParams.delete("utm_source");
              cleanUrl = u.toString();
            } catch {}
            const titleEl   = a.querySelector("div.font-semibold") ?? a.querySelector("div[class*='font-semibold']");
            const snippetEl = a.querySelector("div.text-token-text-secondary") ?? a.querySelector("div[class*='text-secondary']");
            return {
              url:     cleanUrl,
              domain:  new URL(a.href).hostname.replace(/^www\./, ""),
              title:   titleEl?.innerText?.trim()   || "",
              snippet: snippetEl?.innerText?.trim() || "",
            };
          })
          .filter((c, i, arr) => arr.findIndex((x) => x.url === c.url) === i),
      )
      .catch(() => []);

    const closeBtn = await page
      .$('[data-testid="bar-search-sources-header"] button[aria-label="Close"]')
      .catch(() => null);
    if (closeBtn) {
      await closeBtn.click();
      await new Promise((r) => setTimeout(r, 400));
      console.log("  ✓ ChatGPT: closed Sources panel");
    }
    return citations;
  } catch (err) {
    console.warn(`  ⚠ ChatGPT citation extraction failed: ${err.message}`);
    return [];
  }
}

async function extractChatGPTFollowUps(page) {
  try {
    const candidates = await page
      .$$eval(
        [
          'button[class*="suggestion"]',
          'div[class*="suggestion"] button',
          'div[class*="followup"] button',
          'button[type="button"]:not([data-testid])',
        ].join(", "),
        (btns) =>
          btns
            .map((b) => b.innerText.trim())
            .filter(
              (t) =>
                t.length > 10 &&
                t.length < 250 &&
                !t.match(/^(Send|Stop|Search|Copy|Like|Dislike|Share|Regenerate)$/i),
            ),
      )
      .catch(() => []);
    return [...new Set(candidates)];
  } catch (err) {
    console.warn(`  ⚠ ChatGPT follow-up extraction failed: ${err.message}`);
    return [];
  }
}

// =============================================================================
// SHARED HELPERS
// =============================================================================
async function dismissCookieBanner(page) {
  const candidates = [
    'button:has-text("Accept all")',
    'button:has-text("Accept All")',
    'button:has-text("Accept")',
    'button:has-text("Reject all")',
    'button:has-text("Reject All")',
    'button:has-text("Decline")',
    '[aria-label="Accept cookies"]',
    "#onetrust-accept-btn-handler",
  ];
  for (const sel of candidates) {
    try {
      const btn = await page.$(sel);
      if (btn) {
        await btn.click();
        console.log(`  ✓ Cookie banner dismissed (${sel})`);
        await new Promise((r) => setTimeout(r, 800));
        return;
      }
    } catch { /* not present */ }
  }
}

async function waitForStableText(page, selector, maxMs = 30_000) {
  const start = Date.now();
  let prev    = -1;
  while (Date.now() - start < maxMs) {
    await new Promise((r) => setTimeout(r, 1000));
    const len = await page.$eval(selector, (el) => el.innerText.length).catch(() => 0);
    if (len > 0 && len === prev) return;
    prev = len;
  }
}

// =============================================================================
// EXPORTS
// =============================================================================
module.exports = { scrapePerplexity, scrapeChatGPT };
const express = require("express");
const { chromium } = require("playwright");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 10000;
const BASE_URL = (process.env.LAMIX_BASE_URL || "https://panel.lamix.org").replace(/\/$/, "");
const LOGIN_URL = process.env.LAMIX_LOGIN_URL || `${BASE_URL}/login`;
const RANGES_PATH = process.env.LAMIX_RANGES_PATH || "/range-rates";
const USERNAME = process.env.LAMIX_USERNAME;
const PASSWORD = process.env.LAMIX_PASSWORD;
const API_SECRET = process.env.API_SECRET;
const KEEPALIVE_MS = Number(process.env.KEEPALIVE_MS || 600000);
const MAX_PER_REQUEST = Number(process.env.MAX_PER_REQUEST || 1000);
// Which plan column's rate to report (the column header on the ranges page, e.g. "7/1").
const RATE_PLAN = (process.env.LAMIX_RATE_PLAN || "7/1").trim();

if (!USERNAME || !PASSWORD) console.error("[startup] Missing LAMIX_USERNAME or LAMIX_PASSWORD.");
if (!API_SECRET) console.error("[startup] Missing API_SECRET. Requests will be rejected.");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

let browser = null;
let context = null;
let page = null; // one warm ranges page, reused for every request
let starting = null;
let queue = Promise.resolve(); // one job at a time

// ---------- browser / login ----------

async function launchBrowser() {
  if (browser) return browser;
  browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      "--no-first-run",
      "--js-flags=--max-old-space-size=128",
    ],
  });
  browser.on("disconnected", () => {
    browser = null;
    context = null;
    page = null;
  });
  return browser;
}

async function newContext() {
  const b = await launchBrowser();
  const ctx = await b.newContext({ userAgent: USER_AGENT, acceptDownloads: true });
  await ctx.route("**/*", (route) => {
    const t = route.request().resourceType();
    if (t === "image" || t === "font" || t === "media") return route.abort();
    return route.continue();
  });
  return ctx;
}

async function hasPasswordBox(p) {
  return (await p.locator('input[type="password"]:visible').count()) > 0;
}

async function login() {
  console.log("[login] Logging in...");
  if (context) await context.close().catch(() => {});
  context = await newContext();
  const p = await context.newPage();
  try {
    await p.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    const passField = p.locator('input[type="password"]:visible').first();
    await passField.waitFor({ state: "visible", timeout: 20000 });

    const userSelectors = [
      'input[name="username"]',
      'input[name="email"]',
      'input[name="login"]',
      'input[type="email"]',
      "input#username",
      "input#email",
      'input[placeholder*="sername" i]',
      'input[placeholder*="mail" i]',
      'input[type="text"]',
      "input:not([type])",
    ];
    let userField = null;
    for (const sel of userSelectors) {
      const el = p.locator(`${sel}:visible`).first();
      if ((await el.count()) > 0) {
        userField = el;
        break;
      }
    }
    if (!userField) throw new Error("Username field not found.");

    await userField.fill(USERNAME);
    await passField.fill(PASSWORD);

    const submitSelectors = [
      'button[type="submit"]',
      'button:has-text("Login")',
      'button:has-text("Log in")',
      'button:has-text("Sign in")',
      'input[type="submit"]',
      "button:visible",
    ];
    let submitted = false;
    for (const sel of submitSelectors) {
      const el = p.locator(`${sel}:visible`).first();
      if ((await el.count()) > 0) {
        await el.click();
        submitted = true;
        break;
      }
    }
    if (!submitted) await passField.press("Enter");

    await passField.waitFor({ state: "hidden", timeout: 15000 }).catch(() => {});
    if (await hasPasswordBox(p)) throw new Error("Login failed. Check LAMIX_USERNAME / LAMIX_PASSWORD.");
  } finally {
    await p.close().catch(() => {});
  }
  console.log("[login] OK");
}

// ---------- ranges page ----------

function searchBox(p) {
  return p
    .locator(
      'input[placeholder*="range" i]:visible, input[type="search"]:visible, input[type="text"]:visible'
    )
    .first();
}

async function openRangesPage() {
  if (!context) await login();
  page = await context.newPage();
  await page.goto(`${BASE_URL}${RANGES_PATH}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  if (await hasPasswordBox(page)) {
    await page.close().catch(() => {});
    page = null;
    await login();
    page = await context.newPage();
    await page.goto(`${BASE_URL}${RANGES_PATH}`, { waitUntil: "domcontentloaded", timeout: 30000 });
    if (await hasPasswordBox(page)) throw new Error("SESSION_EXPIRED");
  }
  await searchBox(page).waitFor({ state: "visible", timeout: 15000 });
}

async function ensurePage() {
  if (page && !page.isClosed()) return page;
  if (!starting) {
    starting = openRangesPage().finally(() => {
      starting = null;
    });
  }
  await starting;
  return page;
}

async function resetAll() {
  if (page) await page.close().catch(() => {});
  if (context) await context.close().catch(() => {});
  page = null;
  context = null;
}

// Reads the visible rows of the ranges table.
async function readRows(p) {
  const rows = await p.evaluate((plan) => {
    const tables = Array.from(document.querySelectorAll("table"));
    for (const t of tables) {
      const head = (t.querySelector("thead") || t.rows[0] || {}).innerText || "";
      if (!/name/i.test(head) || !/prefix/i.test(head)) continue;
      // Find columns by their header text, so the order of columns does not matter.
      const headRow = t.querySelector("thead tr") || t.rows[0];
      const ths = headRow
        ? Array.from(headRow.children).map((h) => (h.textContent || "").replace(/[\u2190-\u21FF\u25B2\u25BC\u25B4\u25BE]/g, "").replace(/\s+/g, " ").trim())
        : [];
      const find = (re) => ths.findIndex((h) => re.test(h));
      let iName = find(/name/i);
      let iPrefix = find(/prefix/i);
      let iTest = find(/test/i);
      const iMemo = find(/memo/i);
      if (iName < 0) iName = 0;
      if (iPrefix < 0) iPrefix = 1;
      if (iTest < 0) iTest = 2;
      const squash = (x) => String(x).replace(/\s+/g, "");
      let iRate = plan ? ths.findIndex((h) => squash(h) === squash(plan)) : -1;
      if (iRate < 0) iRate = ths.findIndex((h) => /^\d+\s*\/\s*\d+$/.test(h)); // first plan column
      const cell = (c, i) => (i >= 0 && c[i] ? c[i].innerText.trim() : "");
      const rows = t.querySelectorAll("tbody tr").length
        ? Array.from(t.querySelectorAll("tbody tr"))
        : Array.from(t.rows).slice(1);
      return rows
        .map((r) => {
          const c = r.querySelectorAll("td");
          const texts = Array.from(c).map((x) => (x.innerText || "").trim());
          let memo = cell(c, iMemo);
          if (!/per\s*num/i.test(memo)) memo = texts.find((t) => /per\s*num/i.test(t)) || memo;
          let rate = cell(c, iRate);
          if (!/\d/.test(rate)) {
            const money = texts.filter((t) => /^\$\s*\d+(\.\d+)?$/.test(t));
            if (money.length === 1) rate = money[0];
          }
          return {
            name: cell(c, iName),
            prefix: cell(c, iPrefix),
            testNumber: cell(c, iTest),
            rate,
            memo,
            hasRequest: !!Array.from(r.querySelectorAll("button, a")).find((b) =>
              /request/i.test(b.innerText)
            ),
          };
        })
        .filter((r) => r.name && !/loading|no (data|matching|records)/i.test(r.name));
    }
    return [];
  }, RATE_PLAN);
  // "10 per num / 5K per H / 20k per SID" -> perNum = 10 (max SMS per number)
  return rows.map((r) => {
    const m = String(r.memo || "").match(/(\d[\d,]*)\s*(?:sms\s*)?per\s*num/i);
    return { ...r, perNum: m ? Number(m[1].replace(/,/g, "")) : null };
  });
}

// Types in the search box and waits until the table settles.
async function searchRanges(p, q) {
  if (await hasPasswordBox(p)) throw new Error("SESSION_EXPIRED");
  const input = searchBox(p);
  await input.fill("");
  await input.fill(q);
  await input.press("Enter").catch(() => {});

  const deadline = Date.now() + 15000;
  let last = "";
  let stableSince = 0;
  while (Date.now() < deadline) {
    const text = await p.evaluate(() => document.body.innerText || "").catch(() => "");
    const loading = /loading\.\.\./i.test(text);
    const rows = await readRows(p).catch(() => []);
    const json = JSON.stringify(rows);
    if (!loading) {
      if (json === last) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince > 400) { cacheRows(rows); return rows; }
      } else {
        stableSince = 0;
        last = json;
      }
    }
    await p.waitForTimeout(80);
  }
  return readRows(p);
}

const norm = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();

// Remembers each range's rate / per-number limit for a while, so bulk lookups stay fast.
const RATE_TTL_MS = Number(process.env.RATE_TTL_MS || 30 * 60 * 1000);
const rateCache = new Map(); // norm(name) -> { name, rate, perNum, ts }
function cacheRows(rows) {
  for (const r of rows) {
    if (r && r.name) rateCache.set(norm(r.name), { name: r.name, rate: r.rate, perNum: r.perNum, memo: r.memo, ts: Date.now() });
  }
  if (rateCache.size > 5000) rateCache.clear();
}

// Opens the Request popup for the one matching range. Safe to retry (nothing is allocated yet).
async function openRequestModal(p, rangeName) {
  const rows = await searchRanges(p, rangeName);
  const exact = rows.filter((r) => norm(r.name) === norm(rangeName));
  let target;
  if (exact.length === 1) target = exact[0];
  else if (exact.length === 0 && rows.length === 1) target = rows[0];
  else {
    const err = new Error(rows.length === 0 ? "RANGE_NOT_FOUND" : "RANGE_AMBIGUOUS");
    err.matches = rows.map((r) => r.name);
    throw err;
  }
  if (!target.hasRequest) throw Object.assign(new Error("NO_REQUEST_BUTTON"), { matches: [target.name] });

  const row = p.locator("table tbody tr", { hasText: target.name }).first();
  await row.getByText(/request/i).first().click();

  const modal = p.locator('.modal.show, .modal.in, [role="dialog"]').filter({ hasText: /request numbers/i }).first();
  await modal.waitFor({ state: "visible", timeout: 10000 });
  return { modal, target };
}

async function closeModal(p) {
  const closeBtn = p
    .locator('.modal.show button:has-text("Close"), .modal.show button:has-text("Cancel"), [role="dialog"] button:has-text("Close"), [role="dialog"] button:has-text("Cancel")')
    .first();
  if ((await closeBtn.count()) > 0) await closeBtn.click().catch(() => {});
  await p.waitForTimeout(300);
}

async function downloadNumbers(p, modal) {
  try {
    const select = modal.locator("select").last();
    const opts = await select.locator("option").allInnerTexts();
    const idx = opts.findIndex((o) => /txt/i.test(o));
    if (idx >= 0) await select.selectOption({ index: idx });
    else if (opts.length > 1) await select.selectOption({ index: 1 });
    const [dl] = await Promise.all([
      p.waitForEvent("download", { timeout: 15000 }),
      modal.getByRole("button", { name: /download/i }).first().click(),
    ]);
    const stream = await dl.createReadStream();
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    return Buffer.concat(chunks)
      .toString("utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch (e) {
    console.error("[download] failed:", e && e.message);
    return null;
  }
}

async function allocate({ range, amount, plan, download }) {
  // Phase 1: find the range and open the popup. Retried once on failure; nothing is allocated yet.
  let opened;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const p = await ensurePage();
      await closeModal(p);
      opened = await openRequestModal(p, range);
      break;
    } catch (err) {
      if (["RANGE_NOT_FOUND", "RANGE_AMBIGUOUS", "NO_REQUEST_BUTTON"].includes(err.message) || attempt === 1) throw err;
      console.error("[allocate] retrying after:", err && err.message);
      await resetAll();
    }
  }

  // Phase 2: fill the popup and press Allocate. NEVER retried, to avoid allocating twice.
  const p = page;
  const { modal, target } = opened;

  const limitsText = await modal.innerText().catch(() => "");
  const rangeLimit = (limitsText.match(/limit on this range:\s*([\d,]+)/i) || [])[1];

  if (plan) {
    const select = modal.locator("select").first();
    const opts = await select.locator("option").allInnerTexts();
    const idx = opts.findIndex((o) => norm(o).includes(norm(plan)));
    if (idx < 0) {
      await closeModal(p);
      throw Object.assign(new Error("PLAN_NOT_FOUND"), { matches: opts });
    }
    await select.selectOption({ index: idx });
  }

  const howMany = modal.locator('input[type="number"]:visible, input[type="text"]:visible, input:not([type]):visible').first();
  await howMany.fill(String(amount));
  await modal.getByRole("button", { name: /allocate/i }).first().click();

  // Wait for success or error text in the popup / toast.
  const deadline = Date.now() + 30000;
  let result = null;
  while (Date.now() < deadline) {
    const text = await p.evaluate(() => document.body.innerText || "").catch(() => "");
    const ok = text.match(/(\d[\d,]*)\s+numbers?\s+allocated/i);
    if (ok) {
      result = { ok: true, allocated: Number(ok[1].replace(/,/g, "")), message: ok[0] };
      break;
    }
    const bad = text.match(/(not enough|limit (reached|exceeded)|no numbers|failed|error|insufficient)[^\n]*/i);
    if (bad) {
      result = { ok: false, message: bad[0].trim() };
      break;
    }
    await p.waitForTimeout(150);
  }
  if (!result) result = { ok: false, message: "Timed out waiting for Lamix to respond. Check the panel before retrying." };

  if (result.ok && download) result.numbers = await downloadNumbers(p, modal);

  await closeModal(p);
  return { range: target.name, prefix: target.prefix, rate: target.rate, memo: target.memo, perNum: target.perNum, requested: amount, rangeLimitBefore: rangeLimit ? Number(rangeLimit.replace(/,/g, "")) : null, ...result };
}

// ---------- queue ----------

function enqueue(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

// ---------- http ----------

function auth(req, res, next) {
  if (!API_SECRET || req.header("x-api-key") !== API_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

app.get("/health", (req, res) => res.json({ ok: true, warm: !!(page && !page.isClosed()) }));

// Debug: GET /debug?q=Malaysia&key=API_SECRET  -> what the scraper sees (headers, raw cells, parsed rows).
app.get("/debug", async (req, res) => {
  if (!API_SECRET || String(req.query.key || "") !== API_SECRET) return res.status(401).json({ error: "Unauthorized" });
  const q = String(req.query.q || "").trim();
  try {
    const out = await enqueue(async () => {
      const p = await ensurePage();
      const rows = await searchRanges(p, q);
      const raw = await p.evaluate(() =>
        Array.from(document.querySelectorAll("table")).map((t) => ({
          headers: Array.from((t.querySelector("thead tr") || t.rows[0] || { children: [] }).children).map((h) => (h.textContent || "").replace(/\s+/g, " ").trim()),
          firstRows: Array.from(t.querySelectorAll("tbody tr")).slice(0, 2).map((r) => Array.from(r.querySelectorAll("td")).map((d) => (d.innerText || "").trim().slice(0, 80))),
        }))
      );
      return { plan: RATE_PLAN, parsed: rows.slice(0, 3), tables: raw };
    });
    res.json(out);
  } catch (err) {
    res.status(502).json({ error: String((err && err.message) || err) });
  }
});

// Search only: GET /ranges?q=Tanzania
app.get("/ranges", auth, async (req, res) => {
  const q = String(req.query.q || "").trim();
  try {
    const rows = await enqueue(async () => {
      const p = await ensurePage();
      return searchRanges(p, q);
    });
    res.json({ count: rows.length, rows });
  } catch (err) {
    console.error("[ranges]", err);
    await resetAll();
    res.status(502).json({ error: "Failed to fetch from Lamix.", detail: String((err && err.message) || err) });
  }
});

// Rates only: POST /rates  { "names": ["Malaysia Celcom LX 01Dec", ...] }
// Returns { rates: { "<name>": { rate, perNum } } }. Names not found are left out.
app.post("/rates", auth, async (req, res) => {
  const names = (Array.isArray(req.body && req.body.names) ? req.body.names : [])
    .map((n) => String(n || "").trim())
    .filter(Boolean)
    .slice(0, 40);
  if (!names.length) return res.status(400).json({ error: "Missing 'names'." });
  try {
    const rates = {};
    const todo = [];
    for (const n of names) {
      const c = rateCache.get(norm(n));
      if (c && Date.now() - c.ts < RATE_TTL_MS) rates[n] = { rate: c.rate, perNum: c.perNum, memo: c.memo };
      else todo.push(n);
    }
    if (todo.length) {
      await enqueue(async () => {
        const p = await ensurePage();
        for (const n of todo) {
          try {
            const rows = await searchRanges(p, n);
            const exact = rows.filter((r) => norm(r.name) === norm(n));
            const hit = exact.length === 1 ? exact[0] : rows.length === 1 ? rows[0] : null;
            if (hit) rates[n] = { rate: hit.rate, perNum: hit.perNum, memo: hit.memo };
          } catch (e) {
            if (e && e.message === "SESSION_EXPIRED") throw e;
            console.error("[rates]", n, e && e.message);
          }
        }
      });
    }
    res.json({ count: Object.keys(rates).length, rates });
  } catch (err) {
    console.error("[rates]", err);
    await resetAll();
    res.status(502).json({ error: "Failed to fetch rates from Lamix.", detail: String((err && err.message) || err) });
  }
});

// Allocate: POST /allocate  { "range": "Tanzania - Zantel (Fresh) 26Oct", "amount": 5, "plan": "7/1", "download": true }
app.post("/allocate", auth, async (req, res) => {
  const range = String((req.body && req.body.range) || "").trim();
  const amount = Number(req.body && req.body.amount);
  const plan = req.body && req.body.plan ? String(req.body.plan) : "";
  const download = !!(req.body && req.body.download);

  if (!range) return res.status(400).json({ error: "Missing 'range'." });
  if (!Number.isInteger(amount) || amount < 1 || amount > MAX_PER_REQUEST) {
    return res.status(400).json({ error: `'amount' must be a whole number between 1 and ${MAX_PER_REQUEST}.` });
  }

  try {
    const out = await enqueue(() => allocate({ range, amount, plan, download }));
    res.status(out.ok ? 200 : 422).json(out);
  } catch (err) {
    const code = err && err.message;
    if (code === "RANGE_NOT_FOUND") return res.status(404).json({ error: "Range not found.", range });
    if (code === "RANGE_AMBIGUOUS") return res.status(409).json({ error: "More than one range matches. Use the exact name.", matches: err.matches });
    if (code === "NO_REQUEST_BUTTON") return res.status(409).json({ error: "This range has no Request button.", matches: err.matches });
    if (code === "PLAN_NOT_FOUND") return res.status(400).json({ error: "Plan not found.", plans: err.matches });
    console.error("[allocate]", err);
    await resetAll();
    res.status(502).json({ error: "Failed to allocate on Lamix.", detail: String(code || err) });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Lamix allocator listening on port ${PORT}`);
  enqueue(async () => {
    try {
      await ensurePage();
      console.log("[warmup] ready");
    } catch (e) {
      console.error("[warmup] failed:", e && e.message);
    }
  });
});

setInterval(() => {
  enqueue(async () => {
    try {
      const p = await ensurePage();
      await p.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
      if (await hasPasswordBox(p)) throw new Error("SESSION_EXPIRED");
    } catch (e) {
      console.error("[keepalive] resetting:", e && e.message);
      await resetAll();
    }
  });
}, KEEPALIVE_MS);

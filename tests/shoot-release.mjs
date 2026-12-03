// READ-ONLY SCREENSHOTS OF A RUNNING DEPLOYMENT, for a release walkthrough.
//
// It signs in, navigates, and photographs. IT WRITES NOTHING — no create, no
// patch, no delete, no vote, and it never starts the countdown (which would
// announce a clock to everybody in the workshop). That is what makes it safe
// to point at production, which is the only place a BEFORE shot can come from:
// once the release is deployed, the screens it is being compared against no
// longer exist anywhere.
//
// THE SHOTS GO OUTSIDE THE REPO. `tests/.shots*/` is gitignored, but a picture
// of a client's live workshop should not be sitting in a working tree at all.
//
//   SWOT_API_BASE=https://wireframeswottows.vercel.app \
//   SHOT_DIR="…/release-shots-2026-12-03/before" \
//   SHOT_EMAIL=… SHOT_PASSWORD=… \
//   node tests/shoot-release.mjs
import fs from "node:fs";
import path from "node:path";
import { token, client } from "./lib/harness.js";

const UI = process.env.SWOT_UI_BASE ?? "https://wireframeswottows.vercel.app";
const API = process.env.SWOT_API_BASE ?? "https://wireframeswottows.vercel.app";
const EMAIL = process.env.SHOT_EMAIL ?? "jane.smith@example.com";
const PASSWORD = process.env.SHOT_PASSWORD ?? process.env.DEMO_PASSWORD ?? "SwotDemo2026!";
const DIR = process.env.SHOT_DIR ?? "tests/.shots-release";
const PARTICIPANT = process.env.SHOT_PARTICIPANT ?? "dana.whitfield@example.com";

fs.mkdirSync(DIR, { recursive: true });

// `token` reads the Supabase project from SWOT_ENV_FILE, so pointing this at
// production means `SWOT_ENV_FILE=.env` — which is also the one thing to be
// deliberate about before running it.
const F = client(API, await token(EMAIL));

// THE WORKSHOP WITH THE MOST ON IT, and a board-layout capture stage — a shot
// of an empty wall shows nothing about what changed. Picked on `config.layout`
// rather than the stage type, the lesson visual-board learned by timing out on
// a methodology that renders a plain canvas.
const listed = await F("GET", "/workshops");
if (!listed?.success) {
  console.log(`cannot read ${API}: ${JSON.stringify(listed?.error ?? listed)}`);
  process.exit(1);
}
// BOTH ROLES MUST BE ON THE SAME WORKSHOP, or the walkthrough compares a
// facilitator's view of one session with a participant's view of another and
// the reader cannot tell which differences are the role and which are the
// data. `SHOT_WORKSHOP` names it; without one, the busiest board wins, which
// is right on dev and picked the wrong one on production.
const want = process.env.SHOT_WORKSHOP;
let best = null;
for (const w of listed.data ?? []) {
  if (want && !w.name.toLowerCase().includes(want.toLowerCase())) continue;
  const detail = (await F("GET", `/workshops/${w.id}`))?.data;
  const stages = detail?.methodology?.stages ?? [];
  const board = stages.find((s) => s.stage_type === "capture" && s.config?.layout === "board");
  if (!board) continue;
  const relate = stages.find((s) => s.stage_type === "relate");
  const factors = (await F("GET", `/workshops/${w.id}/factors`))?.data ?? [];
  if (!best || factors.length > best.n) {
    best = { w, board, relate, n: factors.length, stages };
  }
}
if (!best) {
  console.log("no workshop has a board-layout capture stage here");
  process.exit(1);
}
console.log(`${API}\n  ${best.w.name} — ${best.n} notes, board ${best.board.key}` +
  `${best.relate ? `, relate ${best.relate.key}` : ""}`);

const exe = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((p) => fs.existsSync(p));
if (!exe) {
  console.log("no browser installed");
  process.exit(0);
}

const { chromium } = await import("playwright-core");
const browser = await chromium.launch({ executablePath: exe, headless: true });

async function shoot(ctx, name, url, opts = {}) {
  const page = ctx.page;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  if (opts.waitFor) {
    // WAIT FOR THE ANSWER TO BE PRESENT, never for a loading word to be
    // absent: an empty page satisfies every absence condition, which is how a
    // bare spinner was once photographed and reported as the result.
    const ok = await page.waitForSelector(opts.waitFor, { timeout: 45000 }).catch(() => null);
    if (!ok) {
      console.log(`  ! ${name}: ${opts.waitFor} never appeared — not photographed`);
      return false;
    }
  }
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(opts.settle ?? 700);
  if (opts.before) await opts.before(page);
  await page.screenshot({ path: path.join(DIR, `${name}.png`), fullPage: Boolean(opts.full) });
  console.log(`  ${name}.png`);
  return true;
}

async function session(email) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(UI, { waitUntil: "domcontentloaded" });
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  const inApp = await page
    .waitForSelector('input[type="email"]', { state: "detached", timeout: 45000 })
    .then(() => true)
    .catch(() => false);
  if (!inApp) {
    console.log(`  ! could not sign in as ${email}`);
    await ctx.close();
    return null;
  }
  return { ctx, page };
}

// ---- the sign-in page, before anybody is signed in --------------------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(UI, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('input[type="email"]', { timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(DIR, "signin.png") });
  console.log("  signin.png");
  await ctx.close();
}

// ---- as the facilitator ----------------------------------------------
const fac = await session(EMAIL);
if (fac) {
  await shoot(fac, "board-facilitator", `${UI}/w/${best.w.id}/stage/${best.board.key}`, {
    waitFor: "[data-note-id]",
  });
  // The AI panel on a capture stage — what the assistant offers there.
  await shoot(fac, "board-assistant", `${UI}/w/${best.w.id}/stage/${best.board.key}`, {
    waitFor: "[data-note-id]",
    // ONLY THE ONE BUTTON, CONFIRMED BY ITS OWN TITLE. A loose selector that
    // matched something else would be a click on a live client deployment,
    // which is the one thing this script must never risk. Opening the panel
    // issues a GET and executes nothing.
    before: async (page) => {
      const spark = await page.$('button[title^="Ask the assistant for"]');
      if (!spark) {
        console.log("    (no assistant button on this board)");
        return;
      }
      await spark.click();
      await page.waitForTimeout(1200);
    },
  });
  // The countdown's presets. OPENED, NEVER STARTED: a popover is this
  // browser's own state, where starting a timer would announce a clock to
  // everybody in the workshop. The control is absent before this release, so
  // this shot simply does not exist in a BEFORE run, which is the honest way
  // for it to be missing.
  await shoot(fac, "timer", `${UI}/w/${best.w.id}/stage/${best.board.key}`, {
    waitFor: "[data-note-id]",
    before: async (page) => {
      const btn = await page.$('button[title^="Start a countdown"]');
      if (!btn) {
        console.log("    (no timer control on this deployment)");
        return;
      }
      await btn.click();
      await page.waitForTimeout(600);
    },
  });
  if (best.relate) {
    await shoot(fac, "matrix-facilitator", `${UI}/w/${best.w.id}/stage/${best.relate.key}`, {
      waitFor: "[data-matrix-grid], [data-relationship-grid], table",
      settle: 1200,
    });
  }
  await shoot(fac, "overview", `${UI}/w/${best.w.id}/overview`, { waitFor: "main", full: true });
  await fac.ctx.close();
}

// ---- as a participant -------------------------------------------------
const par = await session(PARTICIPANT);
if (par) {
  await shoot(par, "board-participant", `${UI}/w/${best.w.id}/stage/${best.board.key}`, {
    waitFor: "[data-note-id]",
  });
  if (best.relate) {
    await shoot(par, "matrix-participant", `${UI}/w/${best.w.id}/stage/${best.relate.key}`, {
      waitFor: "[data-matrix-grid], [data-relationship-grid], table",
      settle: 1200,
    });
  }
  await par.ctx.close();
}

console.log(`\nshots in ${DIR}`);
await browser.close();

// What stage gating actually LOOKS like, and whether closing a stage opens
// the next one on screen (UAT b.i / b.ix).
//
// A PROBE, NOT A SUITE, for the reason peek-delivery and peek-invite exist:
// every assertion about this can pass while the screen is wrong. The gate is
// derived from `activities.status`, the API was correct before and after, and
// what was asked for is that the room sees one grid at a time — so the thing
// to check is the picture.
//
// IT WRITES: it marks a stage complete and then puts it back. Dev only, like
// peek-plan.mjs and peek-delivery.mjs. It refuses the production project ref
// outright rather than trusting the URL it was handed.
//
//   node tests/peek-gating.mjs
//
// Needs `npx vite dev --mode dev` on 8080 and the devserver on 3001.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// `fileURLToPath`, not a regex over `new URL(...).pathname`. On Windows the
// pathname is `/C:/...` with every space percent-encoded, so a hand-rolled
// strip produces a path that exists nowhere — and the first symptom was this
// probe reporting "no .env.dev", which reads as a misconfigured machine rather
// than a bug three lines up.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const UI = process.env["SWOT_UI"] ?? "http://localhost:8080";
const API = (process.env["SWOT_API_BASE"] ?? "http://localhost:3001").replace(/\/api\/v1$/, "");
const SHOTS = path.join(ROOT, "tests", ".shots");

const PRODUCTION_REF = "azbqapefetexjqefcdep";

function env(file) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) return {};
  return Object.fromEntries(
    fs.readFileSync(p, "utf8").split(/\r?\n/)
      .filter((l) => l.includes("=") && !l.trimStart().startsWith("#"))
      .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
}

const dev = env(".env.dev");
if (!dev["SUPABASE_URL"]) {
  console.error("no .env.dev — this probe only runs against the development project");
  process.exit(1);
}
if (dev["SUPABASE_URL"].includes(PRODUCTION_REF)) {
  console.error("REFUSING: .env.dev points at the production project. This probe writes.");
  process.exit(1);
}

function findBrowser() {
  return [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ].find((p) => fs.existsSync(p)) ?? null;
}

const exe = findBrowser();
if (!exe) { console.error("no Chrome or Edge on this machine"); process.exit(1); }

const require = createRequire(path.join(ROOT, "package.json"));
const pwPath = require.resolve("playwright-core");
const pwMod = await import(`file:///${pwPath.split("\\").join("/")}`);
const pw = pwMod.chromium ? pwMod : pwMod.default;

fs.mkdirSync(SHOTS, { recursive: true });

const browser = await pw.chromium.launch({ executablePath: exe, headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.on("console", (m) => { if (m.type() === "error") console.log("  console error:", m.text()); });

try {
  await page.goto(UI, { waitUntil: "domcontentloaded" });
  await page.fill('input[type="email"]', "jane.smith@example.com");
  await page.fill('input[type="password"]', "SwotDemo2026!");
  await page.click('button[type="submit"]');
  await page.waitForSelector("text=Dashboard", { timeout: 30000 }).catch(() => {});

  // The busiest board-layout capture stage, so the picture has notes in it.
  // Picked by note count rather than "the first one": a stray probe workshop
  // left by an interrupted suite has a board and nothing on it, and waiting
  // for tiles that will never render is a different failure from the one this
  // probe is about.
  const picked = await page.evaluate(async (api) => {
    const raw = Object.keys(localStorage).find((k) => k.includes("auth-token"));
    const tok = raw ? JSON.parse(localStorage.getItem(raw)).access_token : null;
    const h = { Authorization: `Bearer ${tok}` };
    const ws = (await (await fetch(`${api}/api/v1/workshops`, { headers: h })).json()).data ?? [];
    let best = null;
    for (const w of ws) {
      const d = (await (await fetch(`${api}/api/v1/workshops/${w.id}`, { headers: h })).json()).data;
      const stages = d?.methodology?.stages ?? [];
      const board = stages.find((s) => s.stage_type === "capture" && s.config?.layout === "board");
      if (!board) continue;
      const f = (await (await fetch(`${api}/api/v1/workshops/${w.id}/factors`, { headers: h })).json()).data ?? [];
      if (!best || f.length > best.notes) {
        best = { id: w.id, name: w.name, stage: board.key, notes: f.length,
                 captures: stages.filter((s) => s.stage_type === "capture").map((s) => s.key) };
      }
    }
    return best;
  }, API);

  if (!picked) { console.log("no board-layout capture stage on this database"); process.exit(0); }
  console.log(`workshop: ${picked.name}`);
  console.log(`board stage: ${picked.stage} (${picked.notes} notes, ${picked.captures.length} capture stages)\n`);

  const look = async (label, shot) => {
    await page.waitForSelector("[data-panel-open]", { timeout: 30000 });
    // Wait for the ANSWER, not for a spinner to go: the gate withholds itself
    // until the activity list lands, so photographing too early shows every
    // panel open and reports the feature missing.
    await page.waitForFunction(
      () => document.querySelectorAll("[data-panel-open]").length > 0
        && !document.body.textContent.includes("Loading"),
      { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(900);
    const state = await page.evaluate(() => ({
      panels: [...document.querySelectorAll("[data-panel-open]")].map((el) => ({
        open: el.dataset.panelOpen === "true",
        // The section carries aria-label={category.name}, which is the
        // panel's own name. The first version read ".label-caps", which
        // also matches a theme-rating label nested inside — so three of
        // four panels printed "Theme priority" or "?" and the output said
        // nothing about which grid was which.
        name: el.getAttribute("aria-label") ?? "?",
        dimmed: /opacity-50/.test(el.className),
        droppable: el.hasAttribute("data-panel-category"),
        composer: Boolean(el.querySelector("form textarea, form input")),
      })),
      strip: [...document.querySelectorAll('nav[aria-label="Methodology stages"] a')]
        .map((a) => a.textContent.trim().replace(/\s+/g, " ")),
      control: [...document.querySelectorAll("button")]
        .map((b) => b.textContent.trim())
        .find((t) => /Mark complete|Reopen stage/.test(t)) ?? "(none)",
    }));
    console.log(`--- ${label} ---`);
    console.log(`strip: ${state.strip.join("  |  ")}`);
    console.log(`facilitator control: ${state.control}`);
    for (const p of state.panels) {
      console.log(`  ${p.open ? "OPEN  " : "greyed"} ${p.name.padEnd(30)}`
        + `dimmed=${p.dimmed} droppable=${p.droppable} composer=${p.composer}`);
    }
    await page.screenshot({ path: path.join(SHOTS, shot), fullPage: false });
    console.log(`  -> tests/.shots/${shot}\n`);
    return state;
  };

  await page.goto(`${UI}/w/${picked.id}/stage/${picked.stage}`, { waitUntil: "domcontentloaded" });
  const before = await look("AT THE START — nothing closed yet", "gating-1-start.png");

  // Close this stage and see what opens. The toast is part of the answer: one
  // action closes a stage and opens the next, and a button that said only
  // "Mark complete" would leave the room to find the second half by looking.
  console.log("pressing Mark complete...");
  await page.click('button:has-text("Mark complete")');
  const toast = await page.waitForSelector("[data-sonner-toast]", { timeout: 8000 }).catch(() => null);
  console.log(`toast: ${toast ? (await toast.textContent()).trim() : "(none shown)"}\n`);
  await page.waitForTimeout(1200);
  const after = await look("AFTER CLOSING STAGE 1", "gating-2-closed.png");

  // And the next stage's own board.
  const nextStage = picked.captures[1];
  if (nextStage) {
    await page.goto(`${UI}/w/${picked.id}/stage/${nextStage}`, { waitUntil: "domcontentloaded" });
    await look(`ON THE NEWLY OPENED STAGE (${nextStage})`, "gating-3-next.png");
  }

  // ---- put it back ----------------------------------------------------
  await page.goto(`${UI}/w/${picked.id}/stage/${picked.stage}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('button:has-text("Reopen stage")', { timeout: 20000 });
  await page.click('button:has-text("Reopen stage")');
  await page.waitForTimeout(1200);
  const restored = await page.evaluate(() =>
    [...document.querySelectorAll("button")].map((b) => b.textContent.trim())
      .some((t) => /Mark complete/.test(t)));
  console.log(restored
    ? "restored: the stage is open again, so this probe left nothing behind"
    : "WARNING: could not confirm the stage was reopened — check it by hand");

  const openedBefore = before.panels.filter((p) => p.open).length;
  const openedAfter = after.panels.filter((p) => p.open).length;
  console.log(`\npanels open: ${openedBefore} at the start, ${openedAfter} after closing one`);
} finally {
  await browser.close();
}

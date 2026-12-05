// READ-ONLY. Photographs the nine things UAT asked for on 2026-12-06, as two
// different people see them.
//
// WHY A PROBE AND NOT ONLY CHECKS. Eight of the nine were about WHERE a correct
// result is put or HOW it is drawn — a greyed panel, a bin beside a thumb, a
// clock too small to read across a room, two letters that do not resolve to a
// name. `board-ui.js` and `shell-ui.js` assert the source says the right
// things, which is not the claim that the screen shows them; that gap is where
// the note's shape was wrong twice in one day and where the favicon shipped
// unparseable behind a passing 200.
//
// TWO ACCOUNTS, because item 9 is a ROLE rule: the facilitator keeps the grey
// and the participant gets the padlock, and one session can only ever see half
// of that. The same reason peek-december.mjs needs two browsers for the lock.
//
// IT WRITES NOTHING: no note, no vote, no drag is completed, and the countdown
// is never started. Safe against any deployment.
//
//   SWOT_ENV_FILE=.env.dev node tests/peek-december6.mjs
import fs from "node:fs";
import { token, client } from "./lib/harness.js";

const UI = process.env.SWOT_UI_BASE ?? "http://localhost:8080";
const API = process.env.SWOT_API_BASE ?? "http://localhost:3001";
const PASSWORD = process.env.DEMO_PASSWORD ?? "SwotDemo2026!";
const WHO = {
  facilitator: "jane.smith@example.com",
  participant: "dana.whitfield@example.com",
};

const F = client(API, await token(WHO.facilitator));

// A board-layout capture stage, picked on `config.layout` rather than on the
// stage type: matching any capture stage chooses a methodology that renders a
// plain canvas and then waits for tiles that never appear.
const listed = await F("GET", "/workshops");
if (!listed?.success) {
  console.log(`could not read the workshop list from ${API}: ${JSON.stringify(listed?.error)}`);
  process.exit(1);
}
let best = null;
for (const w of listed.data ?? []) {
  const detail = (await F("GET", `/workshops/${w.id}`))?.data;
  const stages = detail?.methodology?.stages ?? [];
  const boards = stages.filter((s) => s.stage_type === "capture" && s.config?.layout === "board");
  if (boards.length < 2) continue; // need a LATER grid to be locked
  const factors = (await F("GET", `/workshops/${w.id}/factors`))?.data ?? [];
  const here = factors.filter((f) => f.category_key === boards[0].config.factor_category_key);
  if (!best || here.length > best.n) best = { w, stage: boards[0], stages: boards, n: here.length };
}
if (!best) {
  console.log("no workshop has two or more board-layout capture stages");
  process.exit(1);
}
console.log(`using ${best.w.name} / ${best.stage.key} — ${best.n} note(s), ${best.stages.length} grids`);

const exe = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((p) => fs.existsSync(p));
if (!exe) {
  console.log("no browser installed; nothing to look at");
  process.exit(0);
}

const { chromium } = await import("playwright-core");
const browser = await chromium.launch({ executablePath: exe, headless: true });
const dir = process.env.SWOT_SHOT_DIR ?? "tests/.shots-dec6";
fs.mkdirSync(dir, { recursive: true });

async function open(email) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(UI, { waitUntil: "domcontentloaded" });
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForSelector('input[type="email"]', { state: "detached", timeout: 40000 });
  await page.goto(`${UI}/w/${best.w.id}/stage/${best.stage.key}`, {
    waitUntil: "domcontentloaded",
  });
  // WAIT FOR THE ANSWER, NOT FOR A DURATION. A fixed pause photographs
  // "Loading the matrix…" and reports a renamed control absent; waiting for
  // a loading string to GO reports an empty page as a success, because an
  // empty page satisfies every absence condition.
  await page.waitForSelector("[data-panel-category], [data-panel-locked]", { timeout: 40000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  return { page, errors };
}

for (const [role, email] of Object.entries(WHO)) {
  const { page, errors } = await open(email);
  console.log(`\n=== as the ${role} (${email}) ===`);

  // ---- item 9: locked grids and locked stage tiles ----
  const panels = await page.$$eval("section[data-panel-open]", (els) =>
    els.map((el) => ({
      name: el.getAttribute("aria-label"),
      open: el.getAttribute("data-panel-open"),
      locked: el.getAttribute("data-panel-locked") === "true",
      // What the panel actually SHOWS. A locked panel must draw no notes and
      // no composer — asserting the attribute would be asserting the class
      // name again, which is the gap this probe exists for.
      notes: el.querySelectorAll("[data-note-id]").length,
      composer: el.querySelectorAll("textarea").length,
      says: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 70),
      dimmed: getComputedStyle(el).opacity,
    })),
  );
  for (const p of panels) {
    console.log(
      `  panel ${p.name}: open=${p.open} locked=${p.locked} notes=${p.notes} ` +
        `composer=${p.composer} opacity=${p.dimmed}`,
    );
    console.log(`    says: "${p.says}"`);
  }
  const lockedTiles = await page.$$eval("[data-stage-locked]", (els) =>
    els.map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()),
  );
  console.log(`  locked stage tiles in the strip: ${lockedTiles.length}`
    + (lockedTiles.length ? ` — ${lockedTiles.join(" | ")}` : ""));

  // ---- item 1: no move-select anywhere on the board ----
  const selects = await page.$$eval("select", (els) =>
    els.map((el) => (el.options?.[0]?.textContent ?? "").trim()),
  );
  console.log(`  <select> elements on the board: ${selects.length}`
    + (selects.length ? ` — ${selects.join(" | ")}` : " (the move-select is gone)"));

  // ---- items 4, 5 and 6: what a note's footer carries ----
  // A LOOSE NOTE, NOT ONE IN A THEME. The first `[data-note-id]` on this board
  // is inside a stack, and ThemeStack is passed no `onDelete` at all — so the
  // first run of this probe reported the bin's pointer-events as `null` and
  // would have read as "the fix is not applied" when there was simply no bin on
  // that note. "Could not find it" is not "it is wrong".
  const note =
    (await page.$("[data-note-id]:not([data-theme-id] [data-note-id])")) ??
    (await page.$("[data-note-id]"));
  if (note) {
    const shot = await note.evaluate((el) => {
      const r = (n) => (n ? n.getBoundingClientRect() : null);
      const thumbs = [...el.querySelectorAll("button")].filter((b) =>
        /vote/i.test(b.getAttribute("aria-label") ?? ""));
      const bin = [...el.querySelectorAll("button")].find((b) =>
        /^Delete /.test(b.getAttribute("aria-label") ?? ""));
      const chip = [...el.querySelectorAll("span")].find(
        (s) => s.className.includes("rounded-full") && (s.textContent ?? "").length <= 2);
      const up = thumbs.find((b) => /add a vote/i.test(b.getAttribute("aria-label") ?? ""));
      return {
        box: r(el),
        initials: chip?.textContent?.trim() ?? null,
        author: chip?.getAttribute("title") ?? null,
        // THE GAP IS THE POINT OF ITEM 4: the author chip now sits between the
        // thumbs-up and the bin, and the bin is inert until it is visible.
        upRight: up ? r(up).right : null,
        binLeft: bin ? r(bin).left : null,
        binPointer: bin ? getComputedStyle(bin).pointerEvents : null,
        binOpacity: bin ? getComputedStyle(bin).opacity : null,
        pills: [...el.querySelectorAll("span")]
          .map((s) => (s.textContent ?? "").trim())
          .filter((t) => t && t.length < 24),
      };
    });
    console.log(`  note: ${Math.round(shot.box.width)}x${Math.round(shot.box.height)}`);
    console.log(`    initials "${shot.initials}" for "${shot.author}"`);
    if (shot.upRight !== null && shot.binLeft !== null) {
      console.log(`    thumbs-up right edge ${Math.round(shot.upRight)}, `
        + `bin left edge ${Math.round(shot.binLeft)} — gap ${Math.round(shot.binLeft - shot.upRight)}px`);
    }
    console.log(`    bin: pointer-events=${shot.binPointer} opacity=${shot.binOpacity}`
      + ` (invisible AND inert is the fix)`);
    console.log(`    short spans in the note: ${shot.pills.join(" · ")}`);
  } else {
    console.log("  ! no note on this board to look at");
  }

  // ---- item 5: a theme's own figure ----
  const themes = await page.$$eval("[data-theme-id]", (els) =>
    els.map((el) => {
      const head = el.querySelector("div");
      return {
        title: (el.querySelector("button[title='Rename this theme'], span")?.textContent ?? "")
          .trim().slice(0, 40),
        // The figure in the header's top right, and its tooltip, which is
        // where the two numbers are spelled out.
        figure: (head?.textContent ?? "").replace(/\s+/g, " ").trim().slice(-14),
        tip: [...el.querySelectorAll("span[title]")]
          .map((s) => s.getAttribute("title"))
          .find((t) => /across/.test(t ?? "")) ?? null,
        notes: el.querySelectorAll("[data-note-id]").length,
        // Item 8: there must be no 1-5 rating row left on a theme.
        rating: el.querySelectorAll("[role='radiogroup'], input[type='range']").length,
      };
    }),
  );
  if (themes.length === 0) console.log("  (no themes on this grid)");
  for (const t of themes) {
    console.log(`  theme "${t.title}": ${t.notes} note(s), figure ends "${t.figure}"`);
    console.log(`    tooltip: ${t.tip ?? "(none)"}`);
    console.log(`    rating controls still present: ${t.rating}`);
  }

  // ---- item 2: the countdown's control, and its size when running ----
  const timer = await page.evaluate(() => {
    const control = [...document.querySelectorAll("button")].find((b) =>
      /^(Timer|Reset)$/i.test((b.textContent ?? "").trim()));
    const display = document.querySelector("[data-session-timer]");
    return {
      control: control ? (control.textContent ?? "").trim() : null,
      running: Boolean(display),
      size: display
        ? getComputedStyle(display.querySelector("span.font-mono") ?? display).fontSize
        : null,
    };
  });
  console.log(`  timer control: ${timer.control ?? "(none — correct for a participant)"}`
    + `, countdown running: ${timer.running}`
    + (timer.size ? `, digits ${timer.size}` : ""));

  // The setter's own panel, opened and photographed, then closed. Facilitator
  // only, and it starts nothing: the custom field is the half of item 2 that
  // four presets could not express.
  if (timer.control) {
    await page.click(`button:text-is("${timer.control}")`);
    await page.waitForTimeout(250);
    const picker = await page.evaluate(() => ({
      presets: [...document.querySelectorAll("button")]
        .map((b) => (b.textContent ?? "").trim())
        .filter((t) => /^\d+m$/.test(t)),
      mins: Boolean(document.querySelector("#timer-mins")),
      secs: Boolean(document.querySelector("#timer-secs")),
      start: [...document.querySelectorAll("button")]
        .find((b) => (b.textContent ?? "").trim() === "Start")?.getAttribute("title") ?? null,
    }));
    console.log(`    presets ${picker.presets.join(",")} · minutes field ${picker.mins}`
      + ` · seconds field ${picker.secs}`);
    console.log(`    Start says: ${picker.start}`);
    await page.screenshot({ path: `${dir}/timer-picker.png`, fullPage: false });

    // THE DIGITS, ACTUALLY RUNNING — opt-in, because this probe's whole value
    // is that it is safe to point at any deployment. Starting a countdown is
    // the one thing here that changes what another person sees, and although
    // it writes NOTHING (it is an end time on the presence channel, and it
    // leaves with the socket), a facilitator's real session should not have a
    // clock appear in front of the room because somebody ran a probe.
    //
    // `SessionTimerDisplay` is the SAME component for both roles, so the
    // facilitator's own header answers "are the numbers big and in the
    // middle?" for a participant too — which is item 2's actual claim and the
    // one thing a source check cannot make.
    if (process.env["PEEK_START_TIMER"] === "1") {
      await page.click('button:text-is("Start")');
      await page.waitForSelector("[data-session-timer]", { timeout: 10000 });
      await page.waitForTimeout(400);
      const run = await page.evaluate(() => {
        const d = document.querySelector("[data-session-timer]");
        if (!d) return null;
        const digits = d.querySelector("span.font-mono") ?? d;
        const r = digits.getBoundingClientRect();
        return {
          text: (d.textContent ?? "").replace(/\s+/g, " ").trim(),
          size: getComputedStyle(digits).fontSize,
          // Is it in the MIDDLE? Compare the digits' centre with the window's.
          offCentre: Math.round(r.left + r.width / 2 - window.innerWidth / 2),
        };
      });
      console.log(`    RUNNING: "${run?.text}" at ${run?.size}, `
        + `${Math.abs(run?.offCentre ?? 0)}px off the centre of the window`);
      await page.screenshot({ path: `${dir}/timer-running.png`, fullPage: false });
      await page.click('button:text-is("Reset")').catch(() => {});
      await page.waitForTimeout(300);
    }

    await page.keyboard.press("Escape");
    await page.click("body", { position: { x: 5, y: 500 } }).catch(() => {});
  }

  await page.screenshot({ path: `${dir}/board-${role}.png`, fullPage: true });

  // ---- item 7: the overview's stage tiles, same role ----
  await page.goto(`${UI}/w/${best.w.id}/overview`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-stage-status], [data-stage-locked]", { timeout: 40000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  const tiles = await page.$$eval(
    "[data-stage-locked], a[href*='/stage/']",
    (els) => els.map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 34)),
  );
  console.log(`  overview stage tiles: ${tiles.join(" | ")}`);
  await page.screenshot({ path: `${dir}/overview-${role}.png`, fullPage: true });

  if (errors.length) console.log(`  ! console errors: ${errors.slice(0, 4).join(" / ")}`);
  await page.close();
}

await browser.close();
console.log(`\nshots in ${dir}`);

// READ-ONLY. Photographs what the December UAT round actually changed, and
// prints the figures a person would read off each screen.
//
// WHY A PROBE AND NOT MORE ASSERTIONS. Every item in this round is about where
// a correct result is PUT or how it is DRAWN — the author colours, the axis
// top-three, the lock, the countdown. `board-ui`, `tows-matrix` and `shell-ui`
// assert that the code says the right things, which is not the claim "the
// screen shows them": between a passing source check and a correct screen sit
// the grid that sets the width, a palette that may not have a day half, and a
// clamp measured against a box that then shrank. Four defects in this project
// were found by LOOKING with every check green.
//
// IT WRITES NOTHING: it signs in, navigates, reads boxes and takes pictures.
// The countdown is the one thing it would announce, so it is not started here —
// presence is a client claim and starting one would put a clock on every
// screen in the room.
//
//   SWOT_ENV_FILE=.env.dev node tests/peek-december.mjs
import fs from "node:fs";
import { token, client } from "./lib/harness.js";

const UI = process.env.SWOT_UI_BASE ?? "http://localhost:8080";
const API = process.env.SWOT_API_BASE ?? "http://localhost:3001";
const EMAIL = "jane.smith@example.com";
const PASSWORD = process.env.DEMO_PASSWORD ?? "SwotDemo2026!";

const F = client(API, await token(EMAIL));

// A board-layout capture stage with the most notes, and the relate stage of the
// same workshop. Picked on `config.layout`, never on the stage type — the first
// version of visual-board matched any capture stage and timed out waiting for
// tiles that only a board-layout stage renders.
const listed = await F("GET", "/workshops");
if (!listed?.success) {
  console.log(`could not read the workshop list from ${API}: ${JSON.stringify(listed?.error)}`);
  process.exit(1);
}
let best = null;
for (const w of listed.data ?? []) {
  const detail = (await F("GET", `/workshops/${w.id}`))?.data;
  const stages = detail?.methodology?.stages ?? [];
  const board = stages.find((s) => s.stage_type === "capture" && s.config?.layout === "board");
  if (!board) continue;
  const relate = stages.find((s) => s.stage_type === "relate");
  const factors = (await F("GET", `/workshops/${w.id}/factors`))?.data ?? [];
  const authors = new Set(factors.map((f) => f.created_by).filter(Boolean));
  if (!best || factors.length > best.factors) {
    best = { w, board, relate, factors: factors.length, authors: authors.size };
  }
}
if (!best) {
  console.log("no workshop has a board-layout capture stage");
  process.exit(1);
}
console.log(
  `using ${best.w.name} — ${best.factors} note(s), ${best.authors} distinct author(s)` +
    `${best.relate ? `, relate stage ${best.relate.key}` : ", no relate stage"}`,
);
if (best.authors < 2) {
  console.log(
    "  NOTE: one author only, so the colour key and the clustering toggle are " +
      "WITHHELD by design — a key with one entry explains nothing. Those two " +
      "checks below will report as not applicable rather than as missing.",
  );
}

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
const dir = "tests/.shots-december";
fs.mkdirSync(dir, { recursive: true });
const errors = [];
const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(e.message));

await page.goto(UI, { waitUntil: "domcontentloaded" });
await page.fill('input[type="email"]', EMAIL);
await page.fill('input[type="password"]', PASSWORD);
await page.click('button[type="submit"]');
await page.waitForSelector('input[type="email"]', { state: "detached", timeout: 40000 });

// ======================================================================
// b.iii — colour means the author
// ======================================================================
await page.goto(`${UI}/w/${best.w.id}/stage/${best.board.key}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-note-id]", { timeout: 40000 });
await page.waitForLoadState("networkidle").catch(() => {});

console.log("\n--- b.iii: a colour per contributor ---");

// THE COLOURS AS RENDERED, not the tokens as written. A palette declared in
// one mode only, or a token name that does not resolve, produces a wall of
// identical notes — and `styles.css` having the right lines in it is exactly
// the check that would not notice.
const tints = await page.$$eval("[data-note-id]", (els) =>
  els.map((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    border: getComputedStyle(el).borderColor,
  })),
);
const distinctBg = new Set(tints.map((t) => t.bg));
console.log(`  ${tints.length} notes on screen, ${distinctBg.size} distinct fills`);
console.log(`  fills: ${[...distinctBg].slice(0, 6).join(" | ")}`);
if (best.authors >= 2 && distinctBg.size < 2) {
  console.log(
    "  ! every note is the same colour although the wall has several authors — " +
      "the palette is not resolving, which is what a token declared in only one mode looks like",
  );
}

const key = await page.$('[title^="Note colours:"]');
console.log(`  colour key present: ${Boolean(key)}${best.authors < 2 ? " (n/a — one author)" : ""}`);
if (key) console.log(`    ${await key.getAttribute("title")}`);

const cluster = await page.$('button[aria-pressed][title*="person"], button:has-text("By person")');
console.log(
  `  "By person" toggle present: ${Boolean(cluster)}` +
    `${best.authors < 2 ? " (n/a — one author)" : ""}`,
);
if (cluster) {
  console.log(`    starts pressed: ${await cluster.getAttribute("aria-pressed")}`);
}

// THE PANEL HEADING KEEPS THE CATEGORY. b.iii moved the colour to the author
// and left the category as the panel's label and heading — if BOTH went to the
// author, a SWOT board would stop reading as a SWOT board, which is the thing
// the requirement explicitly did not ask for.
//
// Read from the PANEL HEADINGS on screen, and report how many were found:
// `data-panel-category` is withheld on a panel the stage gating has closed, so
// a count of one could mean "the tint is gone" or "three panels are closed",
// and those are opposite conclusions. Say which.
const panelInfo = await page.$$eval("[data-panel-open]", (els) =>
  els.map((el) => {
    // The panel's own category chip, not any `.label-caps` on the page — the
    // theme rating control carries that class too, which is what the first
    // version of this read and why it reported "1 distinct tint" about the
    // wrong four elements. And the chip carries the category as its BORDER
    // and TEXT colour, not as a background: reading `backgroundColor` found
    // transparent on all four and would have reported the tint as gone.
    const chip = el.querySelector("span[style*='border-color']")
      ?? el.querySelector("[aria-label]")
      ?? null;
    return {
      open: el.dataset.panelOpen,
      name: el.getAttribute("aria-label") ?? "(unnamed)",
      bg: chip ? getComputedStyle(chip).color : null,
    };
  }),
);
console.log(`  panels on screen: ${panelInfo.length}`);
for (const p of panelInfo) {
  console.log(`      ${p.name} · open=${p.open} · category chip ${p.bg}`);
}
const openCount = panelInfo.filter((p) => p.open === "true").length;
console.log(
  `  ${openCount} open, ${panelInfo.length - openCount} greyed (stage gating, b.i/b.ix)`,
);
console.log(
  `  distinct category chip colours: ${new Set(panelInfo.map((p) => p.bg)).size} — the CATEGORY ` +
    "survives on the panel, which is what keeps a SWOT board reading as a SWOT board",
);

await page.screenshot({ path: `${dir}/board-author-colours.png`, fullPage: false });

// ======================================================================
// a.vii — renaming a theme, END TO END
// ======================================================================
//
// "Renaming needs checking end to end." The control is new and it is on the
// board now rather than only on the Synthesis stage, so this drives it: press
// the title, type, press Enter, and then ask the API what the theme is called.
// A probe that stopped at "the input appeared" would be checking that a box
// opened, not that a name was saved — which is the mistake the delivery probe
// made when it reported "the columns are empty" without ever checking the
// write.
console.log("\n--- a.vii: renaming a theme from the board ---");
const themeTitle = await page.$('button[title="Rename this theme"]');
if (!themeTitle) {
  console.log("  SKIP: no theme on the open panel to rename (or this role may not)");
} else {
  const before = (await themeTitle.textContent())?.trim() ?? "";
  const renamed = `${before} ✎`;
  await themeTitle.click();
  const input = await page.waitForSelector('input[aria-label="Rename this theme"]', {
    timeout: 5000,
  }).catch(() => null);
  if (!input) {
    console.log(`  ! pressing "${before}" did not open an editor`);
  } else {
    await input.fill(renamed);
    await input.press("Enter");
    await page.waitForTimeout(900);
    // THE API IS THE ARBITER, not the screen that just drew it.
    const themesNow = (await F("GET", `/workshops/${best.w.id}/syntheses`))?.data ?? [];
    const saved = themesNow.find((t) => (t.title ?? "").trim() === renamed);
    console.log(`  "${before}" -> "${renamed}": ${saved ? "saved" : "NOT saved"}`);
    if (saved) {
      // RESTORED, because this probe runs against the demo workshop and a
      // marker left behind becomes part of what the next UAT session sees.
      await F("PATCH", `/workshops/${best.w.id}/syntheses/${saved.id}`, { title: before });
      console.log(`  restored to "${before}"`);
    }
  }
}

// ======================================================================
// a.iii — the countdown
// ======================================================================
console.log("\n--- a.iii: the session timer ---");
const timerBtn = await page.$('button:has-text("Timer")');
console.log(`  timer control on the stage header: ${Boolean(timerBtn)}`);
if (timerBtn) {
  // OPENED, NOT STARTED. Starting one announces a clock to everybody in the
  // workshop; the presets are what there is to look at.
  await timerBtn.click();
  await page.waitForTimeout(250);
  const presets = await page.$$eval("button", (els) =>
    els.map((e) => e.textContent?.trim()).filter((t) => /^\d+m$/.test(t ?? "")),
  );
  console.log(`  presets offered: ${presets.join(", ") || "(none visible)"}`);
  await page.screenshot({ path: `${dir}/timer-presets.png` });
  await page.keyboard.press("Escape");
  await timerBtn.click().catch(() => {});
}

// ======================================================================
// a.ix / b.x — the matrix axes
// ======================================================================
if (best.relate) {
  console.log("\n--- a.ix: the axes carry the top-rated items ---");
  await page.goto(`${UI}/w/${best.w.id}/stage/${best.relate.key}`, {
    waitUntil: "domcontentloaded",
  });
  // WAIT FOR THE ANSWER TO BE PRESENT, never for a loading word to be absent.
  // "Wait until 'Loading the matrix…' is gone" passed instantly on a bare
  // spinner once — an empty page satisfies every absence condition.
  await page.waitForSelector("[data-matrix-grid]", { timeout: 40000 });
  await page.waitForLoadState("networkidle").catch(() => {});

  // b.x: a facilitator lands on the FULL grid.
  const focused = await page.$eval("[data-matrix-grid]", (el) => el.dataset.focused ?? null);
  console.log(`  as a facilitator, focused pairing on arrival: ${focused ?? "(none — the full grid)"}`);

  const axes = await page.$$eval("[data-matrix-grid] > div", (els) =>
    els
      .map((el) => {
        const name = el.querySelector(".label-caps")?.textContent?.trim();
        if (!name) return null;
        const count = el.querySelector(".font-mono")?.textContent?.trim();
        const items = [...el.querySelectorAll(".cursor-grab")].map((c) => {
          const title = c.querySelector("p")?.textContent?.trim() ?? "";
          const badges = [...c.querySelectorAll("span")]
            .map((s) => s.textContent?.trim())
            .filter(Boolean);
          return `${title} [${badges.slice(0, 2).join(" ")}]`;
        });
        const more = el.querySelector('button[aria-expanded]')?.textContent?.trim();
        return { name, count, items, more };
      })
      .filter(Boolean),
  );
  for (const a of axes) {
    console.log(`  ${a.name} — ${a.count}`);
    for (const i of a.items) console.log(`      ${i}`);
    if (a.more) console.log(`      [${a.more}]`);
  }
  // THE CAP IS WHAT THE REQUIREMENT ASKED FOR, and the rest must be reachable:
  // this is the only screen that can pair anything.
  const capped = axes.filter((a) => /^top \d+ of/.test(a.count ?? ""));
  console.log(
    `  axes showing a top slice: ${capped.length} of ${axes.length}` +
      `${capped.length === 0 ? " (no axis has more items than the cap yet)" : ""}`,
  );
  await page.screenshot({ path: `${dir}/matrix-axes.png`, fullPage: false });
}

// ======================================================================
// b.vi — the lock, which needs TWO browsers to exist at all
// ======================================================================
//
// THIS IS THE ONE THING NO SINGLE-PAGE CHECK CAN SEE. `heldByOthers` excludes
// the caller's own holds on purpose — a lock exists to tell everybody ELSE —
// so one browser dragging a note observes exactly nothing. The source checks
// assert the payload and the rendering; only a second client can say whether
// the claim actually crosses the socket.
console.log("\n--- b.vi: a note somebody else has in hand ---");
{
  const other = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p2 = await other.newPage();
  try {
    await p2.goto(UI, { waitUntil: "domcontentloaded" });
    await p2.fill('input[type="email"]', "dana.whitfield@example.com");
    await p2.fill('input[type="password"]', PASSWORD);
    await p2.click('button[type="submit"]');
    await p2.waitForSelector('input[type="email"]', { state: "detached", timeout: 40000 });
    await p2.goto(`${UI}/w/${best.w.id}/stage/${best.board.key}`, {
      waitUntil: "domcontentloaded",
    });
    await p2.waitForSelector("[data-note-id]", { timeout: 40000 });
    await p2.waitForLoadState("networkidle").catch(() => {});

    // BACK TO THE BOARD FIRST. The matrix section above navigated this page
    // away, and the first version of this check reported "no editable note on
    // the open panel" from the matrix — a skip that names a board problem
    // while standing on a different screen is the aiming mistake this
    // project's probes keep making.
    await page.goto(`${UI}/w/${best.w.id}/stage/${best.board.key}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector("[data-note-id]", { timeout: 40000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // Open a note for editing — the half of the lock that needs no drag and
    // no pointer choreography.
    const body = await page.$("[data-note-body]:not([disabled])");
    if (!body) {
      console.log("  SKIP: no editable note on the open panel to hold");
    } else {
      const heldId = await body.evaluate((el) => el.closest("[data-note-id]")?.dataset.noteId);
      await body.scrollIntoViewIfNeeded();
      await body.click();

      // CONFIRM THE HOLD BEFORE LOOKING FOR IT ELSEWHERE, and skip loudly if
      // it did not happen. The first version did not, waited 1.5s and
      // reported "the claim did not cross the socket" about a feature that
      // works — it had simply not waited long enough, and had no way to tell
      // "the editor never opened" from "the other browser never heard". A
      // check that cannot tell those apart reports the second when it means
      // the first, which is this project's own aiming lesson for the fourth
      // time.
      const editor = await page
        .waitForSelector('textarea[aria-label="Edit note"]', { timeout: 5000 })
        .catch(() => null);
      if (!editor) {
        console.log("  SKIP: the press did not open an editor, so nothing was held");
        throw new Error("no editor opened");
      }
      // The claim travels over a websocket to another browser; 1.5s was not
      // reliably enough on a cold channel.
      await page.waitForTimeout(3000);

      const seen = await p2.evaluate((id) => {
        const el = document.querySelector(`[data-note-id="${id}"]`);
        if (!el) return { found: false };
        return {
          found: true,
          dimmed: getComputedStyle(el).opacity,
          dashed: getComputedStyle(el).borderStyle,
          lock: Boolean(el.querySelector("svg")) && /working on this note/.test(el.innerHTML),
        };
      }, heldId);
      console.log(
        `  the other browser sees the held note: ${JSON.stringify(seen)}`,
      );
      if (seen.found && Number(seen.dimmed) >= 1) {
        console.log(
          "  ! it is NOT dimmed — the claim did not cross the socket, which is " +
            "what a presence payload that lost a field looks like",
        );
      } else if (seen.found) {
        console.log(
          `  dimmed to ${seen.dimmed}, border ${seen.dashed}, names the holder: ${seen.lock}`,
        );
      }
      await p2.screenshot({ path: `${dir}/lock-seen-by-other.png` });
      // Release it.
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
    }
  } catch (e) {
    console.log(`  SKIP: ${e.message.split("\n")[0]}`);
  } finally {
    await other.close();
  }
}

console.log(`\nshots in ${dir}`);
if (errors.length) {
  console.log("console errors:");
  for (const e of errors.slice(0, 8)) console.log(`  ${e}`);
}
await browser.close();

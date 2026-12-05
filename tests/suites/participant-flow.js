// The participant flow — capture, theme and prioritise one category at a time.
//
// UAT asked for a flow a room can follow without being taught the methodology:
// Stage 1 is Strengths and everything done to strengths happens there, then
// Stage 2, and so on, with the TOWS matrix as Stage 5. Prioritization, Theme
// Analysis and Insight Generation leave everybody's navigation but a
// facilitator's.
//
// TWO KINDS OF CHECK HERE, because the change has two kinds of risk.
//
// The SOURCE checks exist for the same reason board-ui.js and brand-display.js
// read source: hiding a stage is a RENDERING decision, and every endpoint
// involved was correct before and after. An API suite would have reported this
// whole feature healthy while a participant still saw ten stages in the nav.
// They also pin the rule to ONE module, because the defect this shape produces
// is two surfaces disagreeing about what is visible.
//
// The API checks exist because the rest of it is a claim about CONFIG: that a
// theme became rateable 1-5 by participants with no Go written, that the scale
// is enforced from the definition, and that a role not in `allowed_roles` is
// refused. Those are only true if the real database says so.
import fs from "node:fs";
import path from "node:path";
import { runSuite, clients } from "../lib/harness.js";

const SRC = (p) => fs.readFileSync(path.join(process.cwd(), "src", p), "utf8");

/**
 * The same file with comments removed.
 *
 * Needed because the checks below ask "does this module NAME a methodology?",
 * and the modules explain at length WHY they must not — so matching the raw
 * text failed on the prose arguing for the property it was testing. A check
 * that cannot tell an identifier from an explanation is testing the comments.
 *
 * Crude on purpose: there is no `//` inside a string literal in these files,
 * and a parser here would be more machinery than the question deserves.
 */
const code = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "").replace(/\/\/.*$/gm, "");

// Rated from two roles, which SWOT-TOWS's own weight deliberately forbids —
// see the section that uses it for why it has to be a separate definition.
const PROBE_WEIGHT = "flow_probe_rating";

runSuite("participant-flow", async ({ baseUrl, results: r, c, DEMO_WORKSHOP: WS }) => {
  const { participant: P, facilitator: F, analyst: A } =
    await clients(baseUrl, ["participant", "facilitator", "analyst"]);

  // An interrupted earlier run can leave the probe definition behind, and it
  // would then be read by the checks below as though it were configuration.
  // Cleared on START as well as in `finally`, the way genericity.js does.
  await c.query(`delete from public.weights where weight_key = $1`, [PROBE_WEIGHT]);
  await c.query(`delete from public.methodology_weights where key = $1`, [PROBE_WEIGHT]);

  const created = { syntheses: [] };

  try {
    // ================================================================
    // The rule lives in one module
    // ================================================================
    r.section("the visibility rule is stated once");

    const stages = SRC("lib/stages.ts");
    r.ok(stages.includes("export function visibleStages("),
      "src/lib/stages.ts owns visibleStages");
    r.ok(stages.includes("export function stageAsideFromFlow("),
      "and the marker for a stage outside the flow");
    r.ok(stages.includes("export function splitStages("),
      "and the one partition into the flow and the facilitator's tools");
    r.ok(stages.includes("export function synthesisWeightKeys("),
      "and which weights a synthesize stage declares");

    // ONE PASS, ONE PUSH SITE — which is what makes "a stage is in exactly one
    // of the two lists" true BY CONSTRUCTION rather than by both filters
    // agreeing. Two filters over the same predicate is two places for the rule
    // to drift, and the failure is a stage in NEITHER list: reachable by URL,
    // listed nowhere, which is the shape of every "rendered and wired to
    // nothing" defect in this project. So this asserts the structure, not a
    // spelling: if the split is ever rewritten as a pair of filters, this goes
    // red on purpose.
    const splitBody = code(stages).slice(
      code(stages).indexOf("export function splitStages("),
      code(stages).indexOf("export function firstStageFor("),
    );
    r.ok((splitBody.match(/for \(/g) ?? []).length === 1,
      "the split walks the visible stages exactly once",
      `${(splitBody.match(/for \(/g) ?? []).length} loops`);
    r.ok((splitBody.match(/\.push\(/g) ?? []).length === 1,
      "...with a single push site, so nothing can land in neither list or both",
      `${(splitBody.match(/\.push\(/g) ?? []).length} pushes`);
    r.ok(/visibleStages\(/.test(splitBody),
      "...over the role-filtered list, not the methodology's whole set");

    // READ FROM CONFIG, NOT NAMED. A stage key or a methodology name here
    // would make the flow SWOT-TOWS knowledge in the platform engine, which
    // is the one thing this codebase forbids throughout.
    r.ok(stages.includes('stage.config["visible_to_roles"]'),
      "the rule reads visible_to_roles from stage config");
    // Checked against CODE, not prose: the module argues at length for this
    // very property, so the words appear in its comments by design.
    const stagesCode = code(stages).toLowerCase();
    for (const forbidden of ["swot", "prioritization", "theme_generation", "insight_generation"]) {
      r.ok(!stagesCode.includes(forbidden),
        `stages.ts never names ${forbidden} in code`);
    }

    r.section("every surface that lists stages goes through it");

    const shell = SRC("components/methodology/StageShell.tsx");
    r.ok(shell.includes("splitStages(workshop.methodology.stages, workshop.my_role)"),
      "the stage header takes its nav from the one partition");
    r.ok(shell.includes("stageAsideFromFlow(s)"),
      "and still marks a stage outside the participant flow when it shows one");
    // The real assertion: the unfiltered list is no longer reachable. A
    // `.stages.map(` left anywhere here is the bug coming back.
    r.ok(!/methodology\.stages\.map\(/.test(shell),
      "the header no longer maps the unfiltered stage list");

    const overview = SRC("routes/w.$workshopId.overview.tsx");
    r.ok(overview.includes("splitStages("),
      "the workshop overview reads the same partition");
    r.ok(!/methodology\.stages\.map\(/.test(overview),
      "the overview no longer maps the unfiltered list");
    // A count of ten above a list of six reads as a rendering fault.
    r.ok(/\$\{flowStages\.length\}/.test(overview),
      "and counts what the caller can actually reach");

    const search = SRC("components/GlobalSearch.tsx");
    r.ok(search.includes("visibleStages(d.methodology.stages, d.my_role)"),
      "search obeys the rule too — it is how somebody finds a hidden screen");

    // ================================================================
    // The tools are a SECOND LIST, not a styled member of the first
    // ================================================================
    //
    // UAT 2026-11-14: "take the orphaned Stage 7 (Recommendations) to Stage 10
    // (Insight Generation) from the Stages panel and put it in the Overview
    // page. Create a button to the Overview page for the Facilitator."
    //
    // Marking them in place was the previous answer and it only explained the
    // numbering. These checks READ SOURCE, because the API was correct
    // throughout both versions: every one of those stages returned the right
    // data before and after, and WHERE a correct list is drawn is invisible to
    // an HTTP check. Six UAT reports in this project have turned out to be
    // exactly that.
    r.section("the facilitator's tools have a panel of their own");

    r.ok(/title="Facilitator tools"/.test(overview),
      "the overview carries a tools panel");
    r.ok(/stages=\{flowStages\}/.test(overview) && /stages=\{toolStages\}/.test(overview),
      "the Stages panel gets the flow and the tools panel gets the tools");
    // ABSENT, NOT EMPTY, for the other seven methodologies — a titled panel
    // with nothing in it reads as something that failed to load.
    r.ok(/toolStages\.length > 0 &&/.test(code(overview)),
      "and it does not render at all when the methodology declares no tool stage");
    // The dash answered "why does this list run past everybody else's?". In a
    // list of nothing but tools, under a heading that has already said so,
    // every tile dashed is every tile unmarked.
    r.ok(/markAside=\{false\}/.test(overview),
      "the tools are not each dashed as well as grouped and labelled");

    // A TILE MUST NOT SAY "NOT STARTED" ABOUT A STAGE WITH FIVE NOTES IN IT.
    // The statuses are a SECOND request and `activity?.status ?? "not_started"`
    // read an absent answer as a negative one, so every tile on this panel
    // claimed the stage was untouched until it landed — on a workshop whose
    // API was reporting nine of its ten stages in progress with real counts.
    // ABSENT IS HONEST, A GUESS IS NOT, which is the rule the presence dot
    // already follows when the socket is down. Found by photographing the
    // panel; nothing in the API could see it.
    const list = SRC("components/methodology/StageList.tsx");
    r.ok(/statusKnown/.test(list),
      "the stage list knows whether the statuses have arrived");
    r.ok(/statusKnown \? \(/.test(code(list)),
      "...and withholds the status rather than defaulting it to Not started");
    r.ok((code(overview).match(/statusKnown=\{activitiesQuery\.isSuccess\}/g) ?? []).length === 2,
      "...and BOTH panels are told, not just the one that was being looked at",
      `${(code(overview).match(/statusKnown=/g) ?? []).length} panels told`);

    // THE STRIP IS THE FLOW NOW. Leaving them inline above every stage would
    // have moved the clutter rather than removed it.
    r.ok(/navStages\.map\(/.test(code(shell)),
      "the stage strip draws the flow, not everything the role may see");
    // ...BUT THE STAGE YOU ARE ON IS ALWAYS IN IT. `visible_to_roles` is an
    // affordance and a pasted URL still opens, so a facilitator sent straight
    // to Theme Analysis must not land on a strip with nothing highlighted and
    // no way back into the flow.
    r.ok(/tools\.some\(\(s\) => s\.key === stage\.key\)/.test(code(shell)),
      "...plus the current stage when that stage is one of the tools");

    // THE BUTTON. The workshop's name has linked here since the redirect into
    // stage 1 landed, but it reads as a breadcrumb — where you are, not
    // somewhere to go — and now that the tools live on that page the route to
    // them has to look like one.
    r.ok(/<LayoutPanelLeft/.test(shell) && />\s*Overview\s*</.test(shell),
      "the stage header carries a labelled Overview control");
    // It is a CONTROL, beside Review mode, not a third breadcrumb. The two
    // existing links on the workshop's name stay — this adds one, and the
    // count is asserted so the slice below cannot silently anchor on the wrong
    // element the way a bare indexOf would.
    const shellCode = code(shell);
    const overviewLinks = (shellCode.match(/to="\/w\/\$workshopId\/overview"/g) ?? []).length;
    r.ok(overviewLinks === 3,
      "...alongside the two breadcrumbs on the workshop's name, not replacing them",
      `${overviewLinks} links to the overview`);
    // NOT FACILITATOR-ONLY: the overview is also the only route to the roster,
    // the objective and the archived-workshop notice. Gating the button would
    // leave a participant reaching that page only through a link that does not
    // look like one.
    //
    // THE CLAIM IS "NO CONTROL IN THIS SHELL IS HIDDEN BY ROLE", and it used to
    // be checked by counting my_role to exactly 1. That count broke the day the
    // Participants drawer arrived (UAT 2026-12-02) and passed the roster its
    // `canManage` — which is a CAPABILITY handed to a control everyone can see,
    // not a gate deciding whether anyone sees it. A correct change failing an
    // assertion about a magic number; replacing 1 with 2 would just rebuild the
    // same trap one control higher.
    //
    // So it now asserts the RELATIONSHIP. The tell for hiding a control is a
    // role comparison used as a JSX conditional — `my_role === "x" && <...>` or
    // a ternary straight into markup — and there must be none of those at all,
    // however many times the role is read for other reasons.
    const hidesByRole = /my_role\s*[!=]==\s*"[a-z_]+"\s*(?:&&|\?)/.test(shellCode);
    r.ok(!hidesByRole,
      "...and the shell hides no control by role: every one of them is offered to everybody",
      hidesByRole ? "found a role comparison used as a render condition" : "no role-gated markup");
    // The stage list is still the one thing the role genuinely decides, and
    // `src/lib/stages.ts` is still the only place that rule is stated.
    r.ok(/splitStages\([^)]*my_role\)/.test(shellCode),
      "...and the stage list is still filtered through splitStages, not by a local role test");

    r.section("the board reads its weight from config, never by name");

    const board = SRC("components/methodology/CaptureBoard.tsx");
    // REWRITTEN 2026-12-06 (item 8). This asked whether the board resolves the
    // SYNTHESIZE stage's declared theme weights — the mechanism behind the 1-5
    // theme rating, which is removed. The rule it was really protecting is
    // unchanged and is now asserted against the signal that replaced it: the
    // board finds its weight from CONFIG, by shape, and never by a key.
    r.ok(board.includes('d.applies_to === "factor" && d.constraint_type === "budget"'),
      "the board finds its weight by SHAPE — a factor weight with a budget");
    r.ok(board.includes("const themeVoteTotal"),
      "and a theme's priority is the sum of its notes' votes");
    // THE SAME BUG THE WEIGHTS PACKAGE FORBIDS. A literal key here would make
    // the figure SWOT-specific exactly as a literal 'vote' would.
    const srcTree = ["components/methodology/CaptureBoard.tsx",
      "components/methodology/ThemeRating.tsx", "lib/stages.ts"];
    for (const f of srcTree) {
      r.ok(!code(SRC(f)).includes("theme_priority"),
        `${f} does not hardcode the weight key`);
    }
    // ThemeRating SURVIVES, and its own rules with it: the TOWS matrix rates an
    // ACTION 1-5 (2026-11-09), which is a different weight on a different kind
    // and was not what item 8 removed. Deleting the component because its
    // SWOT-TOWS theme caller went would have taken that with it.
    const rating = SRC("components/methodology/ThemeRating.tsx");
    r.ok(code(SRC("components/methodology/TowsMatrix.tsx")).includes("<ThemeRating"),
      "the rating control itself stays — the TOWS matrix rates actions with it");
    r.ok(rating.includes("definition.per_participant"),
      "the rater count is shown only for a per-participant weight");
    r.ok(rating.includes("definition.allowed_roles"),
      "and who may rate is described from the definition");
    // THE SCALE IS DELEGATED, which is the property that matters.
    //
    // The first version of this check looked for a literal 5 anywhere in the
    // file and failed on Tailwind's `mt-1.5` — a check that could never go
    // green and said nothing about the scale. What actually protects the
    // range is that the control is `WeightControl`, which already forbids
    // assuming one and which weights.js drives at 0-100 and -3..+3. So the
    // assertion is that this file builds no scale of its own.
    r.ok(rating.includes("<WeightControl"),
      "the rating renders through WeightControl rather than its own scale");
    r.ok(!/scale_(min|max|step)/.test(code(rating)),
      "and reads no bound itself — the control owns the range");

    r.section("the order is signposted, not locked");
    r.ok(board.includes("type FlowStep ="), "the three-step readout exists");
    // IT COUNTS WHAT THE PANEL DRAWS. The first version walked the theme list
    // itself and reported "THEME 3" over a panel showing two — a factor is in
    // exactly one stack on screen, so a theme whose members were regrouped
    // elsewhere still cites the category but is not rendered. Counting from
    // `blocksFor` makes the readout and the panel agree by construction.
    r.ok(/blocksFor\(focusedKey\)/.test(code(board).slice(
      code(board).indexOf("const flowSteps"),
      code(board).indexOf("const flatOrder"))),
      "the readout counts the blocks the panel renders");
    r.ok(!/themesQuery\.data[\s\S]{0,200}?flowSteps/.test(code(board)),
      "and does not walk the theme list in parallel");
    // DISTINCT FACTORS, not tiles. Two themes may cite one factor — nothing
    // forbids it and `synthesis_factors` is many-to-many — so the panel can
    // draw the same note twice. Measured on the demo board: six tiles for
    // five strengths. Counting tiles told the room it had captured one more
    // strength than it had.
    const flowBlock = code(board).slice(
      code(board).indexOf("const flowSteps"), code(board).indexOf("const flatOrder"));
    r.ok(/new Set<string>\(\)/.test(flowBlock),
      "the capture figure counts distinct factors, not rendered tiles");
    r.ok(/category_key === focusedKey/.test(flowBlock),
      "and only this stage's category — a theme may span categories");
    // Derived, never stored. A stored phase would be a new column, a new
    // endpoint and a rule a live room could not step back from.
    r.ok(!/stage_phase|advancePhase|setPhase/.test(board),
      "no stored phase — nothing gates the controls");

    // ================================================================
    // The configuration is real
    // ================================================================
    r.section("the participant flow is numbered the way the room says it");

    const wsF = (await F("GET", `/workshops/${WS}`)).data;
    const all = wsF.methodology.stages;
    const seqOf = (key) => all.find((s) => s.key === key)?.sequence_number;

    r.ok(seqOf("strength_discovery") === 1, "Strength Discovery is 1", seqOf("strength_discovery"));
    r.ok(seqOf("weakness_discovery") === 2, "Weakness Discovery is 2", seqOf("weakness_discovery"));
    r.ok(seqOf("opportunity_discovery") === 3, "Opportunity Discovery is 3", seqOf("opportunity_discovery"));
    r.ok(seqOf("threat_discovery") === 4, "Threat Discovery is 4", seqOf("threat_discovery"));
    r.ok(seqOf("tows_analysis") === 5, "the TOWS Matrix is 5", seqOf("tows_analysis"));

    const hidden = ["prioritization", "theme_generation", "insight_generation"];
    for (const key of hidden) {
      const s = all.find((x) => x.key === key);
      r.ok(JSON.stringify(s?.config?.visible_to_roles) === '["facilitator"]',
        `${key} is facilitator-only`, JSON.stringify(s?.config?.visible_to_roles));
    }

    // THE RELATIONSHIP, NOT A NUMBER. This read `sequence_number > 7` and was
    // really checking a magic number: Recommendations became facilitator-only
    // with the TOWS work, which moved the flow's last number from 7 to 6, and a
    // correct change would have broken a literal. What has to hold is that the
    // tools sort AFTER the flow — otherwise the numbers on screen stop being
    // the numbers the room says out loud, which is the whole reason
    // 20261106100000 renumbered the stages instead of computing an index.
    const asideSeq = all.filter((s) => s.config?.visible_to_roles).map((s) => s.sequence_number);
    const flowSeq = all.filter((s) => !s.config?.visible_to_roles).map((s) => s.sequence_number);
    r.ok(asideSeq.length > 0 && flowSeq.length > 0,
      "this methodology has both a flow and some tools, so there is something to separate",
      `${flowSeq.length} in the flow, ${asideSeq.length} tools`);
    r.ok(Math.min(...asideSeq) > Math.max(...flowSeq),
      "every facilitator-only stage sorts after every stage the room walks",
      `flow ends at ${Math.max(...flowSeq)}, tools start at ${Math.min(...asideSeq)}`);

    // ================================================================
    // The health score counts the STEPS, not every stage
    // ================================================================
    //
    // UAT 2026-11-14: the panel read "0 of 10 stages complete" directly under a
    // Stages panel saying six. The four it counted on top are the analysis
    // TOOLS, which nobody marks complete — so the signal could not reach its
    // own target, and a facilitator who ran the whole methodology to the end
    // would still have read 6 of 10.
    //
    // ASSERTED AS A RELATIONSHIP, not as "6". The flow's length is
    // configuration and has already moved once (Recommendations became
    // facilitator-only, taking it from 7 to 6), so a literal here would break
    // on the next correct change. See [[tests-that-pass-for-the-wrong-reason]].
    r.section("the progress signal measures the flow, not the whole methodology");

    const sum = (await F("GET", `/workshops/${WS}/summary`)).data;
    const prog = (sum?.health_signals ?? []).find((s) => s.key === "progress");
    r.ok(Boolean(prog), "the health panel reports a stage-progress signal");
    r.ok(prog?.target === flowSeq.length,
      "...and its denominator is the number of stages the room walks",
      `target ${prog?.target}, flow ${flowSeq.length}, methodology ${all.length}`);
    r.ok(prog?.target < all.length,
      "...which on this methodology is fewer than every stage it declares",
      `${prog?.target} of ${all.length}`);
    // THE NUMERATOR MOVES WITH THE DENOMINATOR, or a facilitator who also
    // closes a tool reads 7 of 6 — a worse number than the one being fixed.
    r.ok(prog?.value <= prog?.target,
      "...and the count of completed stages can never exceed it",
      `${prog?.value} of ${prog?.target}`);
    r.ok(/\d+ of \d+ .+ stages complete/.test(prog?.message ?? ""),
      "...and the sentence beneath it states both numbers", prog?.message);
    const msgTotal = Number(/of (\d+)/.exec(prog?.message ?? "")?.[1]);
    r.ok(msgTotal === prog?.target,
      "...with the same denominator as the figure, not a second count",
      `message ${msgTotal}, target ${prog?.target}`);

    // THE SAME DENOMINATOR ON EVERY SCREEN THAT SHOWS IT. Fixing only the
    // panel that was reported would have left "0 of 10 stages" on the
    // dashboard card and "0/10" on the executive portfolio.
    const dashCard = ((await F("GET", "/dashboard")).data?.workshops ?? [])
      .find((x) => x.id === WS);
    r.ok(Boolean(dashCard), "the demo workshop is on the dashboard");
    r.ok(dashCard?.stages_total === prog?.target,
      "the dashboard card counts the same stages as the health panel",
      `card ${dashCard?.stages_total}, panel ${prog?.target}`);
    r.ok(dashCard?.stages_complete === prog?.value,
      "...and the same completed count",
      `card ${dashCard?.stages_complete}, panel ${prog?.value}`);

    // ONE RULE, TWO LANGUAGES. Go answers it for the health panel and the
    // break-time summary; the client answers it for the stage list. They were
    // phrased differently — the client returned true for ANY declared role
    // list, which would file a stage declaring ["participant","analyst"] under
    // Facilitator tools and drop a real step out of the denominator. Nothing
    // configured today declares one, so only a source check can see this.
    const flowGo = fs.readFileSync(
      path.join(process.cwd(), "pkg", "handlers", "stage_flow.go"), "utf8");
    r.ok(/func configIsFacilitatorOnly\(/.test(flowGo),
      "Go states the rule once, in stage_flow.go");
    r.ok(/== "participant"/.test(flowGo) && /len\(raw\) == 0/.test(flowGo),
      "...asking whether participants are excluded, and treating an empty list as everybody");
    r.ok(/roles\.includes\("participant"\)/.test(stages) && /roles\.length === 0/.test(stages),
      "...and the client asks the identical question, not merely whether roles are declared");
    // The old phrasing, which is the one that could disagree.
    r.ok(!/stageVisibleRoles\(stage\) !== null;/.test(code(stages)),
      "...so the weaker 'any declared list' test is gone");
    // The flow is a CONTIGUOUS 1..n, or a participant reads a gap as a screen
    // that failed to load.
    r.ok(flowSeq.slice().sort((a, b) => a - b).every((n, i) => n === i + 1),
      "...and the flow itself runs 1..n with no gap",
      flowSeq.slice().sort((a, b) => a - b).join(","));

    // The jsonb merge, asserted rather than assumed: an assignment where a
    // merge was meant would have taken the vote budget with it, and the
    // prioritization stage would silently refuse every allocation.
    const pri = all.find((s) => s.key === "prioritization");
    r.ok(Number(pri?.config?.votes_per_participant) > 0,
      "prioritization kept its vote budget through the config merge",
      pri?.config?.votes_per_participant);

    // ================================================================
    // THE 1-5 THEME RATING IS GONE (UAT 2026-12-06, item 8)
    // ================================================================
    //
    // "The Theme Priority of 1-5 range should be removed altogether (not just
    // from the Facilitator's view). Instead, the platform prioritizes based on
    // the total votes of the post-it notes within the Theme."
    //
    // THIS SECTION USED TO BE THE RATING'S OWN SUITE — the definition's shape,
    // the scale refusals, the role refusal, the two-rater mean. All of it was
    // correct and all of it was about a control that no longer exists, so it is
    // REPLACED rather than renumbered: what is asserted now is that the signal
    // is gone AND that the one replacing it works, because a check that only
    // confirmed the absence would pass just as happily if themes had stopped
    // being prioritisable at all.
    r.section("the 1-5 theme rating is gone (item 8)");

    const theme = all.find((s) => s.key === "theme_generation");
    r.ok(theme?.config?.weights === undefined,
      "the synthesize stage declares no theme weight — not an empty list, no key at all",
      JSON.stringify(theme?.config?.weights ?? null));

    const defs = (await P("GET", `/workshops/${WS}/weights`)).data.definitions;
    r.ok(!defs.some((d) => d.key === "theme_priority"),
      "theme_priority is not defined any more",
      defs.map((d) => d.key).join(","));
    // ONE PRIORITY SIGNAL, NOT TWO, which is the reason this was removed rather
    // than merely hidden: the room voted on notes AND rated the themes those
    // notes sit in, with nothing saying which won when they disagreed.
    r.ok(!defs.some((d) => d.applies_to === "synthesis"),
      "...and SWOT-TOWS declares no synthesis weight at all",
      defs.filter((d) => d.applies_to === "synthesis").map((d) => d.key).join(","));

    // ================================================================
    // A theme's priority is the sum of its notes' votes
    // ================================================================
    r.section("a theme's priority is the sum of its notes' votes (items 5 and 8)");

    // FOUND BY SHAPE, as the board finds it — a factor weight with a budget.
    // Reading a key out of this test would make the suite agree with itself and
    // not with the configuration.
    const voteDef = defs.find((d) => d.applies_to === "factor" && d.constraint_type === "budget");
    r.ok(Boolean(voteDef), "a budgeted factor weight exists for a theme to be ranked by",
      voteDef?.key);

    const factors = (await P("GET", `/workshops/${WS}/factors`)).data;
    const strengths = factors.filter((f) => f.category_key === "strength").slice(0, 2);
    const mk = await F("POST", `/workshops/${WS}/syntheses`, {
      title: "flow-probe theme",
      evidence: { factor: strengths.map((f) => f.id) },
    });
    r.ok(mk.success, "a theme over two notes", mk.error?.message);
    if (mk.data) created.syntheses.push(mk.data.id);
    const T = mk.data?.id;

    // VOTED AS THE ANALYST, on purpose. The analyst may vote (the weight's
    // allowed_roles include them) and the demo workshop's seeded votes belong
    // to the facilitator and the participant, so this pool is the one that can
    // be spent without destroying state other suites assert against.
    //
    // THE FIGURES ARE DERIVED FROM THE REMAINING ALLOWANCE, never written as
    // literals. `weights.js` only ever worked on a board nobody had voted on,
    // and seventeen of its checks went red about a budget working exactly as
    // configured; a pair of hardcoded numbers here would be the same trap.
    const beforeW = (await A("GET", `/workshops/${WS}/weights`)).data;
    const poolSpent = voteDef?.constraint_scope === "category"
      ? (beforeW?.spent_by_category?.[voteDef.key]?.strength ?? 0)
      : (beforeW?.spent?.[voteDef?.key] ?? 0);
    const room = Math.max(0, Number(voteDef?.constraint_total ?? 0) - poolSpent);
    const cast = [Math.min(2, room), Math.min(1, Math.max(0, room - 2))];
    const expected = cast[0] + cast[1];
    r.ok(expected > 0,
      "the analyst has something left in this pool to vote with",
      `allowance ${voteDef?.constraint_total}, spent ${poolSpent}`);

    const voted = [];
    for (let i = 0; i < strengths.length && i < cast.length; i++) {
      if (cast[i] <= 0) continue;
      const put = await A(
        "PUT", `/workshops/${WS}/factors/${strengths[i].id}/weights/${voteDef.key}`,
        { value: cast[i] });
      r.ok(put.success, `${cast[i]} on note ${i + 1}`, put.error?.message);
      if (put.success) voted.push(strengths[i].id);
    }

    const afterW = (await A("GET", `/workshops/${WS}/weights`)).data;
    const noteTotals = strengths.map((f) =>
      Number(afterW.totals.find(
        (t) => t.object_id === f.id && t.weight_key === voteDef.key)?.value ?? 0));
    // The THEME's figure is the sum of its members' totals — the arithmetic the
    // board does, asserted against the API's own per-note numbers rather than
    // against what was cast, so a seeded vote from somebody else is included
    // exactly as it is on screen.
    r.ok(noteTotals.reduce((a, b) => a + b, 0) >= expected,
      "every vote cast reaches the notes the theme cites",
      `${noteTotals.join(" + ")} >= ${expected}`);
    // AND THE SUM IS NOT THE NOTE COUNT, which is the defect item 5 reported:
    // the header used to show 2 for this theme however the room had voted.
    r.ok(noteTotals.reduce((a, b) => a + b, 0) !== strengths.length,
      "...and the theme's figure is therefore not its note count",
      `votes ${noteTotals.reduce((a, b) => a + b, 0)} vs ${strengths.length} notes`);

    r.section("the retired key is refused, not silently recorded");
    // A WRITE TO A DELETED DEFINITION MUST FAIL. If it were accepted the rows
    // would accumulate unread — a control removed from the UI whose endpoint
    // still works is how a "removed" feature comes back by the side door.
    const stale = await F("PUT", `/workshops/${WS}/syntheses/${T}/weights/theme_priority`,
      { value: 4 });
    r.ok(!stale.success, "rating a theme 1-5 is refused outright",
      stale.error?.message ?? "accepted");
    const leftovers = await c.query(
      `select count(*)::int as n from public.weights
        where workshop_id = $1 and weight_key = 'theme_priority' and object_id = $2`,
      [WS, T]);
    r.ok(leftovers.rows[0].n === 0, "...and nothing was written", leftovers.rows[0].n);

    // Restore the analyst's pool: these votes were cast by a probe, not by the
    // room, and leaving them would feed every other suite's totals.
    for (const id of voted) {
      await A("PUT", `/workshops/${WS}/factors/${id}/weights/${voteDef.key}`, { value: null });
    }

    r.section("the mean is a mean, across two real people");
    // SWOT-TOWS's own weight allows one role, so a two-rater average cannot be
    // driven through it — and asserting `aggregate === 'mean'` alone would pass
    // just as happily if the engine summed, because a mean and a sum are the
    // same number for one rater. So a probe definition allowing two roles is
    // inserted, driven, and removed. See [[tests-that-pass-for-the-wrong-reason]].
    const mid = (await c.query(
      `select id from public.methodologies where key = 'swot-tows'`)).rows[0].id;
    await c.query(
      `insert into public.methodology_weights
         (methodology_id, key, name, applies_to, scale_min, scale_max, scale_step,
          constraint_type, per_participant, aggregate, allowed_roles, sort_order)
       values ($1, $2, 'Flow probe rating', 'synthesis', 1, 5, 1,
               'single', true, 'mean', array['participant','facilitator'], 99)`,
      [mid, PROBE_WEIGHT]);

    const a = await P("PUT", `/workshops/${WS}/syntheses/${T}/weights/${PROBE_WEIGHT}`, { value: 2 });
    const b = await F("PUT", `/workshops/${WS}/syntheses/${T}/weights/${PROBE_WEIGHT}`, { value: 4 });
    r.ok(a.success && b.success, "two people rate the same theme 2 and 4",
      a.error?.message ?? b.error?.message);

    const probeW = (await P("GET", `/workshops/${WS}/weights`)).data;
    const probe = probeW.totals.find((t) => t.object_id === T && t.weight_key === PROBE_WEIGHT);
    r.ok(Number(probe?.value) === 3,
      "the group figure is 3 — the mean, not the sum of 6", probe?.value);
    r.ok(Number(probe?.voters) === 2, "from two raters", probe?.voters);

    r.section("no other methodology was touched");
    // The genericity claim at its narrowest: this change was SWOT-TOWS config,
    // and genericity.js drives PESTLE through every surface to prove the
    // broader version.
    const leaked = await c.query(
      `select m.key from public.methodology_stages ms
         join public.methodologies m on m.id = ms.methodology_id
        where ms.config ? 'visible_to_roles' and m.key <> 'swot-tows'`);
    r.ok(leaked.rowCount === 0,
      "visible_to_roles appears in no other methodology",
      leaked.rows.map((x) => x.key).join(", "));

    // WIDENED 2026-12-06 (item 8): it asked whether `theme_priority` had leaked
    // OUTSIDE swot-tows, which was the right question while it existed. It is
    // now defined nowhere at all, so the stronger claim is the one to assert —
    // and the weaker one would still pass after an accidental re-seed.
    const weightLeak = await c.query(
      `select m.key from public.methodology_weights mw
         join public.methodologies m on m.id = mw.methodology_id
        where mw.key = 'theme_priority'`);
    r.ok(weightLeak.rowCount === 0, "the theme weight exists in no methodology",
      weightLeak.rows.map((x) => x.key).join(", "));

    // Five Forces has rated a synthesis since 2026-09-20 with a DIFFERENT
    // shape — one agreed value, latest wins, facilitator and analyst. Two
    // unlike weights on one object kind is the engine being general, and the
    // first version of the migration's own check mistook it for a leak.
    const ff = await c.query(
      `select mw.per_participant, mw.aggregate from public.methodology_weights mw
         join public.methodologies m on m.id = mw.methodology_id
        where m.key = 'five-forces' and mw.applies_to = 'synthesis'`);
    r.ok(ff.rowCount === 1 && ff.rows[0].per_participant === false
      && ff.rows[0].aggregate === "latest",
      "Five Forces still rates a synthesis its own way",
      JSON.stringify(ff.rows[0] ?? null));

    // ================================================================
    r.section("a stage's progress is derived; only completion is stored");
    // ================================================================
    //
    // `activities.status` was written ONCE at workshop creation and never
    // updated, so every stage read NOT STARTED forever and App Spec §8.30's
    // gate on completing a workshop could never be satisfied by anything. The
    // split now: not_started vs in_progress is computed from content every
    // time, and `completed` is a facilitator's decision.
    //
    // THE DEMO WORKSHOP HAS FACTORS, so its capture stages must read
    // in_progress. Asserting that rather than a particular stage key, because
    // a count is what the status is derived FROM and the suite should fail if
    // the derivation stops happening — not if somebody renames a stage.
    const acts = await F("GET", `/workshops/${WS}/activities`);
    r.ok(acts.success && acts.data?.length > 0, "activities list loads",
      acts.success ? `n=${acts.data.length}` : acts.error?.message);

    // GUARDED, because the three checks below are all `every(...)` over a
    // filtered list and EVERY ONE OF THEM PASSES VACUOUSLY on an empty array.
    // The first version did exactly that: the endpoint 500'd, the list was
    // empty, and two checks reported PASS underneath the failure. That is the
    // shape CLAUDE.md warns about — read the reason, not the PASS.
    const rows = acts.success ? (acts.data ?? []) : [];
    const withContent = rows.filter((a) => a.content_count > 0);
    r.ok(withContent.length > 0,
      "some stages have content in the demo workshop", withContent.length);
    r.ok(withContent.length > 0 && withContent.every((a) => a.status !== "not_started"),
      "...and NONE of those still reads not_started — the reported defect",
      withContent.map((a) => `${a.stage_key}=${a.status}(${a.content_count})`).join(" ") || "nothing to check");

    // The paired negative: an empty stage must still read not_started, or
    // "derived" has quietly become "everything is in progress".
    const empty = rows.filter((a) => a.content_count === 0);
    r.ok(rows.length > 0 &&
      empty.every((a) => a.status === "not_started" || a.marked_complete),
      "an empty stage reads not_started unless a facilitator closed it",
      empty.map((a) => `${a.stage_key}=${a.status}`).join(" ") || "none empty");

    const target = rows[0];
    if (!target) {
      // Say so once, rather than throwing an undefined-property error that
      // reads like a bug in the endpoint under test.
      r.ok(false, "a stage to open and close (skipping the rest of this section)");
      return;
    }
    const wasComplete = target.marked_complete;

    // CLOSING A STAGE IS A BOUNDARY, not an affordance — it feeds the health
    // score, the executive dashboard and the §8.30 gate. Unlike
    // `visible_to_roles`, which only removes clutter and is deliberately
    // bypassable by pasting a URL.
    const closeAsParticipant = await P("PUT",
      `/workshops/${WS}/stages/${target.stage_key}/complete`, { complete: true });
    r.ok(!closeAsParticipant.success, "a participant cannot close a stage",
      closeAsParticipant.error?.message);
    const closeAsAnalyst = await A("PUT",
      `/workshops/${WS}/stages/${target.stage_key}/complete`, { complete: true });
    r.ok(!closeAsAnalyst.success, "nor can an analyst", closeAsAnalyst.error?.message);

    // ABSENT IS NOT FALSE. As a plain bool, a request that forgot the field
    // would silently reopen a stage the facilitator meant to close — the same
    // reason reviewAIBody.Index had to become a pointer.
    const noField = await F("PUT", `/workshops/${WS}/stages/${target.stage_key}/complete`, {});
    r.ok(!noField.success, "a request with no `complete` field is refused, not read as false",
      noField.error?.message);

    const closed = await F("PUT",
      `/workshops/${WS}/stages/${target.stage_key}/complete`, { complete: true });
    r.ok(closed.success, "a facilitator closes it", closed.error?.message);
    const after = await F("GET", `/workshops/${WS}/activities`);
    const closedRow = after.data?.find((a) => a.stage_key === target.stage_key);
    r.ok(closedRow?.status === "completed" && closedRow?.marked_complete === true,
      "...and it reads completed, with the decision distinguishable from the derivation",
      `${closedRow?.status}/${closedRow?.marked_complete}`);

    // REOPENABLE ON PURPOSE: a theme regularly sends a facilitator back to
    // capture, and a one-way gate would make that impossible.
    const reopened = await F("PUT",
      `/workshops/${WS}/stages/${target.stage_key}/complete`, { complete: false });
    r.ok(reopened.success, "and can reopen it", reopened.error?.message);
    const back = (await F("GET", `/workshops/${WS}/activities`))
      .data?.find((a) => a.stage_key === target.stage_key);
    r.ok(back?.marked_complete === false && back?.status !== "completed",
      "...which returns the stage to its derived status",
      `${back?.status}/${back?.marked_complete}`);

    // Leave the workshop as it was found: this suite shares a database.
    if (wasComplete) {
      await F("PUT", `/workshops/${WS}/stages/${target.stage_key}/complete`, { complete: true });
    }

    const unknown = await F("PUT", `/workshops/${WS}/stages/no-such-stage/complete`,
      { complete: true });
    r.ok(!unknown.success && unknown.error?.code === "NOT_FOUND",
      "an unknown stage key is a 404", unknown.error?.message);

    // ================================================================
    r.section("marking complete moves the room on (UAT 2026-12-06, item 7)");
    // ================================================================
    //
    // "When the Facilitator clicks on the 'Mark Complete' button, it should
    // move on to the next stage."
    //
    // SOURCE, because this is a navigation decision and the endpoint was right
    // before and after: it already closed this stage, already opened the next,
    // and already said so in a toast — and then left everybody looking at the
    // stage they had just finished with.
    r.ok(/useNavigate/.test(shellCode) && /to: "\/w\/\$workshopId\/stage\/\$stageKey"/.test(shellCode),
      "closing a stage navigates to the next one");
    // THE SAME `nextUp` THE TOAST NAMES. Two derivations of "which stage is
    // next" is how a message and a destination come to disagree — the toast
    // would announce Weakness Discovery while the browser went somewhere else.
    r.ok(/params: \{ workshopId: workshop\.id, stageKey: nextUp\.key \}/.test(shellCode),
      "...to the stage the toast names, derived once rather than twice");
    // ONLY ON CLOSING, AND ONLY WHEN THERE IS A NEXT STAGE. Reopening is a
    // correction — a facilitator pressing Reopen wants to BE on this stage, so
    // navigating away would undo the reason they pressed it; and the last stage
    // in the flow has nowhere to go.
    r.ok(/if \(complete && nextUp\)/.test(shellCode),
      "...and not when reopening, nor from the last stage in the flow");

    // ================================================================
    r.section("one grid at a time: the gate marking complete opens (UAT b.i/b.ix)");
    // ================================================================
    //
    // THE REAL FUNCTION, IMPORTED — not its source and not a restatement.
    // `src/lib/stages.ts` imports only TYPES from api.ts, so node strips them
    // and this is the same code the browser runs. That matters more than
    // usual here: a source check could confirm the rule is written down and
    // still miss it being written down wrongly, and a rule reimplemented in
    // the test would agree with the test rather than with the product.
    //
    // DEV CANNOT SHOW THE HIDING. Every seeded stage has content, so every
    // stage is `in_progress` and therefore listed — which is correct, and
    // means the one case the requirement is really about ("a stage nobody has
    // opened and nothing is in") never arises on this database. Driven here
    // with explicit inputs instead.
    const { stageGate } = await import("../../src/lib/stages.ts");
    const probeStages = [
      { key: "s1", name: "One", stage_type: "capture", sequence_number: 1, config: {} },
      { key: "s2", name: "Two", stage_type: "capture", sequence_number: 2, config: {} },
      { key: "s3", name: "Three", stage_type: "capture", sequence_number: 3, config: {} },
    ];
    const gateActs = (done) => [
      { stage_key: "s1", status: "in_progress", marked_complete: done.includes("s1") },
      { stage_key: "s2", status: "not_started", marked_complete: done.includes("s2") },
      { stage_key: "s3", status: "in_progress", marked_complete: done.includes("s3") },
    ];

    const g0 = stageGate(probeStages, gateActs([]));
    r.ok(g0.openKey === "s1",
      "the open stage is the first nobody has closed", g0.openKey);
    r.ok(g0.reached("s1") && !g0.reached("s2") && !g0.reached("s3"),
      "only the open stage is reached, so the later grids are greyed");
    r.ok(!g0.listed("s2"),
      "a stage nobody has opened and nothing is in is HIDDEN from the strip");
    r.ok(g0.listed("s3"),
      "...but one with content is listed, whether or not the room has reached it");

    // CLOSING ONE OPENS THE NEXT — the single action the requirement asks for.
    const g1 = stageGate(probeStages, gateActs(["s1"]));
    r.ok(g1.openKey === "s2", "closing a stage opens the next one", g1.openKey);
    r.ok(g1.reached("s1"),
      "...and the closed one stays reachable — a facilitator who closed it early must be able to go back");
    r.ok(g1.listed("s2"),
      "...and the newly opened stage appears in the strip even with nothing in it");

    // THE LAST STAGE IS NOT A SPECIAL CASE, it is simply the end: with every
    // stage closed there is no open one, and nothing should become unreachable
    // as a result.
    const gAll = stageGate(probeStages, gateActs(["s1", "s2", "s3"]));
    r.ok(gAll.openKey === null, "with every stage closed there is no open one", String(gAll.openKey));
    r.ok(gAll.reached("s1") && gAll.reached("s2") && gAll.reached("s3"),
      "...and all of them stay readable, rather than the whole flow locking itself");

    // AN ABSENT ANSWER WITHHOLDS NOTHING. The statuses are a second request,
    // and a gate that defaulted to "closed" would lock the room out of its own
    // workshop for as long as that took — the same defect as a tile reading
    // "Not started" about a stage with five notes in it.
    const gPending = stageGate(probeStages, undefined);
    r.ok(gPending.reached("s3") && gPending.listed("s2"),
      "before the statuses land everything is open and listed, rather than guessed shut");

    // ================================================================
    r.section("work ahead of the room is LOCKED, not greyed (UAT 2026-12-06, item 9)");
    // ================================================================
    //
    // "Participants should not see the subsequent grids and stages that they
    // have not started. Currently it is greyed out but it is still visible.
    // Please lock it away from view with the words 'Locked' and a padlock
    // symbol."
    //
    // THE REAL FUNCTION, IMPORTED, for the same reason the gate above is: a
    // rule restated in the test agrees with the test rather than the product.
    const gPart = stageGate(probeStages, gateActs([]), "participant");
    const gFac = stageGate(probeStages, gateActs([]), "facilitator");

    r.ok(gPart.locked("s2") && gPart.locked("s3"),
      "a participant has every unreached stage locked");
    r.ok(!gPart.locked("s1"),
      "...and the open one is not locked, which is the stage they are working in");
    // THE FACILITATOR KEEPS THE GREY, and that is the half that makes this a
    // role rule rather than a removal: they set up ahead of the room and decide
    // when a grid opens, so they have to be able to see what is in one.
    r.ok(!gFac.locked("s2") && !gFac.locked("s3"),
      "a facilitator sees unreached work greyed, as before — they open it");
    // LOCKING IS NOT REACHING. Two separate facts: `reached` is about the
    // SESSION and is the same answer for everybody; `locked` is about the
    // PERSON. Folding them together would have taken the facilitator's grey
    // panel with it.
    r.ok(gPart.reached("s1") === gFac.reached("s1")
      && gPart.reached("s2") === gFac.reached("s2"),
      "...and `reached` is unchanged by the role: the session's progress is one answer");
    // THE STRIP STILL LISTS WHAT IT LISTED. Dropping unreached stages from the
    // list was the obvious implementation and would have left the padlock
    // nowhere to appear — and taken the room's map with it.
    r.ok(gPart.listed("s3") === gFac.listed("s3") && !gPart.listed("s2"),
      "...and what is LISTED does not depend on the role either — a locked stage is listed and shut");
    // An unknown role is not a reason to lock anything: absent is permissive
    // here, the same way the pending gate above is.
    r.ok(!stageGate(probeStages, gateActs([])).locked("s3"),
      "a gate asked with no role locks nothing, rather than guessing shut");

    r.section("...and the three surfaces that draw it read that one answer");

    // SOURCE, because every one of these is a rendering decision: the API
    // returned the same stages, statuses and notes before and after.
    r.ok(/stageGate\(flow, activitiesQuery\.data, workshop\.my_role\)/.test(shellCode),
      "the stage header's strip asks the gate with the caller's role");
    r.ok(/gate\.locked\(s\.key\) && s\.key !== stage\.key/.test(shellCode),
      "...and the stage you are ON is never locked — a pasted URL still has to work");
    r.ok(/data-stage-locked="true"/.test(shellCode) && /Locked/.test(shellCode),
      "...and a locked tile says 'Locked' with a padlock");
    // NOT A DISABLED LINK: there is no `disabled` on an anchor, and
    // `pointer-events-none` leaves it in the tab order announcing itself as a
    // link to a page it will not open.
    r.ok(!/to="\/w\/\$workshopId\/stage\/\$stageKey"[\s\S]{0,400}data-stage-locked/.test(shellCode),
      "...and it is not a link at all, rather than a link that refuses");

    const boardSrc = code(SRC("components/methodology/CaptureBoard.tsx"));
    r.ok(/stageGate\(flow, activitiesQuery\.data, myRole\)/.test(boardSrc),
      "the capture board asks the same gate with the same role");
    r.ok(/const categoryLocked = \(key: string\) =>/.test(boardSrc)
      && /gate\.locked\(stageKey\)/.test(boardSrc),
      "...and a grid's lock comes from that gate, not re-derived from the role here");
    // ONE CONDITION WITHHOLDS THE WHOLE OF A GRID'S CONTENTS. Five separate
    // `&& !locked`s would be five chances to forget the fifth — and the next
    // control somebody adds to this panel must be withheld by construction.
    r.ok(/\{!locked && \(\s*<>/.test(boardSrc),
      "...and everything below the heading is behind ONE !locked, not a test per control");
    r.ok(/!open && !locked && "opacity-50"/.test(boardSrc),
      "...and a locked panel is not dimmed as well: two signals for one state read as two problems");

    const listSrc = code(SRC("components/methodology/StageList.tsx"));
    r.ok(/locked\?\.\(stage\.key\)/.test(listSrc),
      "the overview's stage tiles read the same answer");
    const overviewSrc2 = code(SRC("routes/w.$workshopId.overview.tsx"));
    r.ok(/locked=\{gate\.locked\}/.test(overviewSrc2),
      "...passed from the gate, so the overview and the strip cannot disagree");
  } finally {
    await c.query(`delete from public.weights where weight_key = $1`, [PROBE_WEIGHT]);
    await c.query(`delete from public.methodology_weights where key = $1`, [PROBE_WEIGHT]);
    if (created.syntheses.length) {
      await c.query(`delete from public.weights where object_id = any($1)`, [created.syntheses]);
      await c.query(`delete from public.syntheses where id = any($1)`, [created.syntheses]);
    }
  }
});

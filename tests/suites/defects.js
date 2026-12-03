// Regressions for defects reported against the production build (2026-09-21).
//
// Eight were reported; these are the ones observable through the API. The
// other four are front-end only and are covered by UAT cases:
//
//   1  participants panel read the wrong workshop   -> UAT DEF-01..03
//   2  "active" read as an online indicator          -> UAT DEF-04
//   6  HTML download needs an Authorization header   -> UAT DEF-05
//   7  no way back to the report-type chooser        -> UAT DEF-06
//
// Each case below states what the bug WAS, because a regression test whose
// name only describes correct behaviour tends to get "simplified" back into
// the bug it was guarding.
import { runSuite, clients } from "../lib/harness.js";

runSuite("defects", async ({ baseUrl, results: r, c, DEMO_WORKSHOP: WS }) => {
  const { facilitator: F } = await clients(baseUrl, ["facilitator"]);
  const made = { factors: [], syntheses: [], insights: [], recommendations: [], relationships: [] };

  try {
    const factors = (await F("GET", `/workshops/${WS}/factors`)).data;

    // ---- 4: scores could exceed their stated range --------------------
    r.section("4 — impact and feasibility are bounded, not just labelled");

    const kinds = await F("GET", "/object-kinds");
    const rec = kinds.data.find((k) => k.key === "recommendation");
    const impact = rec.fields.find((f) => f.name === "impact_score");
    r.ok(impact.min === 1 && impact.max === 10,
      "the registry publishes the bounds, so the form can apply them",
      `${impact.min}-${impact.max}`);

    const syn = await F("POST", `/workshops/${WS}/syntheses`, {
      title: "DEFECT probe theme", description: "d",
      evidence: { factor: [factors[0].id] },
    });
    made.syntheses.push(syn.data.id);
    await F("POST", `/workshops/${WS}/syntheses/${syn.data.id}/review`, { action: "approve" });
    const ins = await F("POST", `/workshops/${WS}/insights`, {
      title: "DEFECT probe insight", description: "d",
      evidence: { synthesis: [syn.data.id] },
    });
    made.insights.push(ins.data.id);
    await F("POST", `/workshops/${WS}/insights/${ins.data.id}/review`, { action: "approve" });

    const mkRec = (fields) => F("POST", `/workshops/${WS}/recommendations`, {
      title: "DEFECT probe rec", description: "d",
      fields: { priority: "high", ...fields }, evidence: { insight: [ins.data.id] },
    });

    let res = await mkRec({ impact_score: 500 });
    r.ok(!res.success && /above 10/.test(res.error?.message ?? ""),
      "500 is refused — it used to be stored, because 1-10 lived only in the label",
      res.error?.message);

    res = await mkRec({ impact_score: 0 });
    r.ok(!res.success && /below 1/.test(res.error?.message ?? ""),
      "0 is refused", res.error?.message);

    res = await mkRec({ feasibility_score: 11 });
    r.ok(!res.success && /above 10/.test(res.error?.message ?? ""),
      "feasibility is bounded too, not just impact", res.error?.message);

    res = await mkRec({ impact_score: 7.5 });
    r.ok(!res.success && /whole number/.test(res.error?.message ?? ""),
      "a fractional score is refused", res.error?.message);

    res = await mkRec({ impact_score: 7, feasibility_score: 4 });
    r.ok(res.success, "a score inside the range is accepted", res.error?.message);
    if (res.data) made.recommendations.push(res.data.id);

    // ---- 3: relationships were all "(Untitled)" ----------------------
    r.section("3 — a relationship can be named by its endpoints");

    // Created here rather than assumed: relationships used to accumulate in
    // the demo workshop because title-prefix cleanup never matched an
    // untitled row, and a test that leans on another test's litter is a test
    // that passes for the wrong reason.
    const byCat = (k) => factors.filter((f) => f.category_key === k)[0];

    // SWOT-TOWS pairs THEMES since 2026-11-06, so the endpoints are themes
    // here. The defect under test is unchanged — a relationship may have no
    // title, and the picker must still be able to name it from its endpoints.
    // What it pairs is read from the stage's own config rather than assumed,
    // so this case follows a methodology that changes its mind again.
    const relStage = (await F("GET", `/workshops/${WS}`)).data?.methodology?.stages
      ?.find((s) => s.stage_type === "relate");
    const pairsThemes = relStage?.config?.pairs === "synthesis";

    const endpointFor = async (categoryKey) => {
      if (!pairsThemes) return byCat(categoryKey).id;
      const t = await F("POST", `/workshops/${WS}/syntheses`, {
        title: `VERIFY defects ${categoryKey} theme`,
        evidence: { factor: [byCat(categoryKey).id] },
      });
      if (t.data) made.syntheses.push(t.data.id);
      return t.data?.id;
    };
    const srcEnd = await endpointFor("strength");
    const tgtEnd = await endpointFor("opportunity");

    const pair = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: srcEnd, target_id: tgtEnd,
      relationship_type_key: "so",
      fields: { narrative: "created by the defects suite" },
    });
    r.ok(pair.success, "create a relationship with NO title, as the UI does", pair.error?.message);
    if (pair.data) made.relationships.push(pair.data.id);

    const rels = (await F("GET", `/workshops/${WS}/relationships`)).data ?? [];
    r.ok(rels.length > 0, "it is listed back", rels.length);
    r.ok(rels.every((x) => x.source_id && x.target_id),
      "every relationship exposes source_id and target_id, so the insight " +
      "picker can render 'source → target' instead of '(untitled)'",
      `${rels.filter((x) => !x.title).length} of ${rels.length} have no title`);

    // ENDPOINTS RESOLVE TO WHATEVER THE ROW SAYS IT JOINS, per row. The demo
    // workshop can hold relationships from before the switch, which pair
    // FACTORS and are perfectly valid; a check that demanded themes for all of
    // them would fail on real historical data and look like a bug in the API.
    // PER ENDPOINT, NOT PER ROW, since UAT a.ix. The axes rank notes and
    // themes together, so a pair can legitimately be one of each — a single
    // `pairs_kind` could not have described such a row, and this check read
    // it. Asserting each END against its OWN declared kind is the claim that
    // survives, and it still catches the original defect (an endpoint
    // resolving to nothing at all).
    const factorIds = new Set(factors.map((f) => f.id));
    const themeIds = new Set(((await F("GET", `/workshops/${WS}/syntheses`)).data ?? []).map((s) => s.id));
    const resolves = (id, kind) =>
      kind === "factor" ? factorIds.has(id) : kind === "synthesis" ? themeIds.has(id) : false;
    r.ok(rels.every((x) => resolves(x.source_id, x.source_kind) && resolves(x.target_id, x.target_kind)),
      "and EACH endpoint resolves to an object of the kind that endpoint reports",
      rels.map((x) => `${x.source_kind}->${x.target_kind}`).join(","));

    // ---- 8: search looked like it returned unrelated results ---------
    r.section("8 — search shows why a result matched, and ranks by relevance");

    const filler = "Context that is deliberately long. ".repeat(12);
    const buried = await F("POST", `/workshops/${WS}/factors`, {
      category_key: "strength",
      title: "DEFECT probe: this title says nothing about the term",
      description: `${filler} The distinguishing word is quantumleap, buried far into the body.`,
    });
    made.factors.push(buried.data.id);

    const hits = (await F("GET", `/knowledge/search?q=quantumleap`)).data ?? [];
    r.ok(hits.length === 1, "a term buried in the body is found", hits.length);
    const hit = hits[0];
    r.ok(hit?.snippet?.toLowerCase().includes("quantumleap"),
      "the snippet is built AROUND the match — it used to be the first 220 " +
      "characters, so a body-only hit showed no trace of the search term",
      JSON.stringify(hit?.snippet?.slice(0, 70)));
    r.ok(!/StartSel|StopSel|<\/?b>/.test(hit?.snippet ?? ""),
      "and the snippet is plain text, with no ts_headline markup leaking in",
      JSON.stringify(hit?.snippet?.slice(0, 40)));
    r.ok(typeof hit?.rank === "number" && hit.rank > 0,
      "hits carry a relevance rank; results used to be ordered by date alone",
      hit?.rank);

    const many = (await F("GET", `/knowledge/search?q=process`)).data ?? [];
    if (many.length > 1) {
      const ranks = many.map((h) => h.rank);
      const sorted = [...ranks].sort((a, b) => b - a);
      r.ok(JSON.stringify(ranks) === JSON.stringify(sorted),
        "results are sorted by relevance ACROSS kinds, not grouped by kind",
        ranks.map((x) => x.toFixed(3)).join(", "));
    } else {
      r.note("only one hit for 'process'; cross-kind ordering not exercised");
    }

    const noQuery = (await F("GET", `/knowledge/search`)).data ?? [];
    r.ok(noQuery.length > 0 && noQuery.every((h) => h.rank === 0),
      "with no query there is nothing to rank, and everything is returned",
      noQuery.length);

    // ---- the capture board ------------------------------------------
    r.section("board — moving a note between categories");

    const mover = await F("POST", `/workshops/${WS}/factors`, {
      category_key: "strength", title: "DEFECT probe: a note to move",
    });
    made.factors.push(mover.data.id);

    let mv = await F("PATCH", `/workshops/${WS}/factors/${mover.data.id}`,
      { category_key: "opportunity" });
    r.ok(mv.success, "a note can be moved to another category — what dragging does",
      mv.error?.message);

    const moved = (await F("GET", `/workshops/${WS}/factors`)).data
      .find((f) => f.id === mover.data.id);
    r.ok(moved?.category_key === "opportunity", "and it lands in the new quadrant",
      moved?.category_key);

    mv = await F("PATCH", `/workshops/${WS}/factors/${mover.data.id}`,
      { category_key: "political" });
    r.ok(!mv.success && /unknown factor category/.test(mv.error?.message ?? ""),
      "a category from ANOTHER methodology is refused", mv.error?.message);

    r.ok(typeof moved?.created_by_name === "string" && moved.created_by_name.length > 0,
      "factors carry an author name, so a note can show initials without N round trips",
      moved?.created_by_name);

    // ---- A WITHDRAWN NOTE IS FROZEN; NOTHING ELSE IS ------------------
    //
    // This block used to approve the note and assert that an approved note
    // could be reworded but NOT recategorised — a real pair of rules until
    // approval was removed (UAT a.iv, 2026-12-03). What replaced it is
    // narrower and still worth pinning: `archived` freezes, because
    // "Deduplicate and Fix" stores a merged note's before-state and editing
    // it afterwards would make the undo restore text nobody wrote.
    await c.query(`update public.factors set state = 'archived' where id = $1`,
      [mover.data.id]);
    mv = await F("PATCH", `/workshops/${WS}/factors/${mover.data.id}`,
      { title: "DEFECT probe edit after withdrawal" });
    r.ok(!mv.success, "a WITHDRAWN note cannot be edited", mv.error?.message);
    r.ok(/withdraw/i.test(mv.error?.message ?? ""),
      "...and the refusal says why, rather than naming a review that no longer exists",
      mv.error?.message);

    // Restored, and now editable — the paired positive, so this cannot
    // quietly become "nothing can ever be edited".
    await c.query(`update public.factors set state = 'submitted' where id = $1`,
      [mover.data.id]);
    const fixed = await F("PATCH", `/workshops/${WS}/factors/${mover.data.id}`,
      { title: "DEFECT probe corrected", category_key: "threat" });
    r.ok(fixed.success,
      "a facilitator can reword AND recategorise a live note — both freezes went with approval",
      fixed.error?.message);

    // ---- CORRECTING SOMEBODY ELSE'S NOTE IS STILL RECORDED ------------
    //
    // The audit row used to carry `corrected_after_review` and the previous
    // wording, keyed on the note being decided. That key went, and the
    // RECORD had to survive it: the real reason was never approval, it was
    // that a facilitator rewording another person's note changes what
    // somebody else put on the wall. So it is keyed on authorship now, and
    // this probe's note was written by the facilitator's own account — so the
    // metadata must NOT claim a correction by somebody else.
    const trail = await c.query(
      `select metadata from public.audit_events
       where object_id = $1 and action = 'factor.updated'
       order by created_at desc limit 1`,
      [mover.data.id],
    );
    const meta = trail.rows[0]?.metadata ?? {};
    r.ok(meta.corrected_by_other !== true,
      "...and editing your OWN note is not recorded as a correction by somebody else",
      JSON.stringify(meta).slice(0, 120));

    // ---- 5: one bad id discarded every suggestion --------------------
    // The AI path itself needs a real API key, so what is checked here is the
    // deterministic selection the accept path depends on. The drop-invalid
    // behaviour is covered by pkg/handlers/ai_suggestions_test.go and by
    // UAT DEF-07.
    r.section("5 — AI output handling");
    r.note("provider calls need ANTHROPIC_API_KEY; see the Go unit tests and UAT DEF-07");
  } finally {
    for (const [table, list] of [
      ["recommendations", made.recommendations],
      ["insights", made.insights],
      ["factor_relationships", made.relationships],
      ["syntheses", made.syntheses],
      ["factors", made.factors],
    ]) {
      if (list.length) {
        await c.query(`delete from public.${table} where id = any($1)`, [list]);
      }
    }
    await c.query(`delete from public.recommendations where title like 'DEFECT probe%'`);
    r.note("probe rows removed");
  }
});

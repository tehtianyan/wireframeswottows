// Phase 2 — the analysis object chain.
//
// Covers the registry-driven CRUD, the governance lifecycle shared by every
// object kind, and the two rules that are easy to regress: TOWS pairing comes
// from methodology config, and citations cannot cross a workshop boundary.
import { runSuite, clients, cleanup } from "../lib/harness.js";

runSuite("objects", async ({ baseUrl, results: r, c, DEMO_WORKSHOP: WS }) => {
  const { facilitator: F, participant: P } = await clients(baseUrl, ["facilitator", "participant"]);
  const created = { syntheses: [], relationships: [], insights: [], recommendations: [] };

  try {
    r.section("object-kinds catalogue drives the UI forms");
    const kinds = await F("GET", "/object-kinds");
    // A COUNT WAS THE WRONG QUESTION, and it broke the day `initiative` was
    // added — a correct change failing a check that was really pinning the
    // number 4. Replacing it with 5 rebuilds the same trap one kind along, so
    // this asks what the catalogue is FOR: the UI builds every object form
    // from it, so each entry must be renderable.
    r.ok(kinds.success && kinds.data.length > 0, "the catalogue lists the registered kinds",
      kinds.data && kinds.data.map((k) => k.key).join(", "));
    r.ok(
      (kinds.data ?? []).every((k) => k.key && k.route && k.label),
      "every kind carries the key, route and label a form needs",
      (kinds.data ?? []).filter((k) => !(k.key && k.route && k.label)).map((k) => k.key).join(",") || "all complete",
    );

    // THE INVARIANT `ByStageType` DEPENDS ON, asserted rather than assumed.
    //
    // That lookup scans a Go MAP, whose iteration order is randomised, and
    // returns the first kind whose stage_type matches. Two kinds claiming one
    // stage type would therefore resolve differently between requests — the
    // dashboard counting relationships on one call and initiatives on the
    // next, intermittently and with nothing in the logs. It is exactly the
    // shortcut `initiative` was tempted into taking (it is created inside the
    // relate stage), and it declares an empty stage_type with `hosted_by`
    // instead for this reason.
    const claimed = (kinds.data ?? []).filter((k) => k.stage_type).map((k) => k.stage_type);
    r.ok(new Set(claimed).size === claimed.length,
      "no two kinds claim the same stage type", claimed.join(", "));
    const hosted = (kinds.data ?? []).filter((k) => !k.stage_type);
    r.ok(hosted.every((k) => (k.hosted_by ?? []).length > 0),
      "a kind no stage produces says which stages may host it",
      hosted.map((k) => `${k.key}:${(k.hosted_by ?? []).join("/") || "NONE"}`).join(", ") || "none");
    const rec = kinds.data?.find((k) => k.key === "recommendation");
    r.ok(rec?.fields?.some((f) => f.name === "priority" && f.type === "enum"),
      "recommendation declares its own fields", rec?.fields?.map((f) => f.name).join(","));
    const relKind = kinds.data?.find((k) => k.key === "factor_relationship");
    r.ok(Boolean(relKind?.pairing),
      "relationship declares a pairing rather than a link table");

    // WHAT IT PAIRS IS METHODOLOGY CONFIG, SO THIS ASSERTS THE RELATIONSHIP.
    // The registry's own default is `factor` — that is the PLATFORM's answer,
    // and Business Model Canvas and Transformation Planning rely on it. This
    // workshop's relate stage overrides it to `synthesis`. Asserting the
    // literal "factor" here is what broke when SWOT-TOWS moved to themes, and
    // replacing it with the literal "synthesis" would rebuild the same trap
    // one methodology along — the same mistake as pinning a magic section
    // count. See the magic-number note in CLAUDE.md.
    r.ok(relKind?.pairing?.default_target === "factor",
      "...whose PLATFORM default is factors", relKind?.pairing?.default_target);
    const relStage = (await F("GET", `/workshops/${WS}`)).data?.methodology?.stages
      ?.find((s) => s.stage_type === "relate");
    // A LIST OR A STRING, AND THE CLAIM IS ABOUT NEITHER SPELLING. `"pairs"`
    // became a list in UAT a.ix so one stage can admit notes AND themes; the
    // string form is still what three deployed methodologies carry and still
    // works. What is asserted is the relationship: this stage overrides the
    // platform default, and it admits the kind the registry does NOT default
    // to. Pinning "synthesis" was already flagged as a trap one methodology
    // along; pinning `["synthesis","factor"]` would be the same trap again.
    const admits = Array.isArray(relStage?.config?.pairs)
      ? relStage.config.pairs
      : relStage?.config?.pairs
        ? [relStage.config.pairs]
        : [];
    r.ok(admits.length > 0 && admits.includes("synthesis"),
      "...and this methodology's relate stage overrides it in CONFIG, with no code",
      JSON.stringify(relStage?.config?.pairs));
    r.ok(admits.some((k) => k !== relKind?.pairing?.default_target),
      "...admitting a kind the platform default is not, which is what makes it an override",
      `${JSON.stringify(admits)} vs default ${relKind?.pairing?.default_target}`);

    r.section("the traceability chain, end to end");
    const factors = (await F("GET", `/workshops/${WS}/factors`)).data;
    const byCat = (k) => factors.filter((f) => f.category_key === k);
    const strength = byCat("strength")[0], opportunity = byCat("opportunity")[0];
    const weakness = byCat("weakness")[0], threat = byCat("threat")[0];

    const syn = await F("POST", `/workshops/${WS}/syntheses`, {
      title: "VERIFY theme", description: "created by the objects suite",
      evidence: { factor: [strength.id, weakness.id] },
    });
    r.ok(syn.success, "create a theme citing two factors", syn.error?.message);
    if (syn.data) created.syntheses.push(syn.data.id);

    const listed = await F("GET", `/workshops/${WS}/syntheses`);
    const mine = listed.data?.find((s) => s.id === syn.data?.id);
    r.ok(mine?.evidence?.factor?.length === 2, "theme reports its cited factors",
      mine?.evidence?.factor?.length);

    // SWOT-TOWS PAIRS THEMES FROM 2026-11-06, so the matrix needs one theme
    // per category. The pairing rules below are unchanged — a weakness is
    // still refused in an SO cell — but a THEME's category is DERIVED from the
    // notes it cites rather than read off a column, which is the new property
    // these cases actually exercise.
    const themeFor = async (label, factor) => {
      const t = await F("POST", `/workshops/${WS}/syntheses`, {
        title: `VERIFY ${label} theme`,
        evidence: { factor: [factor.id] },
      });
      r.ok(t.success, `create a ${label} theme (category derived from its notes)`, t.error?.message);
      if (t.data) created.syntheses.push(t.data.id);
      return t.data;
    };
    const sTheme = await themeFor("strength", strength);
    const wTheme = await themeFor("weakness", weakness);
    const oTheme = await themeFor("opportunity", opportunity);
    const tTheme = await themeFor("threat", threat);

    const rel = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: sTheme.id, target_id: oTheme.id, relationship_type_key: "so",
      title: "VERIFY SO pairing", fields: { narrative: "n", strategic_option: "s" },
    });
    r.ok(rel.success, "create an SO relationship (strength theme x opportunity theme)", rel.error?.message);
    if (rel.data) created.relationships.push(rel.data.id);

    const ins = await F("POST", `/workshops/${WS}/insights`, {
      title: "VERIFY insight", description: "what it means",
      fields: { strategic_significance: "high" },
      evidence: { synthesis: [syn.data.id], factor_relationship: [rel.data.id] },
    });
    r.ok(ins.success, "create an insight citing a theme AND a relationship", ins.error?.message);
    if (ins.data) created.insights.push(ins.data.id);

    const recmd = await F("POST", `/workshops/${WS}/recommendations`, {
      title: "VERIFY recommendation", description: "do the thing",
      fields: { priority: "high", impact_score: 8 },
      evidence: { insight: [ins.data.id] },
    });
    r.ok(recmd.success, "create a recommendation citing the insight", recmd.error?.message);
    if (recmd.data) created.recommendations.push(recmd.data.id);

    r.section("every kind round-trips through its list endpoint");
    // A create-only test once let a broken GET /recommendations reach
    // production, so listing is checked explicitly for all four.
    for (const [route, id] of [
      ["syntheses", syn.data.id], ["relationships", rel.data.id],
      ["insights", ins.data.id], ["recommendations", recmd.data.id],
    ]) {
      const list = await F("GET", `/workshops/${WS}/${route}`);
      r.ok(list.success && list.data.some((x) => x.id === id),
        `list ${route} returns the created row`, list.success ? `n=${list.data.length}` : list.error.message);
    }
    const relRow = (await F("GET", `/workshops/${WS}/relationships`)).data.find((x) => x.id === rel.data.id);
    r.ok(relRow?.source_id === sTheme.id && relRow?.target_id === oTheme.id,
      "relationship round-trips its pairing");
    // THE ROW SAYS WHAT IT JOINS, not the stage. Relationships created before
    // 2026-11-06 pair factors and are approved analysis; reading the pair kind
    // from the stage's current config would render every one of them with two
    // empty endpoints — work appearing to have been lost.
    // PER ENDPOINT since a.ix: the axes rank notes and themes together, so a
    // pair may be one of each and one field per ROW could not have said so.
    r.ok(relRow?.source_kind === "synthesis" && relRow?.target_kind === "synthesis",
      "and reports the KIND of EACH endpoint, per row",
      `${relRow?.source_kind}->${relRow?.target_kind}`);
    r.ok(relRow?.fields?.narrative === "n",
      "relationship round-trips narrative (it has no description column)");

    r.section("methodology config drives the pairing rules, not code");
    const bad = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: wTheme.id, target_id: oTheme.id, relationship_type_key: "so",
    });
    r.ok(!bad.success && bad.error.code === "VALIDATION_ERROR",
      "a weakness theme is refused in an SO cell", bad.error?.message);

    const wo = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: wTheme.id, target_id: oTheme.id, relationship_type_key: "wo",
    });
    r.ok(wo.success, "the same weakness theme is accepted in a WO cell", wo.error?.message);
    if (wo.data) created.relationships.push(wo.data.id);

    const wt = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: sTheme.id, target_id: tTheme.id, relationship_type_key: "wt",
    });
    r.ok(!wt.success, "a strength theme is refused in a WT cell", wt.error?.message);

    const self = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: sTheme.id, target_id: sTheme.id, relationship_type_key: "so",
    });
    r.ok(!self.success, "a theme cannot be paired with itself", self.error?.message);

    // A THEME SPANNING CATEGORIES HAS NO CATEGORY TO PAIR ON. `syn` above
    // cites a strength AND a weakness, which the capture board would not
    // produce (same-category stacking is a client affordance) but which the
    // API allows on purpose — whether a theme may span categories is a
    // methodology question the engine refuses to answer. So it is refused
    // HERE, at the pairing, and the refusal has to name both categories: told
    // only "invalid category", somebody goes looking for a mistake they did
    // not make.
    const spanning = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: syn.data.id, target_id: oTheme.id, relationship_type_key: "so",
    });
    r.ok(!spanning.success, "a theme spanning two categories is refused", spanning.error?.message);
    r.ok(/spans/i.test(spanning.error?.message ?? "") &&
      /\band\b/.test(spanning.error?.message ?? ""),
      "...and the refusal names the categories it spans, not just 'invalid'",
      spanning.error?.message);

    // A MIXED PAIR IS THE POINT OF a.ix, and this check used to assert the
    // opposite. "Only the top three rated items per grid carry into the TOWS
    // matrix headers... and [the matrix must] accept both notes and themes as
    // the ranked items" — ranked together, a strength axis can offer two notes
    // and one theme while the opportunity axis offers three themes, so the
    // pair the room drags out is a NOTE against a THEME. The old assertion was
    // correct for a stage admitting one kind and is now a statement about the
    // old product, so it is inverted rather than deleted.
    const mixed = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: strength.id, target_id: oTheme.id, relationship_type_key: "so",
    });
    r.ok(mixed.success, "a NOTE paired against a THEME is accepted — the a.ix mixed set",
      mixed.error?.message);
    if (mixed.data) created.relationships.push(mixed.data.id);
    const mixedRow = (await F("GET", `/workshops/${WS}/relationships`)).data
      .find((x) => x.id === mixed.data?.id);
    r.ok(mixedRow?.source_kind === "factor" && mixedRow?.target_kind === "synthesis",
      "...and each endpoint reports its own kind, which is why one field per row could not do",
      `${mixedRow?.source_kind}->${mixedRow?.target_kind}`);
    r.ok(mixedRow?.source_id === strength.id && mixedRow?.target_id === oTheme.id,
      "...with BOTH endpoints readable — the scanner reads the two halves separately now",
      `${mixedRow?.source_id ? "src" : "no src"}/${mixedRow?.target_id ? "tgt" : "no tgt"}`);

    // AND THE CATEGORY RULE STILL BITES ACROSS KINDS. Without this, "a mixed
    // pair is accepted" would pass just as happily if resolvePairing had
    // stopped checking categories for the second endpoint.
    const mixedWrongCat = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: strength.id, target_id: oTheme.id, relationship_type_key: "wo",
    });
    r.ok(!mixedWrongCat.success,
      "...and a strength NOTE is still refused in a WO cell, so the category rule survived the mix",
      mixedWrongCat.error?.message);

    // AN ID THAT IS NEITHER KIND IS STILL REFUSED, and still not reported as a
    // membership problem. The insight below is in this workshop, so "must
    // belong to this workshop" would be the confidently wrong message this
    // branch exists to avoid.
    const neither = await F("POST", `/workshops/${WS}/relationships`, {
      source_id: ins.data.id, target_id: oTheme.id, relationship_type_key: "so",
    });
    r.ok(!neither.success, "an insight id is refused as an endpoint", neither.error?.message);
    // THE REFUSAL NAMES BOTH KINDS, in the registry's own nouns — the same
    // words every other pairing refusal uses ("The source is a factor, …"),
    // so the vocabulary is one vocabulary. The point is that it names TWO:
    // the previous message was built on there being exactly one admitted
    // noun, and with a mixed set it would have named one of two and sent
    // somebody looking for a rule that is not there.
    r.ok(/factors and themes|themes and factors/i.test(neither.error?.message ?? ""),
      "...and the refusal names what the stage DOES pair, both kinds of it",
      neither.error?.message);

    r.section("citation rules come from the registry");
    const illegal = await F("POST", `/workshops/${WS}/syntheses`, {
      title: "VERIFY illegal", evidence: { insight: [ins.data.id] },
    });
    r.ok(!illegal.success, "a theme cannot cite an insight", illegal.error?.message);

    const foreign = await F("POST", `/workshops/${WS}/insights`, {
      title: "VERIFY foreign", description: "x",
      evidence: { synthesis: ["00000000-0000-4000-8000-000000000000"] },
    });
    r.ok(!foreign.success, "cannot cite evidence from outside the workshop", foreign.error?.message);

    // ================================================================
    r.section("approval is GONE from every kind (UAT a.iv, 2026-12-03)");
    // ================================================================
    //
    // This block used to drive the object review endpoint: a participant
    // refused, a rejection needing a reason, a facilitator approving, and the
    // approved object frozen against edit and delete. All of it went with
    // approval — publishing a report is now the only gate.
    //
    // THE ENDPOINT IS ASSERTED ABSENT, not merely unused. A route left
    // pointing at a deleted handler does not build; a route removed while a
    // client still calls it is a 404 the client has no branch for. So the
    // claim is stated here as well as in pkg/router/router_test.go.
    const gone = await F("POST", `/workshops/${WS}/insights/${ins.data.id}/review`,
      { action: "approve" });
    r.ok(!gone.success, "the object review endpoint no longer exists",
      `${gone.status} ${gone.error?.message ?? ""}`);

    const live = (await F("GET", `/workshops/${WS}/insights`)).data
      ?.find((o) => o.id === ins.data.id);
    r.ok(live?.state === "submitted",
      "an insight rests at submitted — there is no state beyond it to reach",
      live?.state);

    const editNow = await F("PATCH", `/workshops/${WS}/insights/${ins.data.id}`, { title: "changed" });
    r.ok(editNow.success, "and it is editable, because nothing freezes it", editNow.error?.message);

    // ---- WITHDRAWAL IS THE ONE FREEZE THAT SURVIVED ------------------
    await c.query(`update public.insights set state = 'archived' where id = $1`, [ins.data.id]);
    const editArchived = await F("PATCH", `/workshops/${WS}/insights/${ins.data.id}`, { title: "again" });
    r.ok(!editArchived.success && /withdraw/i.test(editArchived.error?.message ?? ""),
      "a WITHDRAWN insight is frozen, and the refusal says so",
      editArchived.error?.message);
    await c.query(`update public.insights set state = 'submitted' where id = $1`, [ins.data.id]);

    // ---- AND DELETION IS GOVERNED BY CITATION, NOT BY STATE ----------
    //
    // This is the rule that REPLACED the approval gate on deleting, and it
    // matters more than the one it replaced. Every citation foreign key in
    // this schema is ON DELETE CASCADE, so deleting a cited object silently
    // removes it from somebody else's evidence chain — the approval refusal
    // had been standing in front of that without saying so.
    const citer = await F("POST", `/workshops/${WS}/recommendations`, {
      title: "VERIFY cites the insight", description: "so the insight is load-bearing",
      fields: { priority: "low" }, evidence: { insight: [ins.data.id] },
    });
    r.ok(citer.success, "a recommendation cites the insight", citer.error?.message);

    const delCited = await F("DELETE", `/workshops/${WS}/insights/${ins.data.id}`);
    r.ok(!delCited.success, "a CITED insight cannot be deleted", delCited.error?.message);
    r.ok(/cited by a recommendation/i.test(delCited.error?.message ?? ""),
      "...and the refusal names what rests on it and offers archiving instead",
      delCited.error?.message);

    await F("DELETE", `/workshops/${WS}/recommendations/${citer.data.id}`);

    // THE PAIRED POSITIVE, ON AN INSIGHT OF ITS OWN. Without it "cannot be
    // deleted" would pass just as happily if nothing could ever be deleted.
    //
    // It has to be a FRESH insight: this suite already created a
    // recommendation citing `ins` nearer the top, so reusing it asserted
    // nothing about the gate and failed for a reason that had nothing to do
    // with the rule under test. Read the reason, not the PASS — and here,
    // read the reason on the FAIL.
    const lone = await F("POST", `/workshops/${WS}/insights`, {
      title: "VERIFY nothing cites this one", description: "so it can be deleted",
      evidence: { synthesis: [syn.data.id] },
    });
    r.ok(lone.success, "an insight nothing cites is created", lone.error?.message);
    const delFree = await F("DELETE", `/workshops/${WS}/insights/${lone.data.id}`);
    r.ok(delFree.success, "and an uncited insight deletes normally", delFree.error?.message);

    // ================================================================
    r.section("who may write an object is PER KIND (UAT 2026-11-14)");
    // ================================================================
    //
    // THE DIRECTION CHANGED AGAIN, AND THE ANSWER IS STILL "PER KIND".
    //
    // Who may write a kind has been wrong in both directions here. One list
    // governed every kind and refused participants while the capture board
    // offered them the stacking gesture, so dragging one note onto another and
    // naming the theme got a 403 — fixed on 2026-11-14 by opening `synthesis`.
    // UAT b.v then reversed the product decision: "participants no longer
    // create themes", confirmed against the 6 November one. So `synthesis`
    // closes again, and the board withholds the gesture to match.
    //
    // WHAT IS ASSERTED IS THE CATALOGUE, NOT A ROLE LIST WRITTEN HERE. A list
    // restated in a test agrees with itself and not with the server — the
    // failure mode is a board offering a gesture Go refuses, which is the
    // defect this section was written for in the first place. So the refusal
    // is checked against what `/object-kinds` says, and the two must agree.
    const kindRows = (await F("GET", `/object-kinds`)).data ?? [];
    const synKind = kindRows.find((k) => k.key === "synthesis");
    r.ok(Array.isArray(synKind?.contributor_roles) && synKind.contributor_roles.length > 0,
      "the catalogue states who may write a theme, RESOLVED — never null for the client to guess",
      JSON.stringify(synKind?.contributor_roles));
    r.ok(!synKind?.contributor_roles?.includes("participant"),
      "a participant is not a theme contributor (UAT b.v) — themes are read-only for them",
      JSON.stringify(synKind?.contributor_roles));

    const pTheme = await P("POST", `/workshops/${WS}/syntheses`, {
      title: "VERIFY participant theme",
      evidence: {},
    });
    r.ok(
      !pTheme.success && pTheme.error.code === "FORBIDDEN",
      "...and the server refuses them, so the board's withheld gesture matches the rule",
      pTheme.error?.message ?? `created ${pTheme.data?.id}`,
    );
    if (pTheme.success) created.syntheses.push(pTheme.data.id);

    // AND IT IS STILL PER KIND, not one list again. Without this the change
    // would read as "the roles were widened back to the old single list", and
    // the next kind added would silently inherit whatever that list said.
    const kindRoles = new Map(kindRows.map((k) => [k.key, JSON.stringify(k.contributor_roles)]));
    r.ok(kindRoles.size >= 5, "every registry kind reports its contributors", kindRoles.size);
    r.ok(
      [...kindRoles.values()].every((v) => v && v !== "null"),
      "...and none of them reports null, which a client would have to interpret",
      [...kindRoles.entries()].map(([k, v]) => `${k}:${v}`).join(" "),
    );

    const pInsight = await P("POST", `/workshops/${WS}/insights`, {
      title: "VERIFY participant insight",
      description: "should be refused",
      evidence: {},
    });
    r.ok(
      !pInsight.success && pInsight.error.code === "FORBIDDEN",
      "a participant still cannot author an insight",
      pInsight.error?.message ?? `created ${pInsight.data?.id}`,
    );
    if (pInsight.success) created.insights.push(pInsight.data.id);

    const pRec = await P("POST", `/workshops/${WS}/recommendations`, {
      title: "VERIFY participant recommendation",
      fields: { priority: "low" },
      evidence: {},
    });
    r.ok(
      !pRec.success && pRec.error.code === "FORBIDDEN",
      "...nor a recommendation",
      pRec.error?.message ?? `created ${pRec.data?.id}`,
    );
    if (pRec.success) created.recommendations.push(pRec.data.id);
  } finally {
    // The relationships created here have no title by design, so they must
    // be removed by id — a title prefix never matches them.
    await cleanup(c, {
      titlePrefixes: ["VERIFY"],
      ids: {
        recommendations: created.recommendations,
        insights: created.insights,
        factor_relationships: created.relationships,
        syntheses: created.syntheses,
      },
    });
    r.note("test rows removed");
  }
});

// The Executive Dashboard (wireframe §10).
//
// Two properties matter here and neither is obvious from reading the page:
// it must show ONLY approved output (§10.6 — "executives should consume
// synthesized intelligence rather than raw workshop outputs"), and it must
// refuse to claim a trend it cannot support (§10.15 asks for a direction;
// one workshop cannot give one).
import { runSuite, clients, cleanup } from "../lib/harness.js";

runSuite("executive", async ({ baseUrl, results: r, c, DEMO_WORKSHOP: WS }) => {
  const { facilitator: F, executive: E } = await clients(baseUrl, ["facilitator", "executive"]);

  try {
    r.section("the brief aggregates what the room stands behind");
    const factors = (await F("GET", `/workshops/${WS}/factors`)).data;
    const syn = await F("POST", `/workshops/${WS}/syntheses`, {
      title: "EXEC theme", description: "seeded",
      evidence: { factor: [factors[0].id, factors[1].id] },
    });
    const ins = await F("POST", `/workshops/${WS}/insights`, {
      title: "EXEC insight", description: "seeded", evidence: { synthesis: [syn.data.id] },
    });
    const rec = await F("POST", `/workshops/${WS}/recommendations`, {
      title: "EXEC recommendation", description: "do it",
      fields: { priority: "critical", risks: "A real risk worth surfacing" },
      evidence: { insight: [ins.data.id] },
    });

    r.section("live work appears; withdrawn work does not");
    //
    // THIS PAIR USED TO BE THE OTHER WAY ROUND. The brief showed approved
    // output only, so a submitted insight was asserted ABSENT. a.iv removed
    // approval and this was one of the four named surfaces that had to start
    // showing everything not withdrawn — otherwise the page would have been
    // permanently empty, since nothing can be approved.
    const brief = await F("GET", "/executive");
    r.ok(brief.success, "executive brief loads", brief.error?.message);
    r.ok(brief.data.themes.some((t) => t.title === "EXEC theme"), "the theme appears");
    r.ok(brief.data.insights.some((i) => i.title === "EXEC insight"), "the insight appears");
    r.ok(brief.data.recommendations.some((i) => i.title === "EXEC recommendation"),
      "and so does the recommendation");

    // THE NEGATIVE IS WHAT MAKES THE THREE ABOVE MEAN ANYTHING. Without it,
    // "everything appears" would pass just as happily if the page applied no
    // filter at all — and a withdrawn finding reaching an executive is the
    // one case that matters.
    await c.query(`update public.insights set state = 'archived' where id = $1`, [ins.data.id]);
    const afterWithdrawal = await F("GET", "/executive");
    r.ok(!afterWithdrawal.data.insights.some((i) => i.title === "EXEC insight"),
      "a WITHDRAWN insight drops out of the brief");
    await c.query(`update public.insights set state = 'submitted' where id = $1`, [ins.data.id]);

    const topRec = brief.data.recommendations[0];
    r.ok(topRec?.title === "EXEC recommendation",
      "a critical recommendation ranks first, not alphabetically", topRec?.extra);
    r.ok(brief.data.risks.some((x) => x.body.includes("A real risk")),
      "recorded risks surface in the risk panel");

    const theme = brief.data.themes.find((t) => t.title === "EXEC theme");
    r.ok(theme?.evidence_count === 2, "themes report how much evidence supports them",
      theme?.evidence_count);

    r.section("it refuses to claim a trend it cannot support");
    r.ok(brief.data.workshops < 2 ? brief.data.trend_note !== "" : true,
      "with one workshop, the brief says there is not enough history rather than drawing one",
      brief.data.trend_note || "(real trend shown)");

    r.section("an executive viewer can read it");
    const asExec = await E("GET", "/executive");
    r.ok(asExec.success, "executive_viewer role can load the brief", asExec.error?.message);
    // Deliberately not "sees the same totals": two users can belong to
    // different workshop sets, so equal counts is not a property of a correct
    // system. What must hold is that shared content is visible to both.
    r.ok(asExec.data.themes.some((t) => t.title === "EXEC theme"),
      "and sees the approved intelligence from the workshop they share");

    // The brief is a consumption surface: it must not become a back door to
    // mutation for a role that cannot mutate anywhere else.
    const write = await E("POST", `/workshops/${WS}/syntheses`, { title: "EXEC should fail" });
    r.ok(!write.success && write.error.code === "FORBIDDEN",
      "an executive viewer still cannot create anything", write.error?.message);
  } finally {
    await cleanup(c, { titlePrefixes: ["EXEC"] });
    r.note("test rows removed");
  }
});

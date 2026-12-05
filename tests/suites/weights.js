// Weights — the generalisation of voting.
//
// Two things are being proved here.
//
// FIRST, that the refactor is invisible. Voting now runs through pkg/weights,
// and the prioritization screens are in front of UAT testers, so the vote
// endpoints must behave exactly as they did: same budget from config, same
// idempotency, same clearing with zero, same refusals.
//
// SECOND, that the scale is genuinely configuration. The seeded methodologies
// mostly use 1-5, which is the sort of convention that quietly becomes a
// constant. So this suite defines two deliberately awkward scales on a
// throwaway methodology — 0-100 in steps of 5, and -3..+3 — and drives both
// through the real endpoints. If either needs code, the abstraction failed.
import { runSuite, clients, ACCOUNTS } from "../lib/harness.js";

const PROBE = "weight-probe";

runSuite("weights", async ({ baseUrl, results: r, c, DEMO_WORKSHOP: WS }) => {
  const { participant: P, facilitator: F, executive: E } =
    await clients(baseUrl, ["participant", "facilitator", "executive"]);
  let probeWorkshop = null;

  try {
    const factors = (await P("GET", `/workshops/${WS}/factors`)).data;
    // TWO NOTES IN ONE CATEGORY AND ONE IN ANOTHER, because the budget is
    // counted per category now (UAT b.vii) and "the first two factors" could
    // be either. The whole point of the scope is that the third behaves
    // differently from the second.
    const live = factors.filter((f) => f.state !== "archived");
    const sameCat = live.find((f) => f.category_key === live[0].category_key
      && f.id !== live[0].id);
    const otherCat = live.find((f) => f.category_key !== live[0].category_key);
    const f1 = live[0];
    const f2 = sameCat ?? live[1];

    // THE CALLER'S OWN POOL IS EMPTIED FIRST, and that is a fix rather than
    // tidying. Every allocation below is an ABSOLUTE value, so the suite only
    // worked on a board where this participant had never voted: with a pool
    // already spent on OTHER notes, `PUT value: 4` is correctly refused and
    // seventeen checks go red about a budget that is working exactly as
    // specified. Found by seeding a realistic spread of votes to photograph
    // the TOWS axes — the suite had never met a board somebody had voted on.
    //
    // It clears only THIS participant's allocations, and only in the
    // categories it is about to use, so the group totals other suites read are
    // left alone.
    for (const f of live) {
      if (f.category_key !== f1.category_key && f.category_key !== otherCat?.category_key) continue;
      await P("PUT", `/workshops/${WS}/factors/${f.id}/vote`, { value: 0 });
    }

    // ---- voting, unchanged ------------------------------------------
    r.section("the vote budget still comes from methodology config");
    let v = await P("GET", `/workshops/${WS}/votes`);
    // READ FROM CONFIG, NOT RESTATED. This asserted 20 and would have gone red
    // the day the allowance changed — which it did. Replacing it with 5 would
    // have rebuilt the same trap one number lower, so what is asserted is that
    // the endpoint and the weight definition agree about the figure.
    const wdefs = (await P("GET", `/workshops/${WS}/weights`)).data?.definitions ?? [];
    const voteWeight = wdefs.find((d) => d.key === "vote");
    const BUDGET = v.data?.budget;
    r.ok(v.success && BUDGET === voteWeight?.constraint_total,
      "the vote endpoint's budget is the one the weight definition carries",
      `${BUDGET} vs ${voteWeight?.constraint_total}`);
    r.ok(v.data.scope === voteWeight?.constraint_scope,
      "...and they agree about what the pool is counted over", v.data?.scope);

    // `remaining === budget - used` HOLDS ONLY FOR ONE POOL, and asserting it
    // unconditionally is how a per-category budget would look correct while
    // understating what is left by a factor of four.
    if (v.data.scope === "category") {
      const pools = Object.values(v.data.by_category ?? {});
      r.ok(pools.length > 0, "a category-scoped budget reports a pool per category",
        pools.length);
      r.ok(pools.every((p) => p.budget === BUDGET),
        "...each with the same allowance");
      r.ok(v.data.remaining === pools.reduce((n, p) => n + p.remaining, 0),
        "...and remaining is the sum across pools, not budget minus used",
        `${v.data.remaining} vs ${BUDGET} - ${v.data.used}`);
    } else {
      r.ok(v.data.remaining === v.data.budget - v.data.used,
        "remaining is consistent with used", v.data?.remaining);
    }

    r.section("allocation, idempotency and clearing");
    // ONE SHORT OF THE ALLOWANCE, so there is always room for the +1 below
    // whatever the configured figure is.
    const PART = Math.max(1, BUDGET - 1);
    let s = await P("PUT", `/workshops/${WS}/factors/${f1.id}/vote`, { value: PART });
    r.ok(s.success && s.data.used === PART, `allocate ${PART}`, s.data?.used ?? s.error?.message);

    s = await P("PUT", `/workshops/${WS}/factors/${f1.id}/vote`, { value: PART });
    r.ok(s.success && s.data.used === PART,
      "re-sending the same total does not double-spend — PRI-12", s.data?.used);

    s = await P("PUT", `/workshops/${WS}/factors/${f2.id}/vote`, { value: 1 });
    r.ok(s.success && s.data.used === PART + 1,
      "a second factor adds to the total", s.data?.used);

    v = await P("GET", `/workshops/${WS}/votes`);
    r.ok(v.data.allocations.length === 2, "both allocations are listed", v.data.allocations.length);
    r.ok(v.data.allocations.every((a) => Number.isInteger(a.vote_value)),
      "vote values come back as whole numbers, as the UI expects",
      JSON.stringify(v.data.allocations.map((a) => a.vote_value)));

    s = await P("PUT", `/workshops/${WS}/factors/${f1.id}/vote`, { value: 0 });
    r.ok(s.success && s.data.used === 1, "zero clears that allocation — PRI-05", s.data?.used);

    r.section("the budget is enforced");
    s = await P("PUT", `/workshops/${WS}/factors/${f1.id}/vote`, { value: BUDGET + 1 });
    r.ok(!s.success, "spending past the budget is refused — PRI-06", s.error?.message);

    // Exactly to the allowance, from a clean slate in this category.
    await P("PUT", `/workshops/${WS}/factors/${f2.id}/vote`, { value: 0 });
    s = await P("PUT", `/workshops/${WS}/factors/${f1.id}/vote`, { value: BUDGET });
    r.ok(s.success, "spending exactly to the budget is allowed", s.error?.message ?? s.data?.used);

    // ---- AND THE POOL IS THE CATEGORY'S, NOT THE WORKSHOP'S --------------
    //
    // The pair is what gives this meaning. One more in the SAME category is
    // refused; the same vote in ANOTHER category is accepted. Without the
    // second half, "refused" would pass just as happily if the budget had
    // simply been lowered to 5 workshop-wide, which is a different product.
    if (v.data.scope === "category" && otherCat) {
      const over = await P("PUT", `/workshops/${WS}/factors/${f2.id}/vote`, { value: 1 });
      r.ok(!over.success, "one more in the SAME category is refused", over.error?.message);
      r.ok(/in this category/i.test(over.error?.message ?? ""),
        "...and the refusal names which pool is full, not 'this workshop'",
        over.error?.message);

      const elsewhere = await P("PUT", `/workshops/${WS}/factors/${otherCat.id}/vote`,
        { value: 1 });
      r.ok(elsewhere.success,
        "...while the same vote in ANOTHER category is a different pool and is allowed",
        elsewhere.error?.message);
      await P("PUT", `/workshops/${WS}/factors/${otherCat.id}/vote`, { value: 0 });
    }

    s = await P("PUT", `/workshops/${WS}/factors/${f1.id}/vote`, { value: -1 });
    r.ok(!s.success, "a negative allocation is refused by the scale", s.error?.message);

    r.section("role and scope still hold");
    s = await E("PUT", `/workshops/${WS}/factors/${f1.id}/vote`, { value: 1 });
    r.ok(!s.success, "an executive viewer cannot vote — PRI-10", s.error?.message);

    s = await P("PUT", `/workshops/${WS}/factors/00000000-0000-0000-0000-000000000000/vote`,
      { value: 1 });
    r.ok(!s.success, "voting on a factor outside the workshop is refused", s.error?.message);

    // ---- the generic surface ----------------------------------------
    r.section("the generic endpoint describes the same weight");
    const wres = await P("GET", `/workshops/${WS}/weights`);
    r.ok(wres.success, "GET /weights responds", wres.error?.message);
    const voteDef = wres.data?.definitions?.find((d) => d.key === "vote");
    r.ok(voteDef?.constraint_type === "budget" && voteDef?.constraint_total === BUDGET,
      "the vote definition carries its budget", JSON.stringify(voteDef?.constraint_total));
    r.ok(voteDef?.scale_max === null, "a vote's scale is unbounded", String(voteDef?.scale_max));
    r.ok(wres.data?.spent?.vote === BUDGET,
      "spent agrees with the vote endpoint", wres.data?.spent?.vote);
    // THE PER-CATEGORY SPLIT IS PRESENT FOR A CATEGORY-SCOPED BUDGET and
    // absent otherwise — it is what the board reads for "3 of 5 left", and a
    // screen that had to work it out itself would eventually offer a vote the
    // server refuses.
    if (voteDef?.constraint_scope === "category") {
      const split = wres.data?.spent_by_category?.vote ?? {};
      r.ok(split[f1.category_key] === BUDGET,
        "spent_by_category attributes it to the right category",
        JSON.stringify(split));
    }
    const total = wres.data?.totals?.find((t) => t.object_id === f1.id);
    r.ok(total?.value === BUDGET, "the aggregate sums allocations per object", total?.value);

    const HALF = Math.max(1, Math.floor(BUDGET / 2));
    s = await P("PUT", `/workshops/${WS}/factors/${f1.id}/weights/vote`, { value: HALF });
    r.ok(s.success && s.data.used === HALF,
      "writing a vote through the generic path honours the same budget",
      s.data?.used ?? s.error?.message);
    v = await P("GET", `/workshops/${WS}/votes`);
    r.ok(v.data.used === HALF, "and the vote endpoint sees it", v.data?.used);

    s = await P("PUT", `/workshops/${WS}/factors/${f1.id}/weights/nonexistent`, { value: 1 });
    r.ok(!s.success, "an undefined weight key is refused", s.error?.message);

    // Everything downstream that reads a vote count. Four separate readers
    // still pointed at public.votes after the refactor and would have
    // silently reported zero — the factor list, the AI context, the report
    // renderer and the roster view. Nothing asserted any of them, which is
    // exactly why they were missed.
    r.section("everything that reports a vote count follows the refactor");
    // THE FACTOR'S OWN AGGREGATE AND THE PERSON'S TOTAL ARE DIFFERENT
    // NUMBERS, which is the whole reason both are asserted. Read from what
    // was just allocated rather than from literals: the figures move with
    // the configured allowance, and a hardcoded pair would go red the next
    // time it changes without anything being wrong.
    const mineNow = (await P("GET", `/workshops/${WS}/weights`)).data?.mine ?? [];
    const onF1 = mineNow.find((m) => m.weight_key === "vote" && m.object_id === f1.id)?.value ?? 0;
    const listed = await P("GET", `/workshops/${WS}/factors`);
    const f1Listed = listed.data?.find((f) => f.id === f1.id);
    r.ok(f1Listed?.votes === onF1,
      "the factor list's vote counts read weights, not the retired votes table",
      `list says ${f1Listed?.votes}, weights say ${onF1}`);

    const roster = await c.query(
      `select votes_used from public.workshop_roster
       where workshop_id = $1 and email = $2`, [WS, ACCOUNTS.participant]);
    const spentNow = (await P("GET", `/workshops/${WS}/votes`)).data?.used ?? 0;
    r.ok(Number(roster.rows[0]?.votes_used) === spentNow,
      "the roster view sums allocations across factors, so the Participants panel is right",
      `roster ${roster.rows[0]?.votes_used} vs endpoint ${spentNow}`);

    // ---- deleting a weighted object ---------------------------------
    //
    // weights.DeleteForObject existed but was NEVER CALLED until 2026-09-29.
    // A weight has no foreign key back to its object — the reference is
    // polymorphic across five tables — so the rows outlived their factor and
    // kept counting towards the owner's budget. Deleting a factor you had
    // voted on silently spent those votes forever.
    // ================================================================
    r.section("the facilitator's allowance, changed mid-session (UAT b.vii)");
    // ================================================================
    //
    // The override used to be `workshops.votes_per_participant` — a column
    // named after ONE methodology's vocabulary, applied by Go matching on the
    // literal weight key "vote". That is the hardcoded methodology knowledge
    // the weights package forbids everywhere else, so it is now
    // `workshop_weight_budgets`, keyed on (workshop_id, weight_key), naming
    // no weight and no methodology.
    // BELOW WHAT IS ALREADY SPENT, derived rather than guessed: the point of
    // the next two checks is what happens to an allocation that is now over,
    // and a literal that happened to sit above the current spend would make
    // them both pass while testing nothing.
    const allocatedNow = (await P("GET", `/workshops/${WS}/weights`)).data?.spent?.vote ?? 0;
    const LOWERED = Math.max(1, allocatedNow - 1);
    r.ok(LOWERED < allocatedNow,
      "the probe lowers the allowance below what is already allocated",
      `${LOWERED} < ${allocatedNow}`);

    const asFacilitator = await F("PUT", `/workshops/${WS}/weights/vote/budget`,
      { constraint_total: LOWERED });
    r.ok(asFacilitator.success, "a facilitator can set the allowance",
      asFacilitator.error?.message);

    const lowered = (await P("GET", `/workshops/${WS}/votes`)).data;
    r.ok(lowered?.budget === LOWERED, "and every reader sees the new figure", lowered?.budget);

    // NOTHING ALREADY SPENT IS TAKEN BACK. Lowering the allowance below what
    // somebody has allocated leaves their votes alone and refuses the next
    // one — the alternative is silently removing a vote they cast in good
    // faith because a number changed on another person's screen.
    const stillThere = (await P("GET", `/workshops/${WS}/weights`)).data?.spent?.vote ?? 0;
    r.ok(stillThere === allocatedNow && stillThere > LOWERED,
      "...and an allocation already above it is left alone, not clawed back", stillThere);
    r.ok((asFacilitator.data?.already_over ?? 0) > 0,
      "...while the facilitator is TOLD somebody is already over, so they can say so to the room",
      asFacilitator.data?.already_over);

    const asParticipant = await P("PUT", `/workshops/${WS}/weights/vote/budget`,
      { constraint_total: 99 });
    r.ok(!asParticipant.success,
      "a participant cannot change what everybody may spend", asParticipant.error?.message);

    // NULL MEANS "BACK TO THE METHODOLOGY'S OWN NUMBER", not "no limit". The
    // two are different states and conflating them would turn a reset into
    // unlimited voting.
    const reset = await F("PUT", `/workshops/${WS}/weights/vote/budget`,
      { constraint_total: null });
    r.ok(reset.success && reset.data?.overridden === false,
      "clearing it returns to the methodology's default", JSON.stringify(reset.data));
    const back = (await P("GET", `/workshops/${WS}/votes`)).data;
    r.ok(back?.budget === BUDGET,
      "...and the figure is the configured one again, not unlimited", back?.budget);

    // THE SUBJECT IS FOUND BY SHAPE, NOT NAMED (rewritten 2026-12-06).
    // This posted to `theme_priority`, which item 8 deleted — so the refusal
    // would have become a 404 and the check would have passed for the wrong
    // reason, proving only what the `no-such-weight` check below already
    // proves. The claim is about a weight that EXISTS and has no pool, so the
    // suite asks the API for one.
    const unpooled = (await F("GET", `/workshops/${WS}/weights`)).data.definitions
      .find((d) => d.constraint_type !== "budget");
    r.ok(Boolean(unpooled), "the methodology has a weight with no pool to try this on",
      unpooled?.key);
    if (unpooled) {
      const notBudgeted = await F("PUT", `/workshops/${WS}/weights/${unpooled.key}/budget`,
        { constraint_total: 3 });
      r.ok(!notBudgeted.success,
        "a weight with no pool cannot be given an allowance — that is a category error, not a smaller number",
        notBudgeted.error?.message);
      // AND THE TWO REFUSALS ARE DIFFERENT, which is the half that the deleted
      // key would have hidden: "you cannot budget this" is not "there is no
      // such weight", and a facilitator acting on the wrong one goes looking
      // for a weight that is sitting in front of them.
      r.ok(notBudgeted.error?.code !== "NOT_FOUND",
        "...and it is not reported as an unknown weight", notBudgeted.error?.code);
    }

    const unknown = await F("PUT", `/workshops/${WS}/weights/no-such-weight/budget`,
      { constraint_total: 3 });
    r.ok(!unknown.success && unknown.error?.code === "NOT_FOUND",
      "an undefined weight key is a 404", unknown.error?.message);

    r.section("deleting an object takes its weights with it");

    const doomed = await F("POST", `/workshops/${WS}/factors`,
      { category_key: "strength", title: "WEIGHT probe: about to be deleted" });
    await P("PUT", `/workshops/${WS}/factors/${doomed.data.id}/vote`, { value: 2 });

    const spentBefore = (await P("GET", `/workshops/${WS}/votes`)).data.used;
    r.ok(spentBefore > 0, "the vote counts against the budget while the factor lives", spentBefore);

    await F("DELETE", `/workshops/${WS}/factors/${doomed.data.id}`);

    const orphans = await c.query(
      `select count(*)::int n from public.weights where object_id = $1`, [doomed.data.id]);
    r.ok(orphans.rows[0].n === 0, "its weights are gone too, not orphaned", orphans.rows[0].n);

    const spentAfter = (await P("GET", `/workshops/${WS}/votes`)).data.used;
    r.ok(spentAfter === spentBefore - 2,
      "and the budget is given back rather than silently consumed",
      `${spentBefore} -> ${spentAfter}`);

    await c.query(`delete from public.weights where workshop_id = $1`, [WS]);

    // ---- scales the engine must not assume --------------------------
    // A throwaway methodology whose scales are nothing like 1-5. If any of
    // this needs code, "the range is configuration" was not true.
    r.section("the scale is configuration, not a constant");
    await seedProbeMethodology(c);

    const workspaces = await F("GET", "/workspaces");
    const created = await F("POST", "/workshops", {
      workspace_id: workspaces.data[0].id, name: "Weight probe workshop",
      methodology_key: PROBE, objective: "prove the scale is configurable",
    });
    r.ok(created.success, "create a workshop on the probe methodology", created.error?.message);
    probeWorkshop = created.data?.id;

    const detail = await F("GET", `/workshops/${probeWorkshop}`);
    const defs = detail.data?.methodology?.weights ?? [];
    const coverage = defs.find((d) => d.key === "coverage");
    const alignment = defs.find((d) => d.key === "alignment");
    r.ok(coverage?.scale_min === 0 && coverage?.scale_max === 100 && coverage?.scale_step === 5,
      "a 0-100 step-5 scale survives into the API", JSON.stringify(coverage && [coverage.scale_min, coverage.scale_max, coverage.scale_step]));
    r.ok(alignment?.scale_min === -3 && alignment?.scale_max === 3,
      "a -3..+3 scale survives into the API", JSON.stringify(alignment && [alignment.scale_min, alignment.scale_max]));
    r.ok(Array.isArray(alignment?.scale_labels) && alignment.scale_labels.length === 7,
      "its ordinal labels cover every step", alignment?.scale_labels?.length);

    const pf = await F("POST", `/workshops/${probeWorkshop}/factors`,
      { category_key: "probe", title: "A factor to weigh" });
    r.ok(pf.success, "capture a factor on the probe methodology", pf.error?.message);

    s = await F("PUT", `/workshops/${probeWorkshop}/factors/${pf.data.id}/weights/coverage`,
      { value: 65 });
    r.ok(s.success, "65 lands on a step of 5 and is accepted", s.error?.message);

    s = await F("PUT", `/workshops/${probeWorkshop}/factors/${pf.data.id}/weights/coverage`,
      { value: 67 });
    r.ok(!s.success && /steps of 5/.test(s.error?.message ?? ""),
      "67 is refused, quoting the configured step", s.error?.message);

    s = await F("PUT", `/workshops/${probeWorkshop}/factors/${pf.data.id}/weights/coverage`,
      { value: 120 });
    r.ok(!s.success && /above 100/.test(s.error?.message ?? ""),
      "120 is refused, quoting the configured maximum", s.error?.message);

    s = await F("PUT", `/workshops/${probeWorkshop}/factors/${pf.data.id}/weights/alignment`,
      { value: -3 });
    r.ok(s.success, "a negative value is accepted on a scale that allows it", s.error?.message);

    s = await F("PUT", `/workshops/${probeWorkshop}/factors/${pf.data.id}/weights/alignment`,
      { value: -4 });
    r.ok(!s.success && /below -3/.test(s.error?.message ?? ""),
      "-4 is refused, quoting the configured minimum", s.error?.message);

    const pw = await F("GET", `/workshops/${probeWorkshop}/weights`);
    const alignTotal = pw.data?.totals?.find((t) => t.weight_key === "alignment");
    r.ok(alignTotal?.value === -3, "the stored value round-trips", alignTotal?.value);
    r.ok(alignTotal?.label === "Much worse",
      "and carries its ordinal label rather than only a number", alignTotal?.label);

    // The participant must actually be IN the probe workshop, or the refusal
    // below would be a membership check rather than the role check it claims
    // to be — a test that passes for the wrong reason.
    await c.query(
      `insert into public.workshop_members (workshop_id, user_id, role, joined_at)
       select $1, p.id, 'participant', now() from public.profiles p
       where p.email = $2
         and not exists (select 1 from public.workshop_members wm
                         where wm.workshop_id = $1 and wm.user_id = p.id)`,
      [probeWorkshop, ACCOUNTS.participant]);

    const reachable = await P("GET", `/workshops/${probeWorkshop}/weights`);
    r.ok(reachable.success,
      "the participant is now a member and can read the workshop", reachable.error?.message);

    s = await P("PUT", `/workshops/${probeWorkshop}/factors/${pf.data.id}/weights/alignment`,
      { value: 1 });
    r.ok(!s.success && /role/.test(s.error?.message ?? ""),
      "a member whose role is not allowed is refused on the ROLE, not on access",
      s.error?.message);

    const rows = await c.query(
      `select count(*)::int n from public.weights where workshop_id = $1 and weight_key = 'alignment'`,
      [probeWorkshop]);
    r.ok(rows.rows[0].n === 1,
      "a per-object weight keeps exactly one row, not one per person", rows.rows[0].n);

    s = await F("PUT", `/workshops/${probeWorkshop}/factors/${pf.data.id}/weights/alignment`,
      { value: null });
    r.ok(s.success, "an explicit null clears the value", s.error?.message);
    const after = await c.query(
      `select count(*)::int n from public.weights where workshop_id = $1 and weight_key = 'alignment'`,
      [probeWorkshop]);
    r.ok(after.rows[0].n === 0, "and the row is gone", after.rows[0].n);
  } finally {
    await c.query(`delete from public.weights where workshop_id = $1`, [WS]);
    if (probeWorkshop) {
      await c.query(`delete from public.workshops where id = $1`, [probeWorkshop]);
    }
    await c.query(
      `delete from public.methodologies where key = $1`, [PROBE]);
    r.note("allocations cleared; probe methodology and workshop removed");
  }
});

// A methodology that exists only for this suite, with scales chosen to break
// anything that assumed 1-5. Removed again in the finally block above.
async function seedProbeMethodology(c) {
  await c.query(`delete from public.methodologies where key = $1`, [PROBE]);
  const m = (await c.query(
    `insert into public.methodologies (key, name, description, is_active)
     values ($1, 'Weight probe', 'Temporary fixture for tests/suites/weights.js', true)
     returning id`, [PROBE])).rows[0].id;

  await c.query(
    `insert into public.methodology_factor_categories (methodology_id, key, name, color_token, sort_order)
     values ($1, 'probe', 'Probe', 'category-1', 1)`, [m]);

  await c.query(
    `insert into public.methodology_stages (methodology_id, key, name, sequence_number, stage_type, config)
     values ($1, 'probe_capture', 'Probe Capture', 1, 'capture', '{"factor_category_key":"probe"}'::jsonb)`,
    [m]);

  await c.query(
    `insert into public.methodology_weights
       (methodology_id, key, name, applies_to, scale_min, scale_max, scale_step,
        constraint_type, per_participant, aggregate, allowed_roles, sort_order)
     values
       ($1, 'coverage', 'Coverage', 'factor', 0, 100, 5, 'single', false, 'latest',
        array['facilitator','analyst'], 1)`, [m]);

  await c.query(
    `insert into public.methodology_weights
       (methodology_id, key, name, applies_to, scale_min, scale_max, scale_step, scale_labels,
        constraint_type, per_participant, aggregate, allowed_roles, sort_order)
     values
       ($1, 'alignment', 'Alignment', 'factor', -3, 3, 1,
        $2::jsonb, 'single', false, 'latest', array['facilitator','analyst'], 2)`,
    [m, JSON.stringify(["Much worse", "Worse", "Slightly worse", "Same",
      "Slightly better", "Better", "Much better"])]);
}

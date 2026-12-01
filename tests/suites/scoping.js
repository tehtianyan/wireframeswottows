// The security property that matters most: a caller must never see data from
// a workspace they do not belong to.
//
// Knowledge search joins workspace_members in its FROM clause, so an
// unauthorized object never enters the result set rather than being filtered
// out afterwards. That distinction is easy to regress during a refactor and
// impossible to see by reading a passing test that only checks happy paths —
// so this test proves it empirically, by removing a real user's membership
// and confirming results drop to zero.
import { createClient } from "@supabase/supabase-js";
import { runSuite, client, token, env, ACCOUNTS } from "../lib/harness.js";

runSuite("scoping", async ({ baseUrl, results: r, c }) => {
  // Deliberately an executive viewer: the least-privileged real account, so a
  // leak here would be the worst kind.
  const EMAIL = ACCOUNTS.executive;
  const api = client(baseUrl, await token(EMAIL));

  const uid = (await c.query("select id from public.profiles where email = $1", [EMAIL])).rows[0].id;
  let savedMemberships = null;

  try {
    // ---- RLS coverage, before anything else ----
    //
    // THE BUG THIS GUARDS. Supabase's advisor — not this suite — found
    // public._migrations with RLS disabled and full DML granted to `anon`, so
    // anyone holding the publishable key (which ships in the browser bundle by
    // design) could read and TRUNCATE the migration ledger. Every other table
    // was fine, because every other table is created by a migration, which
    // enables RLS as a matter of course. That one was created by the migration
    // RUNNER, outside the system that would have secured it.
    //
    // The lesson is not "that table". It is that nothing checked the
    // convention held, so the first time it was broken nobody found out until
    // a vendor emailed. This assertion is that check: ANY table added to
    // `public` without RLS fails here.
    r.section("RLS covers every table in public");

    const gaps = (await c.query("select table_name from public.rls_coverage_gaps order by 1")).rows;
    r.ok(gaps.length === 0,
      "no table in public has RLS disabled — a table reachable through PostgREST without RLS is readable and writable by anyone with the publishable key",
      gaps.length === 0 ? "0 gaps" : `EXPOSED: ${gaps.map((g) => g.table_name).join(", ")}`);

    // The ledger specifically, since it is the one that was wrong and the one
    // the runner re-creates on every single run.
    const ledger = (await c.query(`
      select c.relrowsecurity rls,
             (select count(*)::int from information_schema.role_table_grants g
              where g.table_schema = 'public' and g.table_name = '_migrations'
                and g.grantee in ('anon', 'authenticated')) grants
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = '_migrations'`)).rows[0];
    r.ok(ledger?.rls === true, "the migration ledger has RLS enabled", ledger?.rls);
    r.ok(ledger?.grants === 0,
      "and no grant to anon or authenticated, so it stays unreachable even if RLS is ever turned off again",
      ledger?.grants);

    // ================================================================
    // ...AND NO BROWSER SESSION CAN WRITE TO ANY OF THEM
    // ================================================================
    //
    // RLS being ON was never the whole question, and asking only that is how
    // this went unseen for three months: `rls_coverage_gaps` was 0 throughout
    // while 70 write policies sat on 28 tables, each authorised on MEMBERSHIP
    // rather than on role, with Supabase's default grants underneath them.
    //
    // The schema predates Go as the trust boundary. The client write paths
    // were deleted; the grants and policies that had backed them were not.
    // `workshop_members` was fixed by NAME in October because that is where an
    // exploit was found — and `workspace_members`, its sibling, kept the same
    // four policies. Fixing an instance is not fixing a convention.
    //
    // What a browser could still have done, verified from the schema on
    // production rather than by running it: set its own `profiles.global_role`
    // to 'admin' (the UPDATE policy is `auth.uid() = id` with no column
    // restriction, and the CHECK admits exactly the value an attacker wants),
    // forge rows in `audit_events` (`with check (true)`), promote itself to
    // workspace owner, and delete or approve any object in any workshop it
    // belonged to.
    r.section("no browser session can write to public at all");

    const writeGaps = (await c.query(
      "select table_name, finding from public.client_write_gaps order by 1, 2")).rows;
    r.ok(writeGaps.length === 0,
      "nothing in public is writable by anon or authenticated — Go is the trust boundary, and the browser holds no write policy, no write grant and no default privilege that would open the next object",
      writeGaps.length === 0
        ? "0 gaps"
        : `${writeGaps.length} EXPOSED: ${writeGaps.slice(0, 6)
            .map((g) => `${g.table_name} ${g.finding}`).join("; ")}${writeGaps.length > 6 ? " …" : ""}`);

    // AND THE VIEW'S SCOPE, not only its emptiness.
    //
    // This is the assertion the previous three migrations each needed and did
    // not have. An empty view is the answer we want, and an empty view is ALSO
    // what a view that stopped looking returns — identical from here. Every gap
    // in this sequence hid in exactly that ambiguity:
    //   * rls_coverage_gaps asked "is RLS on?" and not "are the policies
    //     restrictive?" — 70 permissive policies, unseen for three months.
    //   * client_write_gaps v1 asked "can a browser write today?" and not
    //     "will the next table arrive open?" — three default ACLs, unseen.
    //   * v2 asked "on a TABLE?" and not "on anything writable?" — a default
    //     UPDATE on new sequences, which is setval(), unseen.
    // So the branches are asserted by name. Narrowing the view to make a
    // failing check pass turns THIS one red instead, which is the point.
    const def = (await c.query(
      `select definition from pg_views where schemaname='public' and viewname='client_write_gaps'`,
    )).rows[0]?.definition ?? "";
    for (const [source, asks] of [
      ["pg_policies", "a write policy on an existing table"],
      ["role_table_grants", "a write grant on an existing table"],
      ["pg_default_acl", "a default privilege that would open the NEXT object created"],
      ["relkind", "sequences and table ownership, not tables alone"],
    ]) {
      r.ok(def.includes(source),
        `the gap check still looks at ${asks} (via ${source})`,
        def.includes(source) ? "present" : "MISSING — the view was narrowed");
    }

    // THE TWO READ PATHS THE PRODUCT GENUINELY HAS MUST SURVIVE. This is the
    // half that makes the assertion above safe to enforce: a sweep that also
    // took the SELECT policies would silently kill the capture board's live
    // updates and the roster, and both fail quietly rather than loudly.
    const reads = (await c.query(`
      select tablename, count(*)::int n from pg_policies
      where schemaname = 'public' and cmd = 'SELECT'
        and tablename in ('factors', 'workshop_members')
      group by tablename order by tablename`)).rows;
    const readOn = Object.fromEntries(reads.map((x) => [x.tablename, x.n]));
    r.ok((readOn.factors ?? 0) > 0,
      "factors keeps a SELECT policy — the capture board's Realtime subscription is authorised by RLS alone",
      readOn.factors ?? 0);
    r.ok((readOn.workshop_members ?? 0) > 0,
      "...and workshop_members keeps one, which is how a member sees who else is in the room",
      readOn.workshop_members ?? 0);

    // Proof rather than inference: ask PostgREST as an anonymous caller.
    const anonEnv = env();
    const anonRes = await fetch(
      `${anonEnv.SUPABASE_URL}/rest/v1/_migrations?select=name&limit=1`,
      {
        headers: {
          apikey: anonEnv.SUPABASE_PUBLISHABLE_KEY,
          Authorization: `Bearer ${anonEnv.SUPABASE_PUBLISHABLE_KEY}`,
        },
      },
    );
    const anonBody = await anonRes.text();
    r.ok(!anonRes.ok || anonBody.trim() === "[]",
      "and an anonymous HTTP read of it returns nothing — this used to return the whole table",
      `${anonRes.status} ${anonBody.slice(0, 60)}`);

    r.section("as a workspace member");
    const before = await api("GET", "/knowledge/search");
    r.ok(before.success && before.data.length > 0,
      "search returns results", before.data?.length);

    const assetsBefore = await api("GET", "/knowledge/assets");
    r.ok(assetsBefore.success, "knowledge assets are readable");

    // HOW MANY THERE WERE, so the "zero after removal" check below is known
    // not to be vacuous.
    //
    // THIS CAUGHT ITSELF IMMEDIATELY. Written as a plain assertion it went
    // red, because the account this suite uses on purpose — an executive
    // viewer, the least-privileged real one — belongs to too few workshops
    // for a roll-up ACROSS workshops to find anything. So "zero afterwards"
    // was passing while proving nothing, which is the shape of every test
    // that passes for the wrong reason in this repo.
    //
    // It SKIPS rather than passing, and skipping is loud: a check that cannot
    // tell "could not look" from "nothing there" reports the second when it
    // means the first.
    const commonBefore = (await api("GET", "/dashboard")).data?.commonalities ?? [];
    const rollupExercised = commonBefore.length > 0;
    if (rollupExercised) {
      r.ok(true, "the cross-workshop roll-up finds something while membership is intact",
        commonBefore.map((cm) => `${cm.term}(${cm.workshops.length})`).join(", "));
    } else {
      r.skip(
        `${EMAIL} belongs to too few workshops for the cross-workshop roll-up to find ` +
          `anything, so the scoping check on it below would prove nothing`,
      );
    }

    // ================================================================
    r.section("the cross-workshop roll-up names only the caller's workshops");
    // ================================================================
    //
    // "Commonalities across workshops" is BY DEFINITION a query that spans
    // them, which is the exact shape of the five leaks found on 2026-09-18 —
    // and this one carries CONTENT: each row quotes a line from each workshop
    // that raised the term. An unchecked membership leaks somebody else's
    // notes verbatim onto a dashboard.
    //
    // ASSERTED POSITIVELY, with an account that HAS several workshops. The
    // removal test below uses an executive viewer on purpose (the
    // least-privileged real account) and that account belongs to too few
    // workshops for a cross-workshop roll-up to return anything — so the
    // removal test alone would be vacuous here however green it looked.
    const facilitator = client(baseUrl, await token(ACCOUNTS.facilitator));
    const fUid = (await c.query("select id from public.profiles where email = $1",
      [ACCOUNTS.facilitator])).rows[0].id;
    const fDash = await facilitator("GET", "/dashboard");
    const rollup = fDash.data?.commonalities ?? [];
    r.ok(rollup.length > 0,
      "the roll-up finds something for an account with several workshops",
      rollup.map((cm) => `${cm.term}(${cm.workshops.length})`).join(", ") || "nothing");

    const namedIDs = [...new Set(rollup.flatMap((cm) => cm.workshops.map((ws) => ws.id)))];
    const allowed = (await c.query(
      `select w.id::text as id from public.workshops w
       join public.workshop_members wm on wm.workshop_id = w.id and wm.user_id = $1
       join public.workspace_members wsm
            on wsm.workspace_id = w.workspace_id and wsm.user_id = $1`, [fUid])).rows
      .map((row) => row.id);
    const foreign = namedIDs.filter((id) => !allowed.includes(id));
    r.ok(foreign.length === 0,
      "...and every workshop it names passes BOTH membership joins",
      `${namedIDs.length} named, ${foreign.length} foreign`);

    // Two workshops is the whole point: a term from one workshop is that
    // workshop's content, not a commonality, and reporting it would fill the
    // panel with noise that says nothing.
    r.ok(rollup.every((cm) => cm.workshops.length >= 2),
      "...and nothing is reported as common to a single workshop",
      rollup.filter((cm) => cm.workshops.length < 2).map((cm) => cm.term).join(", ") || "none");

    r.section("after removing workspace membership");
    savedMemberships = (await c.query(
      "select * from public.workspace_members where user_id = $1", [uid])).rows;
    await c.query("delete from public.workspace_members where user_id = $1", [uid]);

    const after = await api("GET", "/knowledge/search");
    r.ok(after.success && after.data.length === 0,
      "search returns NOTHING — scoping is in the query, not a filter", after.data?.length);

    const assetsAfter = await api("GET", "/knowledge/assets");
    r.ok(assetsAfter.success && assetsAfter.data.length === 0,
      "knowledge assets are scoped the same way", assetsAfter.data?.length);

    // Every surface that lists cross-workshop data, not just search. Each of
    // these was a separate leak: they filtered by workshop_members alone, so a
    // stale membership row kept working after workspace access was revoked.
    const dash = await api("GET", "/dashboard");
    r.ok(dash.success && dash.data.workshops.length === 0,
      "the dashboard is scoped too", dash.data?.workshops?.length);
    r.ok(dash.success && dash.data.recent_activity.length === 0,
      "and so is its activity feed", dash.data?.recent_activity?.length);
    // ADDED 2026-11-14 WITH THE ROLL-UP ITSELF. "Commonalities across
    // workshops" is BY DEFINITION a query that spans workshops, which is the
    // exact shape of the five leaks found on 2026-09-18 — and this one
    // carries CONTENT, not just counts: each row quotes a line from each
    // workshop that raised the term. A membership that is not checked here
    // leaks other people's notes verbatim onto a dashboard.
    if (rollupExercised) {
      r.ok(dash.success && (dash.data.commonalities ?? []).length === 0,
        "and the cross-workshop roll-up, which quotes content from each workshop",
        JSON.stringify(dash.data?.commonalities ?? []).slice(0, 80));
    }

    const list = await api("GET", "/workshops");
    r.ok(list.success && list.data.length === 0,
      "the workshops list is scoped", list.data?.length);

    const exec = await api("GET", "/executive");
    r.ok(exec.success && exec.data.workshops === 0 && exec.data.themes.length === 0,
      "the executive brief is scoped", `${exec.data?.workshops} workshops`);
    r.ok(exec.success && exec.data.published_reports === 0 && exec.data.alerts.length === 0,
      "including its counts and alerts — a count leaks less than content, but still leaks",
      `${exec.data?.published_reports} reports, ${exec.data?.alerts?.length} alerts`);
    // ---- the same property, through RLS ----
    //
    // Everything above goes through Go, which is the trust boundary and
    // bypasses RLS entirely (it connects as `postgres`, which has
    // rolbypassrls). Realtime does NOT: a subscription is authorised by RLS
    // alone, so the capture board made RLS load-bearing for the first time.
    //
    // is_workshop_member() checked ONLY workshop_members until 2026-09-29,
    // which is the same level-1 hole pkg/authz had. Reading as a real user
    // here is the only way to catch it — a Go-mediated test cannot.
    r.section("and through RLS, which Realtime relies on");
    const e = env();
    const asUser = createClient(e.SUPABASE_URL, e.SUPABASE_PUBLISHABLE_KEY, {
      global: { headers: { Authorization: `Bearer ${await token(EMAIL)}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const stillMember = (await c.query(
      "select count(*)::int n from public.workshop_members where user_id = $1", [uid])).rows[0].n;
    r.ok(stillMember > 0,
      "the user is still a workshop member, so only level 1 is missing", stillMember);

    const { data: rlsFactors } = await asUser.from("factors").select("id");
    r.ok((rlsFactors ?? []).length === 0,
      "RLS returns NO factors to a non-workspace-member — without this, a " +
      "removed user keeps receiving live board updates",
      (rlsFactors ?? []).length);

    const { data: rlsSyntheses } = await asUser.from("syntheses").select("id");
    r.ok((rlsSyntheses ?? []).length === 0,
      "and nothing from the other tables the same function guards",
      (rlsSyntheses ?? []).length);

  } finally {
    if (savedMemberships) {
      for (const m of savedMemberships) {
        await c.query(
          `insert into public.workspace_members (id, workspace_id, user_id, role, created_at)
           values ($1, $2, $3, $4, $5) on conflict do nothing`,
          [m.id, m.workspace_id, m.user_id, m.role, m.created_at]);
      }
      const n = (await c.query(
        "select count(*)::int n from public.workspace_members where user_id = $1", [uid])).rows[0].n;
      r.note(`membership restored: ${n} row(s)`);
      if (n === 0) r.ok(false, "CRITICAL: membership was NOT restored — fix by hand");

      // Restoring must restore access too, or the check above would pass on a
      // permanently broken policy rather than on the rule working.
      const e2 = env();
      const back = createClient(e2.SUPABASE_URL, e2.SUPABASE_PUBLISHABLE_KEY, {
        global: { headers: { Authorization: `Bearer ${await token(EMAIL)}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: again } = await back.from("factors").select("id");
      r.ok((again ?? []).length > 0,
        "and RLS grants access again once membership is back", (again ?? []).length);
    }
  }
});

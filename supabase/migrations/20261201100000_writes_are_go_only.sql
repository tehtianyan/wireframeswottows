-- Every write in public goes through Go. Withdraw the browser's.
--
-- FOUND 2026-12-01, while answering "why can a Facilitator not create a
-- workshop?". The answer was that nothing can grant a workspace role — and the
-- table that would have to be written is `workspace_members`, whose policies
-- turned out to still authorise writes on MEMBERSHIP rather than on role.
--
-- THAT IS THE DEFECT CLOSED ON `workshop_members` ON 2026-10-03, LEFT ON ITS
-- SIBLING. Sweeping the rest found it was not two tables but twenty-eight.
--
-- ROOT CAUSE, AND IT IS THE SAME SHAPE AS `_migrations`. The canonical schema
-- was written when the BROWSER was the writer and RLS was the gate. Go then
-- became the trust boundary (App Spec §11.5, enforced in `pkg/authz`), and the
-- client write paths were deleted — `participants.ts`, `client.server.ts`,
-- `auth-middleware.ts`, the whole service-role path. **The grants and the
-- policies were never withdrawn.** A convention was adopted and the thing it
-- replaced was left running underneath it.
--
-- VERIFIED FROM THE SCHEMA, NOT BY EXPLOITING IT, against production:
--   * Supabase's default grants give `anon` AND `authenticated`
--     INSERT/UPDATE/DELETE/TRUNCATE on every table in public. So RLS is the
--     only gate everywhere, and `rls_coverage_gaps` was 0 — RLS is ON, which
--     is exactly why nobody noticed the policies themselves were permissive.
--   * 70 write policies across 28 tables, every one reachable by any signed-in
--     account with the publishable key that ships in the browser by design.
--   * `profiles.UPDATE` is `auth.uid() = id` with NO column restriction, and
--     `global_role` is a column on `profiles`. Its CHECK admits exactly
--     ('user','admin'). So any of the 23 accounts could set their own row to
--     `global_role = 'admin'` and hold the platform administrator role —
--     `/admin`, user management, branding, email templates, the audit viewer.
--     There is 1 admin today and there were 23 candidates.
--   * `audit_events` INSERT is `with check (true)`: anyone could forge entries
--     in the trail that exists to attribute everything. Its SELECT is `true`
--     as well, so the whole cross-workshop trail was readable by anybody.
--   * `workspace_members` UPDATE/DELETE on membership: self-promotion to owner,
--     and deletion of the owner's row.
--   * The object tables (factors, syntheses, insights, recommendations, …)
--     allowed any workshop member to UPDATE or DELETE directly, which is the
--     entire governance lifecycle bypassed — approve your own note by naming
--     yourself the reviewer, or delete the room's work.
--
-- NOTHING IN THE PRODUCT LOSES A CAPABILITY. The client holds no `.from(...)`
-- call at all: its only direct Supabase use is two Realtime channels, and
-- Realtime authorises on SELECT, which this migration does not touch. Go
-- connects as `postgres` (`rolbypassrls`), so no policy has ever applied to it.
--
-- It is also fully reversible: it drops policies and revokes grants, and
-- changes no row.

begin;

-- ---------------------------------------------------------------- policies --
-- Dropped DYNAMICALLY rather than by name. A hand-written list is how this
-- defect survived: `workshop_members` was fixed by name in October and its
-- sibling was not. Anything that is a write policy in public goes, and the
-- verification at the end asks the catalogue rather than trusting this loop.
do $$
declare
  p record;
  n int := 0;
begin
  for p in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public' and cmd <> 'SELECT'
  loop
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
    n := n + 1;
  end loop;
  raise notice 'dropped % write policies in public', n;
end $$;

-- ------------------------------------------------------------------ grants --
-- Belt as well as braces. RLS with no policy already denies, so this is not
-- what closes the hole — it is what stops a future migration re-opening it by
-- adding a policy without thinking about who can reach it.
revoke insert, update, delete, truncate on all tables in schema public from anon, authenticated;

-- And for tables that do not exist yet, so the next one does not arrive open.
-- `postgres` is the role migrations run as; Supabase's own defaults are what
-- granted these in the first place.
alter default privileges for role postgres in schema public
  revoke insert, update, delete, truncate on tables from anon, authenticated;

-- ------------------------------------------------------- asserted, not assumed --
-- `rls_coverage_gaps` answers "is RLS on?" and was 0 throughout — which is
-- precisely why this went unseen for three months. The missing question was
-- "and can a browser still write?". It has a view of its own now, so the next
-- breach of the convention surfaces as a failing check rather than as a UAT
-- report about something else entirely.
-- `security_invoker = true` and no grant to anon, exactly as
-- `rls_coverage_gaps` is defined: it reads the catalogue, so an unprivileged
-- caller sees nothing regardless, and the suite reads it over the admin
-- connection the way scoping.js already reads its sibling.
create or replace view public.client_write_gaps
with (security_invoker = true) as
  select p.tablename::text as table_name,
         'policy: ' || p.policyname || ' (' || p.cmd || ')' as finding
  from pg_policies p
  where p.schemaname = 'public' and p.cmd <> 'SELECT'
  union all
  select g.table_name::text,
         'grant: ' || g.privilege_type || ' to ' || g.grantee
  from information_schema.role_table_grants g
  where g.table_schema = 'public'
    and g.grantee in ('anon', 'authenticated')
    and g.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');

comment on view public.client_write_gaps is
  'Any way a browser session could write to public. Must always be empty: Go is the trust boundary (App Spec 11.5). tests/suites/scoping.js asserts it. See migration 20261201100000.';

revoke all on public.client_write_gaps from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.client_write_gaps from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on public.client_write_gaps from authenticated;
  end if;
end $$;

-- ------------------------------------------------------------- verified ----
do $$
declare
  n int;
  sample text;
begin
  select count(*) into n from public.client_write_gaps;
  if n > 0 then
    select string_agg(table_name || ' (' || finding || ')', ', ')
      into sample from (select * from public.client_write_gaps limit 10) s;
    raise exception 'client_write_gaps is not empty after this migration: % rows, e.g. %', n, sample;
  end if;

  -- RLS must STILL be on everywhere. Dropping policies is only a denial while
  -- RLS is enabled; a table with RLS off and no policy is wide open instead.
  select count(*) into n from public.rls_coverage_gaps;
  if n > 0 then
    raise exception 'rls_coverage_gaps is not empty: % tables without RLS', n;
  end if;

  -- The one client read path the product genuinely has must survive: the
  -- capture board's Realtime subscription authorises on SELECT over factors.
  select count(*) into n
  from pg_policies where schemaname='public' and tablename='factors' and cmd='SELECT';
  if n = 0 then
    raise exception 'the capture board lost its Realtime SELECT policy on factors';
  end if;

  -- So must the participants panel's view of who else is in the room.
  select count(*) into n
  from pg_policies where schemaname='public' and tablename='workshop_members' and cmd='SELECT';
  if n = 0 then
    raise exception 'workshop_members lost its SELECT policy';
  end if;
end $$;

commit;

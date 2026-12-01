-- The gap check has to see the NEXT table, not only today's.
--
-- FOUND by verifying 20261201100000 after applying it, which is the point of
-- verifying something you have already proved in rehearsal. Every count came
-- back as intended — 0 write policies, 0 write grants, client_write_gaps empty
-- — and one number did not: THREE default-privilege entries in `public` still
-- granted INSERT/UPDATE/DELETE to `anon` and `authenticated`.
--
-- `client_write_gaps` could not see them. It reads pg_policies and
-- role_table_grants, so it answers "can a browser write to a table that exists
-- today?" and says nothing about the table created tomorrow. That is the same
-- shape as the defect it was written for: `rls_coverage_gaps` answered "is RLS
-- on?" and nobody had asked "and are the policies restrictive?". A check whose
-- question is narrower than its name is how a convention lapses quietly.
--
-- WHAT IS AND IS NOT REACHABLE FROM HERE:
--   * `postgres` owns all 45 tables in public and is the role migrations run
--     as, so its default ACL governs every table this repo will ever add.
--     20261201100000 already revoked the writes from it; this makes the lapse
--     detectable instead of trusting that nobody re-grants them.
--   * `supabase_admin` has a default ACL of its own granting the full set, and
--     `postgres` is NOT a member of that role, so no migration can alter it.
--     It applies only to tables supabase_admin creates in public, and there are
--     none — Supabase's own managed objects live in other schemas. So it is
--     excluded from the view by the membership test rather than ignored: a view
--     that could never be empty would make the verification below raise
--     forever, and a check that always fails is a check that gets deleted.
--     The condition under which it would start mattering IS asserted — a table
--     in public owned by anything but postgres — so this surfaces the day it
--     becomes real rather than the day somebody writes through it.
--
-- Nothing is granted or revoked here. This migration only changes what the
-- check can see.

begin;

create or replace view public.client_write_gaps
with (security_invoker = true) as
  -- 1. A write policy. RLS with no policy denies, so a policy is the gate.
  select p.tablename::text as table_name,
         'policy: ' || p.policyname || ' (' || p.cmd || ')' as finding
  from pg_policies p
  where p.schemaname = 'public' and p.cmd <> 'SELECT'

  union all

  -- 2. A write grant. PostgREST needs the privilege AND the policy, so a grant
  --    with no policy is dead weight — but it is also what makes the next
  --    policy somebody adds immediately reachable, which is how 70 permissive
  --    policies came to be live rather than inert.
  select g.table_name::text,
         'grant: ' || g.privilege_type || ' to ' || g.grantee
  from information_schema.role_table_grants g
  where g.table_schema = 'public'
    and g.grantee in ('anon', 'authenticated')
    and g.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')

  union all

  -- 3. A DEFAULT privilege that would grant writes on a table not yet created.
  --    Restricted to roles the current role can actually alter, so the view
  --    reports only gaps that are closeable; see the header on supabase_admin.
  select '(future tables)'::text,
         'default privilege: ' || d.privilege_type ||
         ' to ' || pg_get_userbyid(d.grantee) ||
         ' on new tables owned by ' || pg_get_userbyid(d.defaclrole)
  from (
    select a.defaclrole, (aclexplode(a.defaclacl)).*
    from pg_default_acl a
    where a.defaclnamespace = 'public'::regnamespace
      and a.defaclobjtype = 'r'
      and pg_has_role(current_user, a.defaclrole, 'MEMBER')
  ) d
  where d.grantee <> 0
    and pg_get_userbyid(d.grantee) in ('anon', 'authenticated')
    and d.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')

  union all

  -- 4. A table in public owned by a role whose default privileges this
  --    migration cannot reach. Today: none. It is asserted because that
  --    ownership is the ONLY circumstance in which supabase_admin's
  --    unalterable default ACL would start handing write grants to the browser,
  --    and "there are none, so it does not matter" is an assumption with a
  --    shelf life. The same assumption about the migration runner's own table
  --    is what left `public._migrations` writable by `anon` for three months.
  select c.relname::text,
         'owner: ' || pg_get_userbyid(c.relowner) ||
         ' — not postgres, so its default privileges are outside migration control'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind in ('r', 'p')
    and pg_get_userbyid(c.relowner) <> 'postgres';

comment on view public.client_write_gaps is
  'Any way a browser session could write to public, now or on the next table created: write policies, write grants, closeable default privileges, and tables owned outside migration control. Must always be empty — Go is the trust boundary (App Spec 11.5). tests/suites/scoping.js asserts it. See migrations 20261201100000 and 20261201110000.';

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
    raise exception 'client_write_gaps is not empty: % rows, e.g. %', n, sample;
  end if;

  -- THE NEW BRANCH IS PROVED TO FIRE, not asserted to exist.
  --
  -- An empty view is the answer this check wants, and an empty view is also
  -- what a BROKEN branch returns — identical from the outside. That ambiguity
  -- is the whole family of defects this codebase keeps finding: a check that
  -- cannot tell "nothing is wrong" from "I did not look". The three new rows
  -- the previous migration left behind were invisible for exactly that reason.
  --
  -- So: re-create the condition, confirm the view reports it, then undo it and
  -- confirm the view is quiet again. All inside this transaction, so the grant
  -- never outlives the migration even if a later statement fails.
  alter default privileges for role postgres in schema public
    grant insert on tables to authenticated;

  select count(*) into n from public.client_write_gaps;
  if n = 0 then
    raise exception
      'client_write_gaps did NOT see a default INSERT privilege for authenticated — branch 3 is broken, and a broken branch looks exactly like a clean database';
  end if;

  alter default privileges for role postgres in schema public
    revoke insert on tables from authenticated;

  select count(*) into n from public.client_write_gaps;
  if n > 0 then
    select string_agg(table_name || ' (' || finding || ')', ', ')
      into sample from (select * from public.client_write_gaps limit 10) s;
    raise exception 'the probe grant was not cleanly withdrawn: % rows, e.g. %', n, sample;
  end if;
end $$;

commit;

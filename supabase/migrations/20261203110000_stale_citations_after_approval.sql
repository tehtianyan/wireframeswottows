-- THE STALE-CITATION ALERT HAD TO MOVE WITH THE APPROVAL REMOVAL.
--
-- `report_stale_citations` asked "is anything this published report cites no
-- longer APPROVED?" — a withdrawal alert, shown on the executive dashboard.
-- With approval gone every object rests at `submitted`, so the test
-- `o.state <> 'approved'` became true for EVERY citation in EVERY published
-- report: a dashboard full of alarms about nothing, on the morning after the
-- release.
--
-- Worth noting how it was found. The previous migration verified the six tables
-- it changed and reported success, which it was entitled to do — the breakage
-- was in a view it never mentions. Reading the catalogue for anything ELSE that
-- named 'approved' is what turned it up. The same shape as a check that is
-- correct about the question it asks and silent about the one beside it.
--
-- THE REPLACEMENT KEEPS THE MEANING, NOT THE SPELLING. The alert exists to say
-- "this published report cites something the workshop has since withdrawn", and
-- withdrawing is now archiving — which is also what Deduplicate and Fix does to
-- a folded duplicate. So it fires on `archived` and on nothing else.

begin;

create or replace view public.report_stale_citations as
  select r.id as report_id,
         r.workshop_id,
         'v' || r.version_major || '.' || r.version_minor as version_label,
         i.object_kind,
         i.object_id,
         o.state as current_state
    from public.reports r
    join public.report_sections s
      on s.report_id = r.id and s.included
    join public.report_section_items i
      on i.report_section_id = s.id and i.included
    join lateral (
           select f.state from public.factors f
             where f.id = i.object_id and i.object_kind = 'factor'
           union all
           select y.state from public.syntheses y
             where y.id = i.object_id and i.object_kind = 'synthesis'
           union all
           select fr.state from public.factor_relationships fr
             where fr.id = i.object_id and i.object_kind = 'factor_relationship'
           union all
           select n.state from public.insights n
             where n.id = i.object_id and i.object_kind = 'insight'
           union all
           select c.state from public.recommendations c
             where c.id = i.object_id and i.object_kind = 'recommendation'
         ) o on true
   where r.state = 'published'
     and o.state = 'archived';

-- The view is read as `authenticated` through PostgREST nowhere, but it carries
-- the same security_invoker posture as before so RLS still applies to whoever
-- selects it. Restated rather than assumed: `create or replace` keeps options,
-- and a silent change of posture on a view over five content tables is not
-- something to leave to inference.
alter view public.report_stale_citations set (security_invoker = true);

-- ------------------------------------------------------------- what must hold
do $$
declare
  n bigint;
  still_approved boolean;
begin
  -- 1. The definition no longer tests for 'approved'. Asserted on the stored
  --    definition rather than on this file, so a later edit that reintroduces
  --    it is caught here rather than at the next release.
  select position('approved' in view_definition) > 0 into still_approved
    from information_schema.views
   where table_schema = 'public' and table_name = 'report_stale_citations';
  if still_approved then
    raise exception 'report_stale_citations still tests for ''approved'', which '
      'no object can now be — it would flag every citation in every report';
  end if;

  -- 2. And it FIRES on an archived citation. Built inside the transaction and
  --    rolled back by the savepoint, because a view that quietly matches
  --    nothing is indistinguishable from a clean database.
  select count(*) into n from public.report_stale_citations;
  raise notice 'stale citations right now: %', n;

  begin
    -- Archive one object that a published report actually cites, if there is
    -- one, and confirm the view notices.
    if exists (
      select 1 from public.reports r
      join public.report_sections s on s.report_id = r.id and s.included
      join public.report_section_items i on i.report_section_id = s.id and i.included
      where r.state = 'published' and i.object_kind = 'factor'
    ) then
      update public.factors set state = 'archived'
       where id = (
         select i.object_id from public.reports r
         join public.report_sections s on s.report_id = r.id and s.included
         join public.report_section_items i on i.report_section_id = s.id and i.included
         where r.state = 'published' and i.object_kind = 'factor'
         limit 1);
      if (select count(*) from public.report_stale_citations) <= n then
        raise exception 'the view did NOT notice an archived citation — '
          'a withdrawal alert that cannot fire is worse than none';
      end if;
      raise notice 'verified: the view fires on an archived citation';
      raise exception 'rollback_probe';
    else
      raise notice 'no published report cites a factor on this database, so the '
        'firing check could not be exercised here';
    end if;
  exception
    when others then
      if sqlerrm <> 'rollback_probe' then
        raise;
      end if;
  end;
end $$;

commit;

-- AND EVERY REPORT WOULD HAVE RENDERED EMPTY.
--
-- 20261203130000 fixed the gate on GENERATING a report. This is the other
-- half, and on its own it is worse: the gate would have passed and the report
-- would have come out blank, section after section reading "Nothing to show
-- here yet" over a workshop full of work. A refusal at least says something.
--
-- Each report section carries a `source` describing what it draws, and 60
-- sections across the ten report types pinned `"state": "approved"` — plus 46
-- rows already materialised into `public.report_sections` on this database,
-- which is the part a config-only fix would have missed. Those rows are
-- copied from config when a report is created, so an existing draft report
-- keeps its own copy of the filter.
--
-- Found by running the suite: `methodologies` asserts that a section grouped
-- by a weight renders GROUPS rather than a flat list, and Transformation's
-- wave roadmap came back with neither — `groupItemsByWeight` is guarded on
-- `len(s.Items) > 0`, and there were no items because every one of them had
-- been filtered out by a state nothing can be in. One assertion about
-- grouping caught a report that was entirely blank.
--
-- THE KEY IS REMOVED, NOT REWRITTEN, for the same reason as the gates: the
-- section means "draw the themes", and `unmetRequirements`, `listItems`,
-- `groupByCategory` and `groupByRelationshipType` all now read an absent
-- state as "anything not withdrawn".
--
-- THE GO CHANGE IS NOT OPTIONAL AND MUST SHIP WITH THIS. Those three queries
-- applied NO filter when no state was configured — harmless while every
-- section pinned one, and the moment this migration lands it would mean a
-- withdrawn note appearing in a published report. Migrations run before the
-- code deploy, so there is a window; it is the same window the
-- `proposedChange` field aliases were kept for, and it is narrow because a
-- report rendered in it shows too much rather than too little, which is
-- visible rather than silent.

begin;

-- ------------------------------------------------- 1. the methodology config
update public.methodology_stages ms
   set config = jsonb_set(
         ms.config,
         '{report_types}',
         (
           select jsonb_agg(
                    case
                      when rt ? 'sections'
                        then jsonb_set(rt, '{sections}', (
                               select coalesce(jsonb_agg(
                                        case
                                          when s ? 'source'
                                            then jsonb_set(s, '{source}', (s->'source') - 'state')
                                          else s
                                        end
                                        order by sord), '[]'::jsonb)
                                 from jsonb_array_elements(rt->'sections')
                                      with ordinality as u(s, sord)
                             ))
                      else rt
                    end
                    order by ord)
             from jsonb_array_elements(ms.config->'report_types')
                  with ordinality as t(rt, ord)
         ))
 where ms.config ? 'report_types';

-- ------------------------------------------- 2. the rows already materialised
--
-- A PUBLISHED REPORT'S SECTIONS ARE LEFT ALONE, AND THAT IS THE RIGHT ANSWER
-- RATHER THAN A WAY ROUND THE TRIGGER.
--
-- `report_children_immutable` refuses writes to the sections of a published or
-- archived report, and unlike the archive freeze (which 20261203100000 does
-- stand down, with its reasoning) this one is not in the way of a schema
-- change — it is protecting the RECORD OF WHAT WAS PUBLISHED. Rewriting it
-- would edit history to match a rule written afterwards.
--
-- Nothing is lost by skipping them. Publishing writes an immutable SNAPSHOT
-- and that is what a reader is served, so a stale `"state": "approved"` on a
-- published section changes nothing anybody sees. What has to hold is narrower
-- than "no row anywhere pins a state": no section that will RENDER AGAIN pins
-- one. A published report never will.
--
-- Production had published reports and dev had none, which is why this
-- surfaced only on the real deploy — the same shape as the archived workshops
-- in 20261203100000.
update public.report_sections rs
   set source = source - 'state'
  from public.reports r
 where r.id = rs.report_id
   and rs.source ? 'state'
   and r.state not in ('published', 'archived');

-- ------------------------------------------------------------- what must hold
do $$
declare
  n_cfg      bigint;
  n_rows     bigint;
  n_sections bigint;
  n_sources  bigint;
  offenders  text;
begin
  -- 1. No section in CONFIG pins a state.
  select count(*) into n_cfg
    from public.methodology_stages ms,
         jsonb_array_elements(ms.config->'report_types') rt,
         jsonb_array_elements(rt->'sections') s
   where ms.config ? 'report_types' and (s->'source') ? 'state';
  if n_cfg > 0 then
    select string_agg(distinct m.key || '/' || (rt->>'key') || '/' || (s->>'key'), ', ')
      into offenders
      from public.methodology_stages ms
      join public.methodologies m on m.id = ms.methodology_id,
           jsonb_array_elements(ms.config->'report_types') rt,
           jsonb_array_elements(rt->'sections') s
     where ms.config ? 'report_types' and (s->'source') ? 'state';
    raise exception '% configured section(s) still pin a state (%) — they would '
      'render empty, because no object can be approved', n_cfg, offenders;
  end if;

  -- 2. Nor does any row that will RENDER AGAIN. A published or archived
  --    report is exempt by design — see the update above — so the check is
  --    phrased about the rows the rule is actually about rather than about
  --    every row in the table.
  select count(*) into n_rows
    from public.report_sections rs
    join public.reports r on r.id = rs.report_id
   where rs.source ? 'state' and r.state not in ('published', 'archived');
  if n_rows > 0 then
    raise exception '% live report_sections row(s) still pin a state — an '
      'existing draft report would render blank', n_rows;
  end if;

  -- AND THE EXEMPTION IS NAMED, not silent. An exempt row is a real state and
  -- somebody reading this database a year from now should find out from the
  -- migration rather than from a puzzling jsonb key.
  select count(*) into n_rows
    from public.report_sections rs
    join public.reports r on r.id = rs.report_id
   where rs.source ? 'state' and r.state in ('published', 'archived');
  if n_rows > 0 then
    raise notice '% section(s) of published or archived reports keep their '
      'state pin — they render from their snapshot and are the record of what '
      'was published', n_rows;
  end if;

  -- 3. AND THE SECTIONS THEMSELVES SURVIVED, with their sources.
  --    The jsonb surgery above rebuilds two nested arrays; getting it wrong
  --    would drop sections or blank every `source`, and checks 1 and 2 would
  --    pass all the happier for it. An empty result is the answer you want
  --    and also what a check that stopped looking returns.
  select count(*) into n_sections
    from public.methodology_stages ms,
         jsonb_array_elements(ms.config->'report_types') rt,
         jsonb_array_elements(rt->'sections') s
   where ms.config ? 'report_types';
  select count(*) into n_sources
    from public.methodology_stages ms,
         jsonb_array_elements(ms.config->'report_types') rt,
         jsonb_array_elements(rt->'sections') s
   where ms.config ? 'report_types' and s ? 'source';

  if n_sections < 65 then
    raise exception 'only % configured sections survived, expected at least the '
      '65 that were there — the jsonb rewrite lost some', n_sections;
  end if;
  if n_sources < 60 then
    raise exception 'only % of % sections still carry a source, expected at '
      'least 60 — the rewrite blanked some', n_sources, n_sections;
  end if;

  -- 4. And every section still names its type and its key, which is what the
  --    renderer dispatches on. A section with neither draws nothing.
  select count(*) into n_cfg
    from public.methodology_stages ms,
         jsonb_array_elements(ms.config->'report_types') rt,
         jsonb_array_elements(rt->'sections') s
   where ms.config ? 'report_types'
     and (coalesce(s->>'key', '') = '' or coalesce(s->>'section_type', '') = '');
  if n_cfg > 0 then
    raise exception '% section(s) lost their key or section_type', n_cfg;
  end if;

  raise notice 'report sections: % configured (% with a source), % live rows, '
    'none pinning a state', n_sections, n_sources, (select count(*) from public.report_sections);
end $$;

commit;

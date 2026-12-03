-- NO REPORT COULD BE GENERATED IN ANY METHODOLOGY.
--
-- Every report type declares what a workshop must have before it can be
-- written, as `requires` in the report stage's own jsonb. All TEN of them, in
-- all EIGHT methodologies, asked for `{"state": "approved"}`:
--
--   swot-tows/executive              synthesis + insight + recommendation
--   swot-tows/factor_analysis        synthesis
--   swot-tows/recommendations        recommendation
--   pestle/driver_scan               synthesis
--   five-forces/industry_structure   synthesis + insight
--   capability/capability_assessment synthesis
--   operating-model/operating_model  synthesis
--   risk-iso31000/risk_register      synthesis
--   business-model/business_model    synthesis
--   transformation/roadmap           synthesis
--
-- Approval was removed on 2026-12-03 (UAT a.iv), so nothing can reach that
-- state and the gate became impossible to pass everywhere. The refusal read
-- "This report needs at least 1 approved theme before it can be generated" —
-- naming a state no object can be in and a Review Board that no longer
-- exists.
--
-- THIS WAS THE WORST CONSEQUENCE OF REMOVING APPROVAL, because publishing a
-- report is now the only gate the product has. An unreachable gate gates
-- nothing: the decision a.iv concentrated into publishing could not have been
-- taken at all. It is the same trap §8.30's completion check fell into twice
-- — once with three clauses comparing against a state an earlier migration
-- had deleted, so they never matched and the gate silently checked nothing.
-- A condition that cannot be satisfied and a condition that cannot fail are
-- the same defect in different clothes.
--
-- Found by RUNNING THE SUITE, not by reading the code: `genericity` drives a
-- PESTLE workshop all the way to a report, and it went red on the create.
-- Nothing in Go or React referenced "approved" by then — the state name was
-- in a jsonb config value, which no grep for an identifier would have found.
--
-- THE KEY IS REMOVED RATHER THAN REWRITTEN TO 'submitted'. The requirement
-- means "the workshop has at least one theme", and that is what it should
-- say. Writing `submitted` would hardcode today's resting state into ten
-- config blobs and break again the day a state is added — the mistake the
-- weights package forbids for scale bounds, in a different column.
-- `unmetRequirements` reads an absent state as "anything not withdrawn" and
-- still honours an explicit one, so a methodology that genuinely wants drafts
-- only can still ask for them.

begin;

update public.methodology_stages ms
   set config = jsonb_set(
         ms.config,
         '{report_types}',
         (
           select jsonb_agg(
                    case
                      when rt ? 'requires'
                        then jsonb_set(rt, '{requires}', (
                               select coalesce(jsonb_agg(r - 'state'), '[]'::jsonb)
                                 from jsonb_array_elements(rt->'requires') r
                             ))
                      else rt
                    end
                    order by ord
                  )
             from jsonb_array_elements(ms.config->'report_types')
                  with ordinality as t(rt, ord)
         ))
 where ms.config ? 'report_types';

-- ------------------------------------------------------------- what must hold
do $$
declare
  n_state   bigint;
  n_types   bigint;
  n_reqs    bigint;
  offenders text;
begin
  -- 1. NO requirement anywhere still names a state.
  select count(*) into n_state
    from public.methodology_stages ms,
         jsonb_array_elements(ms.config->'report_types') rt,
         jsonb_array_elements(rt->'requires') r
   where ms.config ? 'report_types' and r ? 'state';
  if n_state > 0 then
    select string_agg(distinct m.key || '/' || (rt->>'key'), ', ')
      into offenders
      from public.methodology_stages ms
      join public.methodologies m on m.id = ms.methodology_id,
           jsonb_array_elements(ms.config->'report_types') rt,
           jsonb_array_elements(rt->'requires') r
     where ms.config ? 'report_types' and r ? 'state';
    raise exception '% requirement(s) still name a state (%) — no object can be '
      'approved now, so those report types could never be generated',
      n_state, offenders;
  end if;

  -- 2. AND THE REQUIREMENTS SURVIVED. An \`update\` whose jsonb surgery went
  --    wrong could just as easily have emptied `requires` or dropped
  --    `report_types` altogether, and the check above would have passed —
  --    an empty result is the answer you want and also what you get when
  --    there is nothing left to look at. So count what should still be there.
  select count(*) into n_types
    from public.methodology_stages ms,
         jsonb_array_elements(ms.config->'report_types') rt
   where ms.config ? 'report_types';
  select count(*) into n_reqs
    from public.methodology_stages ms,
         jsonb_array_elements(ms.config->'report_types') rt,
         jsonb_array_elements(rt->'requires') r
   where ms.config ? 'report_types';

  if n_types < 10 then
    raise exception 'only % report types survived, expected at least the 10 '
      'that were configured — the jsonb rewrite lost some', n_types;
  end if;
  if n_reqs < 12 then
    raise exception 'only % requirements survived across % report types, '
      'expected at least the 12 configured — the rewrite emptied some',
      n_reqs, n_types;
  end if;

  -- 3. And each surviving requirement still names a kind, which is the part
  --    that makes it mean anything at all.
  select count(*) into n_state
    from public.methodology_stages ms,
         jsonb_array_elements(ms.config->'report_types') rt,
         jsonb_array_elements(rt->'requires') r
   where ms.config ? 'report_types' and coalesce(r->>'kind', '') = '';
  if n_state > 0 then
    raise exception '% requirement(s) lost their "kind" in the rewrite', n_state;
  end if;

  raise notice 'report gates: % types, % requirements, none naming a state',
    n_types, n_reqs;
end $$;

commit;

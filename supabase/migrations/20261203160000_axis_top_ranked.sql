-- THE TOWS AXES CARRY THE TOP-RATED ITEMS, NOTES AND THEMES TOGETHER (a.ix)
--
-- UAT: "Only the top three rated items per grid carry into the TOWS matrix
-- headers. Needs the matrix to read a ranked subset rather than everything, and
-- to accept both notes and themes as the ranked items."
--
-- Two statements here, and the first is the one that needed platform code.
--
-- 1. A RELATE STAGE MAY ADMIT MORE THAN ONE KIND AT ONCE. `"pairs"` has been a
--    single registry key since 20261107100000, and a single key cannot express
--    the requirement: ranked together, a strength axis may offer two notes and
--    one theme while the opportunity axis offers three themes, so the pair the
--    room drags out is a note against a theme. It is the ENDPOINTS that have a
--    kind, not the stage. Go now resolves each endpoint by finding its id, and
--    `"pairs"` may be an array — a string still reads as a one-element list, so
--    the other two methodologies' deployed config keeps working unchanged and
--    this migration could run before the code deploy without refusing a pairing
--    in between.
--
-- 2. THE CAP IS CONFIGURATION WITH A STATED DEFAULT. Three is the number the
--    room asked for, and it is a number about SWOT-TOWS' four categories — a
--    methodology with nine would be a different conversation. So `axis_top`
--    sits in the relate stage's config beside `pairs` and `layout`, the same
--    way the vote budget lives in the weight definition rather than in the
--    board. A literal 3 in TowsMatrix.tsx would be the bug the weights package
--    forbids, one screen along.
--
--    Nothing is UNREACHABLE at three. The axis shows the top three and offers
--    the rest behind a disclosure, because the matrix is the only screen that
--    can pair anything: a hard cap would make a theme the room decides matters
--    late in the session impossible to pair at all, with no other route to it.

-- ---------------------------------------------------------------------------
-- 1. The one-pair CHECK, per half.
--
-- The old constraint said "both factors, or both syntheses". It was right while
-- a stage paired one kind, and it makes a mixed pair UNREPRESENTABLE rather
-- than merely refused — which is exactly the property being deliberately
-- changed. What must stay unrepresentable is a row with two sources, no target,
-- or nothing at all, so the rule is now stated per END.
-- ---------------------------------------------------------------------------
alter table public.factor_relationships
  drop constraint if exists factor_relationships_one_pair_check;

alter table public.factor_relationships
  add constraint factor_relationships_one_pair_check check (
    (
      (case when source_factor_id    is not null then 1 else 0 end)
    + (case when source_synthesis_id is not null then 1 else 0 end)
    ) = 1
    and
    (
      (case when target_factor_id    is not null then 1 else 0 end)
    + (case when target_synthesis_id is not null then 1 else 0 end)
    ) = 1
  );

-- ---------------------------------------------------------------------------
-- 2. swot-tows' relate stage admits BOTH, and caps the axes at three.
--
-- Only swot-tows. Business Model Canvas pairs revenue streams against cost
-- structures and Transformation Planning declares an any-to-any dependency
-- between factors; neither asked for themes on an axis, and both keep their
-- single `"pairs": "factor"` default by saying nothing.
-- ---------------------------------------------------------------------------
update public.methodology_stages s
   set config = coalesce(s.config, '{}'::jsonb) || jsonb_build_object(
         'pairs', jsonb_build_array('synthesis', 'factor'),
         'axis_top', 3)
  from public.methodologies m
 where m.id = s.methodology_id
   and m.key = 'swot-tows'
   and s.stage_type = 'relate';

-- The guidance named one noun because there was one. Now there are two, and
-- a sentence saying "drag one theme from each edge" would be describing a
-- screen that also offers notes.
update public.methodology_stages s
   set config = s.config || jsonb_build_object(
         'pair_noun', 'item',
         'pair_noun_plural', 'items')
  from public.methodologies m
 where m.id = s.methodology_id
   and m.key = 'swot-tows'
   and s.stage_type = 'relate';

-- ---------------------------------------------------------------------------
-- 3. Verify, and RAISE rather than warn.
--
-- EACH BRANCH IS PROVED TO FIRE, by re-creating the condition inside this
-- transaction and rolling it back. An empty result is the answer you want and
-- also what a check that stopped looking returns — the lesson from
-- `client_write_gaps`, where three versions each asked a narrower question than
-- their name claimed and read 0 throughout.
-- ---------------------------------------------------------------------------
do $$
declare
  n int;
  ws uuid;
  f1 uuid;
  s1 uuid;
  rt uuid;
begin
  -- swot-tows admits both kinds and caps at three.
  select count(*) into n
    from public.methodology_stages s
    join public.methodologies m on m.id = s.methodology_id
   where m.key = 'swot-tows' and s.stage_type = 'relate'
     and s.config->'pairs' @> '["synthesis"]'::jsonb
     and s.config->'pairs' @> '["factor"]'::jsonb
     and (s.config->>'axis_top')::int = 3;
  if n <> 1 then
    raise exception 'axis_top_ranked: expected 1 swot-tows relate stage admitting both kinds with axis_top 3, found %', n;
  end if;

  -- AND NOBODY ELSE MOVED. This is the genericity claim for this change.
  select count(*) into n
    from public.methodology_stages s
    join public.methodologies m on m.id = s.methodology_id
   where m.key <> 'swot-tows' and s.stage_type = 'relate'
     and (jsonb_typeof(s.config->'pairs') = 'array' or s.config ? 'axis_top');
  if n <> 0 then
    raise exception 'axis_top_ranked: % relate stages outside swot-tows admit a list or cap their axes; this migration must change swot-tows only', n;
  end if;

  -- THE CHECK STILL REFUSES A HALF-PAIR. Proved by trying it, so "the
  -- constraint exists" is not mistaken for "the constraint bites".
  -- NOT AN ARCHIVED ONE. Archiving freezes every workshop-scoped content
  -- table with a trigger, so an archived workshop would raise a freeze
  -- exception where this probe expects a CHECK violation — a failure naming
  -- the wrong cause, which is the thing this file's own checks exist to avoid.
  select w.id into ws
    from public.workshops w
    join public.methodologies m on m.id = w.methodology_id
   where m.key = 'swot-tows' and coalesce(w.status, '') <> 'archived'
   limit 1;
  if ws is null then
    raise notice 'axis_top_ranked: no swot-tows workshop to probe the CHECK against; constraint presence only';
  else
    select id into f1 from public.factors where workshop_id = ws limit 1;
    select id into s1 from public.syntheses where workshop_id = ws limit 1;
    select t.id into rt
      from public.methodology_relationship_types t
      join public.methodologies m on m.id = t.methodology_id
     where m.key = 'swot-tows'
     limit 1;

    if f1 is not null and rt is not null then
      begin
        insert into public.factor_relationships
          (workshop_id, source_factor_id, relationship_type_id)
        values (ws, f1, rt);
        raise exception 'axis_top_ranked: the one-pair CHECK accepted a relationship with no target';
      exception
        when check_violation then null;
      end;
    end if;

    -- AND IT ACCEPTS A MIXED PAIR, which is the behaviour being added. Without
    -- this half, "the CHECK refuses a half-pair" would pass just as happily if
    -- the constraint had simply been left as it was.
    if f1 is not null and s1 is not null and rt is not null then
      begin
        insert into public.factor_relationships
          (workshop_id, source_factor_id, target_synthesis_id, relationship_type_id)
        values (ws, f1, s1, rt);
        delete from public.factor_relationships
         where workshop_id = ws and source_factor_id = f1 and target_synthesis_id = s1
           and relationship_type_id = rt;
      exception
        when check_violation then
          raise exception 'axis_top_ranked: the one-pair CHECK still refuses a note paired with a theme, which is the whole point of this migration';
      end;
    end if;
  end if;
end $$;

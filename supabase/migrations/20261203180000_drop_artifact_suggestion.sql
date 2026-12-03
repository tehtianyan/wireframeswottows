-- "GENERATE ARTIFACT SUGGESTIONS" IS REMOVED (UAT b.ii)
--
-- The room writes its own notes. An assistant offering notes to add during
-- capture answers a question nobody in the room asked, and the one thing the
-- assistant genuinely earns on that board — tidying up what the room DID write
-- — is Deduplicate and Fix, which stays.
--
-- ONE ROW OF CONFIGURATION, FOR ONE METHODOLOGY. `methodology_ai_prompts` is
-- per methodology, so this removes the capture function from SWOT-TOWS and
-- leaves the other seven exactly as they are — PESTLE still offers it on all
-- six of its capture stages. That is the genericity claim: "remove a function"
-- is a delete, not a code change, and it does not reach another methodology.
--
-- THE SUITE HAD TO MOVE FIRST, and it did (tests/suites/ai.js in this same
-- commit). It asserted `artifact_suggestion` is offered on a capture stage by
-- NAME, so this delete would have failed a test that was really checking one
-- row's existence — the trap `cleanup_plan_test.go` fell into with 120 and
-- `reporting.js` with "nine sections". It now asserts the relationship (a
-- stage-scoped function appears on a stage of its own stage_type and no other)
-- and FINDS a suggestions function to govern instead of naming one.
--
-- NOTHING ELSE POINTS AT IT. Checked before deleting rather than relied on:
-- `ai_outputs.output_type` is the function key as free text with no FK, so
-- existing outputs keep their record of what produced them — deleting the
-- prompt withdraws the OFFER and does not rewrite the trail. The capture
-- board's sparkle button asks `GET /ai` what is available before it renders,
-- so it disappears on its own; it is not gated on a function key anywhere.

do $$
declare
  n int;
begin
  select count(*) into n
    from public.methodology_ai_prompts p
    join public.methodologies m on m.id = p.methodology_id
   where m.key = 'swot-tows' and p.function_key = 'artifact_suggestion';
  if n = 0 then
    raise notice 'drop_artifact_suggestion: already absent from swot-tows';
  end if;
end $$;

delete from public.methodology_ai_prompts p
 using public.methodologies m
 where m.id = p.methodology_id
   and m.key = 'swot-tows'
   and p.function_key = 'artifact_suggestion';

-- ---------------------------------------------------------------------------
-- Verify. BOTH HALVES, because "gone from swot-tows" alone would pass just as
-- happily if the delete had taken every methodology's row with it.
-- ---------------------------------------------------------------------------
do $$
declare
  n int;
begin
  select count(*) into n
    from public.methodology_ai_prompts p
    join public.methodologies m on m.id = p.methodology_id
   where m.key = 'swot-tows' and p.function_key = 'artifact_suggestion';
  if n <> 0 then
    raise exception 'drop_artifact_suggestion: % swot-tows rows survived', n;
  end if;

  select count(*) into n
    from public.methodology_ai_prompts p
    join public.methodologies m on m.id = p.methodology_id
   where m.key <> 'swot-tows' and p.function_key = 'artifact_suggestion';
  if n = 0 then
    raise exception 'drop_artifact_suggestion: the other methodologies lost artifact_suggestion too; this is swot-tows config only';
  end if;

  -- AND SWOT-TOWS STILL HAS ITS CAPTURE-STAGE TIDY-UP. The point of the change
  -- is that one of the two capture functions goes and the useful one stays; if
  -- both went, the capture board would offer no assistant at all and nobody
  -- asked for that.
  select count(*) into n
    from public.methodology_ai_prompts p
    join public.methodologies m on m.id = p.methodology_id
   where m.key = 'swot-tows' and p.stage_type = 'capture'
     and p.output_kind = 'changeset';
  if n <> 1 then
    raise exception 'drop_artifact_suggestion: expected swot-tows to keep exactly 1 capture changeset prompt (Deduplicate and Fix), found %', n;
  end if;
end $$;

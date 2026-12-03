-- PARTICIPANTS SEE THEMES, AND DO NOT MAKE THEM (UAT b.v)
--
-- "Participants no longer create themes, and no longer see themes or voting.
--  This reverses a decision taken on 6 November, when participants were
--  deliberately given the grouping gesture, so it is a change of direction
--  rather than a fix — worth confirming before it is built."
--
-- Confirmed, and built as confirmed: themes are READ-ONLY for a participant.
-- They see the synthesis without doing it. Voting is NOT withdrawn — b.vii in
-- the same round says "participants vote; the facilitator may and need not" —
-- so what moves here is the three things done TO a theme: creating one,
-- renaming it, and rating it. The first two are `objects.Kind.Contributors()`
-- in Go. The third is this file.
--
-- WHO RATES A THEME NOW, AND WHY SOMEBODY MUST.
--
-- `theme_priority` was PARTICIPANTS ONLY, by a deliberate separation of duties:
-- the facilitator decides when rating stops, so their own rating averaged in
-- would quietly carry more weight than anybody else's. That reasoning is sound
-- and it is now unreachable — if participants do not rate, a participants-only
-- weight is a control with no holder, which is this codebase's recurring defect
-- shape: a field nothing reads, a guard that cannot fire, `scope='object'` with
-- an empty `applies_to`.
--
-- So the rating moves to the facilitator and the analyst. Two consequences,
-- both stated rather than discovered later:
--   * it REVERSES the 6 November separation of duties, on the same instruction
--     that reversed the grouping gesture. The rating is now the people running
--     the analysis judging it, which is what §3.17 says about every other
--     analysis object;
--   * `per_participant` and `mean` are UNCHANGED, so ratings already recorded
--     keep meaning exactly what they meant. Switching to `single`/latest-wins
--     would have silently reinterpreted a mean of several people as one
--     person's number — rewriting history to fit a new rule.
--
-- Nothing else about the weight moves: the scale is still 1-5, the screen still
-- shows the average AND how many people rated, and `WeightControl` still reads
-- the bounds from here rather than assuming them.
--
-- Porter's Five Forces has rated a synthesis since 2026-09-20 with a different
-- shape — one agreed value, latest wins, facilitator and analyst. It is
-- untouched, and the verification below asks about `theme_priority`
-- specifically rather than "no other methodology has a synthesis weight",
-- because the first version of 20261106100000's own check made exactly that
-- mistake and raised on Porter's.

update public.methodology_weights mw
   set allowed_roles = array['facilitator', 'analyst'],
       guidance_text =
         'Rate how much this theme matters to the objective, 1 (least) to 5 (most). '
         || 'Each rating counts once; the group sees the average and how many people rated.'
  from public.methodologies m
 where m.id = mw.methodology_id
   and m.key = 'swot-tows'
   and mw.key = 'theme_priority';

do $$
declare
  n int;
  txt text;
begin
  select count(*) into n
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where m.key = 'swot-tows' and mw.key = 'theme_priority'
     and mw.allowed_roles @> array['facilitator', 'analyst']
     and not (mw.allowed_roles @> array['participant']);
  if n <> 1 then
    raise exception 'themes_read_only: expected theme_priority to be facilitator+analyst and not participant, matched %', n;
  end if;

  -- THE SHAPE IS UNCHANGED, which is what makes existing ratings still mean
  -- what they meant. Asserted, because the tempting version of this migration
  -- also switched to `single` and would have rewritten their meaning in
  -- passing.
  select count(*) into n
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where m.key = 'swot-tows' and mw.key = 'theme_priority'
     and mw.per_participant and mw.aggregate = 'mean'
     and mw.scale_min = 1 and mw.scale_max = 5;
  if n <> 1 then
    raise exception 'themes_read_only: theme_priority''s scale or aggregation moved; existing ratings would change meaning';
  end if;

  -- The guidance no longer promises everybody a rating they cannot give.
  select mw.guidance_text into txt
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where m.key = 'swot-tows' and mw.key = 'theme_priority';
  if strpos(coalesce(txt, ''), 'Everyone') > 0 then
    raise exception 'themes_read_only: theme_priority still tells everyone their rating counts';
  end if;

  -- PORTER'S IS UNTOUCHED. Phrased about the specific key, not about synthesis
  -- weights in general — see the note above.
  select count(*) into n
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where m.key <> 'swot-tows' and mw.key = 'theme_priority';
  if n <> 0 then
    raise exception 'themes_read_only: theme_priority exists outside swot-tows (%), which this migration did not expect', n;
  end if;
end $$;

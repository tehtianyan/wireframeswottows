-- ============================================================================
-- THE 1-5 THEME RATING IS REMOVED; A THEME'S PRIORITY IS ITS NOTES' VOTES
-- (UAT 2026-12-06, item 8)
-- ============================================================================
--
-- "The Theme Priority of 1-5 range should be removed altogether (not just from
-- the Facilitator's view). Instead, the platform prioritizes based on the total
-- votes of the post-it notes within the Theme."
--
-- WHY THIS IS RIGHT AND NOT MERELY ASKED FOR. There were TWO priority signals
-- over ONE decision, on one screen, with no stated rule for which won when they
-- disagreed: the room allocated its vote budget to notes, and then rated the
-- themes those same notes sit in. A theme of three heavily-voted notes could
-- therefore rank below a theme nobody had voted on that one person had rated 5.
-- The TOWS matrix had already resolved it in favour of the votes — 20261203160000
-- made a theme's axis score the SUM of its notes' votes, for the reason stated
-- there — so the board was disagreeing with the screen the room takes its
-- pairings to. This makes one signal of it.
--
-- IT IS CONFIGURATION ONLY, which is the engine's claim holding again: no Go,
-- no schema, no new table. Two statements — the definition goes, and the
-- synthesize stage stops declaring it.
--
-- ------------------------------------------------------------
-- WHAT IS DELIBERATELY NOT TOUCHED
-- ------------------------------------------------------------
--
--  * PORTER'S FIVE FORCES' `intensity`. It has rated a synthesis since
--    2026-09-20 with a different shape entirely — one agreed value, latest
--    wins, facilitator and analyst — and nobody asked for that to change. Two
--    unlike weights on one object kind is the engine being general, and the
--    verification below asserts it SURVIVES rather than merely not raising.
--    20261106100000's own first verification made the opposite mistake, reading
--    `intensity` as a leak of `theme_priority`; this one names the key.
--
--  * The `weights` ROWS anybody already recorded. They are left in place, not
--    deleted. With no definition they are inert — `pkg/weights` builds its
--    query from the DEFINITIONS (`wt.weight_key = any($3)`), so an orphaned
--    value row is never read, never aggregated and never shown. Deleting them
--    would destroy what the room did on the chance that a later methodology
--    revives the key, and "inert" is recoverable where "deleted" is not. The
--    same reasoning as leaving `public.votes` holding its rows after the weights
--    migration, and as archiving rather than deleting a merged duplicate.
--
--  * `methodology_weights.aggregate = 'mean'` and the `single` constraint type
--    stay in their CHECKs. They are platform vocabulary, and the Five Forces
--    rating uses `latest`/`single` while Transformation uses `mean`. Removing a
--    value because its last SWOT-TOWS user went would be narrowing the engine
--    to today's config.
--
-- ------------------------------------------------------------
-- 1. The synthesize stage stops declaring the weight
-- ------------------------------------------------------------
--
-- THIS GOES FIRST, AND THE ORDER MATTERS. `src/lib/stages.ts` reads the
-- declaration and the client resolves each declared key against the
-- definitions; a stage still declaring a key with no definition behind it is
-- the "rendered and wired to nothing" shape this codebase keeps removing.
-- Dropping the definition first would leave that state in the database for the
-- length of this transaction, and — more to the point — for the length of the
-- deploy if the second statement failed.
--
-- `- 'weights'` removes the KEY rather than setting it to `[]`. An empty array
-- is a declaration that the stage has no weights, which is true but says it the
-- long way: every other methodology's synthesize stage simply has no `weights`
-- key, and `synthesisWeightKeys` already reads absent as none. One
-- representation of "nothing to declare".

update public.methodology_stages ms
   set config = ms.config - 'weights'
 where ms.key = 'theme_generation'
   and ms.methodology_id = (select id from public.methodologies where key = 'swot-tows')
   and ms.config ? 'weights';

-- ------------------------------------------------------------
-- 2. The definition goes
-- ------------------------------------------------------------
--
-- Scoped to swot-tows by id, not by key alone: `theme_priority` has never
-- existed anywhere else (20261203170000 asserts that), and a bare
-- `where key = 'theme_priority'` would quietly become a cross-methodology
-- delete the day somebody seeded it elsewhere.

delete from public.methodology_weights mw
 where mw.key = 'theme_priority'
   and mw.methodology_id = (select id from public.methodologies where key = 'swot-tows');

-- ------------------------------------------------------------
-- 3. Verification — each branch proves the thing it claims
-- ------------------------------------------------------------
--
-- Every check below is phrased so that it can FAIL. A migration whose
-- verification reads "nothing unexpected found" is indistinguishable from one
-- whose verification stopped looking — the lesson `client_write_gaps` taught
-- three times over — so the two POSITIVE assertions (Five Forces keeps its
-- rating; the notes' vote weight that replaces this one still exists) matter
-- more here than the two absences.

do $$
declare
  n int;
begin
  -- (a) The definition is gone.
  select count(*) into n
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where mw.key = 'theme_priority';
  if n <> 0 then
    raise exception 'theme_priority still defined (% rows)', n;
  end if;

  -- (b) No stage declares it any more. Asked of EVERY methodology's config, not
  -- just of theme_generation: the declaration is a jsonb array anywhere in a
  -- stage's config, and a copy on another stage would render a control with no
  -- definition behind it.
  select count(*) into n
    from public.methodology_stages ms
   where ms.config -> 'weights' @> '["theme_priority"]'::jsonb;
  if n <> 0 then
    raise exception 'theme_priority is still declared by % stage(s)', n;
  end if;

  -- (c) FIVE FORCES KEEPS ITS SYNTHESIS RATING. This is the assertion that
  -- would catch an over-broad delete, and it has to be positive: a check that
  -- only asked "did theme_priority go?" would pass just as happily if every
  -- synthesis weight in the database had gone with it.
  select count(*) into n
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where m.key = 'five-forces'
     and mw.applies_to = 'synthesis';
  if n < 1 then
    raise exception
      'a synthesis weight outside swot-tows was removed with theme_priority (five forces has % left)', n;
  end if;

  -- (d) THE SIGNAL THAT REPLACES IT EXISTS. The board now ranks a theme by the
  -- sum of its notes' votes, found by SHAPE — a factor weight with a budget —
  -- so if that weight were absent, item 8 would have removed one priority
  -- signal and left none, and the theme header would silently fall back to
  -- counting notes, which is the defect item 5 was about.
  select count(*) into n
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where m.key = 'swot-tows'
     and mw.applies_to = 'factor'
     and mw.constraint_type = 'budget';
  if n < 1 then
    raise exception
      'swot-tows has no budgeted factor weight, so a theme has nothing to be ranked by';
  end if;

  -- (e) Any ratings already recorded are still THERE and now inert. Reported
  -- rather than asserted: zero is the normal answer on a fresh database and a
  -- positive number is the normal answer on one somebody has used, so neither
  -- is a failure — but the number belongs in the deploy log, because it is what
  -- somebody would have to go looking for if the decision is ever reversed.
  select count(*) into n from public.weights where weight_key = 'theme_priority';
  raise notice
    'theme_priority: % value row(s) kept and now unread (no definition resolves the key)', n;
end $$;

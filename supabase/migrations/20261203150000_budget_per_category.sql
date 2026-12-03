-- FIVE VOTES PER QUADRANT, AND A BUDGET A FACILITATOR CAN CHANGE MID-SESSION
-- (UAT b.vii, 2026-12-03).
--
-- Two things change and they are independent, which is why they are separate
-- columns rather than one cleverer one.
--
-- 1. WHAT THE BUDGET IS COUNTED OVER. `constraint_total` has always been one
--    pool for the whole workshop: SWOT-TOWS's 20 could all be spent on
--    strengths. UAT asked for five per quadrant, which is not a smaller number
--    — it is a different question. `constraint_scope` says which, and it is
--    CONFIG rather than a rule in Go, because a methodology that wants one
--    pool must keep it: PESTLE's six stay workshop-wide, and that is what
--    `genericity.js` will go on proving.
--
--    SWOT-TOWS's total goes 20 -> 5. Four categories times five is the same
--    twenty votes, so nobody gets more or fewer; what they lose is the ability
--    to put all of them in one panel, which is the point of the request.
--
-- 2. WHO MAY SET IT, AND WHERE IT LIVES. A per-workshop override already
--    existed — `workshops.votes_per_participant` — and it had two faults the
--    rest of this schema does not tolerate. It is a column named after ONE
--    methodology's vocabulary, and the Go that reads it matches on the literal
--    weight key `'vote'`:
--
--        for i := range out { if out[i].Key == "vote" { ... } }
--
--    which is precisely the hardcoded methodology knowledge the weights
--    package forbids everywhere else ("a literal 'vote' in the board would be
--    the same bug"). A methodology that wanted a per-workshop override on any
--    other weight could not have one.
--
--    `workshop_weight_budgets` is keyed on (workshop_id, weight_key), so it
--    serves any weight of any methodology and names none of them.
--
-- THE OLD COLUMN IS KEPT AND STOPS BEING READ. It is still returned by
-- `GET /workshops/{id}` and the overview still prints it, and existing values
-- are copied into the new table below so no workshop silently loses a budget
-- somebody set. Dropping it is a later migration once nothing reports it.

begin;

-- ------------------------------------------------- 1. the scope of a budget
alter table public.methodology_weights
  add column if not exists constraint_scope text not null default 'workshop';

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'methodology_weights_constraint_scope_check') then
    alter table public.methodology_weights
      add constraint methodology_weights_constraint_scope_check
      check (constraint_scope in ('workshop', 'category'));
  end if;
end $$;

comment on column public.methodology_weights.constraint_scope is
  'What a budget is counted over: one pool for the workshop, or one per factor '
  'category. Only meaningful when constraint_type = ''budget''.';

-- ------------------------------------------- 2. the per-workshop override
create table if not exists public.workshop_weight_budgets (
  workshop_id     uuid        not null references public.workshops(id) on delete cascade,
  weight_key      text        not null,
  constraint_total numeric    not null check (constraint_total > 0),
  updated_by      uuid        references public.profiles(id),
  updated_at      timestamptz not null default now(),
  primary key (workshop_id, weight_key)
);

-- RLS ON, NO POLICIES, NO GRANTS — the rule this schema settled on 2026-12-01.
-- Go connects as `postgres` (rolbypassrls) and is the trust boundary; zero
-- policies denies every browser client and costs Go nothing. `rls_coverage_gaps`
-- would flag this table on the next run if the line were missing.
alter table public.workshop_weight_budgets enable row level security;
revoke all on public.workshop_weight_budgets from anon, authenticated;

comment on table public.workshop_weight_budgets is
  'Per-workshop override of a weight''s budget, set by a facilitator during a '
  'session. Replaces workshops.votes_per_participant, which named one '
  'methodology''s vocabulary and was matched on the literal key ''vote''.';

-- Carry across anything already set, so no workshop loses a budget a
-- facilitator chose. Only where the methodology actually declares a budgeted
-- `vote` weight — the column exists on every workshop and means nothing to a
-- methodology without one.
insert into public.workshop_weight_budgets (workshop_id, weight_key, constraint_total)
select w.id, mw.key, w.votes_per_participant
  from public.workshops w
  join public.methodology_weights mw
    on mw.methodology_id = w.methodology_id
   and mw.key = 'vote'
   and mw.constraint_type = 'budget'
 where coalesce(w.votes_per_participant, 0) > 0
on conflict (workshop_id, weight_key) do nothing;

-- --------------------------------------------------- 3. SWOT-TOWS's own vote
update public.methodology_weights mw
   set constraint_scope = 'category',
       constraint_total = 5
  from public.methodologies m
 where m.id = mw.methodology_id
   and m.key = 'swot-tows'
   and mw.key = 'vote';

-- A workshop that had carried the old 20 as an explicit override would now be
-- holding a per-CATEGORY budget of 20, which is four times what anybody meant.
-- The override's units changed with the scope, so the carried-over rows for
-- this one weight are divided by the category count rather than kept.
update public.workshop_weight_budgets b
   set constraint_total = greatest(1, round(b.constraint_total / cats.n))
  from public.workshops w
  join public.methodologies m on m.id = w.methodology_id
  join lateral (
         select count(*)::numeric as n
           from public.methodology_factor_categories c
          where c.methodology_id = m.id
       ) cats on true
 where b.workshop_id = w.id
   and b.weight_key = 'vote'
   and m.key = 'swot-tows'
   and cats.n > 0;

-- ------------------------------------------------------------- what must hold
do $$
declare
  n         bigint;
  total     numeric;
  scope     text;
  pestle_t  numeric;
  pestle_s  text;
begin
  -- 1. SWOT-TOWS votes are five, per category.
  select mw.constraint_total, mw.constraint_scope into total, scope
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where m.key = 'swot-tows' and mw.key = 'vote';
  if total is distinct from 5 or scope is distinct from 'category' then
    raise exception 'SWOT-TOWS vote is % per %, expected 5 per category', total, scope;
  end if;

  -- 2. AND NO OTHER METHODOLOGY MOVED. This is the check that matters: the
  --    scope is configuration, so a methodology that wants one pool must keep
  --    it. PESTLE's six workshop-wide votes are the live proof.
  select mw.constraint_total, mw.constraint_scope into pestle_t, pestle_s
    from public.methodology_weights mw
    join public.methodologies m on m.id = mw.methodology_id
   where m.key = 'pestle' and mw.key = 'vote';
  if pestle_t is distinct from 6 or pestle_s is distinct from 'workshop' then
    raise exception 'PESTLE vote became % per % — the scope is config, and '
      'changing one methodology must not change another', pestle_t, pestle_s;
  end if;

  select count(*) into n from public.methodology_weights
   where constraint_scope not in ('workshop', 'category');
  if n > 0 then
    raise exception '% weight(s) carry an unknown constraint_scope', n;
  end if;

  -- 3. THE NEW CHECK ACTUALLY FIRES. A column added with a default and a
  --    constraint nobody tested is a constraint nobody has.
  begin
    update public.methodology_weights set constraint_scope = 'per_moon'
     where key = 'vote';
    raise exception 'the constraint_scope CHECK did not fire';
  exception
    when check_violation then null;
  end;

  -- 4. The override table is secured, and is reachable from Go only.
  select count(*) into n
    from pg_class where relname = 'workshop_weight_budgets'
     and relnamespace = 'public'::regnamespace and relrowsecurity;
  if n <> 1 then
    raise exception 'workshop_weight_budgets does not have RLS enabled';
  end if;
  select count(*) into n from pg_policies
   where schemaname = 'public' and tablename = 'workshop_weight_budgets';
  if n <> 0 then
    raise exception 'workshop_weight_budgets has % polic(ies) — it should have '
      'none, so every browser client is denied and Go is the only writer', n;
  end if;

  raise notice 'budgets: SWOT-TOWS 5 per category, PESTLE 6 per workshop, '
    '% override row(s) carried across',
    (select count(*) from public.workshop_weight_budgets);
end $$;

commit;

-- APPROVAL IS REMOVED FROM ALL FIVE OBJECT KINDS, AND FROM FACTORS (UAT a.iv).
--
-- The Review Board goes and nothing replaces it as a content gate. The user was
-- asked directly whether this should stop at notes or go the whole way, and
-- chose the whole way, having been told what it costs: the executive dashboard,
-- knowledge promotion, the report's item selection and the health score all key
-- off `approved` today, and all four must now show everything not archived.
--
-- PUBLISHING A REPORT BECOMES THE ONLY GATE. That is why `public.reports` is
-- DELIBERATELY NOT TOUCHED here: it keeps its own lifecycle, publishing is
-- already facilitator-only, and it already writes an immutable snapshot. The
-- gate did not have to be invented — it just becomes the only one.
--
-- THE NEW VOCABULARY IS draft | submitted | archived.
--   approved -> submitted   an item is simply present; nothing blesses it
--   rejected -> archived    it was unwanted, and archiving is how this schema
--                           already keeps something out of sight without
--                           destroying it
--
-- `archived` MUST SURVIVE. Deduplicate and Fix folds a duplicate into it, and
-- that is the whole reason a merge is undoable rather than destructive. A
-- migration that collapsed every state into one would silently turn the undo
-- into a resurrection.
--
-- THE reviewed_by / reviewed_at / review_note COLUMNS ARE KEPT. They are a real
-- historical record of decisions people actually made, and dropping them would
-- destroy that to tidy away three columns. Nothing writes them after this; the
-- handlers stop setting them in the same change.

begin;

-- ---------------------------------------------------------------- the rewrite
--
-- Driven from a list rather than written out six times: six near-identical
-- blocks is six places for one of them to be missed, which is exactly how
-- `workspace_members` kept the policies that `workshop_members` had closed.
do $$
declare
  t text;
  kinds text[] := array[
    'factors', 'syntheses', 'factor_relationships',
    'initiatives', 'insights', 'recommendations'
  ];
  moved bigint;
  total bigint := 0;
begin
  foreach t in array kinds loop
    -- AN ARCHIVED WORKSHOP'S ROWS ARE MIGRATED TOO, so the freeze trigger has
    -- to stand aside for this loop.
    --
    -- `refuse_if_workshop_archived` is a PRODUCT rule — nobody may change an
    -- archived workshop's content — and relabelling a state value to match a
    -- new CHECK is not that. It is also not optional: the constraint added
    -- three statements below admits only draft/submitted/archived, so a row
    -- left at 'approved' because its workshop is frozen would make the whole
    -- migration fail with a constraint error about data it was not allowed to
    -- fix. Production had archived workshops and dev had none, which is why
    -- this surfaced only on the real deploy.
    --
    -- Transactional: this file runs in its own transaction, so if anything
    -- below raises, the DISABLE rolls back with everything else and the freeze
    -- is never left off.
    execute format('alter table public.%I disable trigger %I', t, t || '_not_archived');

    -- The attribution check refers to approved/rejected, so it has to go before
    -- those values do.
    execute format(
      'alter table public.%I drop constraint if exists %I',
      t, t || '_review_attribution_check');
    -- initiatives spells its one differently. Named explicitly rather than
    -- guessed at, and `if exists` makes the extra attempt harmless.
    execute format(
      'alter table public.%I drop constraint if exists %I',
      t, t || '_reviewed_attribution_check');

    execute format(
      'alter table public.%I drop constraint if exists %I',
      t, t || '_state_check');

    execute format($f$
      update public.%I
         set state = case state
                       when 'approved' then 'submitted'
                       when 'rejected' then 'archived'
                       else state
                     end
       where state in ('approved', 'rejected')$f$, t);
    get diagnostics moved = row_count;
    total := total + moved;
    raise notice 'relabelled % row(s) in public.%', moved, t;

    execute format($f$
      alter table public.%I add constraint %I
        check (state in ('draft', 'submitted', 'archived'))$f$,
      t, t || '_state_check');

    execute format('alter table public.%I enable trigger %I', t, t || '_not_archived');
  end loop;

  raise notice 'approval removed from % object row(s) in total', total;
end $$;

-- THE FREEZE IS BACK ON, ASSERTED RATHER THAN ASSUMED.
--
-- A migration that turns a guard off and forgets to turn it on leaves an
-- archived workshop writable for ever, silently — which is the shape of a
-- revocation that does not revoke, and this schema has shipped that twice.
-- `tgenabled = 'O'` is the default "fires on origin"; 'D' is disabled.
do $$
declare
  n int;
begin
  select count(*) into n
    from pg_trigger g
    join pg_class c on c.oid = g.tgrelid
    join pg_namespace ns on ns.oid = c.relnamespace
   where ns.nspname = 'public'
     and g.tgname = c.relname || '_not_archived'
     and g.tgenabled = 'D';
  if n > 0 then
    raise exception 'approval_removed: % archive-freeze trigger(s) were left disabled', n;
  end if;
end $$;

-- ------------------------------------------------------------- what must hold
--
-- EACH ASSERTION PROVES ITS OWN BRANCH FIRES, rather than trusting that the
-- loop above did what it says. An empty result is the answer we want AND what a
-- query that stopped looking returns, so the second block deliberately attempts
-- a write the new constraint must refuse.
do $$
declare
  t text;
  kinds text[] := array[
    'factors', 'syntheses', 'factor_relationships',
    'initiatives', 'insights', 'recommendations'
  ];
  n bigint;
  refused boolean;
begin
  -- 1. No row anywhere is still carrying a removed state.
  foreach t in array kinds loop
    execute format(
      'select count(*) from public.%I where state in (''approved'', ''rejected'')', t)
      into n;
    if n > 0 then
      raise exception '% still has % row(s) in a removed state', t, n;
    end if;

    -- 2. And the new CHECK actually refuses one. Done inside a savepoint so the
    --    deliberate failure does not take the migration down with it.
    refused := false;
    begin
      execute format(
        'update public.%I set state = ''approved'' where id = (select id from public.%I limit 1)',
        t, t);
      -- A table with no rows updates nothing and raises nothing; that is not a
      -- broken constraint, so only treat it as a failure when a row existed.
      execute format('select count(*) from public.%I', t) into n;
      if n > 0 then
        raise exception 'the new state CHECK on % did NOT refuse ''approved'' — '
          'a constraint that cannot fire looks exactly like a clean table', t;
      end if;
      refused := true;  -- nothing to test against
    exception
      when check_violation then
        refused := true;
    end;
    if not refused then
      raise exception 'no verdict on %''s state CHECK', t;
    end if;
  end loop;

  -- 3. Reports are untouched: publishing is now the only gate, so its own
  --    vocabulary must still be there to be the gate.
  select count(*) into n
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace ns on ns.oid = rel.relnamespace
  where ns.nspname = 'public' and rel.relname = 'reports'
    and con.conname = 'reports_state_check'
    and pg_get_constraintdef(con.oid) like '%published%';
  if n <> 1 then
    raise exception 'reports lost its own lifecycle — publishing is the only '
      'remaining gate and it must keep working';
  end if;

  raise notice 'approval removal verified on all six tables; reports untouched';
end $$;

commit;

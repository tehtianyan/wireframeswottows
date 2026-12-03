-- THE PROMPTS STILL ASKED THE MODEL ABOUT A GATE THAT NO LONGER EXISTS.
--
-- Removing approval (20261203100000) changed the DATA the assistant is given.
-- Four prompt families were written against the old shape and would now be
-- wrong in two different ways, neither of which produces an error:
--
--  1. `workshop_summary` (8 rows) says "Use the supplied ... review queues"
--     and then, in bold, "awaiting_review is the ONLY authority on what is
--     waiting for a decision". That field is GONE from the context
--     (pkg/handlers/workshop_standing.go), so the prompt now names a key the
--     model will never see. A model told to rely on an absent authority does
--     not report an absence — it infers the queue from the factor and theme
--     lists instead, which is exactly the double-count that paragraph was
--     added to stop. The sentence policing a bug would have caused it.
--
--  2. `insight_generation`, `recommendation_generation` and
--     `executive_summary_generation` (23 rows between them) say they work
--     "from the supplied APPROVED syntheses / insights / themes". Nothing is
--     approved any more, and the context now carries everything the room
--     stands behind. At best the adjective is noise; at worst the model
--     reasons that it has been given no approved material and says so, or
--     hedges every finding. Either way a paid call returns something worse
--     than it needs to, and no assertion in the suite would notice: every
--     response is still valid JSON matching its schema.
--
-- THE SEED FUNCTION NEEDS NO CHANGE, which is worth stating because it is the
-- obvious second place to look. `seed_methodology_ai_prompts(key)` copies
-- SWOT-TOWS's ROWS rather than carrying its own literals, so fixing the rows
-- fixes the eight methodologies configured today AND the ninth somebody seeds
-- tomorrow. (Checked against pg_get_functiondef, not assumed.)
--
-- EDITED BY SUBSTITUTION, AND EVERY SUBSTITUTION IS COUNTED. A prompt is
-- content somebody may have tuned, so this changes the sentences that are now
-- false and leaves the rest alone rather than overwriting the templates
-- wholesale. The checks at the end compare what was changed against what was
-- found, and RAISE on a mismatch — a migration that reports success while
-- silently matching nothing is the failure this schema has had before.

begin;

-- ---------------------------------------------------------------- 1. summary
--
-- `outstanding` keeps its other two sources (actions with no owner, stages
-- with nothing in them), so the field survives — only the review clause and
-- the authority paragraph go.
with edited as (
  update public.methodology_ai_prompts set prompt_template =
    replace(
      replace(
        replace(prompt_template,
          'Use the supplied stage progress, review queues, themes, actions, owners and delivery states.',
          'Use the supplied stage progress, themes, actions, owners and delivery states.'),
        '- outstanding: the things that are genuinely waiting on somebody — items submitted and not yet reviewed, actions with no owner, stages with nothing in them.',
        '- outstanding: the things that are genuinely waiting on somebody — actions with no owner, stages with nothing in them, work nobody has picked up.'),
      E'awaiting_review is the ONLY authority on what is waiting for a decision: it counts each item once, by kind. Do not count the same submissions again from the factor or theme lists — "2 strengths waiting" and "2 notes waiting" are the same two items, and a facilitator reading both would think there were four.\n\n',
      E'Nothing in this product is held for sign-off: there is no review queue, and no item waits for a decision on its wording. So never describe anything as awaiting review, pending sign-off, or needing to be cleared before it counts. What is genuinely outstanding is work with nobody on it — an action with no owner, a stage the room has not opened, a theme nobody has rated. And count each thing ONCE: "2 strengths" and "2 notes" can be the same two items, and a facilitator reading both would think there were four.\n\n')
    where function_key = 'workshop_summary'
  returning id, prompt_template
)
select count(*) as summary_rows_touched from edited;

-- -------------------------------------------------- 2. the three generators
update public.methodology_ai_prompts
   set prompt_template = replace(prompt_template,
         'from the supplied approved syntheses and factor relationships',
         'from the supplied syntheses and factor relationships')
 where function_key = 'insight_generation';

update public.methodology_ai_prompts
   set prompt_template = replace(prompt_template,
         'from the supplied approved insights',
         'from the supplied insights')
 where function_key = 'recommendation_generation';

update public.methodology_ai_prompts
   set prompt_template = replace(prompt_template,
         'approved themes, insights, and recommendations',
         'themes, insights, and recommendations')
 where function_key = 'executive_summary_generation';

-- ------------------------------------------------------------- what must hold
do $$
declare
  n_queue      bigint;
  n_approve    bigint;
  n_summary    bigint;
  n_guidance   bigint;
  offenders    text;
begin
  -- 1. NOTHING names the removed context key any more.
  --
  --    `strpos`, NOT `like '%awaiting_review%'`, AND THIS COST A ROUND TRIP.
  --    `_` is a single-character WILDCARD in LIKE, so that pattern also
  --    matches the plain English "awaiting review" — which the replacement
  --    guidance says, since telling the model not to use the phrase requires
  --    writing it. So the check failed on text it had just correctly written,
  --    reported eight prompts still naming a context key none of them
  --    mentioned, and rolled the whole migration back. The updates had worked
  --    on the first attempt.
  --
  --    Worth keeping as a note rather than just a fix: a check that fails for
  --    the wrong reason is the same defect as one that passes for the wrong
  --    reason, and only luckier. The error named a cause that was not true,
  --    which is the thing `explainMailFailure` was fixed for.
  select count(*) into n_queue from public.methodology_ai_prompts
   where strpos(prompt_template, 'awaiting_review') > 0;
  if n_queue > 0 then
    select string_agg(m.key || '/' || p.function_key, ', ')
      into offenders
      from public.methodology_ai_prompts p
      join public.methodologies m on m.id = p.methodology_id
     where strpos(p.prompt_template, 'awaiting_review') > 0;
    raise exception 'awaiting_review is still named by % prompt(s) (%) but the '
      'context no longer carries it — the model would infer the queue instead',
      n_queue, offenders;
  end if;

  -- 2. NO prompt still tells the model its input is approved.
  --
  --    Asked as "approv" rather than as the three exact phrases, so a fourth
  --    prompt that mentions approval in wording this migration never saw is
  --    caught here instead of at the next release. This is the check being
  --    broader than the edits on purpose.
  --
  --    THE REPLACEMENT GUIDANCE WAS WORDED TO SATISFY IT rather than the
  --    check narrowed to admit the guidance. The first draft said "nothing
  --    waits for approval ... submitted for approval", which would have
  --    tripped this and the easy answer was an exception for the new text —
  --    an exception that would then have hidden a ninth prompt saying the same
  --    thing. "Held for sign-off" says it without the word, so the broad check
  --    keeps all of its reach.
  select count(*) into n_approve from public.methodology_ai_prompts
   where prompt_template ilike '%approv%';
  if n_approve > 0 then
    select string_agg(m.key || '/' || p.function_key, ', ')
      into offenders
      from public.methodology_ai_prompts p
      join public.methodologies m on m.id = p.methodology_id
     where p.prompt_template ilike '%approv%';
    raise exception '% prompt(s) still describe their input as approved (%) — '
      'nothing can be approved now, so the model is being told it has been '
      'given material that does not exist', n_approve, offenders;
  end if;

  -- 3. AND THE REPLACEMENT TEXT ACTUALLY LANDED. Emptiness is what both
  --    checks above return when a `replace()` matched nothing at all and the
  --    original sentence was never there to begin with — so assert the new
  --    guidance is PRESENT, on every summary prompt, not merely that the old
  --    wording is absent. An empty result is the answer you want and also
  --    what a check that stopped looking returns.
  select count(*) into n_summary from public.methodology_ai_prompts
   where function_key = 'workshop_summary';
  select count(*) into n_guidance from public.methodology_ai_prompts
   where function_key = 'workshop_summary'
     and strpos(prompt_template, 'Nothing in this product is held for sign-off') > 0;
  if n_summary <> n_guidance then
    raise exception 'of % workshop_summary prompts only % carry the replacement '
      'guidance — the substitution did not match on the others, so they now '
      'describe neither the old behaviour nor the new', n_summary, n_guidance;
  end if;
  if n_summary = 0 then
    raise exception 'no workshop_summary prompt exists on this database, so this '
      'migration verified nothing';
  end if;

  raise notice 'prompts updated: % workshop_summary rows carry the new guidance, '
    'and no prompt names approval or awaiting_review', n_guidance;
end $$;

commit;

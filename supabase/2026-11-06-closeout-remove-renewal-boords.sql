select row_number() over (order by sort_order nulls last) - 1 as idx,
       id, value, sort_order,
       count(*) over (partition by sort_order) as sort_order_ties
  from closeout_items
 where active
 order by sort_order nulls last;

with ranked as (
  select value,
         row_number() over (order by sort_order nulls last) - 1 as idx
    from closeout_items
   where active
), target as (
  select idx from ranked where value = 'Renewal Boords in Zoho'
)
update rows
   set closeout = (
         select coalesce(
                  jsonb_object_agg(
                    case when k::int > (select idx from target)
                         then (k::int - 1)::text
                         else k end,
                    v),
                  '{}'::jsonb)
           from jsonb_each(rows.closeout) as e(k, v)
          where k ~ '^[0-9]+$'
            and k::int <> (select idx from target))
 where closeout is not null
   and closeout <> '{}'::jsonb
   and exists (select 1 from target);

update closeout_items
   set active = false
 where value = 'Renewal Boords in Zoho';

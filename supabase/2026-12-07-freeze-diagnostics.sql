select
  (select count(*) from rows where parent_id is null) as projects,
  (select count(*) from rows where parent_id is not null) as items,
  (select count(*) from clickup_tasks) as clickup_tasks,
  (select jsonb_array_length(coalesce(gmail_emails, '[]'::jsonb)) from workspace where id = 1) as gmail_emails,
  (select pg_size_pretty(length(gmail_emails::text)::bigint) from workspace where id = 1) as gmail_emails_size,
  (select pg_size_pretty(length(row_to_json(workspace)::text)::bigint) from workspace where id = 1) as workspace_row_size,
  (select pg_size_pretty(sum(length(row_to_json(rows)::text))::bigint) from rows) as all_rows_size;

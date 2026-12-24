-- Run in the same PostgreSQL snapshot as the backup.
-- This returns the row count of every table in the public schema as one JSON object.
-- pg_class also lists tables that the current role may not read, so missing rights fail instead of hiding a table.
SELECT format('SELECT jsonb_object_agg(name, rows) FROM (%s) AS counts', string_agg(
  format('SELECT %L AS name, count(*) AS rows FROM %I.%I', relname, nspname, relname), ' UNION ALL '))
FROM pg_catalog.pg_class JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relnamespace
WHERE nspname = 'public' AND relkind IN ('r', 'p')
\gexec

CREATE TABLE IF NOT EXISTS analytics."Events" (
  id uuid primary key,
  user_id uuid not null,
  event_name text,
  created_at timestamp with time zone not null
);

CREATE TABLE public.active_users AS
SELECT id, email
FROM public.users;

CREATE VIEW public.user_emails AS
SELECT id, email
FROM public.users;

CREATE MATERIALIZED VIEW public.user_counts AS
SELECT count(*) AS total
FROM public.users;

ALTER TABLE ONLY public.users ADD COLUMN display_name text;

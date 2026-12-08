-- In-app updates for the ShoppieApp mobile client.
-- Admins publish a release (APK + version metadata) from /admin/app-releases and the
-- mobile app calls GET /api/app/version to find out whether it must update or not.

create table if not exists public.app_releases (
  id uuid primary key default gen_random_uuid(),
  platform text not null default 'android',
  -- Android versionCode (monotonically increasing integer, e.g. 12)
  version_code bigint not null,
  -- Human readable version, e.g. "1.2.0"
  version_name text not null,
  changelog text,
  download_url text not null,
  file_size bigint,
  -- If true, the app cannot skip the update.
  is_mandatory boolean not null default false,
  -- Any app older than this version code is forced to update.
  min_supported_version_code bigint not null default 0,
  is_published boolean not null default true,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

-- Re-running this file also removes the column from an older install.
alter table public.app_releases drop column if exists sha256;

create unique index if not exists app_releases_platform_version_key
  on public.app_releases (platform, version_code);

create index if not exists app_releases_latest_idx
  on public.app_releases (platform, version_code desc)
  where is_published;

alter table public.app_releases enable row level security;

drop policy if exists "Published app releases are readable" on public.app_releases;
create policy "Published app releases are readable"
  on public.app_releases
  for select
  using (is_published);

-- Public bucket that holds the uploaded APKs. The admin API also creates it on
-- demand, so this statement is only needed if the API runs without storage rights.
insert into storage.buckets (id, name, public)
values ('app-releases', 'app-releases', true)
on conflict (id) do nothing;

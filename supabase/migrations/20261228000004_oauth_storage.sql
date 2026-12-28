-- OAuth claims are internal. A primary key serializes simultaneous callbacks.
create table public.oauth_used_states (
  nonce text primary key,
  used_at timestamptz not null default now()
);
create index oauth_claim_time on public.oauth_used_states(used_at);
alter table public.oauth_used_states enable row level security;
revoke all on public.oauth_used_states from public, anon, authenticated;
grant insert,select,delete on public.oauth_used_states to service_role;

-- Public URLs remain available for Meta. Listing and writes require ownership.
drop policy "Auth users upload card images" on storage.objects;
drop policy "Auth users delete card images" on storage.objects;
drop policy "Public read card images" on storage.objects;
create policy "Own card uploads" on storage.objects for insert to authenticated
  with check (bucket_id='card-images' and owner_id=auth.uid()::text
    and split_part(name,'/',1)=auth.uid()::text and split_part(name,'/',2)<>'');
create policy "Own card list" on storage.objects for select to authenticated
  using (bucket_id='card-images' and owner_id=auth.uid()::text
    and split_part(name,'/',1)=auth.uid()::text);
create policy "Own card deletion" on storage.objects for delete to authenticated
  using (bucket_id='card-images' and owner_id=auth.uid()::text
    and split_part(name,'/',1)=auth.uid()::text);

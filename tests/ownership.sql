begin;
grant usage on schema auth to authenticated;
grant select on profiles, instagram_accounts, automations, contacts to authenticated;
grant insert,update,delete on automations to authenticated;
insert into auth.users(id) values(gen_random_uuid()),(gen_random_uuid());
insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted)
  select id,id,id::text,'test','dummy' from profiles;
insert into automations(id,user_id,instagram_account_id,name,type)
  select id,id,id,'test','dm_reply' from profiles;
insert into contacts(instagram_account_id,audience_ig_user_id)
  select id,'test' from profiles;
do $$
declare
  owners uuid[] := array(select id from profiles);
  me uuid;
  other uuid;
  f text;
begin
  assert cardinality(owners)=2;
  foreach f in array array['record_contact_interaction(uuid,text,text,text,uuid)',
    'update_contact_profile(uuid,text,text,boolean)','increment_automation_dms_sent(uuid)'] loop
    assert not has_function_privilege('authenticated',f,'execute');
    assert not has_function_privilege('anon',f,'execute');
    assert has_function_privilege('service_role',f,'execute');
  end loop;
  foreach me in array owners loop
    other := (array_remove(owners,me))[1];
    perform set_config('request.jwt.claim.sub',me::text,true);
    set local role authenticated;
    assert (select count(*)=1 and bool_and(id=me) from profiles);
    assert (select count(*)=1 and bool_and(user_id=me) from instagram_accounts);
    assert (select count(*)=1 and bool_and(user_id=me) from automations);
    assert (select count(*)=1 and bool_and(instagram_account_id=me) from contacts);
    assert not has_table_privilege('debug_events','select');
    assert not has_table_privilege('debug_events','delete');
    update automations set name='mine' where id=me;
    assert found;
    update automations set name='other' where id=other;
    assert not found;
    delete from automations where id=other;
    assert not found;
    begin
      update automations set instagram_account_id=other where id=me;
      raise exception 'wrong account on update';
    exception when foreign_key_violation then null;
    end;
    begin
      insert into automations(user_id,instagram_account_id,name,type) values(me,other,'wrong','dm_reply');
      raise exception 'wrong account on insert';
    exception when foreign_key_violation then null;
    end;
    reset role;
  end loop;
end;
$$;
rollback;

begin;
grant usage on schema storage,auth to authenticated;
grant select,insert,delete on storage.objects to authenticated;
do $$
declare
  me text := gen_random_uuid()::text;
  other text := gen_random_uuid()::text;
begin
  insert into storage.objects values ('card-images',other||'/image.png',other);
  perform set_config('request.jwt.claim.sub',me,true);
  set local role authenticated;
  assert not has_table_privilege('oauth_used_states','insert');
  insert into storage.objects values ('card-images',me||'/image.png',me);
  assert (select count(*)=1 and bool_and(owner_id=me) from storage.objects);
  begin
    insert into storage.objects values ('card-images',other||'/test.png',me);
    raise exception 'unexpected cross-owner upload';
  exception when insufficient_privilege then null;
  end;
  delete from storage.objects;
  assert found;
  reset role;
  assert (select count(*)=1 and bool_and(owner_id=other) from storage.objects);
  set local role service_role;
  insert into oauth_used_states(nonce) values ('test');
  insert into oauth_used_states(nonce) values ('test') on conflict do nothing;
  assert not found;
  reset role;
end;
$$;
rollback;

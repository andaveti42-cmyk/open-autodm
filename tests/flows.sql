begin;
grant select,update on public.automations to service_role;
do $$
declare owner_id uuid:=gen_random_uuid(); other uuid:=gen_random_uuid();
  graph jsonb:='{"channel":"dm_reply","nodes":[]}';
begin
  insert into auth.users(id) values(owner_id);
  insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted)
    values(owner_id,owner_id,'flow','test','dummy');
  insert into automations(id,user_id,instagram_account_id,name,type,is_active)
    values(owner_id,owner_id,owner_id,'draft','dm_reply',false);
  assert not has_table_privilege('authenticated','flow_versions','select');
  assert not has_function_privilege('anon','save_flow_version(uuid,uuid,uuid,integer,jsonb)','execute');
  set local role service_role;
  assert save_flow_version(other,owner_id,owner_id,0,graph)=-1;
  assert save_flow_version(owner_id,other,owner_id,0,graph)=-1;
  assert save_flow_version(owner_id,owner_id,owner_id,0,'{"channel":"comment_dm"}')=-1;
  assert save_flow_version(owner_id,owner_id,owner_id,0,graph)=1;
  assert save_flow_version(owner_id,owner_id,owner_id,0,graph)=0;
  assert save_flow_version(owner_id,owner_id,owner_id,1,graph||'{"v":2}'::jsonb)=2;
  assert (select count(*)=2 from flow_versions where automation_id=owner_id);
  assert (select not is_active from automations where id=owner_id);
end;
$$;
rollback;


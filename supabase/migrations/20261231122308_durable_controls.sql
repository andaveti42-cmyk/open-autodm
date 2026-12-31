-- Signed receipts must commit opt-outs before the webhook returns HTTP 200.
create function public.capture_optouts(payload jsonb) returns void
language plpgsql security invoker set search_path=pg_catalog as $$
declare r record;
begin
 if payload->>'object' is distinct from 'instagram' then return; end if;
 for r in
   select i.id, m#>>'{sender,id}' audience,m#>>'{message,mid}' mid,
          m#>>'{message,text}' body,(m->>'timestamp')::bigint ts
   from jsonb_array_elements(case when jsonb_typeof(payload->'entry')='array' then payload->'entry' else '[]' end) e
   join public.instagram_accounts i on i.instagram_user_id=e->>'id' and i.is_active
   cross join lateral jsonb_array_elements(case when jsonb_typeof(e->'messaging')='array' then e->'messaging' else '[]' end) m
   where m#>>'{recipient,id}'=i.instagram_user_id and m#>>'{sender,id}'<>i.instagram_user_id
     and coalesce(m#>>'{message,is_echo}','false')='false'
     and nullif(m#>>'{message,mid}','') is not null and m->>'timestamp' ~ '^[0-9]{10,13}$'
     and not (m ? 'read' or m ? 'delivery')
     and trim(regexp_replace(translate(lower(normalize(m#>>'{message,text}',NFKC)),'՞՜՛',''),
         '[[:punct:][:space:]​‌‍﻿]+',' ','g')) in
         ('stop','unsubscribe','դադար','դադարեցնել','այլևս մի գրեք','այլեւս մի գրեք','стоп','отписаться')
   order by i.id,audience,ts
 loop
   if r.ts<=extract(epoch from clock_timestamp())*1000+60000 then
     perform public.inbox_record(r.id,r.audience,r.mid,r.ts,r.body,'incoming','stop');
   end if;
 end loop;
end $$;

create function public.capture_receipt_stop() returns trigger language plpgsql
security invoker set search_path=pg_catalog as $$
begin
 perform public.capture_optouts(new.body);
 return new;
end $$;
revoke execute on function public.capture_optouts(jsonb),public.capture_receipt_stop() from public,anon,authenticated;
grant execute on function public.capture_optouts(jsonb),public.capture_receipt_stop() to service_role;
create trigger capture_receipt_stop after insert on public.webhook_inbox
for each row execute function public.capture_receipt_stop();
do $$ declare r record; begin
 for r in select body from public.webhook_inbox where body is not null and failed_at is null loop
   perform public.capture_optouts(r.body);
 end loop;
end $$;
create function public.finish_session_delivery(p_ticket uuid,p_job uuid,p_lease timestamptz,p_prompt boolean)
returns boolean language plpgsql security invoker set search_path=pg_catalog as $$
declare j public.job_queue; s public.automation_sessions;
begin
 select * into j from public.job_queue where id=p_job and job_type='follow_up'
   and status='processing' and locked_at=p_lease for update;
 if not found or p_prompt is null then return false; end if;
 select * into s from public.automation_sessions where id=(j.payload->>'sessionId')::uuid
   and instagram_account_id::text=j.payload->>'instagramAccountId'
   and automation_id::text=j.payload->>'automationId'
   and audience_ig_user_id=j.payload->>'triggerUserId'
   and current_step::text=j.payload->>'sessionStep' and not completed for update;
 if not found or (p_prompt and (s.current_step<>1 or s.response_cursor<>0))
   or (not p_prompt and coalesce(jsonb_array_length(s.response_snapshot),0)<=s.response_cursor)
   or not exists(select from public.delivery_attempts where id=p_ticket and job_id=j.id
     and account_id=s.instagram_account_id and outcome='in_flight'
     and action_key='session:'||s.id||':'||s.current_step||':'||s.response_cursor)
 then return false; end if;
 if public.finish_delivery(p_ticket,true,null) is not true then return false; end if;
 update public.automation_sessions set
   current_step=case when p_prompt then 2 else current_step end,
   response_cursor=response_cursor+case when p_prompt then 0 else 1 end,
   completed=not p_prompt and response_cursor+1=jsonb_array_length(response_snapshot),
   last_activity_at=clock_timestamp() where id=s.id;
 return true;
end $$;
revoke execute on function public.finish_session_delivery(uuid,uuid,timestamptz,boolean) from public,anon,authenticated;
grant execute on function public.finish_session_delivery(uuid,uuid,timestamptz,boolean) to service_role;
-- Only a new comment can supersede a failed preflight. Never recycle a POST.
create function public.release_failed_preflight() returns trigger language plpgsql
security invoker set search_path=pg_catalog as $$
declare old_id uuid; account uuid:=(new.payload->>'instagramAccountId')::uuid;
begin
 select job_id into old_id from public.comment_receipts where account_id=account
   and post_id=new.payload->>'postId' and audience=new.payload->>'triggerUserId' for update;
 if found then
   update public.job_queue q set dedupe_key='retired:'||q.id,last_error='Superseded by fresh comment'
     where q.id=old_id and q.status='failed' and q.locked_at is null and q.job_type='auto_dm'
       and q.last_error='Preflight retries exhausted' and q.payload->>'triggerType'='comment'
       and q.payload->>'instagramAccountId'=account::text and q.payload->>'triggerEventId'<>new.payload->>'triggerEventId'
       and public.queue_deadline(q.payload)<public.queue_deadline(new.payload)
       and not exists(select from public.delivery_attempts where job_id=q.id)
       and not exists(select from public.dm_sent_log where instagram_account_id=account and trigger_event_id=q.payload->>'triggerEventId');
   if found then
     delete from public.comment_receipts where account_id=account
       and post_id=new.payload->>'postId' and audience=new.payload->>'triggerUserId' and job_id=old_id;
     return new;
   end if;
 end if;
 return new;
end $$;
grant delete on public.comment_receipts to service_role;
revoke execute on function public.release_failed_preflight() from public,anon,authenticated;
create trigger release_failed_preflight before insert on public.job_queue for each row
when (new.job_type='auto_dm' and new.payload->>'triggerType'='comment')
execute function public.release_failed_preflight();

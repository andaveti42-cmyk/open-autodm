'use client';

import {useEffect, useRef, useState} from 'react';
import {useMutation, useQuery} from '@tanstack/react-query';
import {ArrowLeft, Inbox, Search, Send} from 'lucide-react';
import {useActiveAccount} from '@/hooks/useActiveAccount';
import {apiClient} from '@/lib/api/client';

type Thread = {
  id:string; audience:string; human:boolean; stopped:boolean; pause_until:string|null;
  tags:string[]; last_at:string; last_inbound:string|null;
  profile:{username:string|null; follows_business:boolean|null; total_triggers:number}|null;
};
type Listing = {threads:Thread[]; enabled:boolean; since:string|null};
type History = {
  messages:{id:string;direction:string;body:string;occurred_at:string}[];
  latest:{at:string;status:string}|null;
};
type Action = {action:'reply'|'pause'|'resume'|'take'|'tags';text?:string;requestId?:string;tags?:string[]};
const display=(t:Thread)=>t.profile?.username?'@'+t.profile.username:'Contact · '+t.audience.slice(-6);
const mode=(t:Thread)=>t.stopped?'Stopped':t.human?'Operator':t.pause_until && Date.parse(t.pause_until)>Date.now()?'Paused':'Automated';
const date=(value:string)=>new Date(value).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
const button='rounded-lg border border-border px-3 py-2 text-xs font-medium hover:bg-muted disabled:opacity-50';
const field='min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-sm';

export default function InboxPage(){
  const {accountId,isLoading,accounts,setActiveAccount}=useActiveAccount();
  if(!accountId) return <p>{isLoading?'Loading accounts…':'Connect an Instagram account in Settings to use Inbox.'}</p>;
  return <>
    <select aria-label="Instagram account" value={accountId} onChange={e=>setActiveAccount(e.target.value)}
      className={field+' mb-4 max-w-full lg:hidden'}>
      {accounts.map(a=><option key={a.id} value={a.id}>@{a.username}</option>)}
    </select>
    <Workspace key={accountId} accountId={accountId}/>
  </>;
}

function Workspace({accountId}:{accountId:string}){
  const [search,setSearch]=useState('');
  const [filter,setFilter]=useState('All');
  const [selected,select]=useState('');
  const list=useQuery({
    queryKey:['inbox',accountId],queryFn:()=>apiClient<Listing>('/inbox?accountId='+accountId),
    refetchInterval:10000,gcTime:0,retry:1,
  });
  const threads=list.data?.threads??[];
  const visible=threads.filter(t=>(filter==='All'||mode(t)===filter) &&
    [display(t),t.audience,...t.tags].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const current=threads.find(t=>t.id===selected);
  return <div className="mx-auto max-w-7xl space-y-4">
    <div className="flex items-center justify-between gap-2">
      <div><h2 className="text-xl font-semibold">Conversations</h2>
        <p className="text-xs text-muted-foreground">Latest 200 threads · Updates every 10 seconds</p></div>
      <button className={button} onClick={()=>void list.refetch()}>Refresh</button>
    </div>
    {list.isError && <p role="alert" className="text-sm text-destructive">Inbox unavailable. Refresh to check the latest messages.</p>}
    <div className="grid overflow-hidden rounded-2xl border border-border bg-card md:grid-cols-[minmax(220px,30%)_1fr]">
      <aside className={(current?'hidden md:block ':'')+'border-r border-border'}>
        <div className="space-y-2 border-b border-border p-3">
          <label className="flex items-center gap-2"><Search size={16}/><input aria-label="Search conversations" className={field+' w-full'} placeholder="Name, ID or tag" value={search} onChange={e=>setSearch(e.target.value)}/></label>
          <select aria-label="Conversation filter" className={field+' w-full'} value={filter} onChange={e=>setFilter(e.target.value)}>
            {['All','Operator','Paused','Automated','Stopped'].map(x=><option key={x}>{x}</option>)}
          </select>
        </div>
        <div className="max-h-[65vh] overflow-y-auto">
          {visible.map(t=><button type="button" key={t.id} aria-pressed={selected===t.id} onClick={()=>select(t.id)}
            className={'block w-full border-b border-border p-4 text-left hover:bg-muted '+(selected===t.id?'bg-muted':'')}>
            <div className="truncate text-sm font-semibold">{display(t)}</div>
            <div className="mt-1 flex flex-wrap justify-between gap-1 text-xs text-muted-foreground"><span>{mode(t)}</span><time>{date(t.last_at)}</time></div>
            {t.tags.length>0 && <div className="mt-2 truncate text-xs">{t.tags.join(' · ')}</div>}
          </button>)}
          {!visible.length && <p className="p-5 text-sm text-muted-foreground">{list.isLoading?'Loading…':threads.length?'No matches':'No conversations yet.'}</p>}
        </div>
      </aside>
      {current && list.data ? <Conversation key={current.id} accountId={accountId} t={current}
        enabled={!list.isError && list.data.enabled} since={list.data.since} back={()=>select('')} refresh={()=>void list.refetch()}/> :
        <div className="hidden min-h-96 flex-col items-center justify-center gap-3 text-sm text-muted-foreground md:flex">
          <Inbox size={30}/> Select a conversation
        </div>}
    </div>
  </div>;
}

function Conversation({accountId,t,enabled,since,back,refresh}:{
  accountId:string;t:Thread;enabled:boolean;since:string|null;back:()=>void;refresh:()=>void;
}){
  const [draft,setDraft]=useState('');
  const [tags,setTags]=useState(t.tags.join(', '));
  const request=useRef('');
  const scroller=useRef<HTMLDivElement>(null);
  const history=useQuery({
    queryKey:['history',accountId,t.id],
    queryFn:()=>apiClient<History>('/inbox?accountId='+accountId+'&threadId='+t.id),
    refetchInterval:10000,gcTime:0,retry:1,
  });
  const messages=history.data?.messages??[];
  const last=messages[messages.length-1]?.id;
  useEffect(()=>{const el=scroller.current;if(el)el.scrollTop=el.scrollHeight;},[last]);
  const change=useMutation({
    mutationFn:(args:Action)=>apiClient('/inbox',{method:'POST',body:JSON.stringify({accountId,threadId:t.id,...args})}),
    retry:false,gcTime:0,
    onSuccess:(_,args)=>{if(args.action==='reply'){setDraft('');request.current='';}},
    onSettled:()=>{refresh();void history.refetch();},
  });
  const until=t.last_inbound?Date.parse(t.last_inbound)+86400000:0;
  const open=!!since && !!t.last_inbound && Date.parse(t.last_inbound)>=Date.parse(since) && until>Date.now();
  const latest=history.data?.latest;
  const canSend=enabled && open && !t.stopped && history.isSuccess;
  return <section className="min-w-0">
    <header className="space-y-3 border-b border-border p-4">
      <button className="flex items-center gap-1 text-xs md:hidden" onClick={back}><ArrowLeft size={14}/> All conversations</button>
      <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="break-all font-semibold">{display(t)}</h3>
        <span className="rounded-full bg-muted px-3 py-1 text-xs font-semibold">{mode(t)}</span></div>
      <div className="break-all text-xs text-muted-foreground">ID {t.audience} · {t.profile?.follows_business==null?'Follow status unknown':t.profile.follows_business?'Following':'Not following'}
        {t.profile && ' · '+t.profile.total_triggers+' automation triggers'}</div>
      <form className="flex gap-2" onSubmit={e=>{e.preventDefault();change.mutate({action:'tags',tags:tags.split(',').map(x=>x.trim()).filter(Boolean)});}}>
        <input aria-label="Contact tags" placeholder="Tags, separated by commas" className={field+' flex-1'} value={tags} onChange={e=>setTags(e.target.value)}/>
        <button className={button} disabled={change.isPending}>Save tags</button>
      </form>
      {!t.stopped && <div className="flex flex-wrap gap-2">
        <button className={button} disabled={change.isPending||t.human} onClick={()=>change.mutate({action:'take'})}>Take over</button>
        <button className={button} disabled={change.isPending} onClick={()=>change.mutate({action:'pause'})}>Pause bot 30 min</button>
        <button className={button} disabled={change.isPending||mode(t)==='Automated'} onClick={()=>change.mutate({action:'resume'})}>Resume bot</button>
      </div>}
      {mode(t)==='Paused' && t.pause_until && <p className="text-xs">Paused until {date(t.pause_until)}</p>}
    </header>
    <div ref={scroller} className="h-[38vh] min-h-52 space-y-3 overflow-y-auto bg-muted/20 p-4">
      {history.isError && <p role="alert">Message history unavailable.</p>}
      {history.isLoading && <p>Loading messages…</p>}
      {messages.length===100 && <p className="text-center text-xs text-muted-foreground">Latest 100 messages</p>}
      {messages.map(m=><div key={m.id} className={'w-fit max-w-[85%] rounded-2xl px-4 py-2 '+(m.direction==='incoming'?'border border-border bg-card':'ml-auto bg-primary text-primary-foreground')}>
        <p className="whitespace-pre-wrap break-words text-sm">{m.body}</p>
        <div className="mt-1 text-[11px] opacity-75">{m.direction==='operator'?'Operator':m.direction==='incoming'?'Contact':'Business'} · {date(m.occurred_at)}</div>
      </div>)}
    </div>
    <footer className="space-y-2 border-t border-border p-4 text-xs">
      {latest && <p>Last operator job · {latest.status} · {date(latest.at)}</p>}
      <p className="text-muted-foreground">{t.stopped?'Contact opted out. All sends blocked.':!enabled?'Account sending disabled.':!open?'A new inbound message is required.':'Reply window closes '+date(new Date(until).toISOString())+'. Replying takes over this conversation.'}</p>
      {change.isError && <p role="alert" className="text-destructive">Change not confirmed. Refresh before trying again.</p>}
      {change.isSuccess && <p role="status">{change.variables.action==='reply'?'Reply queued. Check status before resending.':'Updated.'}</p>}
      <form className="flex items-end gap-2" onSubmit={e=>{
        e.preventDefault();if(!canSend||!draft.trim()||change.isPending)return;
        request.current ||= crypto.randomUUID();
        change.mutate({action:'reply',text:draft.trim(),requestId:request.current});
      }}>
        <textarea aria-label="Reply" maxLength={1000} rows={2} placeholder="Write a reply…" disabled={!canSend||change.isPending}
          className={field+' flex-1 resize-none'} value={draft} onChange={e=>{request.current='';setDraft(e.target.value);}}/>
        <button disabled={!canSend||!draft.trim()||change.isPending} className="flex items-center gap-2 rounded-lg bg-primary px-4 py-3 font-semibold text-primary-foreground disabled:opacity-40"><Send size={14}/> Queue reply</button>
      </form>
    </footer>
  </section>;
}

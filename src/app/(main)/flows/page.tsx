'use client';

import {useEffect,useState} from 'react';
import {ReactFlow,ReactFlowProvider,Handle,Position,Controls,Background,useReactFlow,
  type Node,type NodeProps,type Connection,MarkerType} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {useQuery} from '@tanstack/react-query';
import {ArrowDownToLine,GitBranch,MessageSquare,Timer,Link2,UserRound,Flag,Play,Plus,Trash2} from 'lucide-react';
import {useActiveAccount} from '@/hooks/useActiveAccount';
import {useAutomations,type AutomationFromDB} from '@/hooks/useAutomations';
import {apiClient} from '@/lib/api/client';
import {graphSchema,starter,labels,kinds,makeBlock,ports,simulate,keywords,
  type Block,type Graph,type Kind,type Port,type Scenario} from '@/lib/automation/flow';

const button='rounded-lg border border-border bg-card px-3 py-2 text-xs font-semibold hover:bg-muted disabled:opacity-40';
const field='block w-full rounded-lg border border-border bg-background p-2 text-sm font-normal text-foreground';
const label='block space-y-1 text-xs font-medium text-muted-foreground';
const icons={start:Play,message:MessageSquare,follow:UserRound,keyword:GitBranch,delay:Timer,link:Link2,handoff:UserRound,end:Flag};
const paint={start:'#0f766e',message:'#2563eb',follow:'#805ad5',keyword:'#805ad5',delay:'#b45309',link:'#0369a1',handoff:'#be185d',end:'#64748b'};
type CardNode=Node<{step:Block;active:boolean;visited:boolean},'card'>;
function Card({data}:NodeProps<CardNode>){
  const b=data.step, Icon=icons[b.kind];
  const detail=b.kind==='delay'?b.minutes+' minutes':b.kind==='link'?b.url:
    b.kind==='handoff'?'Stop automation':b.kind==='follow'?'Check follower status':b.kind==='end'?'Finish conversation':b.text;
  return <div className="w-[210px] rounded-xl border-2 bg-card p-3 text-foreground shadow-sm"
    style={{borderColor:data.active?'#f97316':data.visited?'#0d9488':'var(--border)'}}>
    {b.kind!=='start'&&<Handle type="target" position={Position.Left}/>}
    <div className="flex items-center gap-2 text-xs font-semibold">
      <span style={{backgroundColor:paint[b.kind]}} className="rounded-md p-1.5 text-white"><Icon size={14}/></span>
      {labels[b.kind]}
    </div>
    <p className="mt-2 line-clamp-2 min-h-5 break-words text-xs text-muted-foreground">{detail||'Click to edit'}</p>
    {ports(b.kind).map(port=><div key={port} className="relative mt-1 text-right text-[10px] font-semibold uppercase">
      {port}<Handle id={port} type="source" position={Position.Right}
        style={{right:-20,background:port==='no'?'#db2777':'#0d9488',width:12,height:12}}/>
    </div>)}
  </div>;
}
const nodeTypes={card:Card};
type Saved={head:number;graph:Graph|null;versions:{version:number;created_at:string}[]};
const empty:Saved={head:0,graph:null,versions:[]};
type KeywordRule = AutomationFromDB & {type:'comment_dm'|'dm_reply'|'story_reply'};
function isKeywordRule(rule:AutomationFromDB):rule is KeywordRule {
  return rule.type==='comment_dm'||rule.type==='dm_reply'||rule.type==='story_reply';
}
function starterFor(rule?:KeywordRule){
  const words=rule?.keywords?.filter(k=>k!=='*ANY*')??[];
  return starter(rule?.type??'dm_reply',rule?words:['Գին','price'],
    (rule?.dm_opening_message_enabled&&rule.dm_opening_message)||rule?.dm_responses.find(r=>r.content)?.content||'Hi {username}! How can we help?');
}

export default function Flows(){
  const {accountId,accounts,setActiveAccount}=useActiveAccount();
  const rules=useAutomations(accountId);
  const [choice,choose]=useState('');
  const rule=rules.data?.filter(isKeywordRule).find(r=>r.id===choice&&r.instagram_account_id===accountId);
  const [dirty,changeDirty]=useState(false);
  const allow=()=>!dirty||window.confirm('Discard unsaved flow changes?');
  const endpoint=rule?'/flows?accountId='+accountId+'&ruleId='+rule.id:'';
  const saved=useQuery({queryKey:['flows',endpoint],queryFn:()=>apiClient<Saved>(endpoint),
    enabled:!!endpoint,retry:false,gcTime:0,refetchOnWindowFocus:false});
  return <div className="mx-auto max-w-[1600px] space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="mr-auto text-xl font-semibold">Flow Builder</h2>
      {accounts.length>0&&<select className={field+' max-w-48'} aria-label="Account" value={accountId??''}
        onChange={e=>{if(allow()){choose('');changeDirty(false);setActiveAccount(e.target.value);}}}>
        {accounts.map(a=><option key={a.id} value={a.id}>@{a.username}</option>)}
      </select>}
      <select aria-label="Source automation" className={field+' max-w-64'} value={rule?.id??''}
        onChange={e=>{if(allow()){choose(e.target.value);changeDirty(false);}}}>
        <option value="">Practice flow</option>
        {rules.data?.filter(isKeywordRule).filter(r=>r.instagram_account_id===accountId).map(r=><option key={r.id} value={r.id}>{r.name}</option>)}
      </select>
    </div>
    <p className="text-xs text-muted-foreground">Draft only · No messages are sent. {rule?'A starter uses the rule’s keywords and first text. Saving does not change the live rule.':'Choose an automation to save versions, or download your practice draft.'}</p>
    {rules.isError&&<p role="alert">Unable to load automations.</p>}
    {rule&&saved.isError?<p role="alert">Version history unavailable. <button className={button} onClick={()=>void saved.refetch()}>Retry</button></p>:
      rule&&!saved.data?<p>Loading versions…</p>:
      <ReactFlowProvider key={endpoint||'practice'}>
        <Editor rule={rule} endpoint={endpoint} initial={rule?saved.data!:empty} dirty={dirty} setDirty={changeDirty}/>
      </ReactFlowProvider>}
  </div>;
}

function Editor({rule,endpoint,initial,dirty,setDirty}:{rule?:KeywordRule;endpoint:string;initial:Saved;dirty:boolean;setDirty:(v:boolean)=>void}){
  const [graph,setGraph]=useState(()=>initial.graph??starterFor(rule));
  const [versions,setVersions]=useState(initial.versions);
  const [base,setBase]=useState(initial.head);
  const [selected,select]=useState(graph.nodes[0]!.id);
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const [preview,showPreview]=useState(false);
  const [scenario,setScenario]=useState<Scenario>({input:keywords(graph.nodes.find(n=>n.kind==='start')!.text)[0]??'',username:'alex',follows:'yes',clicked:[],reply:false,age:0});
  const rf=useReactFlow();
  const step=graph.nodes.find(n=>n.id===selected)??graph.nodes[0]!;
  const validation=graphSchema.safeParse(graph);
  const trace=preview&&validation.success?simulate(graph,scenario):[];
  const nodes:CardNode[]=graph.nodes.map(b=>({id:b.id,type:'card',position:{x:b.x,y:b.y},
    data:{step:b,active:b.id===selected,visited:trace.some(t=>t.id===b.id)}}));
  const edges=graph.nodes.flatMap(n=>ports(n.kind).flatMap(port=>{
    const target=n[port];
    if(!target)return [];
    const color=port==='no'?'#db2777':'#0d9488';
    return [{id:n.id+'-'+port,source:n.id,sourceHandle:port,target,style:{stroke:color,strokeWidth:2},
      markerEnd:{type:MarkerType.ArrowClosed,color}}];
  }));
  useEffect(()=>{
    const warn=(e:BeforeUnloadEvent)=>{if(dirty){e.preventDefault();e.returnValue='';}};
    window.addEventListener('beforeunload',warn);return ()=>window.removeEventListener('beforeunload',warn);
  },[dirty]);
  function update(nodes:Block[]){
    if(busy)return;
    setDirty(true);setNotice('');setGraph(old=>({...old,nodes}));
  }
  function patch(id:string,values:Partial<Block>){update(graph.nodes.map(n=>n.id===id?{...n,...values}:n));}
  function connect(c:Connection){
    if(c.source===c.target||!c.sourceHandle)return;
    patch(c.source,{[c.sourceHandle]:c.target});
  }
  function add(kind:Kind){
    if(graph.nodes.length>=40)return;
    const id=crypto.randomUUID();
    const free=ports(step.kind).find(p=>!step[p]);
    const b=makeBlock(kind,id,step.x+265,step.y+(free==='no'?170:0));
    while(graph.nodes.some(n=>Math.abs(n.x-b.x)<215&&Math.abs(n.y-b.y)<145))b.y+=160;
    update([...graph.nodes.map(n=>n.id===step.id&&free?{...n,[free]:id}:n),b]);
    select(id);showPreview(false);void rf.setCenter(b.x+90,b.y+65,{zoom:0.86,duration:250});
  }
  function remove(){
    update(graph.nodes.filter(n=>n.id!==step.id).map(n=>{
      const copy={...n};for(const p of ports(n.kind))if(n[p]===step.id)delete copy[p];return copy;
    }));
    select(graph.nodes.find(n=>n.kind==='start')!.id);
  }
  function download(){
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([JSON.stringify(graph,null,2)],{type:'application/json'}));
    link.download='flow-draft.json';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
  async function save(){
    if(!rule||!validation.success)return;
    setBusy(true);setNotice('');
    try{
      const result=await apiClient<{version:number}>('/flows',{method:'POST',body:JSON.stringify({
        accountId:rule.instagram_account_id,ruleId:rule.id,base,graph})});
      setBase(result.version);setVersions([{version:result.version,created_at:new Date().toISOString()},...versions].slice(0,50));
      setNotice('Saved version '+result.version);setDirty(false);
    }catch(e){setNotice(e instanceof Error?e.message:'Unable to save.');}finally{setBusy(false);}
  }
  async function load(version:string){
    if(!version||dirty&&!window.confirm('Replace this unsaved draft?'))return;
    setBusy(true);
    try{
      const result=await apiClient<Saved>(endpoint+(version==='latest'?'':'&version='+version));
      if(!result.graph)throw Error('Version unavailable');
      setGraph(result.graph);select(result.graph.nodes[0]!.id);setBase(result.head);setVersions(result.versions);
      setDirty(version!=='latest'&&Number(version)!==result.head);
      setScenario(s=>({...s,clicked:[]}));setNotice('Loaded '+version+'. Save as a new version to keep changes.');
      setTimeout(()=>void rf.fitView({padding:0.15}),100);
    }catch{setNotice('Could not load the selected version.');}finally{setBusy(false);}
  }
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <span className="mr-auto text-xs font-semibold">{graph.channel.replaceAll('_',' ')} · {graph.nodes.length}/40 steps {dirty?'· Unsaved':''}</span>
      {rule&&<select className={field+' max-w-44'} disabled={busy} value="" aria-label="Load version" onChange={e=>void load(e.target.value)}>
        <option value="">Versions · {base}</option><option value="latest">Load latest</option>
        {versions.map(v=><option key={v.version} value={v.version}>v{v.version} · {new Date(v.created_at).toLocaleDateString()}</option>)}
      </select>}
      <button className={button} onClick={download}><ArrowDownToLine className="inline" size={14}/> JSON</button>
      <button className={button} onClick={()=>showPreview(!preview)}>{preview?'Edit steps':'Run preview'}</button>
      <button className="rounded-lg bg-foreground px-4 py-2 text-xs font-semibold text-background disabled:opacity-40"
        onClick={()=>void save()} disabled={!rule||busy||!validation.success||(!dirty&&base>0)}>{busy?'Working…':'Save version'}</button>
    </div>
    {notice&&<p role="status" className="text-sm">{notice}</p>}
    {!validation.success&&<p role="alert" className="rounded-lg bg-amber-500/10 p-3 text-sm">{validation.error.issues[0]?.message}</p>}
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="flex flex-wrap gap-1 border-b border-border p-2">
        {kinds.filter(k=>k!=='start').map(k=><button key={k} className={button} disabled={busy||nodes.length>=40} onClick={()=>add(k)}>
          <Plus className="inline" size={12}/> {labels[k]}</button>)}
      </div>
      <div className="grid xl:grid-cols-[minmax(0,1fr)_300px]">
        <div className="h-[54vh] min-h-96 bg-muted/20 xl:h-[65vh]">
          <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView minZoom={0.2} maxZoom={1.6}
            nodesDraggable={!busy} nodesConnectable={!busy} deleteKeyCode={null} onConnect={connect}
            onNodeClick={(_,n)=>{select(n.id);showPreview(false);}}
            onNodesChange={changes=>{
              const moves=changes.filter(c=>c.type==='position'&&c.position);
              if(moves.length)update(graph.nodes.map(n=>{
                const move=moves.find(c=>'id' in c&&c.id===n.id);
                return move?.type==='position'&&move.position?{...n,...move.position}:n;
              }));
            }}>
            <Background gap={18}/><Controls showInteractive={false}/>
          </ReactFlow>
        </div>
        <aside className="space-y-4 overflow-y-auto border-t border-border p-4 xl:max-h-[65vh] xl:border-l xl:border-t-0">
          {preview?<Simulator graph={graph} scenario={scenario} set={setScenario} trace={trace}/>:
          <fieldset className="space-y-4" disabled={busy}>
            <h3 className="font-semibold">{labels[step.kind]}</h3>
            {['start','keyword','message','link'].includes(step.kind)&&<label className={label}>
              {step.kind==='start'||step.kind==='keyword'?'Keywords separated by commas':'Message · {username}'}
              <textarea rows={3} className={field} maxLength={1000} value={step.text} onChange={e=>patch(step.id,{text:e.target.value})}/>
            </label>}
            {step.kind==='link'&&<label className={label}>Destination<input type="url" className={field} placeholder="https://" value={step.url} onChange={e=>patch(step.id,{url:e.target.value})}/></label>}
            {(step.kind==='link'||step.kind==='delay')&&<label className={label}>Wait in minutes
              <input type="number" min={1} max={1440} className={field} value={step.minutes||''} onChange={e=>patch(step.id,{minutes:Number(e.target.value)})}/></label>}
            {ports(step.kind).map(p=><label key={p} className={label}>{p==='next'?'Next step':p==='yes'?'If yes':'If no'}
              <select className={field} value={step[p]??''} onChange={e=>patch(step.id,{[p]:e.target.value||undefined})}>
                <option value="">Not connected</option>
                {graph.nodes.map((n,i)=>n.id!==step.id&&n.kind!=='start'?<option key={n.id} value={n.id}>{i+1}. {labels[n.kind]} {n.text.slice(0,20)}</option>:null)}
              </select>
            </label>)}
            <p className="text-xs text-muted-foreground">Drag steps to move them. Connect a right dot to a left dot, or choose the next step above. Adding a step fills the first open branch.</p>
            {step.kind!=='start'&&<button className={button+' text-destructive'} onClick={remove}><Trash2 className="inline" size={14}/> Delete step</button>}
          </fieldset>}
        </aside>
      </div>
    </div>
  </>;
}

function Simulator({graph,scenario:s,set,trace}:{graph:Graph;scenario:Scenario;set:(s:Scenario)=>void;trace:ReturnType<typeof simulate>}){
  return <div className="space-y-3">
    <h3 className="font-semibold">Test conversation</h3>
    <label className={label}>Incoming text<input className={field} maxLength={1000} value={s.input} onChange={e=>set({...s,input:e.target.value})}/></label>
    <label className={label}>Username<input className={field} value={s.username} onChange={e=>set({...s,username:e.target.value})}/></label>
    <label className={label}>Following<select className={field} value={s.follows} onChange={e=>set({...s,follows:e.target.value as Scenario['follows']})}>
      <option value="yes">Yes</option><option value="no">No</option><option value="unknown">Unknown</option>
    </select></label>
    <label className={label}>Event age in minutes<input type="number" min={0} max={1440} className={field} value={s.age} onChange={e=>set({...s,age:Math.min(1440,Math.max(0,Number(e.target.value)))})}/></label>
    {graph.channel==='comment_dm'&&<label className="block text-sm"><input type="checkbox" checked={s.reply} onChange={e=>set({...s,reply:e.target.checked})}/> Commenter replied to first DM</label>}
    {graph.nodes.filter(n=>n.kind==='link').map(n=><label className="block break-all text-sm" key={n.id}>
      <input type="checkbox" checked={s.clicked.includes(n.id)} onChange={e=>set({...s,clicked:e.target.checked?[...s.clicked,n.id]:s.clicked.filter(id=>id!==n.id)})}/> Simulate click · {n.url}
    </label>)}
    <p className="text-xs text-muted-foreground">Simulated time and clicks only. No links are opened.</p>
    <ol className="space-y-2" aria-live="polite">
      {trace.map((line,i)=><li key={i} className="rounded-lg bg-muted p-3 text-sm">
        <div className="mb-1 text-[11px] font-semibold text-muted-foreground">+{line.minute} min · {labels[graph.nodes.find(n=>n.id===line.id)!.kind]}</div>
        <p className="whitespace-pre-wrap break-words">{line.body}</p>
      </li>)}
    </ol>
  </div>;
}



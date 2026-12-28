import {z} from 'zod';
import {keywordMatches} from '@/lib/automation/keywordMatch';
import {renderTemplate} from '@/lib/automation/personalize';
import {inboxCommand} from '@/lib/automation/inboxCommand';

export const kinds = ['start','message','keyword','follow','delay','link','handoff','end'] as const;
export type Kind = typeof kinds[number];
export const labels: Record<Kind,string> = {
  start:'Incoming keyword',message:'Message',keyword:'If keyword',follow:'Follows account?',
  delay:'Smart delay',link:'Link clicked?',handoff:'Hand off',end:'End',
};
const id=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const block=z.object({
  id,kind:z.enum(kinds),x:z.number().finite().min(-20000).max(20000),y:z.number().finite().min(-20000).max(20000),
  text:z.string().max(1000),url:z.string().max(2048),minutes:z.number().int().min(1).max(1440),
  next:id.optional(),yes:id.optional(),no:id.optional(),
}).strict();
export type Block=z.infer<typeof block>;
export type Port='yes'|'no'|'next';
export function ports(k:Kind):Port[]{
  if(k==='end'||k==='handoff')return [];
  return k==='follow'||k==='keyword'||k==='link'?['yes','no']:['next'];
}
export function keywords(text:string){return text.split(',').map(x=>x.trim()).filter(Boolean);}
export const graphSchema=z.object({
  channel:z.enum(['dm_reply','comment_dm','story_reply']),nodes:z.array(block).min(2).max(40),
}).strict().superRefine(({nodes},ctx)=>{
  const issue=(message:string)=>ctx.addIssue({code:'custom',message});
  const index=new Map(nodes.map(n=>[n.id,n]));
  const starts=nodes.filter(n=>n.kind==='start');
  if(starts.length!==1||index.size!==nodes.length)return issue('Use exactly one start and unique step IDs.');
  for(const n of nodes){
    const allowed=ports(n.kind);
    for(const key of ['next','yes','no'] as const){
      const target=n[key];
      if(allowed.includes(key) ? !target || !index.has(target) : !!target)
        return issue(labels[n.kind]+' needs valid connections. Check '+key+'.');
    }
    if(n.kind==='keyword'||n.kind==='start'){
      const words=keywords(n.text);
      if(!words.length||words.includes('*ANY*')||words.length>30||words.some(w=>w.length>80))
        return issue('Enter 1–30 specific keywords, up to 80 characters each.');
    }
    if(n.kind==='message'&&!n.text.trim())return issue('Enter text for each message.');
    if(n.kind==='link'){
      try{const url=new URL(n.url);if(url.protocol!=='https:'||url.username||url.password)throw Error();}
      catch{return issue('Each link needs an HTTPS address without credentials.');}
    }
  }
  const seen=new Set<string>(),path=new Set<string>();
  function visit(n:Block):boolean{
    if(path.has(n.id))return false;
    if(seen.has(n.id))return true;
    seen.add(n.id);path.add(n.id);
    for(const key of ports(n.kind))if(!visit(index.get(n[key]!)!))return false;
    path.delete(n.id);return true;
  }
  if(!visit(starts[0]!))return issue('Remove the loop before saving.');
  if(seen.size!==nodes.length)issue('Connect or delete all detached steps.');
});
export type Graph=z.infer<typeof graphSchema>;
export function makeBlock(kind:Kind,id:string,x:number,y:number):Block{
  return {kind,id,x,y,text:'',url:'',minutes:30};
}
export function starter(channel:Graph['channel'],words:string[],opening:string):Graph {
  return {channel,nodes:[
    {...makeBlock('start','start',0,110),text:words.join(', '),next:'check'},
    {...makeBlock('follow','check',265,110),yes:'answer',no:'agent'},
    {...makeBlock('message','answer',540,0),text:opening,next:'end'},
    makeBlock('handoff','agent',540,220),makeBlock('end','end',810,0),
  ]};
}
export type Scenario={input:string;username:string;follows:'yes'|'no'|'unknown';clicked:string[];reply:boolean;age:number};
export function simulate(graph:Graph, scenario:Scenario){
  const checked=graphSchema.parse(graph);
  if (!Number.isFinite(scenario.age)||scenario.age<0) throw new Error('Invalid event age');
  const steps:{id:string;minute:number;body:string}[]=[];
  const nodes=new Map(checked.nodes.map(n=>[n.id,n]));
  let current:Block|undefined=checked.nodes.find(n=>n.kind==='start');
  let minute=0,windowStart=-scenario.age,privateReply=graph.channel==='comment_dm';
  while(current){
    const n:Block=current;
    let key:Port='next';
    const record=(body:string)=>steps.push({id:n.id,minute,body});
    if(n.kind==='start'||n.kind==='keyword'){
      if(n.kind==='start'&&!privateReply&&inboxCommand(scenario.input)!=='message'){
        record('Stopped or handed to an operator.');break;
      }
      key=keywordMatches(scenario.input,keywords(n.text))?'yes':'no';
      if(n.kind==='start'&&key==='no'){record('No matching keyword.');break;}
      record(key==='yes'?'Keyword matched':'No match');
      if(n.kind==='start')key='next';
    }else if(n.kind==='follow'){
      if(scenario.follows==='unknown'){record('Follow status unavailable. Pause for review.');break;}
      key=scenario.follows;record('Following · '+key);
    }else if(n.kind==='delay'){
      minute+=n.minutes;record('Waited '+n.minutes+' min');
    }else if(n.kind==='message'||n.kind==='link'){
      if(minute-windowStart>=1440){record('Window closed. No send.');break;}
      const body=renderTemplate(n.text,scenario.username);
      if(n.kind==='message'&&!body.trim()){record('Empty personalized message. No send.');break;}
      record(n.kind==='link'?[body,n.url].filter(Boolean).join(' '):body);
      if(privateReply){
        if(!scenario.reply){record('Waiting for the commenter to reply.');break;}
        privateReply=false;windowStart=minute;record('Simulated incoming reply');
      }
      if(n.kind==='link'){
        minute+=n.minutes;key=scenario.clicked.includes(n.id)?'yes':'no';
        record(key==='yes'?'Click recorded':'No click');
      }
    }else{record(n.kind==='handoff'?'Transfer to operator':'End');break;}
    current=nodes.get(n[key]!);
  }
  return steps;
}

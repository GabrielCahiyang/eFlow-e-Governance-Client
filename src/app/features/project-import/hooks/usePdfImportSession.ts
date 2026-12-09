import { useEffect, useRef, useState } from 'react';
import { supabase } from '../../../../lib/supabase';
import { useToast } from '../../../components/ui/Toast';
import { readableUiError } from '../../../shared/userFacingError';
import { readProjectDocument } from '../services/documentService';
import { generatePdfProjectDraft } from '../services/pdfProjectDraft';
import { extractPdfOffices,officeAliases } from '../services/pdfOffices';
import { prepareImportAssignment } from '../../staffing';
import { reviewedImportPayload } from '../selectors/draftValidation';
import { cacheImportFile,readImportFile,clearImportFile,pendingPdfImport,checkpointPdfImport,touchPdfImport,publishPdfImport,type PdfImportSession,type PdfSessionState } from '../services/pdfImportSession';
import type { ProjectImportResult } from '../types';
import { isAiRateLimitError, type AiQueueUpdate } from '../../ai';
import type { PdfEnrichmentProjectContext } from '../../proposal-import';

export function usePdfImportSession(
  projectId:string,
  onImported:(result:ProjectImportResult)=>void,
  fallbackProjectContext?:PdfEnrichmentProjectContext,
){
 const { toast } = useToast();
 const [session,setSession]=useState<PdfImportSession|null>(null),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState(''),[message,setMessage]=useState(''),[result,setResult]=useState<ProjectImportResult|null>(null);
 const [loadedProjectContext,setLoadedProjectContext]=useState<PdfEnrichmentProjectContext|undefined>(fallbackProjectContext);
 const runner=useRef(crypto.randomUUID()),current=useRef<PdfImportSession|null>(null),inFlight=useRef(false),alive=useRef(true);
 const show=(next:PdfImportSession|null)=>{current.current=next;if(alive.current)setSession(next);};
 const save=async(state:PdfSessionState)=>{if(!current.current)throw new Error('Import session is missing.');const next=await checkpointPdfImport(current.current,runner.current,state);show(next);return next;};
 const event=async(stage:PdfSessionState['stage'],text:string,patch:Partial<PdfSessionState>={})=>{
  const state=current.current!.state;setMessage(text);return save({...state,...patch,stage,events:[...state.events.filter(value=>value!==text),text].slice(-140)});
 };
 const loadLiveProjectContext=async():Promise<PdfEnrichmentProjectContext|undefined>=>{
  if(typeof supabase.rpc==='function'){
   try{
    const {data}=await supabase.rpc('project_flow_snapshot',{p_project:projectId});
    const snap=data as {project?:{title?:string;description?:string;scope?:string;funding_not_required?:boolean};unallocated?:number;funds?:Array<{id:string;name:string;fiscal_year:number;available:number}>}|null;
    if(snap?.project){
     const ctx:PdfEnrichmentProjectContext={
      title:snap.project.title||fallbackProjectContext?.title||'',
      description:snap.project.description||fallbackProjectContext?.description||'',
      scope:snap.project.scope||fallbackProjectContext?.scope||'',
      authorizedBudget:{
       fundingNotRequired:!!snap.project.funding_not_required,
       totalAvailable:Number(snap.unallocated??0),
       sources:(snap.funds||[]).map(f=>({id:f.id,name:f.name,fiscalYear:f.fiscal_year,available:Number(f.available??0)})),
      },
     };
     if(alive.current)setLoadedProjectContext(ctx);
     return ctx;
    }
   }catch{/* Keep fallback context when flow snapshot is mocked or offline. */}
  }
  return fallbackProjectContext;
 };
 useEffect(()=>{alive.current=true;let active=true;setLoading(true);void Promise.all([pendingPdfImport(projectId),loadLiveProjectContext()]).then(([value])=>{if(active)show(value!);}).catch(reason=>{if(active)setError((reason as Error).message);}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;alive.current=false;};},[projectId]);
 const queue=(update:AiQueueUpdate)=>{if(alive.current)setMessage(update.status==='queued'?`Waiting for AI · ${update.jobsAhead} ahead`:update.progress?.message||'AI is preparing this step…');};
 const run=async()=>{
  if(inFlight.current||!current.current)return;
  inFlight.current=true;setBusy(true);setError('');
  let heartbeat:ReturnType<typeof setInterval>|undefined;
  try{
   await save(current.current.state); // Claim/check the lease before doing AI work.
   heartbeat=setInterval(()=>{if(current.current&&!current.current.result)void touchPdfImport(current.current.id,runner.current).catch(reason=>{if(alive.current&&inFlight.current&&!current.current?.result)setError((reason as Error).message);});},25000);
   if(current.current.result){setResult(current.current.result);await clearImportFile(current.current.id).catch(()=>{});onImported(current.current.result);return;}
   if(!current.current.state.sourceText){
    await event('reading','Reading your PDF');
    const file=await readImportFile(current.current.id);if(!file)throw new Error('Choose this PDF again to restore its local source file. Your saved progress is kept.');
    const includeBudget=current.current.state.addBudget!==false;
    const sourceText=await readProjectDocument(file,includeBudget);await event('preparing',includeBudget?'Checking the PDF’s work table and budget totals':'Checking the PDF’s work table',{sourceText});
   }
   if(!current.current.state.draft){
    const state=current.current.state;
    const liveContext=state.projectContext||(await loadLiveProjectContext())||loadedProjectContext;
    const draftOptions:{addBudget:boolean;addSubtasks:boolean;projectContext?:PdfEnrichmentProjectContext}={addBudget:state.addBudget!==false,addSubtasks:state.addSubtasks!==false};
    if(liveContext)draftOptions.projectContext=liveContext;
    let draft=await generatePdfProjectDraft(projectId,state.sourceText!,state.sourceName,state.anchor,queue,`${current.current.id}:decompose:${current.current.revision}`,draftOptions);
    if(!state.addOffices)draft={...draft,offices:[],groups:draft.groups.map(group=>({...group,tasks:group.tasks.map(task=>({...task,officeKey:''}))}))};
    const foundTasks=draft.groups.flatMap(group=>group.tasks);
    const foundSubtasks=foundTasks.reduce((sum,task)=>sum+task.subitems.length,0);
    await event('offices',foundSubtasks>0?`Found ${draft.groups.length} groups, ${foundTasks.length} tasks, and ${foundSubtasks} subtasks`:`Found ${draft.groups.length} groups and ${foundTasks.length} tasks`,{
     draft,
     ...(liveContext?{projectContext:liveContext}:{}),
     ...(draft.budgetAllocations?.length?{budgetAllocations:draft.budgetAllocations}:{}),
    });
   }
   if(current.current.state.addOffices&&!current.current.state.extraction){
    await event('offices','Checking which offices are responsible for the work');
    // Source and task keys are fixed for this saved stage. Reuse its AI jobs
    // after a lost poll response instead of enqueueing the same excerpts again.
    const state=current.current.state,extraction=await extractPdfOffices(state.sourceText!,state.draft!,`${current.current.id}:offices`,queue);
    const {data:project,error:projectError}=await supabase.from('projects').select('org_id').eq('id',projectId).single();if(projectError)throw new Error(projectError.message);
    const {data:office,error:officeError}=await supabase.from('organizations').select('name,slug').eq('id',project!.org_id).single();if(officeError)throw new Error(officeError.message);
    const normalized=(name:string)=>name.toLowerCase().replace(/[^a-z0-9]/g,'');
    const aliases=[office!.name,office!.slug,office!.name.split(/\s+/).map((word:string)=>word[0]).join('')].map(normalized);
    const offices=extraction.offices.map(item=>({...item,officeId:officeAliases(item.name).some(alias=>aliases.includes(normalized(alias)))?project!.org_id:''}));
    const draft={...state.draft!,offices,groups:state.draft!.groups.map(group=>({...group,tasks:group.tasks.map(task=>({...task,officeKey:extraction.taskOffices[task.key]||''}))}))};
    await event('review_offices','Check the office names before continuing',{extraction:{...extraction,offices},draft});
   }
   if(current.current.state.addOffices&&!current.current.state.officesReviewed)return;
   const tasks=current.current.state.draft!.groups.flatMap(group=>group.tasks);
   for(let index=current.current.state.staffingIndex||0;index<tasks.length;index++){
    const task=tasks[index],state=current.current.state,office=state.draft!.offices.find(item=>item.key===task.officeKey);
    const external=office&&!office.officeId;
    if(state.autoAssign&&!external){
     await event('staffing',`Choosing people for task ${index+1} of ${tasks.length} · ${task.title}`);
     const planned=state.assignments.map(item=>{
      const contributors=(item.people||[]).filter(id=>id!==item.lead);
      return contributors.length?{lead:item.lead,contributors}:{lead:item.lead};
     });
     const staffRequestId=`${current.current.id}:staff:${index}:${current.current.revision}`;
     let chosen:Awaited<ReturnType<typeof prepareImportAssignment>>;
     try{
      chosen=await prepareImportAssignment(projectId,task,planned,staffRequestId,queue);
     }catch(staffErr){
      if(isAiRateLimitError(staffErr)){
       const waitSec=Math.min(35,Math.max(5,staffErr.retryAfterSec||15));
       if(alive.current)setMessage(`Waiting ${waitSec}s for Gemini rate limit before staffing ${task.title}…`);
       await new Promise(resolve=>globalThis.setTimeout(resolve,waitSec*1000));
       chosen=await prepareImportAssignment(projectId,task,planned,`${staffRequestId}:retry`,queue);
      }else{
       throw staffErr;
      }
     }
     await event('staffing',chosen?`People selected for ${task.title}`:`${task.title} needs people`,{staffingIndex:index+1,assignments:chosen?[...state.assignments,{key:task.key,...chosen}]:state.assignments});
    }else await event('staffing',external?`${task.title} · waiting for office invitations`:`${task.title} · assign people later`,{staffingIndex:index+1});
   }
   if(!current.current.state.review)await event('ready','Checking the final schedule, budgets and assignments',{review:reviewedImportPayload(current.current.state.draft!,current.current.state.sourceName,false)});
   await event('saving','Saving your project table');
   const saved=await publishPdfImport(current.current,runner.current);
   if(heartbeat)clearInterval(heartbeat);
   show({...current.current,result:saved});setResult(saved);setError('');setMessage('Your project table is ready');
   await clearImportFile(current.current.id).catch(()=>{});
   // The mutation is committed; secondary UI refresh must never turn it into a retry.
   try{onImported(saved);}catch{setError('Imported successfully. Refresh the project table to see the saved work.');}
  }catch(reason){if(alive.current)setError((reason as Error).message||'Could not finish this import. Resume to retry the saved stage.');}
  finally{if(heartbeat)clearInterval(heartbeat);if(current.current&&!current.current.result)await touchPdfImport(current.current.id,runner.current,true).catch(()=>{});inFlight.current=false;if(alive.current)setBusy(false);}
 };
 const upload=async(file:File,anchor:string,addOffices:boolean,autoAssign:boolean,options?:Pick<PdfSessionState,'addBudget'|'addSubtasks'>)=>{
  if(inFlight.current)return;
  if(!/\.pdf$/i.test(file.name)||file.size>20*1024*1024){setError('Choose a PDF up to 20 MB.');return;}
  if(current.current){
   try{
    inFlight.current=true;setBusy(true);setError('');
    await cacheImportFile(current.current.id,file);
   }catch(reason){
    const msg=readableUiError(reason,'Could not cache the selected PDF file.','write');
    if(alive.current)setError(msg);
    toast(msg,'error');
    return;
   }finally{inFlight.current=false;if(alive.current)setBusy(false);}
   void run();
   return;
  }
  const id=crypto.randomUUID();
  try{
   setBusy(true);inFlight.current=true;setError('');await cacheImportFile(id,file);
   show(await checkpointPdfImport({id,project_id:projectId,revision:0,state:{} as PdfSessionState,result:null,runner:null,lease_until:null},runner.current,{stage:'reading',sourceName:file.name,anchor,addOffices,autoAssign,...options,assignments:[],events:[]}));
  }catch(reason){
   const msg=readableUiError(reason,'Could not start PDF import.','write');
   if(alive.current)setError(msg);
   toast(msg,'error');
   return;
  }finally{inFlight.current=false;if(alive.current)setBusy(false);}
  void run();
 };
 const confirmOffices=async(offices:NonNullable<PdfSessionState['draft']>['offices'])=>{
  const state=current.current!.state,keys=new Set(offices.map(office=>office.key));
  try{await save({...state,officesReviewed:true,draft:{...state.draft!,offices:offices.map(office=>({...office,confirmed:true})),groups:state.draft!.groups.map(group=>({...group,tasks:group.tasks.map(task=>({...task,officeKey:keys.has(task.officeKey)?task.officeKey:''}))}))}});void run();}catch(reason){setError((reason as Error).message);}
 };
 const discard=async():Promise<boolean>=>{
  if(inFlight.current||!current.current)return false;
  inFlight.current=true;if(alive.current)setBusy(true);
  try{
   const sessionId=current.current.id;
   await save({...current.current.state,stage:'discarded',sourceText:undefined,draft:undefined,review:undefined});
   await clearImportFile(sessionId).catch(()=>{});
   current.current=null;
   if(alive.current){setSession(null);setError('');}
   return true;
  }finally{
   inFlight.current=false;if(alive.current)setBusy(false);
  }
 };
 return {session,busy,loading,error,message,result,projectContext:loadedProjectContext,upload,resume:run,confirmOffices,discard};
}

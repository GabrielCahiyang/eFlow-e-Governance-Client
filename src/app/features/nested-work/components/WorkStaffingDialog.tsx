import {useEffect,useRef,useState} from 'react';
import {useAuth} from '../../../contexts/AuthContext';
import {FeatureDialog} from '../../../components/ui/FeatureDialog';
import {Modal} from '../../../components/ui/Modal';
import {useToast} from '../../../components/ui/Toast';
import {useWorkImpactConfirmation} from '../hooks/useWorkImpactConfirmation';
import {useExplicitDraft} from '../../../shared/useExplicitDraft';
import {WorkPeoplePicker} from './WorkPeoplePicker';
import {captureStaffingBaseline,clearedStaffingAppointments,createStaffingRequest,scopedInvitationRequestAllowed,staffingCapabilities,staffingDraftError,staffingNodePath} from '../selectors/staffing';
import {compatibilityWorkWorkerIds,deduplicateWorkPersonIds,displayedWorkContributorIds,resolveWorkPersonName,workAssignmentPriority} from '../selectors/people';
import type {WorkCapabilityContext,WorkRequest,WorkTreeSnapshot,WorkTreeController} from '../types';
import '../nestedWork.css';
import {captureWorkEditorBaseline} from '../selectors/editorDraft';
import {workRequestFailure} from '../services/workRequestOutcome';
import {useWorkDraftRecovery} from '../hooks/useWorkDraftRecovery';
import {isCurrentWorkSnapshot} from '../selectors/capabilities';
import {useProjectOfficeContext} from '../../project-offices';
import {fetchMembers} from '../../project-members';
import {ACCESS_CHANGED_EVENT} from '../../project-access';
import {fetchWorkTree,hasWorkCommandReceipt} from '../services/workTreeService';
import {
 EMPTY_OVERLOAD_OVERRIDE,
 invalidateWorkloadCache,
 MemberWorkloadModal,
 OverloadMitigationPanel,
 overloadOverrideValidationError,
 projectMemberWorkload,
 recordWorkloadOverloadOverride,
 useOfficeWorkload,
 type OverloadOverrideState,
 type ProposedAssignmentRole,
} from '../../workload';

/** Narrow compatibility input for historical standalone callers.
 * The existing owner supplies its own snapshot/save/loading and current identity.
 * This dialog never creates another tree owner or starts a poller.
 */
export interface WorkStaffingController {
 rootId:string;actorId:string|null;data:WorkTreeSnapshot;loading:boolean;verificationFailed?:boolean;
 save:(request:WorkRequest)=>Promise<WorkTreeSnapshot>;
}
export interface WorkStaffingDialogProps {
 controller:WorkTreeController|WorkStaffingController;nodeId:string|null;readOnly?:boolean;executionBlocked?:boolean;contributorsOnly?:boolean;
 preselectedLeadId?:string;projectLeadId?:string|null;onClose:()=>void;onChanged:(receipt:WorkTreeSnapshot)=>void|Promise<void>;
}
export function WorkStaffingDialog(props:WorkStaffingDialogProps) {
 if('authorityFresh' in props.controller)return <ControlledWorkStaffingDialog {...props} controller={props.controller}/>;
 return <WorkStaffingDialogContent key={`${props.controller.actorId}:${props.controller.rootId}:${props.nodeId}`} {...props} controller={props.controller}/>;
}
function ControlledWorkStaffingDialog(props:Omit<WorkStaffingDialogProps,'controller'> & {controller:WorkTreeController}) {
 const {user}=useAuth();
 const source=props.controller;
 const data=source.data;
 if(!data||source.actorId!==(user?.id||null)||!isCurrentWorkSnapshot(data,{actorId:source.actorId,rootId:source.rootId,projectId:data.root.project,officeId:data.root.office,kind:data.root.kind,revision:data.revision}))return <FeatureDialog open title="Task/subtask people" onClose={props.onClose}><p role={source.loading?'status':'alert'}>{source.error||'Verify current work access before choosing people.'}</p></FeatureDialog>;
 const controller:WorkStaffingController={...source,data,verificationFailed:!source.authorityFresh||source.refreshPending||source.pending};
 return <WorkStaffingDialogContent key={`${controller.actorId}:${controller.rootId}:${props.nodeId}`} {...props} controller={controller}/>;
}
function WorkStaffingDialogContent({controller,nodeId,readOnly=false,executionBlocked=false,contributorsOnly=false,preselectedLeadId,projectLeadId,onClose,onChanged}:Omit<WorkStaffingDialogProps,'controller'> & {controller:WorkStaffingController}) {
 const {userProfile}=useAuth();
 const {toast}=useToast();
 const data=controller.data,context:WorkCapabilityContext={actorId:controller.actorId,rootId:controller.rootId,projectId:data.root.project,officeId:data.root.office,kind:data.root.kind,revision:data.revision,readOnly,executionBlocked};
 const effectiveProjectLeadId=projectLeadId??data.root.project_lead_id??null;
 const excludedLeadIds=!nodeId&&data.root.kind==='office'&&effectiveProjectLeadId?[effectiveProjectLeadId]:undefined;
 const safePreselectedLeadId=preselectedLeadId&&!excludedLeadIds?.includes(preselectedLeadId)?preselectedLeadId:undefined;
 const [captured]=useState(()=>{
  const staff=captureStaffingBaseline(data,nodeId,context),editor=captureWorkEditorBaseline(data,{command:nodeId?'staff':'root_lead',node:data.nodes.find(node=>node.id===nodeId),root:!nodeId},context.actorId,crypto.randomUUID());
  editor.fields.lead=staff.leadId||'';editor.fields.people=staff.workerIds;return editor;
 });
 const recovery=useWorkDraftRecovery(data,context,captured,contributorsOnly?'staffing_contributors':'staffing'),draftBaseline=recovery.baseline;
 const baseline=useRef({...captureStaffingBaseline(data,nodeId,context),revision:draftBaseline.revision,leadId:draftBaseline.fields.lead||null,workerIds:draftBaseline.fields.people}).current;
 const [lead,setLead]=useState<string|null>(recovery.initial?.fields.lead||safePreselectedLeadId||baseline.leadId),[workers,setWorkers]=useState(recovery.initial?.fields.people||baseline.workerIds);
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false);
 const officeState=useProjectOfficeContext();
 const [resolvedMemberIds,setResolvedMemberIds]=useState<string[]|null>(null);
 useEffect(()=>{
  if(data.root.kind!=='office'||!data.root.project){setResolvedMemberIds(null);return;}
  let live=true;
  const load=()=>{
   void fetchMembers(data.root.project)
    .then(snap=>{if(live)setResolvedMemberIds(snap.members.filter(m=>!m.office||m.office===data.root.office).map(m=>m.user_id));})
    .catch(()=>{if(live)setResolvedMemberIds(null);});
  };
  load();
  window.addEventListener(ACCESS_CHANGED_EVENT,load);
  return()=>{live=false;window.removeEventListener(ACCESS_CHANGED_EVENT,load);};
 },[data.root.kind,data.root.project,data.root.office]);
 const officeRow=officeState.offices.find(office=>office.office_id===data.root.office);
 const fallbackMemberIds=officeState.members.filter(member=>!officeRow||member.project_office_id===officeRow.id).map(member=>member.user_id);
 const projectMemberIds=new Set(resolvedMemberIds??fallbackMemberIds);
 const hasProjectRoster=resolvedMemberIds!==null||(!officeState.loading&&!officeState.error&&officeState.offices.length>0);
 const scopedPeople=data.root.kind==='office'&&hasProjectRoster
  ? data.people.filter(person=>projectMemberIds.has(person.id)||person.id===baseline.leadId||baseline.workerIds.includes(person.id))
  : data.people;
 const [leadOverride,setLeadOverride]=useState<OverloadOverrideState>(EMPTY_OVERLOAD_OVERRIDE);
 const [contributorOverride,setContributorOverride]=useState<OverloadOverrideState>(EMPTY_OVERLOAD_OVERRIDE);
 const [attemptedSubmit,setAttemptedSubmit]=useState(false);
 const [inspectUserId,setInspectUserId]=useState<string|null>(null);
 const workload=useOfficeWorkload(data.root.office,data.root.kind==='office'&&!readOnly);
 const leadRole:ProposedAssignmentRole=nodeId?'subtask_lead':'task_lead';
 const contributorRole:ProposedAssignmentRole=nodeId?'subtask_contributor':'task_contributor';
 const leadSummary=!contributorsOnly&&lead?workload.byUserId.get(lead):undefined;
 const leadAlreadyAssigned=Boolean(lead&&lead===baseline.leadId);
 const leadProjection=projectMemberWorkload(leadSummary,leadRole,workload.thresholds,{alreadyAssignedInRole:leadAlreadyAssigned});
 const newlyAddedOverloadedContributors=workers
  .filter(id=>id!==lead&&!baseline.workerIds.includes(id))
  .map(id=>({
   id,
   summary:workload.byUserId.get(id),
   projection:projectMemberWorkload(workload.byUserId.get(id),contributorRole,workload.thresholds,{alreadyAssignedInRole:false}),
  }))
  .filter(item=>item.projection?.projectedTier==='overloaded');
 const primaryOverloadedContributor=newlyAddedOverloadedContributors[0];
 const primaryOverloadedContributorId=primaryOverloadedContributor?.id||'';
 useEffect(()=>{setLeadOverride(EMPTY_OVERLOAD_OVERRIDE);setAttemptedSubmit(false);},[lead]);
 useEffect(()=>{setContributorOverride(EMPTY_OVERLOAD_OVERRIDE);setAttemptedSubmit(false);},[primaryOverloadedContributorId]);
 const leadOverloadError=overloadOverrideValidationError(leadProjection,leadOverride);
 const contributorOverloadError=primaryOverloadedContributor
  ? overloadOverrideValidationError(primaryOverloadedContributor.projection,contributorOverride)
  : '';
 const overloadError=leadOverloadError||contributorOverloadError;
 const request=useRef<WorkRequest|undefined>(recovery.initial?.request),confirmed=useRef(false),active=useRef(true),closed=useRef(false);
 useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
 const caps=staffingCapabilities(data,nodeId,context,contributorsOnly?undefined:lead);
 const selfLeadReviewerRisk=!nodeId&&data.root.kind==='office'&&userProfile?.role==='head'&&Boolean(lead)&&lead===context.actorId;
 // A quiet in-flight read does not invalidate an already verified response.
 // Preserve the existing save/read generation race; SQL rechecks the revision.
 const validationExcludedLeadIds=contributorsOnly?undefined:excludedLeadIds;
 const draftError=controller.verificationFailed?'Verify current work access before saving.':contributorsOnly&&lead!==baseline.leadId?'Lead appointments use the separate appointment action.':staffingDraftError(data,context,baseline,lead,workers,!!request.current,validationExcludedLeadIds);
 const dirty=!!request.current||lead!==baseline.leadId||JSON.stringify(workers)!==JSON.stringify(baseline.workerIds);
 const closeOwner=()=>{recovery.clear();if(!closed.current){closed.current=true;onClose();}};
 const guard=useExplicitDraft('Task/subtask people changes',dirty&&!saved,busy,closeOwner,`${controller.actorId}:${controller.rootId}:${nodeId}:${contributorsOnly?'contributors':'staffing'}`);
 const confirmation=useWorkImpactConfirmation(controller.rootId),locked=busy||!!request.current||saved||!!controller.verificationFailed;
 const lockReason=busy?'Saving…':saved?'Team saved.':request.current?'The last save was not confirmed. Press Try again.':'Refresh this task to edit its team.';
 const persist=()=>recovery.persist({baseline:draftBaseline,fields:{...draftBaseline.fields,lead:lead||'',people:workers},request:request.current});
 useEffect(()=>{if(!saved){if(dirty)persist();else recovery.clear();}},[lead,workers,busy,error,saved]);
 const latest=useRef({controller,context,lead,workers,draftError,overloadError,leadProjection,leadOverride,primaryOverloadedContributor,contributorOverride,onChanged});
 latest.current={controller,context,lead,workers,draftError,overloadError,leadProjection,leadOverride,primaryOverloadedContributor,contributorOverride,onChanged};
 const close=()=>{if(!guard.pendingRef.current)void guard.requestClose(closeOwner);};

 async function submit(){
  if(guard.pendingRef.current||confirmed.current||!request.current&&latest.current.draftError)return;
  setAttemptedSubmit(true);
  if(!request.current&&latest.current.overloadError){
   setError('');
   return;
  }
  guard.pendingRef.current=true;setBusy(true);setError('');
  let receipt:WorkTreeSnapshot|undefined;
  try{
   if(request.current&&await hasWorkCommandReceipt(controller.rootId,request.current)){
    confirmed.current=true;recovery.clear();setSaved(true);guard.markClean();
    try{const savedTree=await fetchWorkTree(controller.rootId);if(active.current)await latest.current.onChanged(savedTree);toast('People saved.','success');}catch{setError('People were saved, but the view could not refresh. Close and reload; do not submit again.');toast('People saved, but the view could not refresh.','warning');}
    return;
   }
   const current=latest.current;
   const candidate=request.current||createStaffingRequest(baseline,current.lead!,current.workers);
   let impactFingerprint:string|undefined;
   if(!request.current&&current.lead!==baseline.leadId){
    const snapshot=current.controller.data,fingerprint=JSON.stringify(snapshot),cleared=clearedStaffingAppointments(snapshot,nodeId);
    const retained=baseline.kind==='personal'&&!nodeId?[]:compatibilityWorkWorkerIds(current.lead,current.workers);
    const accepted=await confirmation.review(candidate,{title:baseline.leadId?'Change lead?':'Assign a lead?',description:`Make ${resolveWorkPersonName(snapshot.people,current.lead!)} the lead for this ${nodeId?'subtask':'task'}?`,actionLabel:baseline.leadId?'Change lead':'Assign lead',showSummary:false,isCurrent:()=>active.current&&!latest.current.draftError&&JSON.stringify(latest.current.controller.data)===fingerprint,details:impact=>{
     if(impact.allowed&&impact.affected_appointment_count!==cleared.length)throw new Error('Appointments changed while checking impact. Reload and review current work again.');
     return <div>
     {displayedWorkContributorIds(current.lead,retained).length>0&&<p>Also on this task: {displayedWorkContributorIds(current.lead,retained).map(id=>resolveWorkPersonName(snapshot.people,id)).join(', ')}.</p>}
     {!nodeId&&snapshot.root.kind==='office'&&userProfile?.role==='head'&&current.lead===context.actorId&&<p className="text-amber-800">Warning: assigning yourself as Task Lead while serving as Office Head prevents self-review. Ensure an independent Project Lead is assigned, or choose another Task Lead before submission.</p>}
     {cleared.length>0&&<>
      <p>{cleared.length} subtask{cleared.length===1?'':'s'} will need a new lead:</p>
      <ul>{cleared.map(node=><li key={node.id}>{staffingNodePath(snapshot,node.id)} — {resolveWorkPersonName(snapshot.people,node.lead_id!)}{node.status==='completed'?' (completed work is kept)':''}</li>)}</ul>
      <p>Team members and previous work will stay. Pending reviews will be checked again.</p>
     </>}
    </div>;}});
    if(accepted===null)return;
    impactFingerprint=accepted;
    if(!active.current)return;
    if(latest.current.draftError)throw new Error(latest.current.draftError);
    if(JSON.stringify(latest.current.controller.data)!==fingerprint)throw new Error('Work or permissions changed during confirmation. Review the current impact again.');
   }
   if(!request.current&&current.lead===baseline.leadId&&baseline.workerIds.some(id=>!current.workers.includes(id))){
    const snapshot=JSON.stringify(current.controller.data);
    const accepted=await confirmation.review(candidate,{title:'Remove contributors?',actionLabel:'Remove contributors',showSummary:false,description:'Remove these people from this task? Their previous work will stay.',isCurrent:()=>active.current&&!latest.current.draftError&&JSON.stringify(latest.current.controller.data)===snapshot,details:<p>{baseline.workerIds.filter(id=>!current.workers.includes(id)).map(id=>resolveWorkPersonName(current.controller.data.people,id)).join(', ')}</p>});
    if(accepted===null)return;
    impactFingerprint=accepted;
    if(JSON.stringify(latest.current.controller.data)!==snapshot)throw new Error('Work or permissions changed during confirmation. Review the current impact again.');
   }
   if(!active.current)return;
   if(latest.current.draftError)throw new Error(latest.current.draftError);
   const fresh=await fetchWorkTree(controller.rootId);
   if(!active.current)return;
   const checked=latest.current;
   const freshContext={...checked.context,revision:fresh.revision};
   const freshError=staffingDraftError(fresh,freshContext,baseline,checked.lead,checked.workers,false,validationExcludedLeadIds);
   if(freshError)throw new Error(freshError);
   if(!request.current){
    if(JSON.stringify(candidate.payload)!==JSON.stringify(createStaffingRequest(baseline,latest.current.lead!,latest.current.workers).payload))throw new Error('Draft terms changed during confirmation. Review the current impact again.');
    for(const value of Object.values(candidate.payload))if(Array.isArray(value))Object.freeze(value);
    request.current=Object.freeze({...candidate,payload:Object.freeze(candidate.payload),...(impactFingerprint!==undefined?{impactFingerprint}:{})});
   }
   persist();
   receipt=await latest.current.controller.save(request.current);
   if(!active.current)return;
   confirmed.current=true;recovery.clear();setSaved(true);guard.markClean();
   const savedState=latest.current;
   if(savedState.leadProjection?.requiresOverride&&savedState.lead){
    void recordWorkloadOverloadOverride({
     targetUserId:savedState.lead,
     contextType:nodeId?'subtask':'task',
     entityId:nodeId||controller.rootId,
     proposedRole:leadRole,
     reason:savedState.leadOverride.reason,
     snapshot:{
      currentPoints:savedState.leadProjection.currentPoints,
      projectedPoints:savedState.leadProjection.projectedPoints,
      addedPoints:savedState.leadProjection.addedPoints,
      projectedTier:savedState.leadProjection.projectedTier,
      reasons:savedState.leadProjection.reasons,
     },
    }).catch(()=>{toast('People saved, but the workload override note could not be recorded.','warning');});
   }
   if(savedState.primaryOverloadedContributor?.projection?.requiresOverride){
    const cp=savedState.primaryOverloadedContributor.projection;
    void recordWorkloadOverloadOverride({
     targetUserId:savedState.primaryOverloadedContributor.id,
     contextType:nodeId?'subtask':'task',
     entityId:nodeId||controller.rootId,
     proposedRole:contributorRole,
     reason:savedState.contributorOverride.reason,
     snapshot:{
      currentPoints:cp.currentPoints,
      projectedPoints:cp.projectedPoints,
      addedPoints:cp.addedPoints,
      projectedTier:cp.projectedTier,
      reasons:cp.reasons,
     },
    }).catch(()=>{toast('People saved, but the workload override note could not be recorded.','warning');});
   }
   invalidateWorkloadCache();
  }catch(reason){if(active.current){
   const failure=workRequestFailure(reason);
   // A confirmed rollback has no saved receipt to retry. Keep the fields editable.
   // Unknown outcomes retain the identical request to prevent duplicate writes.
   if(failure.kind==='confirmed_failure'){request.current=undefined;persist();}
   setError(/constraint|violates|relation |SQLSTATE/i.test(failure.message)?"We couldn't save this team. Check the current Lead and contributors before trying again.":failure.message);
  }}
  finally{guard.pendingRef.current=false;if(active.current)setBusy(false);}
  if(receipt&&active.current){
   try{await latest.current.onChanged(receipt);toast('People saved.','success');}catch{if(active.current)setError('People were saved, but the view could not refresh. Close and reload; do not submit again.');toast('People saved, but the view could not refresh.','warning');}
  }else if(receipt){
   toast('People saved.','success');
  }
 }
 const title=nodeId?'Subtask Lead and contributors':'Task lead and contributors';
 const showDraftAlert=!!draftError&&!busy&&(dirty||!!request.current||!!controller.verificationFailed||!caps.appointment.allowed);
 return <Modal isOpen title={title} description={nodeId?'Assign the subtask lead and contributors responsible for this step.':'Choose the primary Task Lead and optional contributors from project members.'} onClose={close} preventClose={busy} width="max-w-3xl">
  <form className="nw-staffing-form" aria-label="Task/subtask people changes" onSubmit={event=>{event.preventDefault();void submit();}}>
   <WorkPeoplePicker people={scopedPeople} lead={lead||''} excludedLeadIds={excludedLeadIds} selected={workers} onLead={setLead} onSelected={setWorkers}
    priority={nodeId?workAssignmentPriority(data,data.nodes.find(node=>node.id===nodeId)?.parent_subtask_id||null):undefined}
    appointmentCapability={contributorsOnly?{allowed:false,reason_code:'read_only',disabledReason:'Change the lead from the Lead menu.'}:caps.appointment} contributorCapability={caps.contributors} disabled={locked} disabledReason={lockReason}
    workloadByUser={workload.byUserId}
    onInspectWorkload={userId=>setInspectUserId(userId)}
    invite={!readOnly&&!locked?{project:data.root.project,office:data.root.office,root:controller.rootId,node:nodeId||undefined,canRequest:scopedInvitationRequestAllowed(data,nodeId,context)}:undefined}/>
   {!readOnly&&!contributorsOnly&&lead&&leadSummary&&leadProjection&&(leadProjection.projectedTier==='overloaded'||leadProjection.projectedTier==='heavy')&&(
    <OverloadMitigationPanel
     userId={lead}
     orgId={data.root.office}
     summary={leadSummary}
     thresholds={workload.thresholds}
     proposedRole={leadRole}
     alreadyAssignedInRole={leadAlreadyAssigned}
     excludedAlternativeIds={excludedLeadIds}
     override={leadOverride}
     onOverrideChange={next=>{setLeadOverride(next);setError('');}}
     onSwitchMember={nextUserId=>{setLead(nextUserId);setError('');}}
     showValidation={attemptedSubmit}
    />
   )}
   {!readOnly&&primaryOverloadedContributor?.summary&&(
    <OverloadMitigationPanel
     userId={primaryOverloadedContributor.id}
     orgId={data.root.office}
     summary={primaryOverloadedContributor.summary}
     thresholds={workload.thresholds}
     proposedRole={contributorRole}
     alreadyAssignedInRole={false}
     excludedAlternativeIds={[...(lead?[lead]:[]),...workers]}
     override={contributorOverride}
     onOverrideChange={next=>{setContributorOverride(next);setError('');}}
     onSwitchMember={nextUserId=>{
      setWorkers(prev=>deduplicateWorkPersonIds([...prev.filter(id=>id!==primaryOverloadedContributor.id),nextUserId]));
      setError('');
     }}
     showValidation={attemptedSubmit}
    />
   )}
   {selfLeadReviewerRisk&&<div role="status" className="nw-staffing-banner nw-staffing-banner--warn">Heads up: assigning yourself as both Office Head and Task Lead means you cannot review your own task submission. Unless an independent Project Lead is assigned on the project, final review submission will be blocked.</div>}
   {!nodeId&&data.root.kind==='office'&&!data.root.due&&Boolean(lead)&&<div role="status" className="nw-staffing-banner nw-staffing-banner--warn">Set a due date in the Due date column. Tasks without a due date will not be shown to the assigned leader.</div>}
   {showDraftAlert&&<p role="alert" className="nw-staffing-banner nw-staffing-banner--error">{draftError}</p>}
   {error&&<p role="alert" className="nw-staffing-banner nw-staffing-banner--error">{error}{request.current&&!saved?' Press Try again to check and finish the last save.':''}</p>}
   {saved&&<p role="status" className="nw-staffing-banner nw-staffing-banner--ok">People saved.</p>}
   {recovery.recovered&&<p role="status" className="nw-staffing-banner nw-staffing-banner--info">{recovery.stale?"Task details changed after this team draft was saved. Review the current Lead and contributors before saving.":'People draft recovered after current access verification.'}</p>}
   {recovery.storageFailed&&<p role="alert" className="nw-staffing-banner nw-staffing-banner--error">Draft recovery could not be stored in this tab. Keep the editor open to retain your changes.</p>}
   <div className="nw-staffing-footer"><button type="button" className="nw-staffing-btn nw-staffing-btn--secondary" disabled={busy} onClick={close}>{saved?'Close':'Cancel changes'}</button>
    {!saved&&<button type="submit" className="nw-staffing-btn nw-staffing-btn--primary" disabled={busy||(!request.current&&!!draftError)}>{busy?'Saving…':request.current?'Try again':'Save changes'}</button>}
   </div>
   {confirmation.dialog}
   {inspectUserId&&(
    <MemberWorkloadModal
     open
     userId={inspectUserId}
     userName={resolveWorkPersonName(data.people,inspectUserId)}
     orgId={data.root.office}
     onClose={()=>setInspectUserId(null)}
    />
   )}
  </form>
 </Modal>;
}

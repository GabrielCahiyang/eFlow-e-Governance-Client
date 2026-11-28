import { readableUiError } from '../../../shared/userFacingError';
import {fetchAccess} from '../../project-access';
import { useEffect, useState } from 'react';
import { FormField, SelectInput } from '../../../components/ui/FormField';
import { useToast } from '../../../components/ui/Toast';
import { useConfirmation } from '../../../components/ui/useConfirmation';
import { fetchPersonalCandidates } from '../services/workspaceService';
import type { PersonalCommand, PersonalSnapshot } from '../types';

export function PersonalProjectMembers({data,busy,run}:{data:PersonalSnapshot;busy:boolean;run:(command:PersonalCommand,payload:Record<string,unknown>)=>Promise<boolean>}){
 const { toast } = useToast();
 const confirmation = useConfirmation();
 const [reviewed,setReviewed]=useState(false);
 useEffect(()=>{let active=true;void fetchAccess(data.project.id).then(()=>{if(active)setReviewed(true);}).catch(()=>{});return()=>{active=false;};},[data.project.id]);
 const [candidates,setCandidates]=useState<{id:string;name:string}[]>([]),[selected,setSelected]=useState(''),[access,setAccess]=useState('member'),[error,setError]=useState('');
 const [pendingAction,setPendingAction]=useState<'grant'|string|null>(null);
 useEffect(()=>{let active=true;fetchPersonalCandidates(data.project.id).then(rows=>{if(active)setCandidates(rows);}).catch(error=>{if(active)setError(readableUiError(error, "Could not load eligible people.", 'read'));});return()=>{active=false;};},[data.project.id]);
 if(reviewed)return <p>Use Members and access terms above for recipient-bound sharing, explicit reapproval and reviewed removal.</p>;
 const disabled=busy||pendingAction!==null;
 return <section aria-label="Personal project membership"><h2>Project access</h2><p>Choose already onboarded people in your own Office. Membership applies to this project; it does not grant workspace administration or Office authority.</p>
  {error&&<p role="alert">{error}</p>}
  <form className="r3-members-form" onSubmit={async e=>{
   e.preventDefault();
   if(!selected||disabled)return;
   const target=candidates.find(p=>p.id===selected);
   setPendingAction('grant');
   try{
    if(await run('set_member',{user_id:selected,access,state:'active'})){
     setSelected('');
     toast(target?.name?`Project access granted to ${target.name}.`:'Project access granted.','success');
    }
   }catch(err){
    toast(readableUiError(err,'Could not grant project access.'),'error');
   }finally{
    setPendingAction(current=>current==='grant'?null:current);
   }
  }}>
   <FormField label="Person"><SelectInput value={selected} disabled={disabled} onChange={e=>setSelected(e.target.value)} options={[{value:'',label:'Choose person'},...candidates.filter(p=>p.id!==data.owner).map(p=>({value:p.id,label:p.name}))]}/></FormField>
   <FormField label="Project permission"><SelectInput value={access} disabled={disabled} onChange={e=>setAccess(e.target.value)} options={[{value:'viewer',label:'Viewer · read only'},{value:'member',label:'Member · assigned personal work'}]}/></FormField>
   <button type="submit" disabled={disabled||!selected}>{pendingAction==='grant'?'Granting…':'Grant project access'}</button>
  </form>
  <ul>{data.members.map(member=><li key={member.user_id}>{member.name} · {member.user_id===data.owner?'Workspace owner':`${member.access} · ${member.state}`}
   {member.user_id!==data.owner&&member.state==='active'&&data.project.status==='active'&&<button type="button" disabled={disabled} onClick={()=>void (async()=>{
    const confirmed=await confirmation.confirm({
     title:`Revoke access for ${member.name}?`,
     description:'They will lose access to this personal project until granted access again.',
     actionLabel:'Revoke access',
     danger:true,
    });
    if(!confirmed)return;
    setPendingAction(member.user_id);
    try{
     if(await run('set_member',{user_id:member.user_id,access:member.access,state:'revoked'})){
      toast(`Access revoked for ${member.name}.`,'success');
     }
    }catch(err){
     toast(readableUiError(err,'Could not revoke project access.'),'error');
    }finally{
     setPendingAction(current=>current===member.user_id?null:current);
    }
   })()}>{pendingAction===member.user_id?'Revoking…':`Revoke ${member.name}`}</button>}
  </li>)}</ul>
  <p>Unfinished assignments must be resolved before access removal. External invitations require the later sponsored invitation workflow.</p>
  {confirmation.dialog}
 </section>;
}

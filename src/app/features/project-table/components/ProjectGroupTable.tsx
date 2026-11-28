import { useProjectTaskBudgetTotal } from '../../budget';
import { useEffect, useRef, useState } from 'react';
import { ChevronRight,ChevronDown,MoreHorizontal } from 'lucide-react';
import { ActionMenu,InlineEditableText,WorkspacePopover,WorkspaceTooltip } from '../../../components/ui/workspace';
import { useToast } from '../../../components/ui/Toast';
import { readableUiError } from '../../../shared/userFacingError';
import { getCachedTasks, notifyTaskListeners, type Task } from '../../tasks';
import type { Subtask } from '../../subtasks';
import type { Organization,UserProfile } from '../../../types';
import type { ProjectColumn,ProjectGroup } from '../types';
import { PROJECT_COLUMNS } from '../types';
import { groupSummary,canEditProjectTask,tasksInGroup,type TableSort } from '../selectors';
import { updateProjectGroup,createInlineWorkspaceTask,reorderWorkspaceTasks } from '../services/workspaceService';
import { ProjectTaskRow } from './ProjectTaskRow';
import { InlineCreateRow } from './InlineCreateRow';
import { DEFAULT_COLUMN_WIDTHS, type ColumnWidths, type ResizableColumn } from '../columnLayout';
import { AddColumnButton } from './AddColumnButton';
import { TableColumnHeader } from './TableColumnHeader';
import { groupDeleteBlocker } from '../groupDeletion';
import { useGroupDeletion } from '../hooks/useGroupDeletion';
import type { TaskInspectorOrigin } from '../../task-inspector';
export function ProjectGroupTable({group,groups,tasks,allTasks,subtasks,columns,profiles,orgs,canManage,planningOnly=false,canStaff=false,canEditProjectWork=false,officeId,userId,projectId,projectStatus,projectLeadId,projectStartDate,projectTargetDate,onOpen,onOpenSubitem,refreshSubitems,refreshGroups,onHideColumn,onAddColumn,onSort,reorderable,run,widths=DEFAULT_COLUMN_WIDTHS,onResize,sort='manual',locked=false,inlineFocus=0}:{locked?:boolean;inlineFocus?:number;widths?:ColumnWidths;onResize?:(column:ResizableColumn,width:number)=>void;sort?:TableSort;group:ProjectGroup;groups:ProjectGroup[];tasks:Task[];allTasks:Task[];subtasks:Subtask[];columns:ProjectColumn[];profiles:UserProfile[];orgs:Organization[];canManage:boolean;planningOnly?:boolean;canStaff?:boolean;canEditProjectWork?:boolean;officeId:string;userId:string;projectId:string;projectStatus?:string;projectLeadId?:string;projectStartDate?:string;projectTargetDate?:string;onOpen:(id:string,section?:TaskInspectorOrigin['section'])=>void;onOpenSubitem:(s:Subtask,readOnly?:boolean)=>void;refreshSubitems:()=>Promise<void>;refreshGroups:()=>Promise<void>;onHideColumn:(c:ProjectColumn)=>void;onAddColumn:(c:ProjectColumn)=>void;onSort:(s:TableSort)=>void;reorderable:boolean;run:(f:()=>Promise<void>)=>Promise<void>}){
 const { toast } = useToast();
 const [collapsed,setCollapsed]=useState(false);const [savingColor,setSavingColor]=useState(false);const [reordering,setReordering]=useState(false);const summary=groupSummary(tasks);const fundedBudget=useProjectTaskBudgetTotal(tasks.map(task=>task.id));
 const section=useRef<HTMLElement>(null), focused=useRef(0), colorInFlight=useRef(false), reorderInFlight=useRef(false);
 const createdTaskId=useRef('');
 useEffect(()=>{
  if(!inlineFocus||focused.current===inlineFocus)return;
  if(collapsed){setCollapsed(false);return;}
  focused.current=inlineFocus;
  section.current?.querySelector<HTMLInputElement>('.pt-add-row .pt-inline-create__title')?.focus();
 },[inlineFocus,collapsed]);
 const taskIds=new Set(tasks.map(task=>task.id));const subitemCount=subtasks.filter(subtask=>taskIds.has(subtask.taskId)).length;
 const groupTasks=tasksInGroup(allTasks,group),allTaskIds=new Set(groupTasks.map(task=>task.id));
 const deletion=useGroupDeletion(group,refreshGroups,groupTasks.length,subtasks.filter(item=>allTaskIds.has(item.taskId)).length);const deleteReason=groupDeleteBlocker(group,allTasks,canManage&&!planningOnly,subtasks);
 const saveGroup=async(changes:Parameters<typeof updateProjectGroup>[1])=>{await updateProjectGroup(group.id,changes);await refreshGroups();};
 const updateColor=(color:string)=>{
  if(colorInFlight.current||color===group.color)return;
  colorInFlight.current=true;setSavingColor(true);
  void run(async()=>{
   try{await saveGroup({color});toast('Group updated.','success');}
   catch(error){toast(readableUiError(error,'Could not update group.','write'),'error');throw error;}
   finally{colorInFlight.current=false;setSavingColor(false);}
  });
 };
 const move=async(taskId:string,beforeId?:string)=>{const ordered=tasks.map(t=>t.id).filter(id=>id!==taskId);const index=beforeId?ordered.indexOf(beforeId):ordered.length;ordered.splice(Math.max(0,index),0,taskId);await reorderWorkspaceTasks(projectId,group.id,ordered);};
 const reorderTask=(taskId:string,beforeId?:string)=>{
  if(reorderInFlight.current)return;
  reorderInFlight.current=true;setReordering(true);
  void run(async()=>{
   try{await move(taskId,beforeId);toast('Task order updated.','success');}
   catch(error){toast(readableUiError(error,'Could not update task order.','write'),'error');throw error;}
   finally{reorderInFlight.current=false;setReordering(false);}
  });
 };
 const refreshCreatedTask=async()=>{
  await notifyTaskListeners();
  if(!getCachedTasks()?.some(task=>task.id===createdTaskId.current)) throw new Error('The saved task is not available in the table yet.');
 };
 return <section ref={section} className="pt-group" data-project-group-id={group.id} tabIndex={-1} style={{'--group-color':group.color} as React.CSSProperties} data-tour-id="project-task-group">
  <header><WorkspaceTooltip content={collapsed?'Expand group':'Collapse group'}><button type="button" aria-expanded={!collapsed} aria-label={(collapsed?'Expand ':'Collapse ')+group.title} onClick={()=>setCollapsed(!collapsed)}>{collapsed?<ChevronRight size={20}/>:<ChevronDown size={20}/>}</button></WorkspaceTooltip><InlineEditableText label={'group '+group.title} value={group.title} maxLength={120} disabled={!canManage||planningOnly} onSave={async title=>{await saveGroup({title});toast('Group updated.','success');}}/><span>{summary.count} task{summary.count===1?'':'s'} · {subitemCount} subtask{subitemCount===1?'':'s'}</span>
   {canManage&&!planningOnly&&<WorkspacePopover tooltip="Change group color" trigger={<button type="button" className="pt-color" disabled={savingColor} aria-label={'Color for '+group.title} style={{background:group.color}}/>}><div className="pt-colors">{['#087f8c','#579bfc','#00b97d','#8b6be8','#df526d','#f4ae36'].map(color=><button type="button" key={color} disabled={savingColor} style={{background:color}} aria-label={'Set group color '+color} onClick={()=>{updateColor(color);}}/>)}</div></WorkspacePopover>}
   <ActionMenu tooltip="Group actions" trigger={<button ref={deletion.trigger} type="button" aria-label={'Group actions for '+group.title}><MoreHorizontal size={17}/></button>} actions={[{id:'collapse',label:collapsed?'Expand group':'Collapse group',onSelect:()=>setCollapsed(!collapsed)},{id:'delete',label:'Delete group',disabled:!!deleteReason||deletion.busy||deletion.refreshFailed,disabledReason:deleteReason||(deletion.refreshFailed?'The group was deleted. Retry refreshing the table.':deletion.busy?'Deletion is in progress.':undefined),onSelect:()=>{void deletion.remove();}}]}/>
  </header>
  {deletion.dialog}
  {deletion.error&&<div role="alert" className="pt-error">{deletion.error}<button type="button" disabled={deletion.busy} onClick={()=>{void (deletion.refreshFailed?deletion.retryRefresh():deletion.remove());}}>{deletion.refreshFailed?'Retry refresh':'Retry deletion'}</button></div>}
  {collapsed?<div className="pt-collapsed"><span>{summary.completed} completed · {summary.progress}%</span><div className="pt-status-summary">{tasks.map(t=><i key={t.id} style={{background:({'completed':'#00b97d','for_review':'#8b6be8','in_progress':'#f4ae36'} as Record<string,string>)[t.status]||'#579bfc'}}/>)}</div><span>₱{fundedBudget===null?'…':fundedBudget.toLocaleString()} authorized</span></div>:<div className="pt-table-scroll" style={{'--pt-title-width':widths.task+'px','--pt-data-width':columns.reduce((sum,column)=>sum+widths[column],0)+'px'} as React.CSSProperties}><table className="pt-main-grid" aria-label={group.title+' tasks'}><colgroup><col style={{width:'var(--pt-action-width)'}}/><col style={{width:'var(--pt-effective-title-width)'}}/>{columns.map(column=><col key={column} style={{width:widths[column]}}/>)}<col style={{width:40}}/></colgroup><thead><tr><th className="pt-row-actions-col" scope="col" aria-label="Task actions"/><TableColumnHeader column="task" label="Task" width={widths.task} sort={sort} onResize={onResize} onHide={onHideColumn} onSort={onSort}/>{columns.map(column=><TableColumnHeader key={column} column={column} label={PROJECT_COLUMNS.find(item=>item.id===column)!.label} width={widths[column]} sort={sort} onResize={onResize} onHide={onHideColumn} onSort={onSort}/>)}<th scope="col" className="pt-add-column-col" aria-label="Column customization"><AddColumnButton columns={columns} onAdd={onAddColumn}/></th></tr></thead><tbody>
   {tasks.map((task,index)=><ProjectTaskRow key={task.id} task={task} tasks={allTasks} groups={groups} profiles={profiles} orgs={orgs} columns={columns} canSetOffice={canManage&&!planningOnly} locked={locked} projectStatus={projectStatus} projectLeadId={projectLeadId} projectStartDate={projectStartDate} projectTargetDate={projectTargetDate} editable={canEditProjectTask(task,canManage||canStaff,officeId)} delegatedEdit={canEditProjectTask(task,canEditProjectWork,officeId)} userId={userId} subtasks={subtasks.filter(s=>s.taskId===task.id)} onOpen={section=>onOpen(task.id,section)} onOpenSubitem={onOpenSubitem} refreshSubitems={refreshSubitems} reorderable={reorderable&&!reordering} run={run} onMove={offset=>{const target=tasks[index+offset];if(!target)return;reorderTask(task.id,offset<0?target.id:tasks[index+2]?.id);}}/>)}
   {!tasks.length&&<tr><td colSpan={columns.length+3} className="pt-empty-group">No tasks in this group.</td></tr>}
   {canManage&&<tr className="pt-add-row"><td className="pt-row-actions-cell"/><td className="pt-add-title" colSpan={columns.length+2}><InlineCreateRow key={userId} label={'Add task to '+group.title} itemName="task" maxLength={300} recoveryKey={`eflow:inline-task:${userId}:${projectId}:${group.id}`} onCreate={async(title,request)=>{createdTaskId.current=await createInlineWorkspaceTask(projectId,group.id,userId,title,request);}} onCreated={refreshCreatedTask}/></td></tr>}
  </tbody><tfoot><tr><td className="pt-row-actions-cell"/><td className="pt-summary-title">{summary.count} tasks · {summary.progress}% complete</td>{columns.map(c=><td key={c}>{c==='budget'?fundedBudget===null?'…':'₱'+fundedBudget.toLocaleString():c==='progress'?summary.completed+' completed':''}</td>)}<td className="pt-column-spacer"/></tr></tfoot></table></div>}
 </section>;
}

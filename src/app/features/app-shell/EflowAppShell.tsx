import { readableUiError } from '../../shared/userFacingError';
import { focusActivatedButton } from "../../shared/focusActivatedButton";
import { scopeTasks, TaskDepartmentProvider } from "../tasks";
import {ViewLoadingState} from '../../components/ui/ViewLoadingState';
import { useCallback, useEffect, useMemo, useState,useRef } from "react";
import { useAuth } from "../../contexts/AuthContext";
import {
  buildShellNavigation,
  getRoleNavigationCandidates,
  getSidebarContent,
  getNavigationPath,
  readRouteFiscalYear,
  RoleContent,
  useRoleNavigationState,
  type NavigationRestore,
  type NavigationGroupId,getPresentationGroup,getContextEntry,
} from "../navigation";
import { FeatureDialog } from "../../components/ui/FeatureDialog";
import { WorkspaceNavigationContext } from "../../shared/WorkspaceNavigationContext";
import { useMediaQuery } from "../../shared/useMediaQuery";
import { NavigationDiscardDialog } from "./components/NavigationDiscardDialog";
import { NavigationSearchDialog } from "./components/NavigationSearchDialog";
import { MobileNavigationBar } from "./components/MobileNavigationBar";
import { GuidedTourProvider } from "../guided-tours";
import {
  useOrgs,
  useProjectsData,
  useTasksData,
} from "../../hooks/useSupabaseData";
import { isTaskLead } from "../../services/taskSelectors";
import { EflowTopBar } from "./components/EflowTopBar";
import { MessagesProvider, MessagesWorkspace } from '../chat-calls';
import { TaskDetailDrawer } from '../task-inspector';
import { ProductivitySidebar } from "./components/ProductivitySidebar";
import "./eflowAppShell.css";
import "./navigationV2.css";
import { getNavigationActionAlerts } from "./navigationActionAlerts";
import {useContextDestinations} from './useContextDestinations';
import {NAVIGATION_LOCATION_EVENT} from '../../shared/navigationHistory';
import { usePendingPlanDrafts } from "./usePendingPlanDrafts";
import { useStartupWarmup } from "./useStartupWarmup";
import { getDescendantOrgIds } from "../../../lib/supabaseService";
import { Megaphone, X } from "lucide-react";
import { usePresentationBranding } from "../administration";
import { OnboardingWorkspace } from "../onboarding";
import { WorkspaceRecoveryState } from "./components/WorkspaceRecoveryState";
import { PersonalWorkspace, WorkspaceScopeContext, WorkspaceSelector, useWorkspaceState, buildWorkspaceNavigation,selectWorkspace } from '../workspaces';
import { buildVisibleTourSections } from './tourNavigationOrder';

interface EflowAppShellProps {
  role: string;
}

export function EflowAppShell({ role }: EflowAppShellProps) {
  const { can, user, userProfile } = useAuth();
  const userId = user?.id;
  const actor=useRef(userId);actor.current=userId;
  const navigationGeneration=useRef(0);
  useEffect(()=>{const invalidate=()=>{navigationGeneration.current++;};window.addEventListener(NAVIGATION_LOCATION_EVENT,invalidate);window.addEventListener('popstate',invalidate);return()=>{window.removeEventListener(NAVIGATION_LOCATION_EVENT,invalidate);window.removeEventListener('popstate',invalidate);};},[]);
  const [contextError,setContextError]=useState('');
  const [messageTask, setMessageTask] = useState<string>();
  const [dismissedNotice, setDismissedNotice] = useState<string>('');
  const branding = usePresentationBranding(userId);
  useEffect(()=>setContextError(''),[userId]);
  const officeId = userProfile?.org_id || userProfile?.departmentId || '';
  const operational = ['head','member','accounting_staff'].includes(userProfile?.role || role);
  const workspaceState = useWorkspaceState(userId || '', officeId, operational && userProfile?.is_active !== false, true);
  const currentWorkspace = workspaceState.snapshot?.workspace;
  const personal = currentWorkspace?.kind === 'personal';
  const officeContext = currentWorkspace?.kind === 'office' && currentWorkspace.office_id !== officeId;
  const getInitialPage = useCallback(
    (section: string) => {
      const content = getSidebarContent(role, section);
      return content.sections[0]?.items[0]?.label;
    },
    [role],
  );
  const { activePage, activeSection, selectPageAsync } = useRoleNavigationState(
    role,
    getInitialPage,
    userId,
  );
  // Global discovery keeps the same authorized Office source regardless of the
  // selected workspace. This flag discovers appointments; it grants no action.
  const globalDiscovery=['personal_work','inbox'].includes(activeSection);
  const { tasks, loading: tasksLoading } = useTasksData(globalDiscovery||!workspaceState.loading);
  const { projects, loading: projectsLoading } = useProjectsData(!personal && !workspaceState.loading);
  const officeProjectRevision = projects.map(project=>`${project.id}:${project.status}:${project.title}`).join('|');
  const previousOfficeRevision = useRef(officeProjectRevision);
  useEffect(()=>{ if(previousOfficeRevision.current===officeProjectRevision) return; previousOfficeRevision.current=officeProjectRevision; if(currentWorkspace?.kind==='office') void workspaceState.refresh(); },[officeProjectRevision]);
  const { orgs, loading: orgsLoading } = useOrgs();
  const planDrafts = usePendingPlanDrafts(personal ? undefined : userId);
  const [isMobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const searchReturnFocus = useRef<HTMLElement | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const helpOpenRef = useRef(helpOpen);
  helpOpenRef.current = helpOpen;
  const helpReturnFocus = useRef<HTMLElement | null>(null);
  const desktop = useMediaQuery("(min-width: 1024px)");

  // Keep the browser tab useful as users move between role-specific menus.
  // The login route owns the base "eFlow" title; the authenticated shell sets
  // the currently selected destination without changing navigation behavior.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sectionLabel =
      activeSection === "settings"
        ? "Settings"
        : getRoleNavigationCandidates(role).find(
            (item) => item.id === activeSection,
          )?.label;
    const activity = activePage?.trim() || sectionLabel || "eFlow";
    document.title = activity;
  }, [activePage, activeSection, role]);

  const hasLeadingWork =
    Boolean(userId) && tasks.some((task) => isTaskLead(task, userId));
  const actionAlerts = getNavigationActionAlerts({
    tasks,
    projects,
    drafts: planDrafts,
    userId,
    role: userProfile?.role,
    orgId: userProfile?.org_id || userProfile?.departmentId,
  });
  const roleNavigationItems = useMemo(
    () =>
      buildShellNavigation({
        role,
        persistedRole: userProfile?.role,
        can,
        hasLeadingWork,
        alerts: actionAlerts,
      }),
    [
      role,
      userProfile?.role,
      can,
      hasLeadingWork,
      actionAlerts.projects,
      actionAlerts.reviews,
    ],
  );
  const navigationItems = useMemo(() => buildWorkspaceNavigation(roleNavigationItems,personal,Boolean(officeContext)),[roleNavigationItems,personal,officeContext]);
  const rememberedContext=useContextDestinations({user:userId||'',role,group:getPresentationGroup(role,activeSection),section:activeSection,page:activePage,workspaceId:currentWorkspace?.id||workspaceState.requested||officeId||'unassigned',items:navigationItems,loading:operational&&workspaceState.loading||projectsLoading});
  const workspaceName = useMemo(() => {
    const orgId = userProfile?.org_id || userProfile?.departmentId;
    return (
      orgs.find((org) => org.id === orgId)?.name ||
      (role === "admin" ? "LEDIPO" : "Organization not assigned")
    );
  }, [orgs, role, userProfile?.departmentId, userProfile?.org_id]);

  const handlePageSelect = useCallback(
    async (section: string, page: string, projectId?: string,restore?:NavigationRestore) => {
      const run=++navigationGeneration.current;
      setContextError('');
      if (section === 'messages') {
        const accepted = await selectPageAsync(section, page);
        if (accepted) { setMobileNavigationOpen(false); setSearchOpen(false); }
        return accepted;
      }
      if(restore){
        const identity=userId,parameters={...restore.parameters};
        const isCurrent=()=>actor.current===identity&&navigationGeneration.current===run;
        if(parameters.workScope&&!workspaceState.workspaces.some(workspace=>workspace.id===parameters.workScope))delete parameters.workScope;
        if(section==='projects'&&restore.workspaceId&&restore.workspaceId!=='unassigned'){
          if(!workspaceState.workspaces.some(workspace=>workspace.id===restore.workspaceId))return selectPageAsync('projects','Projects');
          try{
            const snapshot=await selectWorkspace(restore.workspaceId);if(!isCurrent())return false;
            if(projectId&&!snapshot.projects.some(project=>project.id===projectId)){projectId=undefined;for(const key of ['project','view','plans'])delete parameters[key];}
          }catch(error){if(isCurrent())setContextError(readableUiError(error, "Could not verify the saved workspace.", 'write'));return false;}
        }
        if(!isCurrent())return false;
        if(officeId&&(personal||officeContext)&&!['dashboard','projects','personal_work','inbox','settings'].includes(section)){
          delete parameters.workspace;
          return workspaceState.select(officeId,{pathname:getNavigationPath(section),page,parameters,isCurrent});
        }
        if(['projects','dashboard'].includes(section)&&restore.workspaceId&&restore.workspaceId!==currentWorkspace?.id&&workspaceState.workspaces.some(workspace=>workspace.id===restore.workspaceId)){
          const accepted=await workspaceState.select(restore.workspaceId,{pathname:getNavigationPath(section),page,project:projectId,view:parameters.view,parameters,isCurrent});
          if(accepted){setMobileNavigationOpen(false);setSearchOpen(false);}return accepted;
        }
        delete parameters.workspace;
        const accepted=await selectPageAsync(section,page,{project:projectId,view:parameters.view,parameters,isCurrent});if(accepted){setMobileNavigationOpen(false);setSearchOpen(false);}return accepted;
      }
      const shortcut = workspaceState.snapshot?.projects.find(project => project.id === projectId && project.shortcut);
      if (shortcut?.home_workspace_id) {
        const accepted=await workspaceState.select(shortcut.home_workspace_id,{pathname:'/projects',page:'Projects',project:shortcut.id,view:'tasks'});
        if(accepted){setMobileNavigationOpen(false);setSearchOpen(false);}return accepted;
      }
      if(officeId && (personal && !['dashboard','projects','personal_work','inbox','settings'].includes(section) || officeContext && !['dashboard','projects','personal_work','inbox','settings'].includes(section))){
        const accepted=await workspaceState.select(officeId,{pathname:getNavigationPath(section),page});
        if(accepted){setMobileNavigationOpen(false);setSearchOpen(false);}return accepted;
      }
      const accepted = await selectPageAsync(
        section,
        page,
        projectId ? { project: projectId, view: "tasks", parameters: { project: projectId, view: 'tasks' } } : section === 'projects' ? { parameters: {} } : undefined,
      );
      if (accepted !== false) {
        setMobileNavigationOpen(false);
        setSearchOpen(false);
      }
      return accepted;
    },
    [selectPageAsync, workspaceState.snapshot,workspaceState.workspaces, workspaceState.select,personal,officeContext,officeId,userId,currentWorkspace?.id],
  );

  const tourSections = useMemo(
    () =>
      buildVisibleTourSections({
        items: navigationItems,
        role: userProfile?.role || role,
        workspaceKind: currentWorkspace?.kind,
      }),
    [currentWorkspace?.kind, navigationItems, role, userProfile?.role],
  );
  const openSearch = () => {
    searchReturnFocus.current = isMobileNavigationOpen
      ? document.querySelector<HTMLElement>('button[aria-label="Open navigation"]')
      : document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMobileNavigationOpen(false);
    setSearchOpen(true);
  };
  const changeHelpOpen = (open: boolean, trigger?: HTMLElement | null) => {
    if (!open) { setHelpOpen(false); return; }
    helpReturnFocus.current = isMobileNavigationOpen
      ? document.querySelector<HTMLElement>('button[aria-label="Open navigation"]')
      : trigger || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setMobileNavigationOpen(false);
    setHelpOpen(true);
  };
  const openHelp = () => changeHelpOpen(true);
  const closeNavigation = useCallback(() => setMobileNavigationOpen(false), []);
  const workspaceHost = useMemo(
    () => ({ closeNavigation }),
    [closeNavigation],
  );
  const handlePrimarySelect=(group:NavigationGroupId)=>{
    const saved=group!==getPresentationGroup(role,activeSection)?rememberedContext(group):undefined;
    if(saved){void handlePageSelect(saved.section,saved.page,saved.parameters.project,saved);return;}
    const item=getContextEntry(navigationItems,group,activeSection);
    if(item)void handlePageSelect(item.id,item.id===activeSection?activePage||item.pages[0].label:item.pages[0].label);
  };
  const sidebarProps = {
    onPrimarySelect:handlePrimarySelect,
    activePage,
    activeSection,
    navigationItems,
    personalToolItems: roleNavigationItems,
    onPageSelect: handlePageSelect,
    workspaceName: currentWorkspace?.name || (workspaceState.error && workspaceState.requested !== officeId ? 'Workspace unavailable' : workspaceName),
    role,
    onSearch: openSearch,
    onHelp: openHelp,
    userId: userId || '',
    workspaceId: currentWorkspace?.id || workspaceState.requested || officeId || 'unassigned',
    projects: workspaceState.snapshot?.projects || (workspaceState.unavailable && !new URLSearchParams(window.location.search).has('workspace') ? projects : []),
    projectsLoading: operational && workspaceState.loading || projectsLoading,
    workspaceKind: currentWorkspace?.kind,
    workspaceSelector: operational ? <WorkspaceSelector name={currentWorkspace?.name || (workspaceState.error && workspaceState.requested !== officeId ? 'Workspace unavailable' : workspaceName)} currentId={currentWorkspace?.id} workspaces={workspaceState.workspaces} recent={workspaceState.recent} userId={userId || ''} ownerName={userProfile?.full_name || 'You'} loading={workspaceState.loading} error={workspaceState.error} available={!workspaceState.unavailable} onSelect={async id=>{const accepted=await workspaceState.select(id);if(accepted){setMobileNavigationOpen(false);setSearchOpen(false);}return accepted;}} onCreated={()=>{setMobileNavigationOpen(false);setSearchOpen(false);}} onRefresh={workspaceState.refresh} /> : undefined,
  };
  const explicitWorkspace = new URLSearchParams(window.location.search).has('workspace');
  const blockedScope = !['personal_work','inbox'].includes(activeSection)&&operational && (workspaceState.loading || (!currentWorkspace && (explicitWorkspace || Boolean(workspaceState.error && !workspaceState.unavailable))));
  const workspaceScope = currentWorkspace ? { workspace: currentWorkspace, userId: userId || '', officeProjectIds: (workspaceState.snapshot?.projects || []).filter(p=>p.kind==='office').map(p=>p.id), projectIds: (workspaceState.snapshot?.projects || []).filter(p=>!p.shortcut).map(p=>p.id), includeCreatedOfficeProject: workspaceState.includeCreatedOfficeProject } : null;

  useStartupWarmup({
    actorId: userId || "",
    role,
    officeId,
    activeSection,
    fiscalYear: readRouteFiscalYear(new URLSearchParams(window.location.search).get("fy")),
    sections: new Set(navigationItems.map(item => item.id)),
    workspace: workspaceState.snapshot,
    officeTaskIds: scopeTasks(tasks, getDescendantOrgIds(orgs, userProfile?.org_id)).map(task => task.id),
  }, Boolean(userId) && !workspaceState.loading && !tasksLoading && !projectsLoading && !orgsLoading);

  return (
    <MessagesProvider key={userId} userId={userId}>
    <TaskDepartmentProvider
      organizations={orgs}
      defaultDepartmentId={userProfile?.org_id || userProfile?.departmentId}
    >
      <GuidedTourProvider
        activePage={activePage}
        activeSection={activeSection}
        onNavigate={handlePageSelect}
        role={userProfile?.role || role}
        sections={tourSections}
        userId={user?.id || ""}
      >
        <WorkspaceNavigationContext.Provider value={workspaceHost}>
          <NavigationDiscardDialog />
          <div
            className="eflow-app-shell"
            data-tour-id="application-shell"
            onClickCapture={(event) => focusActivatedButton(event.target)}
          >
            <a className="eflow-skip-link" href="#eflow-active-workspace">
              Skip to workspace
            </a>
            <EflowTopBar
              activePage={activePage}
              activeSection={activeSection}
              canOpenReviews={
                role !== "admin" &&
                (can("navigation.reviews") || can("tasks.verify") || hasLeadingWork)
              }
              onOpenMobileNavigation={() => setMobileNavigationOpen(true)}
              onPageSelect={handlePageSelect}
              role={role}
              helpOpen={helpOpen}
              onHelpOpenChange={changeHelpOpen}
              helpReturnFocusTarget={helpReturnFocus.current}
            />
            <div className="eflow-app-shell__body">
              {desktop && (
                <div className="eflow-app-shell__desktop-navigation">
                  <ProductivitySidebar {...sidebarProps} />
                </div>
              )}
              <main
                className="eflow-app-shell__workspace eflow-scroll-region"
                aria-label="Active workspace"
                id="eflow-active-workspace"
                tabIndex={-1}
              >
                {branding.maintenance_banner_enabled === "true" &&
                  branding.maintenance_banner_message.trim() &&
                  dismissedNotice !== branding.maintenance_banner_message.trim() && (
                    <div
                      role="status"
                      className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-[13px] text-amber-900"
                    >
                      <span className="flex items-center gap-2.5">
                        <Megaphone size={15} aria-hidden="true" className="shrink-0 text-amber-700" />
                        <span>{branding.maintenance_banner_message.trim()}</span>
                      </span>
                      <button
                        type="button"
                        aria-label="Dismiss maintenance notice"
                        onClick={() =>
                          setDismissedNotice(branding.maintenance_banner_message.trim())
                        }
                        className="rounded-md p-1 text-amber-700 hover:bg-amber-100"
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                <OnboardingWorkspace onNavigate={handlePageSelect} />
                {contextError&&<p role="alert" className="eflow-context-error">{contextError}</p>}
                {activeSection === 'messages' || (activeSection === 'inbox' && activePage === 'Messages') ? (
                  <div className="eflow-inbox-messages-shell">
                    <MessagesWorkspace userId={userId} userName={userProfile?.fullName} onOpenTask={setMessageTask} onOpenProject={id => void handlePageSelect('projects','Projects',id)} />
                    {messageTask && <TaskDetailDrawer taskId={messageTask} task={null} presentation="dialog" origin={{ view: 'Messages' }} onClose={() => setMessageTask(undefined)} />}
                  </div>
                )
                  : blockedScope ? workspaceState.loading&&!workspaceState.error ? <ViewLoadingState/> : <WorkspaceRecoveryState error={workspaceState.error} onRetry={workspaceState.refresh} />
                  : personal && !['dashboard','personal_work','settings','inbox','users','permissions','org_tree','audit','administration','migration'].includes(activeSection) ? <PersonalWorkspace key={`${userId}:${currentWorkspace.id}`} workspace={currentWorkspace} projects={workspaceState.snapshot?.projects || []} userId={userId || ''} ownerName={userProfile?.full_name || 'You'} officeId={officeId} section={activeSection} onOpen={id=>void handlePageSelect('projects','Projects',id)} onRefresh={workspaceState.refresh} />
                  : officeContext && !['dashboard','personal_work','inbox','projects','settings'].includes(activeSection) ? <div className="eflow-workspace"><p>Select a project in this shared Office context, or return to your Office to use Office tools.</p><button type="button" onClick={()=>void workspaceState.select(officeId)}>Return to my Office</button></div>
                  : <WorkspaceScopeContext.Provider value={workspaceScope}><RoleContent
                  key={`${userId}:${currentWorkspace?.id || officeId || 'unassigned'}`}
                  activePage={activePage}
                  activeSection={activeSection}
                  hasLeadingWork={hasLeadingWork}
                  leadershipLoading={tasksLoading}
                  role={role}
                  onNavigate={handlePageSelect}
                /></WorkspaceScopeContext.Provider>}
              </main>
            </div>
            <footer className="eflow-illustration-credit" aria-label="Illustration credit">
              <a href="https://storyset.com/" target="_blank" rel="noreferrer">Illustrations by Storyset</a>
            </footer>
            {!desktop && (
              <MobileNavigationBar
                onPrimarySelect={handlePrimarySelect}
                items={navigationItems}
                role={role}
                activeSection={activeSection}
                onNavigate={handlePageSelect}
                onMore={() => setMobileNavigationOpen(true)}
              />
            )}
          </div>

          {isMobileNavigationOpen && (
            <FeatureDialog
              title="Navigation"
              onClose={closeNavigation}
              onCloseAutoFocus={event => { if (searchOpenRef.current || helpOpenRef.current) event.preventDefault(); }}
              contentClassName="eflow-mobile-navigation-dialog"
            >
              <div className="eflow-mobile-navigation">
                <ProductivitySidebar
                  {...sidebarProps}
                  mobile
                />
              </div>
            </FeatureDialog>
          )}
          {searchOpen && (
            <NavigationSearchDialog
              items={navigationItems}
              projects={sidebarProps.projects}
              loading={sidebarProps.projectsLoading}
              onClose={() => setSearchOpen(false)}
              returnFocusTarget={searchReturnFocus.current}
              onSelect={handlePageSelect}
            />
          )}
        </WorkspaceNavigationContext.Provider>
      </GuidedTourProvider>
    </TaskDepartmentProvider>
    </MessagesProvider>
  );
}

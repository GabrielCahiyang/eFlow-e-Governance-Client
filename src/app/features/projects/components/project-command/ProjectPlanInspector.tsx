import { EmptyStateIllustration } from '../../../../components/ui/EmptyStateIllustration';
import { DateInput } from '../../../../components/ui/DateInput';
import { INPUT_LIMITS } from '../../../../shared/inputLimits';
import { calendarMinDate, getPhilippineCalendarDate, scheduleRangeError, scheduledDateError } from '../../../../shared/calendarDates';
import { formatManilaDate } from '../../../../shared/calendarDisplay';
import { useEffect, useRef, useState } from "react";
import {
  Avatar,
  Button,
  EmptyState,
  IconButton,
  Label,
  TextArea,
  TextField,
} from "@vibe/core";
import {
  Add,
  Close,
  Delete,
  MoveArrowDown,
  MoveArrowUp,
  Settings,
  Update,
} from "@vibe/icons";
import { Calendar, Clock, Sparkles } from "lucide-react";
import type { UserProfile } from "../../../../types";
import { useToast } from "../../../../components/ui/Toast";
import { useConfirmation } from "../../../../components/ui/useConfirmation";
import { readableUiError } from "../../../../shared/userFacingError";
import { ProjectLifecycleLabel } from "../../presentation/projectPresentation";
import {
  createMilestone,
  deleteMilestone,
  reorderMilestones,
  setMilestoneManualStatus,
  updateMilestone,
  updateProject,
} from "../../services/projectService";
import type {
  MilestoneStatus,
  ProjectPriority,
  ProjectStatus,
} from "../../services/types";
import type { ProjectCommandData } from "./types";

export interface ProjectPlanInspectorProps {
  data: ProjectCommandData;
  profiles: UserProfile[];
  canManage: boolean;
  isOpen: boolean;
  onClose: () => void;
  selectedActivityId?: string | null;
  onSelectActivity?: (activityId: string | null) => void;
}

export function ProjectPlanInspector({
  data,
  profiles,
  canManage,
  isOpen,
  onClose,
  selectedActivityId,
  onSelectActivity,
}: ProjectPlanInspectorProps) {
  const { toast } = useToast();
  const confirmation = useConfirmation();
  const project = data.project;
  const locked = project.status === "archived" || !canManage;
  const ownerProfile = profiles.find((p) => p.id === project.ownerId);

  const [activeTab, setActiveTab] = useState<"activities" | "settings">("activities");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [form, setForm] = useState({
    title: project.title,
    description: project.description,
    status: project.status,
    priority: project.priority,
    startDate: project.startDate || "",
    targetDate: project.targetDate || "",
    ownerId: project.ownerId || "",
  });

  const [newMilestone, setNewMilestone] = useState("");
  const [newDue, setNewDue] = useState("");
  const activityListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setForm({
      title: project.title,
      description: project.description,
      status: project.status,
      priority: project.priority,
      startDate: project.startDate || "",
      targetDate: project.targetDate || "",
      ownerId: project.ownerId || "",
    });
  }, [project]);

  // When an activity is selected from the timeline, switch to activities tab and scroll to it
  useEffect(() => {
    if (selectedActivityId) {
      setActiveTab("activities");
      const element = document.getElementById(`plan-inspector-activity-${selectedActivityId}`);
      if (element) {
        element.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }, [selectedActivityId]);

  if (!isOpen) return null;

  const runLocked = async (work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await work();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const saveProject = () =>
    runLocked(async () => {
      const issue = scheduleRangeError(form.startDate, form.targetDate, project.startDate || '', project.targetDate || '');
      if (issue) { toast(issue, 'error'); return; }
      try {
        await updateProject(project.id, form, project.metadataVersion);
        toast("Project plan settings updated.", "success");
      } catch (error) {
        toast(readableUiError(error, "Could not update the project settings.", "write"), "error");
      }
    });

  const addMilestone = () =>
    runLocked(async () => {
      if (!newMilestone.trim()) return;
      const issue = scheduledDateError(newDue, { latest: project.targetDate || '', label: 'Activity due date' });
      if (issue) { toast(issue, 'error'); return; }
      try {
        await createMilestone(project.id, newMilestone.trim(), newDue || null);
        setNewMilestone("");
        setNewDue("");
        toast("Activity added to plan.", "success");
      } catch (error) {
        toast(readableUiError(error, "Could not add the activity.", "write"), "error");
      }
    });

  const moveMilestone = (index: number, direction: -1 | 1) =>
    runLocked(async () => {
      const destination = index + direction;
      if (destination < 0 || destination >= data.milestones.length) return;
      const ids = data.milestones.map((milestone) => milestone.id);
      const [moved] = ids.splice(index, 1);
      ids.splice(destination, 0, moved);
      try {
        await reorderMilestones(project.id, ids);
        toast("Activity order updated.", "success");
      } catch (error) {
        toast(readableUiError(error, "Could not reorder activities.", "write"), "error");
      }
    });

  const handleUpdateMilestone = (milestoneId: string, patch: { title: string; dueDate: string | null }) =>
    runLocked(async () => {
      try {
        await updateMilestone(milestoneId, patch);
        toast("Delivery activity saved.", "success");
      } catch (error) {
        toast(readableUiError(error, "Could not save delivery activity.", "write"), "error");
      }
    });

  const handleStatusChange = (milestoneId: string, status: MilestoneStatus) =>
    runLocked(async () => {
      try {
        await setMilestoneManualStatus(milestoneId, status, "");
        toast("Health status updated.", "success");
      } catch (error) {
        toast(readableUiError(error, "Could not update health status.", "write"), "error");
      }
    });

  const handleDeleteMilestone = async (milestone: ProjectCommandData["milestones"][number]) => {
    if (inFlight.current) return;
    const accepted = await confirmation.confirm({
      title: "Delete delivery activity?",
      description: `Remove “${milestone.title}” from this project plan? This action cannot be undone.`,
      actionLabel: "Delete activity",
      danger: true,
    });
    if (!accepted) return;
    await runLocked(async () => {
      try {
        await deleteMilestone(milestone.id);
        toast("Delivery activity deleted.", "success");
      } catch (error) {
        toast(readableUiError(error, "Could not delete delivery activity.", "write"), "error");
      }
    });
  };

  return (
    <aside
      className="eflow-plan-inspector"
      aria-label="Manage project plan"
      role="dialog"
      aria-modal="false"
    >
      <div className="eflow-plan-inspector__header">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-blue-600">
            <Sparkles size={13} />
            <span>Project Planning</span>
          </div>
          <h3 className="eflow-plan-inspector__title">Manage Plan</h3>
          <p className="eflow-plan-inspector__subtitle">
            Configure delivery schedule and activities
          </p>
        </div>
        <IconButton
          aria-label="Close manage plan inspector"
          icon={Close}
          kind="tertiary"
          size="small"
          onClick={onClose}
        />
      </div>

      {/* Inspector Tab Switcher */}
      <div className="eflow-plan-inspector__tabs">
        <button
          type="button"
          className={`eflow-plan-inspector__tab ${activeTab === "activities" ? "eflow-plan-inspector__tab--active" : ""}`}
          onClick={() => setActiveTab("activities")}
        >
          <Clock size={14} />
          <span>Activities ({data.milestones.length})</span>
        </button>
        <button
          type="button"
          className={`eflow-plan-inspector__tab ${activeTab === "settings" ? "eflow-plan-inspector__tab--active" : ""}`}
          onClick={() => setActiveTab("settings")}
        >
          <Settings size={14} />
          <span>Project Settings</span>
        </button>
      </div>

      <div className="eflow-plan-inspector__body">
        {activeTab === "activities" && (
          <div className="space-y-4" ref={activityListRef}>
            {/* Quick add activity form */}
            {!locked && (
              <div className="rounded-xl border border-neutral-200/90 bg-neutral-50/80 p-3 shadow-xs">
                <span className="mb-2 block text-[11px] font-semibold uppercase tracking-wider text-neutral-600">
                  Add New Delivery Activity
                </span>
                <div className="grid gap-2">
                  <TextField
                    value={newMilestone}
                    maxLength={INPUT_LIMITS.TITLE}
                    onChange={setNewMilestone}
                    inputAriaLabel="New activity title"
                    placeholder="e.g. Environmental Impact Assessment..."
                  />
                  <div className="flex items-center gap-2">
                    <DateInput
                      min={getPhilippineCalendarDate()} max={project.targetDate || undefined}
                      value={newDue}
                      onChange={(event) => setNewDue(event.target.value)}
                      className="eflow-control flex-1 text-xs"
                      aria-label="Activity target date"
                    />
                    <Button
                      leftIcon={Add}
                      size="small"
                      disabled={busy || !newMilestone.trim()}
                      onClick={() => void addMilestone()}
                    >
                      Add activity
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* Activities list */}
            <div className="space-y-2.5">
              {data.milestones.map((milestone, index) => {
                const isSelected = selectedActivityId === milestone.id;
                return (
                  <div
                    key={milestone.id}
                    id={`plan-inspector-activity-${milestone.id}`}
                    className={`flex items-start gap-1 rounded-xl transition ${
                      isSelected ? "ring-2 ring-blue-500/80 bg-blue-50/30" : ""
                    }`}
                  >
                    {!locked && (
                      <div className="flex flex-col pt-1">
                        <IconButton
                          aria-label={`Move ${milestone.title} earlier`}
                          icon={MoveArrowUp}
                          kind="tertiary"
                          size="small"
                          disabled={locked || busy || index === 0}
                          onClick={() => void moveMilestone(index, -1)}
                        />
                        <IconButton
                          aria-label={`Move ${milestone.title} later`}
                          icon={MoveArrowDown}
                          kind="tertiary"
                          size="small"
                          disabled={locked || busy || index === data.milestones.length - 1}
                          onClick={() => void moveMilestone(index, 1)}
                        />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <ActivityInspectorCard
                        milestone={milestone}
                        projectTarget={project.targetDate || ''}
                        disabled={locked}
                        busy={busy}
                        isSelected={isSelected}
                        onSelect={() => onSelectActivity?.(milestone.id)}
                        onDelete={() => void handleDeleteMilestone(milestone)}
                        onUpdate={(patch) => handleUpdateMilestone(milestone.id, patch)}
                        onStatusChange={(status) => handleStatusChange(milestone.id, status)}
                      />
                    </div>
                  </div>
                );
              })}

              {data.milestones.length === 0 && (
                <EmptyState visual={<EmptyStateIllustration kind="tasks"/>}
                  title="No activities yet"
                  description="Add an activity above to schedule milestones and work items for this project."
                />
              )}
            </div>
          </div>
        )}

        {activeTab === "settings" && (
          <div className="space-y-4">
            {locked ? (
              <div className="space-y-3.5 rounded-xl border border-neutral-200 bg-white p-4">
                <div>
                  <span className="eflow-readonly-label">Project Title</span>
                  <div className="mt-1 text-sm font-semibold text-neutral-900">
                    {project.title}
                  </div>
                </div>
                <div>
                  <span className="eflow-readonly-label">Description</span>
                  <p className="m-0 mt-1 text-xs leading-relaxed text-secondary">
                    {project.description || "No project description recorded."}
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3 pt-2 border-t border-neutral-100">
                  <div className="eflow-readonly-item">
                    <span className="eflow-readonly-label">Lifecycle</span>
                    <div className="mt-1">
                      <ProjectLifecycleLabel status={project.status} />
                    </div>
                  </div>
                  <div className="eflow-readonly-item">
                    <span className="eflow-readonly-label">Priority</span>
                    <div className="mt-1">
                      <Label
                        text={(project.priority || "medium").replace(/^./, (l) =>
                          l.toUpperCase(),
                        )}
                        color={
                          project.priority === "high"
                            ? "negative"
                            : project.priority === "low"
                              ? "dark"
                              : "working_orange"
                        }
                      />
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 pt-2 border-t border-neutral-100">
                  <div className="eflow-readonly-item">
                    <span className="eflow-readonly-label">Project Lead</span>
                    <div className="mt-1 flex items-center gap-1.5">
                      {ownerProfile ? (
                        <>
                          <Avatar
                            text={ownerProfile.full_name
                              .split(" ")
                              .map((n) => n[0])
                              .join("")
                              .slice(0, 2)}
                            size="small"
                          />
                          <span className="truncate text-xs font-medium text-neutral-900">
                            {ownerProfile.full_name}
                          </span>
                        </>
                      ) : (
                        <span className="text-xs text-secondary">Unassigned</span>
                      )}
                    </div>
                  </div>
                  <div className="eflow-readonly-item">
                    <span className="eflow-readonly-label">Target Date</span>
                    <div className="mt-1 text-xs font-medium text-neutral-900">
                      {project.targetDate ? formatManilaDate(project.targetDate, project.targetDate) : "Not scheduled"}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-3.5 rounded-xl border border-neutral-200 bg-white p-4">
                <Field label="Project Title">
                  <TextField
                    value={form.title}
                    maxLength={INPUT_LIMITS.TITLE}
                    onChange={(value) => setForm({ ...form, title: value })}
                    inputAriaLabel="Project title"
                  />
                </Field>

                <Field label="Description">
                  <TextArea
                    value={form.description}
                    maxLength={INPUT_LIMITS.PROJECT_DESCRIPTION}
                    onChange={(event) =>
                      setForm({ ...form, description: event.target.value })
                    }
                    aria-label="Project description"
                  />
                </Field>

                <div className="grid grid-cols-2 gap-2.5">
                  <Field label="Lifecycle Status">
                    <select
                      value={form.status}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          status: event.target.value as ProjectStatus,
                        })
                      }
                      className="eflow-control text-xs"
                    >
                      <option value="planning">Planning</option>
                      <option value="active">Active</option>
                      <option value="on_hold">On hold</option>
                      <option value="completed">Completed</option>
                    </select>
                  </Field>
                  <Field label="Priority">
                    <select
                      value={form.priority}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          priority: event.target.value as ProjectPriority,
                        })
                      }
                      className="eflow-control text-xs"
                    >
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                  </Field>
                </div>

                <Field label="Project Lead">
                  <select
                    value={form.ownerId}
                    onChange={(event) =>
                      setForm({ ...form, ownerId: event.target.value })
                    }
                    className="eflow-control text-xs"
                  >
                    <option value="">Unassigned</option>
                    {profiles
                      .filter(
                        (profile) =>
                          profile.is_active &&
                          (!project.orgId || profile.org_id === project.orgId),
                      )
                      .map((profile) => (
                        <option key={profile.id} value={profile.id}>
                          {profile.full_name}
                        </option>
                      ))}
                  </select>
                </Field>

                <div className="grid grid-cols-2 gap-2.5">
                  <Field label="Start Date">
                    <DateInput
                      min={calendarMinDate(project.startDate || '')}
                      value={form.startDate}
                      onChange={(event) =>
                        setForm({ ...form, startDate: event.target.value })
                      }
                      className="eflow-control text-xs"
                    />
                  </Field>
                  <Field label="Target Date">
                    <DateInput
                      min={form.startDate && form.startDate > calendarMinDate(project.targetDate || '') ? form.startDate : calendarMinDate(project.targetDate || '')}
                      value={form.targetDate}
                      onChange={(event) =>
                        setForm({ ...form, targetDate: event.target.value })
                      }
                      className="eflow-control text-xs"
                    />
                  </Field>
                </div>

                <div className="pt-2">
                  <Button
                    leftIcon={Update}
                    disabled={busy || !form.title.trim()}
                    onClick={() => void saveProject()}
                  >
                    {busy ? "Saving…" : "Save project settings"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      {confirmation.dialog}
    </aside>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
        {label}
      </span>
      {children}
    </label>
  );
}

function ActivityInspectorCard({
  milestone,
  projectTarget,
  disabled,
  busy,
  isSelected,
  onSelect,
  onDelete,
  onUpdate,
  onStatusChange,
}: {
  milestone: ProjectCommandData["milestones"][number];
  projectTarget: string;
  disabled: boolean;
  busy: boolean;
  isSelected?: boolean;
  onSelect?: () => void;
  onDelete: () => void;
  onUpdate: (patch: { title: string; dueDate: string | null }) => Promise<void>;
  onStatusChange: (status: MilestoneStatus) => Promise<void>;
}) {
  const [title, setTitle] = useState(milestone.title);
  const [dueDate, setDueDate] = useState(milestone.dueDate || "");
  const [isExpanded, setIsExpanded] = useState(isSelected || false);

  useEffect(() => {
    setTitle(milestone.title);
    setDueDate(milestone.dueDate || "");
  }, [milestone]);

  useEffect(() => {
    if (isSelected) {
      setIsExpanded(true);
    }
  }, [isSelected]);

  const { toast } = useToast();
  const save = async () => {
    if (busy || !title.trim()) return;
    const issue = scheduledDateError(dueDate, { original: milestone.dueDate || '', latest: projectTarget, label: 'Activity due date' });
    if (issue) { toast(issue, 'error'); return; }
    await onUpdate({ title: title.trim(), dueDate: dueDate || null });
  };

  const getStatusBadge = (status?: string) => {
    switch (status) {
      case "completed":
        return { label: "Completed", color: "bg-emerald-50 text-emerald-700 border-emerald-200" };
      case "at_risk":
        return { label: "At Risk", color: "bg-rose-50 text-rose-700 border-rose-200" };
      case "in_progress":
        return { label: "In Progress", color: "bg-blue-50 text-blue-700 border-blue-200" };
      default:
        return { label: "Not Started", color: "bg-neutral-50 text-neutral-700 border-neutral-200" };
    }
  };

  const badge = getStatusBadge(milestone.status || milestone.manualStatus);

  return (
    <div
      className={`rounded-xl border border-neutral-200 bg-white p-3 shadow-2xs transition hover:border-neutral-300 ${
        isSelected ? "border-blue-300 bg-blue-50/10" : ""
      }`}
      onClick={onSelect}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className={`inline-block h-2 w-2 rounded-full ${
                milestone.status === "completed"
                  ? "bg-emerald-500"
                  : milestone.status === "at_risk"
                    ? "bg-rose-500"
                    : "bg-blue-500"
              }`}
            />
            <span className="truncate text-xs font-semibold text-neutral-900">
              {milestone.title}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-[11px] text-neutral-500">
            <span className="inline-flex items-center gap-1">
              <Calendar size={11} />
              {milestone.dueDate ? milestone.dueDate : "No target date"}
            </span>
            <span className={`inline-flex rounded-md border px-1.5 py-0.5 text-[9.5px] font-medium ${badge.color}`}>
              {badge.label}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            className="text-[11px] font-medium text-blue-600 hover:text-blue-800"
            onClick={(e) => {
              e.stopPropagation();
              setIsExpanded(!isExpanded);
            }}
          >
            {isExpanded ? "Collapse" : "Edit"}
          </button>
        </div>
      </div>

      {isExpanded && (
        <div className="mt-3 space-y-2.5 border-t border-neutral-100 pt-2.5">
          <Field label="Activity Title">
            <input
              disabled={disabled || busy}
              maxLength={INPUT_LIMITS.TITLE}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="eflow-control text-xs"
              placeholder="Activity title"
            />
          </Field>

          <div className="grid grid-cols-2 gap-2">
            <Field label="Target Date">
              <DateInput
                disabled={disabled || busy}
                min={calendarMinDate(milestone.dueDate || '')} max={projectTarget || undefined}
                value={dueDate}
                onChange={(event) => setDueDate(event.target.value)}
                className="eflow-control text-xs"
              />
            </Field>

            <Field label="Health Status">
              <select
                disabled={disabled || busy}
                value={milestone.manualStatus || "auto"}
                onChange={(event) =>
                  void onStatusChange(event.target.value as MilestoneStatus)
                }
                className="eflow-control text-xs"
              >
                <option value="auto">Auto health</option>
                <option value="not_started">Not started</option>
                <option value="in_progress">In progress</option>
                <option value="at_risk">At risk</option>
                <option value="completed">Completed</option>
              </select>
            </Field>
          </div>

          {!disabled && (
            <div className="flex items-center justify-between pt-1">
              <IconButton
                aria-label={`Delete ${milestone.title}`}
                icon={Delete}
                kind="tertiary"
                size="small"
                disabled={busy}
                onClick={onDelete}
              />
              <Button
                leftIcon={Update}
                size="small"
                disabled={busy || !title.trim()}
                onClick={() => void save()}
              >
                {busy ? "Saving…" : "Save changes"}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

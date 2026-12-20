import type { Task } from "../tasks";
import type { Subtask } from "../subtasks";
import type { WorkNode, WorkTreeSnapshot, WorkNodeDisplayMetadata } from "../nested-work";
import type {
  PersonalSnapshot,
  PersonalTask,
  Workspace,
  WorkspaceProject,
} from "../workspaces";
export const workDestinations = [
  "Assigned work",
  "Leading",
  "Subtasks",
  "Reviews",
  "History",
] as const;
export type WorkDestination = (typeof workDestinations)[number];
export const dateFilters = [
  "All my work",
  "Today",
  "This week",
  "Overdue",
] as const;
export type WorkDateFilter = (typeof dateFilters)[number];
// Summary responses can never serve as command snapshots. Opening an inspector
// obtains the authoritative tree, including revision and write capabilities.
export type FeedNode = Pick<WorkNode,
  "id" | "task_id" | "parent_subtask_id" | "lead_id" | "title" | "assigned_to_ids" |
  "sibling_order" | "due_date" | "is_standalone" | "status" | "percent_complete" |
  "custom_status_id" | "blocker" | "current_reviewer" | "can_review"
> & Partial<Pick<WorkNode, "can_work">>;
export type FeedTree = Pick<WorkTreeSnapshot, "root" | "people"> & { nodes: FeedNode[] };

export interface WorkRow {
  /** Optional authorized item context, populated by downstream feed integration. */
  workContext?: WorkNodeDisplayMetadata;
  key: string;
  id: string;
  rootId: string;
  title: string;
  rootTitle?: string;
  kind: "office-task" | "office-node" | "personal-task" | "personal-node";
  projectId?: string;
  projectTitle: string;
  workspaceId?: string;
  workspaceName: string;
  officeName?: string;
  timezone: string;
  blocker?:string|null;
  status: string;
  due?: string | null;
  progress: number;
  updatedAt?: number;
  mine: boolean;
  leading: boolean;
  actionable: boolean;
  history: boolean;
  relation: string;
  task?: Task;
  subtask?: Subtask;
  node?: FeedNode;
  tree?: FeedTree;
  personalTask?: PersonalTask;
  personal?: PersonalSnapshot;
}
export interface WorkProject extends WorkspaceProject {
  workspace_name: string;
  timezone: string;
}
export interface WorkSnapshot {
  rows: WorkRow[];
  projects: WorkProject[];
  workspaces: Workspace[];
  issues: string[];
  unavailable: string[];
  retrying?: boolean;
  loadedAt: number;
}
export interface WorkScope {
  workspace: Workspace;
  projectIds?: string[];
}

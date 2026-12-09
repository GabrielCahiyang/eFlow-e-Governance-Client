import "../workflows.css";
import "@xyflow/react/dist/style.css";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from "react";
import {
  Background,
  BackgroundVariant,
  MarkerType,
  MiniMap,
  ReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeChange,
  type ReactFlowInstance,
  type Viewport,
} from "@xyflow/react";
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  Copy,
  GitBranch,
  GripVertical,
  HelpCircle,
  LayoutGrid,
  Lock,
  Map as MapIcon,
  Maximize2,
  Minus,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Sparkles,
  Table2,
  Trash2,
  Undo2,
  UserCheck,
  UserPlus,
  Workflow as WorkflowIcon,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "../../../components/ui/button";
import { BoundedTextarea, BoundedTextInput } from "../../../components/ui/BoundedInput";
import { FieldValidationTooltip } from "../../../components/ui/FieldValidationTooltip";
import { MoneyInput } from "../../../components/ui/MoneyInput";
import { useToast } from "../../../components/ui/Toast";
import { useConfirmation } from "../../../components/ui/useConfirmation";
import { formatManilaDateTime } from "../../../shared/calendarDisplay";
import { formatPeso, toCentavos } from "../../../shared/currency";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import { useNavigationBlocker } from "../../../shared/navigationGuard";
import { readableUiError } from "../../../shared/userFacingError";
import {
  CUSTOM_ROLES_CHANGED_EVENT,
  CustomRoleModal,
  type CustomRoleModalProps,
  PERMISSIONS_CHANGED_EVENT,
  createCustomRole,
  fetchRolePermissions,
  resolvePermissions,
  useRoleCatalog,
  type RolePermissionRow,
} from "../../permissions";
import {
  WORKFLOW_NODE_HEIGHT,
  WORKFLOW_NODE_WIDTH,
  WORKFLOW_SLA_MAX_HOURS,
  WORKFLOW_SLA_MIN_HOURS,
  auditApproverRolePermissions,
  autoLayoutWorkflowNodes,
  formatConditionBranchLabel,
  formatSlaCompact,
  getTopologicalFlowOrder,
  getValidReturnTargets,
  insertNodeOnEdge,
  normalizeConditionOp,
  removeNodeWithBridge,
  resolveNodeAutoEscalationTarget,
  resolveStaffForNode,
  serializeMonetarySignature,
  simulateWorkflowRoute,
  validateWorkflowConnection,
  validateWorkflowGraph,
  type MonetaryConditionOp,
  type WorkflowConnectionCheckResult,
} from "../engine/graphValidator";
import {
  analyzeWorkflowHealth,
  type WorkflowAdvisorQuickFix,
} from "../engine/workflowFlowAdvisor";
import {
  BUILTIN_WORKFLOW_KEYS,
  cloneWorkflowToDraft,
  createWorkflowBlueprint,
  deleteWorkflowBlueprint,
  discardDraftWorkflowVersion,
  duplicateWorkflowBlueprint,
  fetchBudgetMonetaryLockStatus,
  fetchWorkflowBlueprints,
  fetchWorkflowPublishLock,
  fetchWorkflowStaffAndOffices,
  fetchWorkflowVersionGraph,
  publishWorkflowVersion,
  renameWorkflowBlueprint,
  restoreArchivedWorkflowVersion,
  restoreDefaultWorkflow,
  saveDraftWorkflowGraph,
} from "../services/workflowService";
import {
  WORKFLOW_ACTION_HOOK_OPTIONS,
  WORKFLOW_ENTITY_TYPE_OPTIONS,
  WORKFLOW_PROJECT_SUBROLES,
  getNodeSodEscalation,
  getProjectSubRoleMeta,
  getWorkflowEntityCapabilities,
  isMonetaryWorkflowEntityType,
  isProjectSubRoleKey,
  type GraphValidationIssue,
  type WorkflowApprovalPolicy,
  type WorkflowBlueprint,
  type WorkflowBudgetMonetaryLockStatus,
  type WorkflowEdgeRecord,
  type WorkflowEdgeType,
  type WorkflowLayoutDirection,
  type WorkflowNodeRecord,
  type WorkflowNodeType,
  type WorkflowPublishLockStatus,
  type WorkflowSodEscalationMode,
  type WorkflowStaffMember,
  type WorkflowVersionSummary,
} from "../types";
import { EligibleApproversList } from "./EligibleApproversPopover";
import { WORKFLOW_NODE_TYPES, type WorkflowCanvasNodeData } from "./WorkflowCanvasNodes";
import { WorkflowRouteSimulator } from "./WorkflowRouteSimulator";
import {
  WORKFLOW_EDGE_TYPES,
  type WorkflowNodeRect,
  type WorkflowTransitionEdgeData,
} from "./WorkflowStepEdge";
import { WorkflowStudioHelper, type HelperTabId } from "./WorkflowStudioHelper";
import { WorkflowAiBuilderDrawer } from "./WorkflowAiBuilderDrawer";
import { WorkflowTableView } from "./WorkflowTableView";

interface GraphSnapshot {
  nodes: WorkflowNodeRecord[];
  edges: WorkflowEdgeRecord[];
  direction: WorkflowLayoutDirection;
}

const MAX_UNDO_HISTORY = 30;

function getActionHookShortLabel(hook: string | null): string | undefined {
  if (!hook) return undefined;
  return WORKFLOW_ACTION_HOOK_OPTIONS.find((item) => item.value === hook)?.label;
}

function getEntityShortLabel(entityType: string): string {
  return (
    WORKFLOW_ENTITY_TYPE_OPTIONS.find((item) => item.value === entityType)?.label ||
    entityType.replace(/_/g, " ")
  );
}

function defaultEdgeLabel(edgeType: WorkflowEdgeType, sourceType?: WorkflowNodeType): string {
  if (edgeType === "return_for_revision") return "Request changes";
  if (edgeType === "reject") return "Reject";
  if (edgeType === "default") return "Otherwise";
  if (edgeType === "conditional") return "Matches rule";
  if (sourceType === "start") return "Submit";
  return "Approve";
}

function getConditionAmount(node: WorkflowNodeRecord): {
  amount: number | null;
  op: MonetaryConditionOp;
} {
  const raw = node.configJson?.value;
  const parsed = raw === "" || raw === null || raw === undefined ? Number.NaN : Number(raw);
  const amount = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  const op = normalizeConditionOp(node.configJson?.op);
  return { amount, op };
}

function formatVersionStatus(status: WorkflowVersionSummary["status"]): string {
  if (status === "published") return "Published";
  if (status === "draft") return "Draft";
  return "Archived";
}

function isEditableFormElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export function WorkflowFlowBuilder() {
  const { toast } = useToast();
  const { confirm, dialog: confirmDialog } = useConfirmation();
  const { roleCatalog, customRoles, reload: reloadRoleCatalog } = useRoleCatalog();

  const [blueprints, setBlueprints] = useState<WorkflowBlueprint[]>([]);
  const [selectedBlueprintId, setSelectedBlueprintId] = useState<string>("");
  const [selectedVersionId, setSelectedVersionId] = useState<string>("");
  const [versionMeta, setVersionMeta] = useState<WorkflowVersionSummary | null>(null);
  const [nodes, setNodes] = useState<WorkflowNodeRecord[]>([]);
  const [edges, setEdges] = useState<WorkflowEdgeRecord[]>([]);
  const [direction, setDirection] = useState<WorkflowLayoutDirection>("TB");
  const [staff, setStaff] = useState<WorkflowStaffMember[]>([]);
  const [rolePermissionRows, setRolePermissionRows] = useState<RolePermissionRow[]>([]);
  const [rolePermissionsLoaded, setRolePermissionsLoaded] = useState(false);

  // Undo/Redo history stack (in-memory, up to 30 snapshots)
  const [undoStack, setUndoStack] = useState<GraphSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<GraphSnapshot[]>([]);

  // View & canvas controls (always-on drag blocks + pan empty canvas)
  const [viewMode, setViewMode] = useState<"canvas" | "table">("canvas");
  const [showMinimap, setShowMinimap] = useState(false);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<
    | "clone"
    | "save"
    | "publish"
    | "discard"
    | "deleteFlow"
    | "rename"
    | "duplicate"
    | "restoreArchived"
    | "restoreDefault"
    | null
  >(null);
  const [dirty, setDirty] = useState(false);

  // Selection, menus & Interactive Helper
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [flowMenuOpen, setFlowMenuOpen] = useState(false);
  const [validationOpen, setValidationOpen] = useState(false);
  const [helperOpen, setHelperOpen] = useState(false);
  const [aiBuilderOpen, setAiBuilderOpen] = useState(false);
  const [helperTab, setHelperTab] = useState<HelperTabId>("audit");

  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const flowMenuRef = useRef<HTMLDivElement | null>(null);
  const validationRef = useRef<HTMLDivElement | null>(null);

  const rfInstanceRef = useRef<ReactFlowInstance<
    Node<WorkflowCanvasNodeData>,
    Edge<WorkflowTransitionEdgeData>
  > | null>(null);
  const [nodeDimensions, setNodeDimensions] = useState<
    Record<string, { width: number; height: number }>
  >({});

  // Inspector SLA & Amount Check threshold drafts
  const [slaRaw, setSlaRaw] = useState("");
  const [slaTip, setSlaTip] = useState<string | null>(null);
  const slaInputRef = useRef<HTMLInputElement | null>(null);
  const slaTipTimerRef = useRef<number | null>(null);
  const [condAmountRaw, setCondAmountRaw] = useState("");
  const [canvasErrorTip, setCanvasErrorTip] = useState<{
    message: string;
    quickFix?: WorkflowConnectionCheckResult["suggestedQuickFix"];
  } | null>(null);
  const canvasErrorTimerRef = useRef<number | null>(null);

  const showCanvasConnectionError = useCallback(
    (
      message: string,
      quickFix?: WorkflowConnectionCheckResult["suggestedQuickFix"],
    ) => {
      setCanvasErrorTip({ message, quickFix });
      if (canvasErrorTimerRef.current) window.clearTimeout(canvasErrorTimerRef.current);
      canvasErrorTimerRef.current = window.setTimeout(() => {
        setCanvasErrorTip(null);
      }, 7500);
    },
    [],
  );

  // Route simulator state (LEDIPO-only)
  const [simOpen, setSimOpen] = useState(false);
  const [simAmountRaw, setSimAmountRaw] = useState("10000");
  const [simRequesterRole, setSimRequesterRole] = useState("");

  // Inline "+ New role" modal
  const [newRoleModalOpen, setNewRoleModalOpen] = useState(false);
  const [newRoleSaving, setNewRoleSaving] = useState(false);
  const [newRoleError, setNewRoleError] = useState<string | null>(null);

  // Modals: New Flow, Rename Flow, Duplicate Flow, Pre-Publish Readiness
  const [newFlowOpen, setNewFlowOpen] = useState(false);
  const [newFlowName, setNewFlowName] = useState("");
  const [newFlowEntity, setNewFlowEntity] = useState("general_request");
  const [newFlowDesc, setNewFlowDesc] = useState("");
  const [newFlowSaving, setNewFlowSaving] = useState(false);

  const [renameOpen, setRenameOpen] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [renameDesc, setRenameDesc] = useState("");

  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [duplicateName, setDuplicateName] = useState("");

  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [publishLock, setPublishLock] = useState<WorkflowPublishLockStatus | null>(null);
  const [publishLockChecking, setPublishLockChecking] = useState(false);
  const [publishLockExpanded, setPublishLockExpanded] = useState(false);

  // Rule 6: Office Budget Monetary Lock & Published Baseline Signature
  const [monetaryLockStatus, setMonetaryLockStatus] =
    useState<WorkflowBudgetMonetaryLockStatus | null>(null);
  const [monetaryLockChecking, setMonetaryLockChecking] = useState(false);
  const [publishedBaseline, setPublishedBaseline] = useState<{
    versionId: string;
    nodes: WorkflowNodeRecord[];
    edges: WorkflowEdgeRecord[];
  } | null>(null);

  const isDraft = versionMeta?.status === "draft";
  const publishBlockedByActiveWork = Boolean(publishLock && !publishLock.canPublish);

  const refreshPublishLock = useCallback(async () => {
    setPublishLockChecking(true);
    try {
      const status = await fetchWorkflowPublishLock();
      setPublishLock(status);
      return status;
    } catch {
      return null;
    } finally {
      setPublishLockChecking(false);
    }
  }, []);

  const refreshMonetaryLockStatus = useCallback(async () => {
    setMonetaryLockChecking(true);
    try {
      const status = await fetchBudgetMonetaryLockStatus();
      setMonetaryLockStatus(status);
      return status;
    } catch {
      return null;
    } finally {
      setMonetaryLockChecking(false);
    }
  }, []);

  const assignableRoles = useMemo(
    () => roleCatalog.filter((role) => role.key !== "admin" && !role.isLocked),
    [roleCatalog],
  );

  const roleLabelMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const sr of WORKFLOW_PROJECT_SUBROLES) map[sr.key] = sr.label;
    for (const role of roleCatalog) map[role.key] = role.label;
    return map;
  }, [roleCatalog]);

  const scheduleFitView = useCallback((duration = 200) => {
    if (typeof window === "undefined") return;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        void rfInstanceRef.current?.fitView({ padding: 0.22, duration });
      });
    });
  }, []);

  const focusCanvasNode = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId);
    setSelectedEdgeId(null);
    setValidationOpen(false);
    const instance = rfInstanceRef.current;
    if (!instance) return;
    const target = instance.getNode(nodeId);
    if (target) {
      const w = target.measured?.width ?? WORKFLOW_NODE_WIDTH;
      const h = target.measured?.height ?? WORKFLOW_NODE_HEIGHT;
      void instance.setCenter(target.position.x + w / 2, target.position.y + h / 2, {
        zoom: Math.max(instance.getZoom(), 0.95),
        duration: 240,
      });
    }
  }, []);

  const pushHistory = useCallback(
    (prevNodes: WorkflowNodeRecord[], prevEdges: WorkflowEdgeRecord[], prevDir: WorkflowLayoutDirection) => {
      setUndoStack((stack) => [
        ...stack.slice(-(MAX_UNDO_HISTORY - 1)),
        { nodes: prevNodes, edges: prevEdges, direction: prevDir },
      ]);
      setRedoStack([]);
    },
    [],
  );

  const commitGraph = useCallback(
    (
      nextNodes: WorkflowNodeRecord[],
      nextEdges: WorkflowEdgeRecord[],
      nextDirection: WorkflowLayoutDirection = direction,
    ) => {
      pushHistory(nodes, edges, direction);
      setNodes(nextNodes);
      setEdges(nextEdges);
      setDirection(nextDirection);
      setDirty(true);
      setCanvasErrorTip(null);
    },
    [nodes, edges, direction, pushHistory],
  );

  const loadGraph = useCallback(
    async (versionId: string) => {
      const graph = await fetchWorkflowVersionGraph(versionId);
      setVersionMeta(graph.version);
      setNodes(graph.nodes);
      setEdges(graph.edges);
      setNodeDimensions({});
      setDirection(graph.version.layoutDirection);
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setUndoStack([]);
      setRedoStack([]);
      setDirty(false);
      if (graph.version.status === "published") {
        setPublishedBaseline({
          versionId: graph.version.id,
          nodes: graph.nodes,
          edges: graph.edges,
        });
      }
      scheduleFitView(0);
    },
    [scheduleFitView],
  );

  const loadWorkspace = useCallback(
    async (preferBlueprintId?: string, preferVersionId?: string) => {
      setLoading(true);
      try {
        const [bps, directory, lockStatus, monetaryLock, permRows] = await Promise.all([
          fetchWorkflowBlueprints(),
          fetchWorkflowStaffAndOffices(),
          fetchWorkflowPublishLock().catch(() => null),
          fetchBudgetMonetaryLockStatus().catch(() => null),
          fetchRolePermissions().catch(() => null),
        ]);
        setBlueprints(bps);
        setStaff(directory.staff);
        if (lockStatus) setPublishLock(lockStatus);
        if (monetaryLock) setMonetaryLockStatus(monetaryLock);
        if (permRows) {
          setRolePermissionRows(permRows);
          setRolePermissionsLoaded(true);
        }

        const targetBp =
          bps.find((item) => item.id === (preferBlueprintId || selectedBlueprintId)) || bps[0];
        if (!targetBp) {
          setSelectedBlueprintId("");
          setSelectedVersionId("");
          setVersionMeta(null);
          setNodes([]);
          setEdges([]);
          setPublishedBaseline(null);
          setDirty(false);
          return;
        }

        setSelectedBlueprintId(targetBp.id);
        const targetVersion =
          targetBp.versions.find((v) => v.id === preferVersionId) ||
          targetBp.versions.find((v) => v.status === "draft") ||
          targetBp.versions.find((v) => v.status === "published") ||
          targetBp.versions[0];

        if (targetVersion) {
          setSelectedVersionId(targetVersion.id);
          await loadGraph(targetVersion.id);
        }
      } catch (error) {
        toast(readableUiError(error, "Could not load approval flows.", "read"), "error");
      } finally {
        setLoading(false);
      }
    },
    [loadGraph, selectedBlueprintId, toast],
  );

  useEffect(() => {
    void loadWorkspace();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    const refreshRolePerms = () => {
      void fetchRolePermissions()
        .then((rows) => {
          if (!active) return;
          setRolePermissionRows(rows);
          setRolePermissionsLoaded(true);
        })
        .catch(() => {
          // Keep existing loaded permission rows on transient refresh failures.
        });
    };
    window.addEventListener(PERMISSIONS_CHANGED_EVENT, refreshRolePerms);
    window.addEventListener(CUSTOM_ROLES_CHANGED_EVENT, refreshRolePerms);
    return () => {
      active = false;
      window.removeEventListener(PERMISSIONS_CHANGED_EVENT, refreshRolePerms);
      window.removeEventListener(CUSTOM_ROLES_CHANGED_EVENT, refreshRolePerms);
    };
  }, []);

  // Protect unsaved draft changes when navigating away from Approval Flows
  useNavigationBlocker({
    label: "Approval flow draft",
    dirty: Boolean(isDraft && dirty),
    pending: Boolean(busyAction),
    onDiscard: () => {
      if (selectedVersionId) void loadGraph(selectedVersionId);
    },
  });

  // Close popovers on outside click
  useEffect(() => {
    if (!addMenuOpen && !flowMenuOpen && !validationOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as globalThis.Node;
      if (addMenuOpen && addMenuRef.current && !addMenuRef.current.contains(target)) {
        setAddMenuOpen(false);
      }
      if (flowMenuOpen && flowMenuRef.current && !flowMenuRef.current.contains(target)) {
        setFlowMenuOpen(false);
      }
      if (validationOpen && validationRef.current && !validationRef.current.contains(target)) {
        setValidationOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [addMenuOpen, flowMenuOpen, validationOpen]);

  useEffect(
    () => () => {
      if (slaTipTimerRef.current) window.clearTimeout(slaTipTimerRef.current);
      if (canvasErrorTimerRef.current) window.clearTimeout(canvasErrorTimerRef.current);
    },
    [],
  );

  const selectedBlueprint = useMemo(
    () => blueprints.find((item) => item.id === selectedBlueprintId) || null,
    [blueprints, selectedBlueprintId],
  );

  const entityCapabilities = useMemo(
    () => getWorkflowEntityCapabilities(selectedBlueprint?.entityType),
    [selectedBlueprint?.entityType],
  );

  const allowedSubRoleOptions = useMemo(
    () =>
      WORKFLOW_PROJECT_SUBROLES.filter((sr) =>
        entityCapabilities.allowedSubRoles.includes(sr.key),
      ),
    [entityCapabilities.allowedSubRoles],
  );

  const allowedActionHookOptions = useMemo(
    () =>
      WORKFLOW_ACTION_HOOK_OPTIONS.filter((opt) =>
        entityCapabilities.allowedActionHooks.includes(opt.value),
      ),
    [entityCapabilities.allowedActionHooks],
  );

  const approvedTerminalCount = useMemo(
    () => nodes.filter((n) => n.nodeType === "terminal_approved").length,
    [nodes],
  );

  const rejectedTerminalCount = useMemo(
    () => nodes.filter((n) => n.nodeType === "terminal_rejected").length,
    [nodes],
  );

  const isMonetaryFlow = isMonetaryWorkflowEntityType(selectedBlueprint?.entityType);
  const monetaryLocked = Boolean(isMonetaryFlow && monetaryLockStatus?.locked);
  const liveOfficePettyCashCap =
    monetaryLockStatus?.officePettyCashCap && monetaryLockStatus.officePettyCashCap > 0
      ? monetaryLockStatus.officePettyCashCap
      : 30000;
  const livePerReceiptLimit =
    monetaryLockStatus?.perReceiptLimit && monetaryLockStatus.perReceiptLimit > 0
      ? monetaryLockStatus.perReceiptLimit
      : 5000;
  const lockedOfficeNames = useMemo(() => {
    if (!monetaryLockStatus?.lockedBudgets?.length) return "";
    return Array.from(
      new Set(monetaryLockStatus.lockedBudgets.map((b) => b.orgName).filter(Boolean)),
    ).join(", ");
  }, [monetaryLockStatus]);
  const monetaryLockTooltip = monetaryLocked
    ? `FY ${monetaryLockStatus?.fiscalYear ?? new Date().getFullYear()} Office Budget is locked${
        lockedOfficeNames ? ` (${lockedOfficeNames})` : ""
      }. Unlock the Office Budget to add, edit, or delete ₱ amount thresholds.`
    : undefined;

  const canAddStageType = useCallback(
    (nodeType: WorkflowNodeType): boolean => {
      if (nodeType === "role_step") return true;
      if (nodeType === "condition_gateway") {
        return entityCapabilities.allowAmountCheck && !monetaryLocked;
      }
      if (nodeType === "terminal_approved") return approvedTerminalCount === 0;
      if (nodeType === "terminal_rejected") {
        return entityCapabilities.allowRejection && rejectedTerminalCount === 0;
      }
      return false;
    },
    [
      entityCapabilities.allowAmountCheck,
      entityCapabilities.allowRejection,
      monetaryLocked,
      approvedTerminalCount,
      rejectedTerminalCount,
    ],
  );

  const existingDraftVersion = useMemo(
    () => selectedBlueprint?.versions.find((v) => v.status === "draft") || null,
    [selectedBlueprint],
  );

  const publishedVersion = useMemo(
    () => selectedBlueprint?.versions.find((v) => v.status === "published") || null,
    [selectedBlueprint],
  );

  // Load the blueprint's published version graph so Rule 6 & AI Gate 13 always compare against the true published baseline
  useEffect(() => {
    const pubId = publishedVersion?.id;
    if (!pubId) {
      setPublishedBaseline(null);
      return;
    }
    if (publishedBaseline?.versionId === pubId) return;
    let cancelled = false;
    void fetchWorkflowVersionGraph(pubId)
      .then((graph) => {
        if (!cancelled) {
          setPublishedBaseline({
            versionId: graph.version.id,
            nodes: graph.nodes,
            edges: graph.edges,
          });
        }
      })
      .catch(() => {
        // Keep graceful fallback to current nodes if baseline fetch fails transiently
      });
    return () => {
      cancelled = true;
    };
  }, [publishedVersion?.id, publishedBaseline?.versionId]);

  const publishedMonetarySignature = useMemo(
    () =>
      publishedBaseline
        ? serializeMonetarySignature(publishedBaseline.nodes, publishedBaseline.edges)
        : undefined,
    [publishedBaseline],
  );

  const aiBudgetMonetaryLock = useMemo(
    () =>
      monetaryLockStatus
        ? {
            locked: monetaryLocked,
            fiscalYear: monetaryLockStatus.fiscalYear,
            officePettyCashCap: liveOfficePettyCashCap,
            perReceiptLimit: livePerReceiptLimit,
            lockedOfficeNames: monetaryLockStatus.lockedBudgets
              .map((b) => b.orgName)
              .filter(Boolean),
            baselineNodes: publishedBaseline?.nodes ?? nodes,
            baselineEdges: publishedBaseline?.edges ?? edges,
          }
        : undefined,
    [
      monetaryLockStatus,
      monetaryLocked,
      liveOfficePettyCashCap,
      livePerReceiptLimit,
      publishedBaseline,
      nodes,
      edges,
    ],
  );

  const selectedNode = useMemo(
    () => nodes.find((node) => node.id === selectedNodeId) || null,
    [nodes, selectedNodeId],
  );

  const selectedEdge = useMemo(
    () => edges.find((edge) => edge.id === selectedEdgeId) || null,
    [edges, selectedEdgeId],
  );

  // Keep SLA and Amount Check text drafts in sync whenever selection or undo/redo changes
  const prevCondNodeIdRef = useRef<string | null>(null);
  useEffect(() => {
    setSlaRaw(selectedNode?.slaHours != null ? String(selectedNode.slaHours) : "");
    setSlaTip(null);
  }, [selectedNode?.id, selectedNode?.slaHours]);

  useEffect(() => {
    const curId = selectedNode?.id ?? null;
    const nodeSwitched = prevCondNodeIdRef.current !== curId;
    prevCondNodeIdRef.current = curId;
    if (selectedNode?.nodeType === "condition_gateway") {
      const cond = getConditionAmount(selectedNode);
      setCondAmountRaw((prev) => {
        if (nodeSwitched) return cond.amount !== null ? String(cond.amount) : "";
        if (cond.amount === null) {
          return prev === "0" || prev === "0." || prev === "0.0" || prev === "0.00" ? prev : "";
        }
        if (prev !== "" && Number(prev) === cond.amount) return prev;
        return String(cond.amount);
      });
    } else {
      setCondAmountRaw("");
    }
  }, [selectedNode?.id, selectedNode?.nodeType, selectedNode?.configJson]);

  const roleEffectivePermissions = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const entry of roleCatalog) {
      if (entry.key === "admin") continue;
      if (!entry.isBuiltIn) {
        map.set(
          entry.key,
          resolvePermissions(entry.baseRole, rolePermissionRows, [], {
            key: entry.key,
            baseRole: entry.baseRole,
          }),
        );
      } else {
        map.set(entry.key, resolvePermissions(entry.key, rolePermissionRows, [], null));
      }
    }
    return map;
  }, [roleCatalog, rolePermissionRows]);

  const validation = useMemo(
    () =>
      validateWorkflowGraph(
        nodes,
        edges,
        staff,
        roleLabelMap,
        [],
        selectedBlueprint?.entityType,
        {
          budgetMonetaryLock: monetaryLockStatus
            ? {
                locked: monetaryLocked,
                fiscalYear: monetaryLockStatus.fiscalYear,
                officePettyCashCap: liveOfficePettyCashCap,
                publishedMonetarySignature,
              }
            : undefined,
          officePettyCashCap: liveOfficePettyCashCap,
          rolePermissions: rolePermissionsLoaded ? roleEffectivePermissions : undefined,
        },
      ),
    [
      nodes,
      edges,
      staff,
      roleLabelMap,
      selectedBlueprint?.entityType,
      monetaryLockStatus,
      monetaryLocked,
      liveOfficePettyCashCap,
      publishedMonetarySignature,
      rolePermissionsLoaded,
      roleEffectivePermissions,
    ],
  );

  const healthReport = useMemo(
    () =>
      analyzeWorkflowHealth({
        nodes,
        edges,
        staff,
        entityType: selectedBlueprint?.entityType,
        roleLabels: roleLabelMap,
        validation,
      }),
    [nodes, edges, staff, selectedBlueprint?.entityType, roleLabelMap, validation],
  );

  const errorsByNodeId = useMemo(() => {
    const map = new Map<string, GraphValidationIssue[]>();
    for (const err of validation.errors) {
      if (!err.nodeId) continue;
      const list = map.get(err.nodeId) ?? [];
      list.push(err);
      map.set(err.nodeId, list);
    }
    return map;
  }, [validation.errors]);

  const warningsByNodeId = useMemo(() => {
    const map = new Map<string, GraphValidationIssue[]>();
    for (const warn of validation.warnings) {
      if (!warn.nodeId) continue;
      const list = map.get(warn.nodeId) ?? [];
      list.push(warn);
      map.set(warn.nodeId, list);
    }
    return map;
  }, [validation.warnings]);

  const errorEdgeIds = useMemo(
    () => new Set(validation.errors.map((e) => e.edgeId).filter(Boolean) as string[]),
    [validation.errors],
  );

  const simulation = useMemo(() => {
    if (!simOpen) return null;
    const parsedAmount = Number(simAmountRaw);
    return simulateWorkflowRoute(nodes, edges, staff, {
      amount: Number.isFinite(parsedAmount) && parsedAmount >= 0 ? parsedAmount : 0,
      officeId: null,
      entityType: selectedBlueprint?.entityType,
      requesterRoleKey: simRequesterRole || null,
      roleLabels: roleLabelMap,
    });
  }, [simOpen, simAmountRaw, simRequesterRole, nodes, edges, staff, roleLabelMap, selectedBlueprint?.entityType]);

  const incomingCountMap = useMemo(() => {
    const counts = new Map<string, number>();
    for (const edge of edges) {
      if (edge.edgeType === "return_for_revision") continue;
      counts.set(edge.targetNodeId, (counts.get(edge.targetNodeId) ?? 0) + 1);
    }
    return counts;
  }, [edges]);

  const buildNewNode = useCallback(
    (nodeType: WorkflowNodeType, positionX = 220, positionY = 80): WorkflowNodeRecord => {
      const defaultRole = assignableRoles[0]?.key || "head";
      const defaultGatewayAmount =
        selectedBlueprint?.entityType === "office_petty_cash"
          ? Math.min(livePerReceiptLimit, liveOfficePettyCashCap)
          : livePerReceiptLimit;
      return {
        id: crypto.randomUUID(),
        versionId: selectedVersionId,
        nodeKey: `${nodeType}_${Date.now().toString(36).slice(-4)}_${Math.random().toString(36).slice(2, 5)}`,
        label:
          nodeType === "role_step"
            ? "New Approval Stage"
            : nodeType === "condition_gateway"
              ? `Amount ≥ ${formatPeso(defaultGatewayAmount)}`
              : nodeType === "terminal_rejected"
                ? "Rejected"
                : "Final Approval",
        nodeType,
        targetRoleKey: nodeType === "role_step" ? defaultRole : null,
        scopeResolution: "same_office_as_requester",
        specificOfficeId: null,
        approvalPolicy: "any_one",
        joinPolicy: "any_incoming",
        actionHook: null,
        requireRemarksOnReturn: true,
        slaHours: nodeType === "role_step" ? 24 : null,
        configJson:
          nodeType === "condition_gateway"
            ? { field: "amount", op: "gte", value: defaultGatewayAmount }
            : {},
        positionX,
        positionY,
      };
    },
    [
      assignableRoles,
      selectedVersionId,
      selectedBlueprint?.entityType,
      livePerReceiptLimit,
      liveOfficePettyCashCap,
    ],
  );

  // Undo & Redo handlers
  const handleUndo = useCallback(() => {
    if (!isDraft || undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((stack) => stack.slice(0, -1));
    setRedoStack((stack) => [...stack, { nodes, edges, direction }]);
    setNodes(prev.nodes);
    setEdges(prev.edges);
    setDirection(prev.direction);
    setDirty(true);
    scheduleFitView(180);
  }, [isDraft, undoStack, nodes, edges, direction, scheduleFitView]);

  const handleRedo = useCallback(() => {
    if (!isDraft || redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((stack) => stack.slice(0, -1));
    setUndoStack((stack) => [...stack, { nodes, edges, direction }]);
    setNodes(next.nodes);
    setEdges(next.edges);
    setDirection(next.direction);
    setDirty(true);
    scheduleFitView(180);
  }, [isDraft, redoStack, nodes, edges, direction, scheduleFitView]);

  const handleInsertOnEdge = useCallback(
    (edgeId: string, nodeType: WorkflowNodeType) => {
      if (!isDraft) return;
      if (nodeType === "condition_gateway" && monetaryLocked) {
        toast(monetaryLockTooltip || "Office Budget is locked — ₱ thresholds cannot be added.", "info");
        return;
      }
      const newNode = buildNewNode(nodeType);
      const spliced = insertNodeOnEdge(nodes, edges, edgeId, newNode);
      const arranged = autoLayoutWorkflowNodes(spliced.nodes, spliced.edges, direction);
      commitGraph(arranged, spliced.edges, direction);
      setSelectedNodeId(newNode.id);
      setSelectedEdgeId(null);
      scheduleFitView(220);
    },
    [
      isDraft,
      monetaryLocked,
      monetaryLockTooltip,
      toast,
      buildNewNode,
      nodes,
      edges,
      direction,
      commitGraph,
      scheduleFitView,
    ],
  );

  const handleInsertAfterNode = useCallback(
    (sourceNodeId: string, nodeType: WorkflowNodeType = "role_step") => {
      if (!isDraft) return;
      if (nodeType === "condition_gateway" && monetaryLocked) {
        toast(monetaryLockTooltip || "Office Budget is locked — ₱ thresholds cannot be added.", "info");
        return;
      }
      const primaryForward = edges.find(
        (e) =>
          e.sourceNodeId === sourceNodeId &&
          e.edgeType !== "return_for_revision" &&
          e.edgeType !== "reject",
      );
      if (primaryForward) {
        handleInsertOnEdge(primaryForward.id, nodeType);
        return;
      }

      const src = nodes.find((n) => n.id === sourceNodeId);
      const newNode = buildNewNode(
        nodeType,
        (src?.positionX ?? 220) + (direction === "LR" ? 280 : 0),
        (src?.positionY ?? 80) + (direction === "LR" ? 0 : 140),
      );
      const newEdge: WorkflowEdgeRecord = {
        id: crypto.randomUUID(),
        versionId: selectedVersionId,
        sourceNodeId,
        targetNodeId: newNode.id,
        edgeType: src?.nodeType === "condition_gateway" ? "default" : "approve",
        label:
          src?.nodeType === "condition_gateway"
            ? "Otherwise"
            : defaultEdgeLabel("approve", src?.nodeType),
        priority: src?.nodeType === "condition_gateway" ? 20 : 10,
        conditionJson: null,
      };
      const nextNodes = [...nodes, newNode];
      const nextEdges = [...edges, newEdge];
      const arranged = autoLayoutWorkflowNodes(nextNodes, nextEdges, direction);
      commitGraph(arranged, nextEdges, direction);
      setSelectedNodeId(newNode.id);
      setSelectedEdgeId(null);
      scheduleFitView(220);
    },
    [
      isDraft,
      monetaryLocked,
      monetaryLockTooltip,
      toast,
      edges,
      handleInsertOnEdge,
      nodes,
      buildNewNode,
      direction,
      selectedVersionId,
      commitGraph,
      scheduleFitView,
    ],
  );

  const handleAddStageFromDock = useCallback(
    (nodeType: WorkflowNodeType) => {
      if (!isDraft) return;
      setAddMenuOpen(false);
      if (nodeType === "condition_gateway" && monetaryLocked) {
        toast(monetaryLockTooltip || "Office Budget is locked — ₱ thresholds cannot be added.", "info");
        return;
      }
      if (!canAddStageType(nodeType)) {
        toast("That stage type is not allowed or already exists in this flow.", "info");
        return;
      }
      // Smart auto-wire: insert after selected non-terminal node, OR splice before Final Approval
      if (
        selectedNode &&
        selectedNode.nodeType !== "terminal_approved" &&
        selectedNode.nodeType !== "terminal_rejected" &&
        nodeType !== "terminal_approved" &&
        nodeType !== "terminal_rejected"
      ) {
        handleInsertAfterNode(selectedNode.id, nodeType);
        return;
      }

      if (nodeType === "role_step" || nodeType === "condition_gateway") {
        const approvedNode = nodes.find((n) => n.nodeType === "terminal_approved");
        const incomingToApproved = approvedNode
          ? edges.find(
              (e) =>
                e.targetNodeId === approvedNode.id &&
                e.edgeType !== "return_for_revision" &&
                e.edgeType !== "reject",
            )
          : null;
        if (incomingToApproved) {
          handleInsertOnEdge(incomingToApproved.id, nodeType);
          return;
        }
      }

      // Terminal or fallback add: attach cleanly from selected non-terminal stage,
      // any dangling leaf stage (no outgoing forward edge), or last topological approval stage
      const forwardOutIds = new Set(
        edges
          .filter((e) => e.edgeType !== "return_for_revision" && e.edgeType !== "reject")
          .map((e) => e.sourceNodeId),
      );
      const ordered = getTopologicalFlowOrder(nodes, edges);
      const danglingLeaf = [...ordered]
        .reverse()
        .find(
          (n) =>
            n.nodeType !== "terminal_approved" &&
            n.nodeType !== "terminal_rejected" &&
            !forwardOutIds.has(n.id),
        );
      const lastApproval = [...ordered].reverse().find((n) => n.nodeType === "role_step");

      const anchor =
        (selectedNode &&
        selectedNode.nodeType !== "terminal_approved" &&
        selectedNode.nodeType !== "terminal_rejected"
          ? selectedNode
          : danglingLeaf || lastApproval || nodes.find((n) => n.nodeType === "start")) || null;

      const newNode = buildNewNode(nodeType);
      const nextNodes = [...nodes, newNode];
      const nextEdges = [...edges];
      if (anchor) {
        const edgeType: WorkflowEdgeType =
          nodeType === "terminal_rejected" ? "reject" : "approve";
        nextEdges.push({
          id: crypto.randomUUID(),
          versionId: selectedVersionId,
          sourceNodeId: anchor.id,
          targetNodeId: newNode.id,
          edgeType,
          label: defaultEdgeLabel(edgeType, anchor.nodeType),
          priority: 10,
          conditionJson: null,
        });
      }
      const arranged = autoLayoutWorkflowNodes(nextNodes, nextEdges, direction);
      commitGraph(arranged, nextEdges, direction);
      setSelectedNodeId(newNode.id);
      setSelectedEdgeId(null);
      scheduleFitView(220);
    },
    [
      isDraft,
      monetaryLocked,
      monetaryLockTooltip,
      canAddStageType,
      toast,
      selectedNode,
      handleInsertAfterNode,
      nodes,
      edges,
      handleInsertOnEdge,
      buildNewNode,
      selectedVersionId,
      direction,
      commitGraph,
      scheduleFitView,
    ],
  );

  // Drag-and-drop directly from "+ Add Stage" tray onto any exact spot on the canvas
  const handleCanvasDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!isDraft) return;
      if (event.dataTransfer.types.includes("application/eflow-stage-type")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }
    },
    [isDraft],
  );

  const handleCanvasDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!isDraft) return;
      const rawType = event.dataTransfer.getData("application/eflow-stage-type");
      if (
        rawType !== "role_step" &&
        rawType !== "condition_gateway" &&
        rawType !== "terminal_approved" &&
        rawType !== "terminal_rejected"
      ) {
        return;
      }
      event.preventDefault();
      setAddMenuOpen(false);
      if (rawType === "condition_gateway" && monetaryLocked) {
        toast(monetaryLockTooltip || "Office Budget is locked — ₱ thresholds cannot be added.", "info");
        return;
      }
      if (!canAddStageType(rawType)) {
        toast("That stage type is not allowed or already exists in this flow.", "info");
        return;
      }
      const instance = rfInstanceRef.current;
      const flowPos = instance
        ? instance.screenToFlowPosition({ x: event.clientX, y: event.clientY })
        : { x: 240, y: 180 };
      const newNode = buildNewNode(
        rawType,
        Math.round(flowPos.x - WORKFLOW_NODE_WIDTH / 2),
        Math.round(flowPos.y - WORKFLOW_NODE_HEIGHT / 2),
      );
      commitGraph([...nodes, newNode], edges, direction);
      setSelectedNodeId(newNode.id);
      setSelectedEdgeId(null);
      toast(`Dropped "${newNode.label}" — drag from a dot to connect it.`, "info");
    },
    [
      isDraft,
      monetaryLocked,
      monetaryLockTooltip,
      canAddStageType,
      buildNewNode,
      commitGraph,
      nodes,
      edges,
      direction,
      toast,
    ],
  );

  const handleDuplicateNode = useCallback(
    (nodeId: string) => {
      if (!isDraft) return;
      const source = nodes.find((n) => n.id === nodeId);
      if (
        !source ||
        source.nodeType === "start" ||
        source.nodeType === "terminal_approved" ||
        source.nodeType === "terminal_rejected"
      ) {
        return;
      }
      if (source.nodeType === "condition_gateway" && monetaryLocked) {
        toast(
          monetaryLockTooltip || "Office Budget is locked — ₱ thresholds cannot be duplicated.",
          "info",
        );
        return;
      }
      const copy: WorkflowNodeRecord = {
        ...source,
        id: crypto.randomUUID(),
        nodeKey: `${source.nodeType}_${Date.now().toString(36).slice(-4)}`,
        label: `${source.label.slice(0, 72)} (Copy)`,
        positionX: source.positionX + 48,
        positionY: source.positionY + 92,
      };
      // Splice right after the source stage if it has an outgoing forward edge
      const outgoing = edges.find(
        (e) =>
          e.sourceNodeId === source.id &&
          e.edgeType !== "return_for_revision" &&
          e.edgeType !== "reject",
      );
      if (outgoing && source.nodeType === "role_step") {
        const spliced = insertNodeOnEdge(nodes, edges, outgoing.id, copy);
        const arranged = autoLayoutWorkflowNodes(spliced.nodes, spliced.edges, direction);
        commitGraph(arranged, spliced.edges, direction);
      } else {
        commitGraph([...nodes, copy], edges, direction);
      }
      setSelectedNodeId(copy.id);
      setSelectedEdgeId(null);
      scheduleFitView(200);
    },
    [
      isDraft,
      monetaryLocked,
      monetaryLockTooltip,
      toast,
      nodes,
      edges,
      direction,
      commitGraph,
      scheduleFitView,
    ],
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      if (!isDraft) return;
      const target = nodes.find((n) => n.id === nodeId);
      if (!target || target.nodeType === "start") return;
      if (target.nodeType === "condition_gateway" && monetaryLocked) {
        toast(
          monetaryLockTooltip || "Office Budget is locked — Amount Check cannot be deleted.",
          "info",
        );
        return;
      }
      if (target.nodeType === "terminal_approved" && approvedTerminalCount <= 1) {
        toast("Every flow must keep one Final Approval stage.", "info");
        return;
      }
      const result = removeNodeWithBridge(nodes, edges, nodeId);
      const arranged = autoLayoutWorkflowNodes(result.nodes, result.edges, direction);
      commitGraph(arranged, result.edges, direction);
      if (selectedNodeId === nodeId) setSelectedNodeId(null);
      if (result.bridged) {
        toast("Stage removed and surrounding transition reconnected.", "info");
      }
      scheduleFitView(200);
    },
    [
      isDraft,
      monetaryLocked,
      monetaryLockTooltip,
      approvedTerminalCount,
      nodes,
      edges,
      direction,
      commitGraph,
      selectedNodeId,
      toast,
      scheduleFitView,
    ],
  );

  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      if (!isDraft) return;
      const edge = edges.find((e) => e.id === edgeId);
      if (edge && monetaryLocked && edge.edgeType === "conditional") {
        const src = nodes.find((n) => n.id === edge.sourceNodeId);
        if (src?.nodeType === "condition_gateway") {
          toast(
            monetaryLockTooltip ||
              "Office Budget is locked — Amount Check condition branches cannot be deleted.",
            "info",
          );
          return;
        }
      }
      const nextEdges = edges.filter((e) => e.id !== edgeId);
      commitGraph(nodes, nextEdges, direction);
      if (selectedEdgeId === edgeId) setSelectedEdgeId(null);
    },
    [isDraft, monetaryLocked, monetaryLockTooltip, toast, edges, nodes, direction, commitGraph, selectedEdgeId],
  );

  const handleSaveDraft = useCallback(async (): Promise<boolean> => {
    if (!isDraft || !selectedVersionId || busyAction) return false;
    setBusyAction("save");
    try {
      const saved = await saveDraftWorkflowGraph(selectedVersionId, direction, nodes, edges);
      setNodes(saved.nodes);
      setEdges(saved.edges);
      setDirty(false);
      toast("Draft saved.", "success");
      return true;
    } catch (error) {
      toast(readableUiError(error, "Could not save draft.", "write"), "error");
      return false;
    } finally {
      setBusyAction(null);
    }
  }, [isDraft, selectedVersionId, busyAction, direction, nodes, edges, toast]);

  // Global keyboard shortcuts (Ctrl+Z, Ctrl+Shift+Z / Ctrl+Y, Ctrl+S, Delete, 0 Fit, Space Pan, Esc)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;

      if (event.key === "Escape") {
        setAddMenuOpen(false);
        setFlowMenuOpen(false);
        setValidationOpen(false);
        if (!newFlowOpen && !renameOpen && !duplicateOpen && !publishModalOpen) {
          setSelectedNodeId(null);
          setSelectedEdgeId(null);
        }
        return;
      }

      if (mod && event.key.toLowerCase() === "s") {
        if (isDraft && dirty) {
          event.preventDefault();
          void handleSaveDraft();
        }
        return;
      }

      if (isEditableFormElement(event.target)) return;

      if (mod && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
        return;
      }

      if (mod && event.key.toLowerCase() === "y") {
        event.preventDefault();
        handleRedo();
        return;
      }

      if (event.key === "0" && viewMode === "canvas") {
        event.preventDefault();
        scheduleFitView(200);
        return;
      }

      if ((event.key === "Delete" || event.key === "Backspace") && isDraft) {
        if (selectedNodeId) {
          const target = nodes.find((n) => n.id === selectedNodeId);
          if (target && target.nodeType !== "start") {
            event.preventDefault();
            handleDeleteNode(selectedNodeId);
          }
        } else if (selectedEdgeId) {
          event.preventDefault();
          handleDeleteEdge(selectedEdgeId);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [
    isDraft,
    dirty,
    handleSaveDraft,
    handleUndo,
    handleRedo,
    viewMode,
    scheduleFitView,
    selectedNodeId,
    selectedEdgeId,
    nodes,
    handleDeleteNode,
    handleDeleteEdge,
    newFlowOpen,
    renameOpen,
    duplicateOpen,
    publishModalOpen,
  ]);

  const rfNodes = useMemo<Node<WorkflowCanvasNodeData>[]>(() => {
    const simIndexMap = new Map<string, number>();
    if (simulation) {
      simulation.steps.forEach((step, idx) => simIndexMap.set(step.nodeId, idx + 1));
    }

    return nodes.map((node) => {
      const isSubRole = node.nodeType === "role_step" && isProjectSubRoleKey(node.targetRoleKey);
      const subMeta = isSubRole ? getProjectSubRoleMeta(node.targetRoleKey) : null;
      const staffCount =
        node.nodeType === "role_step" && !isSubRole
          ? resolveStaffForNode(node, staff, null).length
          : undefined;
      const sodEsc = node.nodeType === "role_step" && !isSubRole ? getNodeSodEscalation(node) : null;
      let escalationBadge: string | null = null;
      if (sodEsc && sodEsc.mode === "auto") {
        const autoTarget = resolveNodeAutoEscalationTarget(
          node,
          nodes,
          edges,
          selectedBlueprint?.entityType,
        );
        escalationBadge = autoTarget ? autoTarget.shortBadge : "Auto (Office Head is root)";
      } else if (sodEsc && sodEsc.mode === "manual") {
        const escLabel = sodEsc.roleKey
          ? getProjectSubRoleMeta(sodEsc.roleKey)?.label ||
            roleLabelMap[sodEsc.roleKey] ||
            sodEsc.roleKey
          : null;
        escalationBadge = escLabel ? `Manual → ${escLabel}` : "Manual (pick role)";
      }
      const cond = node.nodeType === "condition_gateway" ? getConditionAmount(node) : null;
      const nodeErrors = errorsByNodeId.get(node.id) ?? [];
      const nodeWarnings = warningsByNodeId.get(node.id) ?? [];
      const issueTooltip = [...nodeErrors, ...nodeWarnings].map((i) => i.message).join(" • ");

      return {
        id: node.id,
        type: "workflowStep",
        position: { x: node.positionX, y: node.positionY },
        initialWidth: WORKFLOW_NODE_WIDTH,
        initialHeight: WORKFLOW_NODE_HEIGHT,
        measured: nodeDimensions[node.id],
        selected: node.id === selectedNodeId,
        draggable: isDraft,
        data: {
          label: node.label,
          nodeType: node.nodeType,
          roleLabel:
            subMeta?.label ||
            (node.targetRoleKey ? roleLabelMap[node.targetRoleKey] || node.targetRoleKey : undefined),
          isDynamicSubRole: isSubRole,
          dynamicBadge: subMeta?.shortBadge,
          escalationBadge,
          staffCount,
          approvalPolicy: node.approvalPolicy,
          slaLabel: formatSlaCompact(node.slaHours),
          joinPolicy: node.joinPolicy,
          incomingCount: incomingCountMap.get(node.id) ?? 0,
          thresholdAmount: cond?.amount ?? null,
          thresholdOp: cond?.op,
          monetaryLocked: monetaryLocked && node.nodeType === "condition_gateway",
          monetaryLockTooltip:
            monetaryLocked && node.nodeType === "condition_gateway"
              ? monetaryLockTooltip
              : undefined,
          actionHookLabel: getActionHookShortLabel(node.actionHook),
          rejectionSummary: entityCapabilities.rejectionSummary,
          canDuplicate:
            node.nodeType === "role_step" ||
            (node.nodeType === "condition_gateway" && !monetaryLocked),
          canDelete:
            node.nodeType !== "start" &&
            !(node.nodeType === "terminal_approved" && approvedTerminalCount <= 1) &&
            !(node.nodeType === "condition_gateway" && monetaryLocked),
          direction,
          editable: isDraft,
          simState: simulation ? (simIndexMap.has(node.id) ? "hit" : "dim") : "none",
          simOrder: simIndexMap.get(node.id) ?? null,
          runtimeState: "none",
          hasError: nodeErrors.length > 0,
          hasWarning: nodeErrors.length === 0 && nodeWarnings.length > 0,
          issueTooltip: issueTooltip || undefined,
          onQuickAddAfter: isDraft ? (nodeId) => handleInsertAfterNode(nodeId, "role_step") : undefined,
          onDuplicateNode: isDraft ? handleDuplicateNode : undefined,
          onDeleteNode: isDraft ? handleDeleteNode : undefined,
        },
      };
    });
  }, [
    nodes,
    edges,
    nodeDimensions,
    staff,
    selectedNodeId,
    isDraft,
    monetaryLocked,
    monetaryLockTooltip,
    roleLabelMap,
    incomingCountMap,
    selectedBlueprint?.entityType,
    entityCapabilities.rejectionSummary,
    approvedTerminalCount,
    direction,
    simulation,
    errorsByNodeId,
    warningsByNodeId,
    handleInsertAfterNode,
    handleDuplicateNode,
    handleDeleteNode,
  ]);

  const rfEdges = useMemo<Edge<WorkflowTransitionEdgeData>[]>(() => {
    const hitEdges = simulation ? new Set(simulation.visitedEdgeIds) : null;
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const nodeRects: WorkflowNodeRect[] = nodes.map((n) => ({
      id: n.id,
      x: n.positionX,
      y: n.positionY,
      w: nodeDimensions[n.id]?.width ?? WORKFLOW_NODE_WIDTH,
      h: nodeDimensions[n.id]?.height ?? WORKFLOW_NODE_HEIGHT,
    }));
    const minNodeX =
      nodeRects.length > 0 ? Math.min(...nodeRects.map((r) => r.x)) : 0;
    const minNodeY =
      nodeRects.length > 0 ? Math.min(...nodeRects.map((r) => r.y)) : 0;

    // Assign stable outer-corridor lane indices for Return-for-Revision ("Send back") arrows
    const returnEdgesSorted = edges
      .filter((e) => e.edgeType === "return_for_revision")
      .sort((a, b) => {
        const na = nodeById.get(a.sourceNodeId);
        const nb = nodeById.get(b.sourceNodeId);
        return direction === "TB"
          ? (na?.positionY ?? 0) - (nb?.positionY ?? 0)
          : (na?.positionX ?? 0) - (nb?.positionX ?? 0);
      });
    const returnLaneById = new Map<string, number>();
    returnEdgesSorted.forEach((e, idx) => returnLaneById.set(e.id, idx));

    // Group forward sibling edges sharing the same source handle so pills separate cleanly
    const forwardBySource = new Map<string, string[]>();
    for (const edge of edges) {
      if (edge.edgeType === "return_for_revision") continue;
      const list = forwardBySource.get(edge.sourceNodeId) ?? [];
      list.push(edge.id);
      forwardBySource.set(edge.sourceNodeId, list);
    }

    return edges.map((edge) => {
      const isReturn = edge.edgeType === "return_for_revision";
      const isReject = edge.edgeType === "reject";
      const isSimHit = hitEdges ? hitEdges.has(edge.id) : false;
      const isSimDim = Boolean(hitEdges && !isSimHit);
      const hasError = errorEdgeIds.has(edge.id);
      const srcNode = nodeById.get(edge.sourceNodeId);
      const tgtNode = nodeById.get(edge.targetNodeId);
      const siblings = forwardBySource.get(edge.sourceNodeId) ?? [edge.id];
      const siblingIndex = Math.max(0, siblings.indexOf(edge.id));

      const stroke = hasError
        ? "var(--eflow-negative-text)"
        : isSimHit
          ? "var(--eflow-positive-text)"
          : isReturn || edge.edgeType === "conditional"
            ? "var(--eflow-warning-text)"
            : isReject
              ? "var(--eflow-negative-text)"
              : edge.edgeType === "default"
                ? "var(--eflow-text-muted)"
                : "var(--eflow-primary)";

      return {
        id: edge.id,
        source: edge.sourceNodeId,
        target: edge.targetNodeId,
        sourceHandle: isReturn && srcNode?.nodeType === "role_step" ? "return-source" : undefined,
        targetHandle:
          isReturn && (tgtNode?.nodeType === "start" || tgtNode?.nodeType === "role_step")
            ? "return-target"
            : undefined,
        type: "workflowTransition",
        selected: edge.id === selectedEdgeId,
        animated: isSimHit || isReturn,
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 15, height: 15 },
        data: {
          edgeType: edge.edgeType,
          label: edge.label || "",
          editable: isDraft,
          allowAmountCheck: entityCapabilities.allowAmountCheck && !monetaryLocked,
          direction,
          returnCorridorX: minNodeX,
          returnCorridorY: minNodeY,
          returnLaneIndex: returnLaneById.get(edge.id) ?? 0,
          siblingIndex,
          siblingTotal: siblings.length,
          nodeRects,
          simHit: isSimHit,
          simDim: isSimDim,
          hasError,
          onSelectEdge: (edgeId) => {
            setSelectedEdgeId(edgeId);
            setSelectedNodeId(null);
            setHelperOpen(false);
            setAiBuilderOpen(false);
          },
          onInsertOnEdge: isDraft ? handleInsertOnEdge : undefined,
          onDeleteEdge: isDraft ? handleDeleteEdge : undefined,
        },
      };
    });
  }, [
    edges,
    nodes,
    nodeDimensions,
    direction,
    selectedEdgeId,
    simulation,
    errorEdgeIds,
    isDraft,
    monetaryLocked,
    entityCapabilities.allowAmountCheck,
    handleInsertOnEdge,
    handleDeleteEdge,
  ]);

  // Node/Edge mutations (with Undo history)
  const updateNodeById = useCallback(
    (nodeId: string, patch: Partial<WorkflowNodeRecord>) => {
      if (!isDraft) return;
      const nextNodes = nodes.map((node) => (node.id === nodeId ? { ...node, ...patch } : node));
      commitGraph(nextNodes, edges, direction);
    },
    [isDraft, nodes, edges, direction, commitGraph],
  );

  const updateSelectedNode = (patch: Partial<WorkflowNodeRecord>) => {
    if (!selectedNodeId) return;
    updateNodeById(selectedNodeId, patch);
  };

  const handleSelectApproverRoleForNode = async (
    nodeId: string,
    nextRole: string | null,
    extraPatch?: Partial<WorkflowNodeRecord>,
  ) => {
    if (!isDraft || !nodeId) return;
    if (nextRole && !isProjectSubRoleKey(nextRole) && nextRole !== "admin") {
      let rowsForAudit = rolePermissionRows;
      let loaded = rolePermissionsLoaded;
      if (!loaded) {
        try {
          rowsForAudit = await fetchRolePermissions();
          setRolePermissionRows(rowsForAudit);
          setRolePermissionsLoaded(true);
          loaded = true;
        } catch {
          // Fall back to default role resolution if permissions cannot be refreshed.
        }
      }
      const catalogEntry = roleCatalog.find((entry) => entry.key === nextRole);
      const effectivePerms = loaded
        ? catalogEntry && !catalogEntry.isBuiltIn
          ? resolvePermissions(catalogEntry.baseRole, rowsForAudit, [], {
              key: catalogEntry.key,
              baseRole: catalogEntry.baseRole,
            })
          : resolvePermissions(nextRole, rowsForAudit, [], null)
        : roleEffectivePermissions.get(nextRole);
      const roleLabel = roleLabelMap[nextRole] || catalogEntry?.label || nextRole;
      const permAudit = auditApproverRolePermissions(
        nextRole,
        effectivePerms,
        roleLabel,
        selectedBlueprint?.entityType,
      );
      if (permAudit && !permAudit.hasRequiredAccess) {
        const missingText = permAudit.missingItems
          .map((item) => item.label)
          .join(" and ");
        const accepted = await confirm({
          title: `Are you sure you want to assign "${roleLabel}" as an approver?`,
          description: `Review Queues is currently ${permAudit.allowedCount}/${permAudit.totalCount} allowed for "${roleLabel}" (${missingText} denied). Users in this role won't be able to open Leader Reviews or approve requests from their notifications until an admin allows Review Queues in Roles & Access.`,
          actionLabel: "Assign anyway",
          cancelLabel: "Cancel",
          tone: "return",
          impact: (
            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2 font-semibold text-[var(--eflow-text)]">
                <span>{permAudit.groupLabel}</span>
                <span className="rounded bg-[var(--eflow-warning-bg)] px-1.5 py-0.5 text-[11px] text-[var(--eflow-warning-text)]">
                  {permAudit.allowedCount}/{permAudit.totalCount} allowed
                </span>
              </div>
              <ul className="m-0 list-none space-y-1 p-0">
                {permAudit.requiredItems.map((item) => (
                  <li
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-md border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-2.5 py-1.5"
                  >
                    <span className="min-w-0">
                      <span className="font-medium text-[var(--eflow-text)]">{item.label}</span>
                      <span className="ml-1.5 text-[10.5px] uppercase tracking-wide text-[var(--eflow-text-muted)]">
                        {item.kind}
                      </span>
                    </span>
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                        item.allowed
                          ? "bg-[var(--eflow-positive-bg)] text-[var(--eflow-positive-text)]"
                          : "bg-[var(--eflow-negative-bg)] text-[var(--eflow-negative-text)]"
                      }`}
                    >
                      {item.allowed ? "Allowed" : "Denied"}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ),
        });
        if (!accepted) return;
      }
    }

    const existingNode = nodes.find((n) => n.id === nodeId);
    const existingCfg = (existingNode?.configJson ?? {}) as Record<string, unknown>;
    const existingEsc = getNodeSodEscalation(existingNode);
    const nextConfig: Record<string, unknown> = { ...existingCfg };
    if (isProjectSubRoleKey(nextRole)) {
      delete nextConfig.sod_escalation_mode;
      delete nextConfig.sod_escalation_role_key;
    } else if (nextRole === "head" && existingEsc.mode === "auto") {
      delete nextConfig.sod_escalation_mode;
      delete nextConfig.sod_escalation_role_key;
    } else if (existingEsc.mode === "manual" && existingEsc.roleKey && existingEsc.roleKey === nextRole) {
      nextConfig.sod_escalation_role_key = null;
    }

    updateNodeById(nodeId, {
      ...extraPatch,
      targetRoleKey: nextRole,
      scopeResolution: "same_office_as_requester",
      specificOfficeId: null,
      configJson: nextConfig,
      ...(isProjectSubRoleKey(nextRole)
        ? { approvalPolicy: "any_one" as WorkflowApprovalPolicy }
        : {}),
    });
  };

  const handleSelectApproverRole = (nextRole: string | null) => {
    if (!selectedNodeId) return Promise.resolve();
    return handleSelectApproverRoleForNode(selectedNodeId, nextRole);
  };

  const updateConditionThreshold = (amount: number | null, op: MonetaryConditionOp) => {
    if (!isDraft || !selectedNodeId) return;
    if (monetaryLocked) {
      toast(
        monetaryLockTooltip || "Office Budget is locked — ₱ thresholds are read-only.",
        "info",
      );
      return;
    }
    const validAmount =
      typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : null;
    const condObj = { field: "amount", op, value: validAmount };
    const autoLabel =
      validAmount !== null ? formatConditionBranchLabel(op, validAmount) : "Matches rule";
    const nextNodes = nodes.map((node) =>
      node.id === selectedNodeId ? { ...node, configJson: condObj } : node,
    );
    const nextEdges = edges.map((edge) =>
      edge.sourceNodeId === selectedNodeId && edge.edgeType === "conditional"
        ? { ...edge, conditionJson: condObj, label: autoLabel }
        : edge,
    );
    commitGraph(nextNodes, nextEdges, direction);
  };

  // Point-and-click Transition Helpers (Zero wire-dragging needed!)
  const setSingleTransitionTarget = useCallback(
    (
      sourceNodeId: string,
      edgeType: WorkflowEdgeType,
      targetNodeId: string,
      customLabel?: string,
      conditionJson: Record<string, unknown> | null = null,
    ) => {
      if (!isDraft) return;
      const src = nodes.find((n) => n.id === sourceNodeId);
      if (
        !targetNodeId &&
        monetaryLocked &&
        edgeType === "conditional" &&
        src?.nodeType === "condition_gateway"
      ) {
        toast(
          monetaryLockTooltip ||
            "Office Budget is locked — Amount Check condition branches cannot be removed.",
          "info",
        );
        return;
      }
      const filtered = edges.filter(
        (e) => !(e.sourceNodeId === sourceNodeId && e.edgeType === edgeType),
      );
      if (!targetNodeId) {
        commitGraph(nodes, filtered, direction);
        return;
      }
      const existing = edges.find(
        (e) => e.sourceNodeId === sourceNodeId && e.edgeType === edgeType,
      );
      const connCheck = validateWorkflowConnection({
        sourceNodeId,
        targetNodeId,
        nodes,
        edges: filtered,
        entityType: selectedBlueprint?.entityType,
        requestedEdgeType: edgeType,
      });
      if (!connCheck.allowed) {
        showCanvasConnectionError(
          connCheck.reason || "That transition is not allowed.",
          connCheck.suggestedQuickFix,
        );
        return;
      }
      const nextEdge: WorkflowEdgeRecord = {
        id: existing?.id || crypto.randomUUID(),
        versionId: selectedVersionId,
        sourceNodeId,
        targetNodeId,
        edgeType,
        label: customLabel ?? (existing?.label || defaultEdgeLabel(edgeType, src?.nodeType)),
        priority: edgeType === "default" ? 20 : 10,
        conditionJson: conditionJson ?? existing?.conditionJson ?? null,
      };
      commitGraph(nodes, [...filtered, nextEdge], direction);
    },
    [
      isDraft,
      monetaryLocked,
      monetaryLockTooltip,
      toast,
      nodes,
      edges,
      direction,
      selectedVersionId,
      selectedBlueprint?.entityType,
      showCanvasConnectionError,
      commitGraph,
    ],
  );

  const addParallelBranch = (sourceNodeId: string, targetNodeId: string) => {
    if (!isDraft || !targetNodeId) return;
    const connCheck = validateWorkflowConnection({
      sourceNodeId,
      targetNodeId,
      nodes,
      edges,
      entityType: selectedBlueprint?.entityType,
      requestedEdgeType: "approve",
    });
    if (!connCheck.allowed) {
      showCanvasConnectionError(
        connCheck.reason || "That parallel branch is not allowed.",
        connCheck.suggestedQuickFix,
      );
      return;
    }
    const nextEdge: WorkflowEdgeRecord = {
      id: crypto.randomUUID(),
      versionId: selectedVersionId,
      sourceNodeId,
      targetNodeId,
      edgeType: "approve",
      label: "Approve",
      priority: 10,
      conditionJson: null,
    };
    const nextEdges = [...edges, nextEdge];
    const arranged = autoLayoutWorkflowNodes(nodes, nextEdges, direction);
    commitGraph(arranged, nextEdges, direction);
    scheduleFitView(220);
  };

  const updateSelectedEdge = (patch: Partial<WorkflowEdgeRecord>) => {
    if (!isDraft || !selectedEdgeId) return;
    const targetEdge = edges.find((e) => e.id === selectedEdgeId);
    if (targetEdge && patch.edgeType && patch.edgeType !== targetEdge.edgeType) {
      const connCheck = validateWorkflowConnection({
        sourceNodeId: targetEdge.sourceNodeId,
        targetNodeId: targetEdge.targetNodeId,
        nodes,
        edges,
        entityType: selectedBlueprint?.entityType,
        requestedEdgeType: patch.edgeType,
        ignoreEdgeId: targetEdge.id,
      });
      if (!connCheck.allowed) {
        showCanvasConnectionError(
          connCheck.reason || "That transition type is not allowed for these stages.",
          connCheck.suggestedQuickFix,
        );
        return;
      }
    }
    if (targetEdge && monetaryLocked) {
      const src = nodes.find((n) => n.id === targetEdge.sourceNodeId);
      const affectsMonetaryCondition =
        src?.nodeType === "condition_gateway" &&
        ((patch.edgeType !== undefined &&
          (targetEdge.edgeType === "conditional" || patch.edgeType === "conditional")) ||
          patch.conditionJson !== undefined);
      if (affectsMonetaryCondition) {
        toast(
          monetaryLockTooltip ||
            "Office Budget is locked — Amount Check condition rules cannot be changed.",
          "info",
        );
        return;
      }
    }
    const nextEdges = edges.map((edge) =>
      edge.id === selectedEdgeId ? { ...edge, ...patch } : edge,
    );
    commitGraph(nodes, nextEdges, direction);
  };

  // Blueprint / Version lifecycle handlers
  const handleBlueprintSwitch = async (nextBlueprintId: string) => {
    if (dirty) {
      const ok = await confirm({
        title: "Discard unsaved changes?",
        description: "You have unsaved edits on this draft. Switch flows anyway?",
        actionLabel: "Discard changes",
        cancelLabel: "Stay here",
        danger: true,
      });
      if (!ok) return;
    }
    const targetBp = blueprints.find((item) => item.id === nextBlueprintId);
    if (!targetBp) return;
    setSelectedBlueprintId(targetBp.id);
    setPublishedBaseline(null);
    void refreshMonetaryLockStatus();
    const nextVersion =
      targetBp.versions.find((v) => v.status === "draft") ||
      targetBp.versions.find((v) => v.status === "published") ||
      targetBp.versions[0];
    if (nextVersion) {
      setSelectedVersionId(nextVersion.id);
      await loadGraph(nextVersion.id);
    }
  };

  const handleVersionSwitch = async (nextVersionId: string) => {
    if (nextVersionId === selectedVersionId) return;
    if (dirty) {
      const ok = await confirm({
        title: "Discard unsaved draft changes?",
        description: "Switch versions without saving your current draft edits?",
        actionLabel: "Discard",
        cancelLabel: "Stay here",
        danger: true,
      });
      if (!ok) return;
    }
    setSelectedVersionId(nextVersionId);
    await loadGraph(nextVersionId);
  };

  const handleOpenOrCreateDraft = async () => {
    if (!selectedBlueprintId || busyAction) return;
    if (existingDraftVersion) {
      await handleVersionSwitch(existingDraftVersion.id);
      return;
    }
    setBusyAction("clone");
    try {
      const draftId = await cloneWorkflowToDraft(selectedBlueprintId);
      await loadWorkspace(selectedBlueprintId, draftId);
      toast("Draft version created.", "success");
    } catch (error) {
      toast(readableUiError(error, "Could not create a draft version.", "write"), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenPublishModal = async () => {
    const [freshLock] = await Promise.all([
      refreshPublishLock(),
      refreshMonetaryLockStatus(),
    ]);
    if (freshLock && !freshLock.canPublish) {
      setPublishLockExpanded(true);
    }
    setPublishModalOpen(true);
  };

  const handleExecutePublish = async () => {
    if (!isDraft || !selectedVersionId || busyAction) return;
    if (!validation.valid) {
      toast(validation.errors[0]?.message || "Fix flow errors before publishing.", "error");
      return;
    }
    const freshLock = await refreshPublishLock();
    if (freshLock && !freshLock.canPublish) {
      toast("Publish is locked while active projects or open approvals exist.", "error");
      return;
    }

    setBusyAction("publish");
    try {
      if (dirty) {
        const saved = await saveDraftWorkflowGraph(selectedVersionId, direction, nodes, edges);
        setNodes(saved.nodes);
        setEdges(saved.edges);
        setDirty(false);
      }

      // User already reviewed warnings in Pre-Publish Readiness Modal -> allowUnstaffed = true
      const pubRes = await publishWorkflowVersion(selectedVersionId, true);
      setPublishModalOpen(false);
      await loadWorkspace(selectedBlueprintId, selectedVersionId);
      toast(
        pubRes.monetarySyncedToUnlockedBudgets
          ? `Approval flow published — updated ₱ thresholds were also reflected in the unlocked FY ${
              monetaryLockStatus?.fiscalYear ?? new Date().getFullYear()
            } Office Budget.`
          : "Approval flow published for new submissions.",
        "success",
      );
    } catch (error) {
      toast(readableUiError(error, "Could not publish approval flow.", "write"), "error");
      void refreshPublishLock();
      void refreshMonetaryLockStatus();
    } finally {
      setBusyAction(null);
    }
  };

  const isArchived = versionMeta?.status === "archived";
  const isBuiltinFlow = Boolean(
    selectedBlueprint && BUILTIN_WORKFLOW_KEYS.has(selectedBlueprint.workflowKey),
  );
  const canDiscardDraft = isDraft && (selectedBlueprint?.versions.length ?? 0) > 1;
  const canDeleteFlow = Boolean(
    selectedBlueprint && !BUILTIN_WORKFLOW_KEYS.has(selectedBlueprint.workflowKey),
  );

  const handleRestoreArchivedVersion = async () => {
    setFlowMenuOpen(false);
    if (!isArchived || !versionMeta || !selectedBlueprint || busyAction) return;
    const confirmed = await confirm({
      title: `Restore archived v${versionMeta.versionNumber}?`,
      description: `Creates a new editable draft copied from archived v${versionMeta.versionNumber} of "${selectedBlueprint.name}". Your currently live version stays active until you click Publish.`,
      actionLabel: `Restore v${versionMeta.versionNumber} as Draft`,
      cancelLabel: "Cancel",
    });
    if (!confirmed) return;

    setBusyAction("restoreArchived");
    try {
      const restoredDraftId = await restoreArchivedWorkflowVersion(versionMeta.id);
      setDirty(false);
      await loadWorkspace(selectedBlueprint.id, restoredDraftId);
      scheduleFitView(220);
      toast(
        `Restored archived v${versionMeta.versionNumber} into a new draft. Click Publish to make it live.`,
        "success",
      );
    } catch (error) {
      toast(readableUiError(error, "Could not restore archived version.", "write"), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestoreDefaultFlow = async () => {
    setFlowMenuOpen(false);
    if (!isBuiltinFlow || !selectedBlueprint || busyAction) return;
    const confirmed = await confirm({
      title: `Restore system default for "${selectedBlueprint.name}"?`,
      description:
        "Creates a new draft with the original LEDIPO default stages and transitions. Your currently live version and archived history stay untouched until you click Publish.",
      actionLabel: "Restore Default as Draft",
      cancelLabel: "Cancel",
    });
    if (!confirmed) return;

    setBusyAction("restoreDefault");
    try {
      const defaultDraftId = await restoreDefaultWorkflow(selectedBlueprint.id);
      setDirty(false);
      await loadWorkspace(selectedBlueprint.id, defaultDraftId);
      scheduleFitView(220);
      toast(
        `Restored LEDIPO system default for "${selectedBlueprint.name}" into a new draft. Click Publish to make it live.`,
        "success",
      );
    } catch (error) {
      toast(readableUiError(error, "Could not restore system default flow.", "write"), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleDiscardDraft = async () => {
    setFlowMenuOpen(false);
    if (!canDiscardDraft || !selectedVersionId || !selectedBlueprint || busyAction) return;
    const confirmed = await confirm({
      title: `Discard v${versionMeta?.versionNumber ?? ""} draft?`,
      description:
        "Permanently removes this draft version and switches back to the active published version.",
      actionLabel: "Discard draft",
      cancelLabel: "Keep draft",
      danger: true,
    });
    if (!confirmed) return;

    setBusyAction("discard");
    try {
      await discardDraftWorkflowVersion(selectedVersionId);
      const fallbackVersion =
        selectedBlueprint.versions.find(
          (v) => v.id !== selectedVersionId && v.status === "published",
        ) || selectedBlueprint.versions.find((v) => v.id !== selectedVersionId);
      setDirty(false);
      await loadWorkspace(selectedBlueprint.id, fallbackVersion?.id);
      toast("Draft discarded.", "success");
    } catch (error) {
      toast(readableUiError(error, "Could not discard draft.", "write"), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteFlow = async () => {
    setFlowMenuOpen(false);
    if (!canDeleteFlow || !selectedBlueprint || busyAction) return;
    const confirmed = await confirm({
      title: `Delete "${selectedBlueprint.name}"?`,
      description:
        "Removes this custom approval flow from active use. Historical records stay preserved.",
      actionLabel: "Delete flow",
      cancelLabel: "Cancel",
      danger: true,
    });
    if (!confirmed) return;

    setBusyAction("deleteFlow");
    try {
      const deletedId = selectedBlueprint.id;
      const nextBp = blueprints.find((item) => item.id !== deletedId);
      await deleteWorkflowBlueprint(deletedId);
      setDirty(false);
      await loadWorkspace(nextBp?.id);
      toast(`Deleted "${selectedBlueprint.name}".`, "success");
    } catch (error) {
      toast(readableUiError(error, "Could not delete approval flow.", "write"), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRenameFlow = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedBlueprint || renameName.trim().length < 2 || busyAction) return;
    setBusyAction("rename");
    try {
      await renameWorkflowBlueprint(selectedBlueprint.id, renameName.trim(), renameDesc.trim());
      setRenameOpen(false);
      await loadWorkspace(selectedBlueprint.id, selectedVersionId);
      toast("Approval flow updated.", "success");
    } catch (error) {
      toast(readableUiError(error, "Could not rename approval flow.", "write"), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleDuplicateFlow = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedBlueprint || duplicateName.trim().length < 2 || busyAction) return;
    setBusyAction("duplicate");
    try {
      const created = await duplicateWorkflowBlueprint({
        name: duplicateName.trim(),
        entityType: selectedBlueprint.entityType,
        description: selectedBlueprint.description,
        layoutDirection: direction,
        nodes,
        edges,
      });
      setDuplicateOpen(false);
      await loadWorkspace(created.blueprintId, created.versionId);
      toast(`Duplicated as "${duplicateName.trim()}".`, "success");
    } catch (error) {
      toast(readableUiError(error, "Could not duplicate approval flow.", "write"), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleAutoArrange = (nextDir: WorkflowLayoutDirection = direction) => {
    const arranged = autoLayoutWorkflowNodes(nodes, edges, nextDir);
    if (isDraft) {
      commitGraph(arranged, edges, nextDir);
    } else {
      setDirection(nextDir);
      setNodes(arranged);
    }
    scheduleFitView(220);
  };

  const handleNodesChange = useCallback(
    (changes: NodeChange<Node<WorkflowCanvasNodeData>>[]) => {
      // Always capture React Flow v12 dimensions so nodes never disappear on controlled re-renders
      const dimChanges = changes.filter(
        (change): change is Extract<NodeChange<Node<WorkflowCanvasNodeData>>, { type: "dimensions" }> =>
          change.type === "dimensions" &&
          Boolean(change.dimensions?.width && change.dimensions?.height),
      );
      if (dimChanges.length > 0) {
        setNodeDimensions((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const item of dimChanges) {
            const w = Math.round(item.dimensions!.width);
            const h = Math.round(item.dimensions!.height);
            const cur = prev[item.id];
            if (!cur || cur.width !== w || cur.height !== h) {
              next[item.id] = { width: w, height: h };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }

      if (!isDraft) return;
      const moved = changes.filter(
        (change): change is Extract<NodeChange<Node<WorkflowCanvasNodeData>>, { type: "position" }> =>
          change.type === "position" && Boolean(change.position),
      );
      if (moved.length === 0) return;
      setNodes((current) =>
        current.map((node) => {
          const hit = moved.find((item) => item.id === node.id);
          if (!hit?.position) return node;
          return {
            ...node,
            positionX: Math.round(hit.position.x),
            positionY: Math.round(hit.position.y),
          };
        }),
      );
      setDirty(true);
    },
    [isDraft],
  );

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!isDraft || !connection.source || !connection.target) return;
      const srcNode = nodes.find((n) => n.id === connection.source);
      const tgtNode = nodes.find((n) => n.id === connection.target);
      if (!srcNode || !tgtNode) return;

      const requestedEdgeType: WorkflowEdgeType | undefined =
        connection.sourceHandle === "return-source" ? "return_for_revision" : undefined;

      const check = validateWorkflowConnection({
        sourceNodeId: connection.source,
        targetNodeId: connection.target,
        nodes,
        edges,
        entityType: selectedBlueprint?.entityType,
        requestedEdgeType,
      });
      if (!check.allowed || !check.edgeType) {
        showCanvasConnectionError(
          check.reason || "That connection is not allowed.",
          check.suggestedQuickFix,
        );
        return;
      }

      const edgeType = check.edgeType;
      let conditionJson: Record<string, unknown> | null = null;
      if (srcNode.nodeType === "condition_gateway" && edgeType === "conditional") {
        if (monetaryLocked) {
          showCanvasConnectionError(
            monetaryLockTooltip ||
              "Office Budget is locked — Amount Check condition branches cannot be added.",
          );
          return;
        }
        const cond = getConditionAmount(srcNode);
        conditionJson = { field: "amount", op: cond.op, value: cond.amount };
      }

      const gwCond = srcNode.nodeType === "condition_gateway" ? getConditionAmount(srcNode) : null;
      const label =
        edgeType === "conditional" && gwCond
          ? gwCond.amount !== null
            ? formatConditionBranchLabel(gwCond.op, gwCond.amount)
            : "Matches rule"
          : defaultEdgeLabel(edgeType, srcNode.nodeType);

      const newEdge: WorkflowEdgeRecord = {
        id: crypto.randomUUID(),
        versionId: selectedVersionId,
        sourceNodeId: connection.source,
        targetNodeId: connection.target,
        edgeType,
        label,
        priority: edgeType === "default" ? 20 : 10,
        conditionJson,
      };
      commitGraph(nodes, [...edges, newEdge], direction);
      setSelectedNodeId(null);
      setSelectedEdgeId(newEdge.id);
    },
    [
      isDraft,
      monetaryLocked,
      monetaryLockTooltip,
      nodes,
      edges,
      selectedVersionId,
      selectedBlueprint?.entityType,
      showCanvasConnectionError,
      commitGraph,
      direction,
    ],
  );

  const openInlineNewRoleModal = async () => {
    setNewRoleError(null);
    try {
      setRolePermissionRows(await fetchRolePermissions());
      setRolePermissionsLoaded(true);
    } catch {
      setRolePermissionRows([]);
    }
    setNewRoleModalOpen(true);
  };

  const handleInlineCreateRole: CustomRoleModalProps["onSubmit"] = async (values) => {
    setNewRoleSaving(true);
    setNewRoleError(null);
    try {
      const created = await createCustomRole({
        ...values,
        existingKeys: customRoles.map((r) => r.key),
        existingRoles: roleCatalog,
      });
      await reloadRoleCatalog();
      try {
        setRolePermissionRows(await fetchRolePermissions());
        setRolePermissionsLoaded(true);
      } catch {
        // Ignore transient permission refresh failure; event listener will resync.
      }
      if (isDraft && selectedNode?.nodeType === "role_step") {
        updateSelectedNode({ targetRoleKey: created.key });
      }
      setNewRoleModalOpen(false);
      toast(`Created role "${created.label}".`, "success");
    } catch (error) {
      setNewRoleError(readableUiError(error, "Could not create role.", "write"));
    } finally {
      setNewRoleSaving(false);
    }
  };

  const handleCreateFlow = async (event: FormEvent) => {
    event.preventDefault();
    if (!newFlowName.trim() || newFlowSaving) return;
    setNewFlowSaving(true);
    try {
      const created = await createWorkflowBlueprint({
        name: newFlowName.trim(),
        entityType: newFlowEntity,
        description: newFlowDesc.trim(),
      });
      setNewFlowOpen(false);
      setNewFlowName("");
      setNewFlowDesc("");
      await loadWorkspace(created.blueprintId, created.versionId);
      toast(`Created "${newFlowName.trim()}".`, "success");
    } catch (error) {
      toast(readableUiError(error, "Could not create approval flow.", "write"), "error");
    } finally {
      setNewFlowSaving(false);
    }
  };

  const handleSlaInput = (raw: string) => {
    if (!isDraft || !selectedNode) return;
    if (raw === "") {
      setSlaRaw("");
      setSlaTip(null);
      updateSelectedNode({ slaHours: null });
      return;
    }
    if (/[^\d]/.test(raw)) {
      setSlaTip("Whole hours only (1–2,160)");
      if (slaTipTimerRef.current) window.clearTimeout(slaTipTimerRef.current);
      slaTipTimerRef.current = window.setTimeout(() => setSlaTip(null), 2200);
      return;
    }
    const sliced = raw.slice(0, 4);
    setSlaRaw(sliced);
    const num = Number(sliced);
    if (num < WORKFLOW_SLA_MIN_HOURS || num > WORKFLOW_SLA_MAX_HOURS) {
      setSlaTip(`Allowed range: ${WORKFLOW_SLA_MIN_HOURS}–${WORKFLOW_SLA_MAX_HOURS.toLocaleString("en-US")} hours`);
      return;
    }
    setSlaTip(null);
    updateSelectedNode({ slaHours: num });
  };

  const totalMaxSlaHours = useMemo(
    () =>
      nodes.reduce(
        (sum, n) => sum + (n.nodeType === "role_step" && typeof n.slaHours === "number" ? n.slaHours : 0),
        0,
      ),
    [nodes],
  );

  const handleApplyQuickFix = useCallback(
    (fix: WorkflowAdvisorQuickFix) => {
      if (!isDraft) {
        toast("Open or create a Draft version to apply optimizations.", "info");
        return;
      }

      if (fix.type === "remove_node") {
        handleDeleteNode(fix.nodeId);
        return;
      }

      if (fix.type === "switch_any_one") {
        updateNodeById(fix.nodeId, { approvalPolicy: "any_one" });
        toast('Switched stage policy to "Any 1 Approver".', "success");
        return;
      }

      if (fix.type === "add_return_loop") {
        const startNode = nodes.find((n) => n.nodeType === "start");
        if (!startNode) return;
        setSingleTransitionTarget(
          fix.nodeId,
          "return_for_revision",
          startNode.id,
          "Request changes",
        );
        toast(`Connected "Request changes" return path to "${startNode.label}".`, "success");
        return;
      }

      if (fix.type === "rename_stage") {
        updateNodeById(fix.nodeId, { label: fix.nextLabel });
        toast(`Renamed stage to "${fix.nextLabel}".`, "success");
        return;
      }

      if (fix.type === "apply_default_sla") {
        const targetIds = new Set(fix.nodeIds);
        const nextNodes = nodes.map((n) =>
          targetIds.has(n.id) ? { ...n, slaHours: fix.hours } : n,
        );
        commitGraph(nextNodes, edges, direction);
        toast(`Applied ${fix.hours}h Target SLA to ${fix.nodeIds.length} stage(s).`, "success");
        return;
      }

      if (fix.type === "add_accounting_stage") {
        const accNode: WorkflowNodeRecord = {
          ...buildNewNode("role_step"),
          label: "Accounting Verification",
          targetRoleKey: "accounting_staff",
          scopeResolution: "same_office_as_requester",
          specificOfficeId: null,
          approvalPolicy: "any_one",
          slaHours: 24,
        };
        const approvedNode = nodes.find((n) => n.nodeType === "terminal_approved");
        const incomingToApproved = approvedNode
          ? edges.find(
              (e) =>
                e.targetNodeId === approvedNode.id &&
                e.edgeType !== "return_for_revision" &&
                e.edgeType !== "reject",
            )
          : null;
        if (incomingToApproved) {
          const spliced = insertNodeOnEdge(nodes, edges, incomingToApproved.id, accNode);
          const arranged = autoLayoutWorkflowNodes(spliced.nodes, spliced.edges, direction);
          commitGraph(arranged, spliced.edges, direction);
        } else {
          const nextNodes = [...nodes, accNode];
          const arranged = autoLayoutWorkflowNodes(nextNodes, edges, direction);
          commitGraph(arranged, edges, direction);
        }
        setSelectedNodeId(accNode.id);
        setSelectedEdgeId(null);
        scheduleFitView(220);
        toast('Added independent "Accounting Verification" stage.', "success");
        return;
      }

      if (fix.type === "set_recommended_hook") {
        updateNodeById(fix.nodeId, { actionHook: fix.hook });
        toast("Connected automatic system action on Final Approval.", "success");
      }
    },
    [
      isDraft,
      toast,
      handleDeleteNode,
      updateNodeById,
      nodes,
      setSingleTransitionTarget,
      commitGraph,
      edges,
      direction,
      buildNewNode,
      scheduleFitView,
    ],
  );

  const handleApplyAiGraph = useCallback(
    (nextNodes: WorkflowNodeRecord[], nextEdges: WorkflowEdgeRecord[]) => {
      if (!isDraft || !selectedVersionId) return;
      const retaggedNodes = nextNodes.map((n) => ({ ...n, versionId: selectedVersionId }));
      const retaggedEdges = nextEdges.map((e) => ({ ...e, versionId: selectedVersionId }));
      const arranged = autoLayoutWorkflowNodes(retaggedNodes, retaggedEdges, direction);
      commitGraph(arranged, retaggedEdges, direction);
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      scheduleFitView(220);
      toast(
        "AI flow applied to draft. Press Ctrl+Z to undo or Save Draft when ready.",
        "success",
      );
    },
    [isDraft, selectedVersionId, direction, commitGraph, scheduleFitView, toast],
  );

  const handleCreateOrOpenDraftAndApply = useCallback(
    async (
      nextNodes: WorkflowNodeRecord[],
      nextEdges: WorkflowEdgeRecord[],
    ): Promise<boolean> => {
      if (!selectedBlueprintId || busyAction) return false;
      if (existingDraftVersion) {
        const ok = await confirm({
          title: `Replace Draft (v${existingDraftVersion.versionNumber}) stages?`,
          description:
            "This opens your existing Draft version and replaces its canvas stages with the AI-generated flow. You can press Ctrl+Z to undo before saving.",
          actionLabel: "Open Draft & Apply",
          cancelLabel: "Cancel",
        });
        if (!ok) return false;
      }

      setBusyAction("clone");
      try {
        const targetDraftId = existingDraftVersion
          ? existingDraftVersion.id
          : await cloneWorkflowToDraft(selectedBlueprintId);
        const baseDraft = await fetchWorkflowVersionGraph(targetDraftId);
        await loadWorkspace(selectedBlueprintId, targetDraftId);

        const targetDirection = baseDraft.version.layoutDirection || direction;
        const retaggedNodes = nextNodes.map((n) => ({ ...n, versionId: targetDraftId }));
        const retaggedEdges = nextEdges.map((e) => ({ ...e, versionId: targetDraftId }));
        const arranged = autoLayoutWorkflowNodes(retaggedNodes, retaggedEdges, targetDirection);

        setUndoStack([
          {
            nodes: baseDraft.nodes,
            edges: baseDraft.edges,
            direction: targetDirection,
          },
        ]);
        setRedoStack([]);
        setNodes(arranged);
        setEdges(retaggedEdges);
        setDirection(targetDirection);
        setSelectedNodeId(null);
        setSelectedEdgeId(null);
        setDirty(true);
        scheduleFitView(220);
        toast(
          existingDraftVersion
            ? `Opened Draft (v${existingDraftVersion.versionNumber}) and applied AI flow. Press Ctrl+Z to undo or Save Draft when ready.`
            : "Draft version created and AI flow applied. Press Ctrl+Z to undo or Save Draft when ready.",
          "success",
        );
        return true;
      } catch (error) {
        toast(
          readableUiError(error, "Could not prepare a draft version for the AI flow.", "write"),
          "error",
        );
        return false;
      } finally {
        setBusyAction(null);
      }
    },
    [
      selectedBlueprintId,
      busyAction,
      existingDraftVersion,
      confirm,
      loadWorkspace,
      direction,
      scheduleFitView,
      toast,
    ],
  );

  const inspectorOpen = Boolean(selectedNode || selectedEdge);
  const sidePanelOpen = aiBuilderOpen || helperOpen || inspectorOpen;

  // Derived inspector routing data
  const inspectorForwardTargets = useMemo(() => {
    if (!selectedNode) return [];
    return nodes.filter((n) => n.id !== selectedNode.id && n.nodeType !== "start");
  }, [nodes, selectedNode]);

  const inspectorReturnTargets = useMemo(() => {
    if (!selectedNode) return [];
    return getValidReturnTargets(selectedNode.id, nodes, edges);
  }, [nodes, edges, selectedNode]);

  const inspectorRejectTargets = useMemo(
    () => nodes.filter((n) => n.nodeType === "terminal_rejected"),
    [nodes],
  );

  const selectedNodeAssignees = useMemo(() => {
    if (!selectedNode || selectedNode.nodeType !== "role_step") return [];
    if (isProjectSubRoleKey(selectedNode.targetRoleKey)) return [];
    return resolveStaffForNode(selectedNode, staff, null).map((p) => ({
      id: p.id,
      fullName: p.fullName,
      orgId: p.orgId,
      orgName: "LEDIPO",
    }));
  }, [selectedNode, staff]);

  const helperAlertCount = validation.errors.length + healthReport.findings.length;

  return (
    <div className="eflow-wf" aria-label="Approval Flows Studio">
      {/* ── CLEAN PRODUCTION HEADER BAR ── */}
      <div className="eflow-wf-bar">
        <div className="eflow-wf-bar__group">
          <select
            aria-label="Approval flow"
            className="eflow-wf-select"
            value={selectedBlueprintId}
            disabled={loading || blueprints.length === 0}
            onChange={(e) => void handleBlueprintSwitch(e.target.value)}
          >
            {blueprints.map((bp) => (
              <option key={bp.id} value={bp.id}>
                {bp.name}
              </option>
            ))}
          </select>

          {selectedBlueprint && (
            <span className="eflow-wf-pill eflow-wf-pill--neutral hidden sm:inline-flex">
              {getEntityShortLabel(selectedBlueprint.entityType)}
            </span>
          )}

          {isMonetaryFlow && !monetaryLocked && monetaryLockStatus && (
            <span
              className="eflow-wf-pill eflow-wf-pill--positive hidden lg:inline-flex"
              title="Publishing updated ₱ thresholds on this flow will automatically reflect in the unlocked Office Budget."
            >
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              Synced with unlocked FY {monetaryLockStatus.fiscalYear} Office Budget
            </span>
          )}

          {selectedBlueprint && selectedBlueprint.versions.length > 1 ? (
            <select
              aria-label="Flow version"
              className="eflow-wf-select"
              style={{ minWidth: 132, maxWidth: 170 }}
              value={selectedVersionId}
              onChange={(e) => void handleVersionSwitch(e.target.value)}
            >
              {selectedBlueprint.versions.map((ver) => (
                <option key={ver.id} value={ver.id}>
                  v{ver.versionNumber} · {formatVersionStatus(ver.status)}
                </option>
              ))}
            </select>
          ) : versionMeta ? (
            <span
              className={`eflow-wf-pill ${
                versionMeta.status === "published"
                  ? "eflow-wf-pill--positive"
                  : versionMeta.status === "draft"
                    ? "eflow-wf-pill--warning"
                    : "eflow-wf-pill--neutral"
              }`}
            >
              v{versionMeta.versionNumber} · {formatVersionStatus(versionMeta.status)}
            </span>
          ) : null}

          {/* Consolidated Flow Actions Menu */}
          <div className="eflow-wf-menu" ref={flowMenuRef}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="Flow actions"
              aria-expanded={flowMenuOpen}
              onClick={() => setFlowMenuOpen((open) => !open)}
            >
              <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden md:inline">Flow Actions</span>
              <ChevronDown className="h-3 w-3 opacity-70" aria-hidden="true" />
            </Button>

            {flowMenuOpen && (
              <div className="eflow-wf-menu__pop eflow-wf-menu__pop--left" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="eflow-wf-menu__item"
                  onClick={() => {
                    setFlowMenuOpen(false);
                    setNewFlowOpen(true);
                  }}
                >
                  <Plus className="h-3.5 w-3.5 text-[var(--eflow-primary)]" />
                  New Approval Flow
                </button>
                {selectedBlueprint && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="eflow-wf-menu__item"
                      onClick={() => {
                        setFlowMenuOpen(false);
                        setRenameName(selectedBlueprint.name);
                        setRenameDesc(selectedBlueprint.description || "");
                        setRenameOpen(true);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5 text-[var(--eflow-text-secondary)]" />
                      Rename &amp; Details
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="eflow-wf-menu__item"
                      onClick={() => {
                        setFlowMenuOpen(false);
                        setDuplicateName(`${selectedBlueprint.name} (Copy)`);
                        setDuplicateOpen(true);
                      }}
                    >
                      <Copy className="h-3.5 w-3.5 text-[var(--eflow-text-secondary)]" />
                      Duplicate Flow
                    </button>
                    {isArchived && versionMeta && (
                      <button
                        type="button"
                        role="menuitem"
                        className="eflow-wf-menu__item"
                        onClick={() => void handleRestoreArchivedVersion()}
                      >
                        <RotateCcw className="h-3.5 w-3.5 text-[var(--eflow-primary)]" />
                        Restore v{versionMeta.versionNumber} as Draft
                      </button>
                    )}
                    {isBuiltinFlow && (
                      <button
                        type="button"
                        role="menuitem"
                        className="eflow-wf-menu__item"
                        onClick={() => void handleRestoreDefaultFlow()}
                      >
                        <RotateCcw className="h-3.5 w-3.5 text-[var(--eflow-warning-text)]" />
                        Restore System Default
                      </button>
                    )}
                  </>
                )}
                {(canDiscardDraft || canDeleteFlow) && <hr className="eflow-wf-divider my-1" />}
                {canDiscardDraft && (
                  <button
                    type="button"
                    role="menuitem"
                    className="eflow-wf-menu__item text-[var(--eflow-negative-text)]"
                    onClick={() => void handleDiscardDraft()}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Discard Draft
                  </button>
                )}
                {canDeleteFlow && (
                  <button
                    type="button"
                    role="menuitem"
                    className="eflow-wf-menu__item text-[var(--eflow-negative-text)]"
                    onClick={() => void handleDeleteFlow()}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Flow
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="eflow-wf-bar__group">
          {/* Canvas | Table Dual-View Switcher */}
          <div className="eflow-wf-seg" role="group" aria-label="Studio view mode">
            <button
              type="button"
              aria-pressed={viewMode === "canvas"}
              onClick={() => {
                setViewMode("canvas");
                scheduleFitView(160);
              }}
            >
              <WorkflowIcon className="h-3.5 w-3.5" aria-hidden="true" />
              Canvas
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "table"}
              onClick={() => setViewMode("table")}
            >
              <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
              Table
            </button>
          </div>

          <Button
            type="button"
            variant={simOpen ? "default" : "outline"}
            size="sm"
            onClick={() => setSimOpen((open) => !open)}
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            Simulate Route
          </Button>

          <Button
            type="button"
            variant={aiBuilderOpen ? "default" : "outline"}
            size="sm"
            aria-pressed={aiBuilderOpen}
            disabled={!selectedBlueprint || loading}
            title="Build or modify this approval flow using AI with strict role & route validation"
            onClick={() => {
              setAiBuilderOpen((open) => {
                const next = !open;
                if (next) {
                  setHelperOpen(false);
                  setSelectedNodeId(null);
                  setSelectedEdgeId(null);
                }
                return next;
              });
            }}
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>AI Builder</span>
          </Button>

          <Button
            type="button"
            variant={helperOpen ? "default" : "outline"}
            size="sm"
            aria-pressed={helperOpen}
            title="Open Flow Helper: Audit & Optimize, Animated Walkthroughs, and Q&A"
            onClick={() => {
              setHelperOpen((open) => {
                const next = !open;
                if (next) {
                  setAiBuilderOpen(false);
                  setHelperTab(helperAlertCount > 0 ? "audit" : "watch");
                }
                return next;
              });
            }}
          >
            <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Helper</span>
            {!helperOpen && helperAlertCount > 0 && (
              <span className="eflow-wf-helper__tab-count tabular-nums">{helperAlertCount}</span>
            )}
          </Button>

          {/* Clickable Validation Checklist Pill */}
          <div className="eflow-wf-menu" ref={validationRef}>
            <button
              type="button"
              aria-expanded={validationOpen}
              className={`eflow-wf-val-btn eflow-wf-pill ${
                !validation.valid
                  ? "eflow-wf-pill--negative"
                  : validation.warnings.length > 0
                    ? "eflow-wf-pill--warning"
                    : "eflow-wf-pill--positive"
              }`}
              onClick={() => setValidationOpen((open) => !open)}
            >
              {!validation.valid ? (
                <>
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  {validation.errors.length}{" "}
                  {validation.errors.length === 1 ? "issue" : "issues"}
                </>
              ) : validation.warnings.length > 0 ? (
                <>
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  {validation.warnings.length}{" "}
                  {validation.warnings.length === 1 ? "warning" : "warnings"}
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  Ready
                </>
              )}
              <ChevronDown className="h-3 w-3 opacity-70" aria-hidden="true" />
            </button>

            {validationOpen && (
              <div className="eflow-wf-val-pop" role="dialog" aria-label="Flow validation checklist">
                <div className="eflow-wf-val-pop__head">
                  <strong>Validation Checklist</strong>
                  <span className="text-[11px] text-[var(--eflow-text-muted)] tabular-nums">
                    {validation.errors.length} errors · {validation.warnings.length} warnings
                  </span>
                </div>
                {validation.errors.length === 0 && validation.warnings.length === 0 ? (
                  <div className="flex items-center gap-2 py-3 text-[12px] text-[var(--eflow-positive-text)]">
                    <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    All structural, routing, and staffing checks passed.
                  </div>
                ) : (
                  <div className="eflow-wf-val-pop__list">
                    {validation.errors.map((err, i) => (
                      <div key={`err-${i}`} className="eflow-wf-val-item eflow-wf-val-item--error">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span className="flex-1">{err.message}</span>
                        {err.nodeId && (
                          <button
                            type="button"
                            className="eflow-wf-link-btn shrink-0"
                            onClick={() => focusCanvasNode(err.nodeId!)}
                          >
                            Focus
                          </button>
                        )}
                      </div>
                    ))}
                    {validation.warnings.map((warn, i) => (
                      <div key={`warn-${i}`} className="eflow-wf-val-item eflow-wf-val-item--warning">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span className="flex-1">{warn.message}</span>
                        {warn.nodeId && (
                          <button
                            type="button"
                            className="eflow-wf-link-btn shrink-0"
                            onClick={() => focusCanvasNode(warn.nodeId!)}
                          >
                            Focus
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {isDraft ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                pending={busyAction === "save"}
                disabled={!dirty || Boolean(busyAction)}
                onClick={() => void handleSaveDraft()}
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                Save Draft
              </Button>

              <Button
                type="button"
                size="sm"
                variant={publishBlockedByActiveWork ? "outline" : "default"}
                pending={busyAction === "publish"}
                disabled={!validation.valid || publishBlockedByActiveWork || Boolean(busyAction)}
                title={
                  !validation.valid && validation.errors[0]
                    ? `Cannot publish: ${validation.errors[0].message}`
                    : publishBlockedByActiveWork && publishLock
                    ? `Publish locked: ${publishLock.activeProjectCount} active ${
                        publishLock.activeProjectCount === 1 ? "project" : "projects"
                      }${
                        publishLock.openInstanceCount > 0
                          ? ` and ${publishLock.openInstanceCount} open ${
                              publishLock.openInstanceCount === 1 ? "approval" : "approvals"
                            }`
                          : ""
                      } must finish first.`
                    : "Review and publish this version"
                }
                onClick={() => void handleOpenPublishModal()}
              >
                {publishBlockedByActiveWork ? (
                  <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {publishBlockedByActiveWork ? "Publish Locked" : "Publish"}
              </Button>
            </>
          ) : isArchived && versionMeta ? (
            <Button
              type="button"
              size="sm"
              pending={busyAction === "restoreArchived"}
              disabled={!selectedBlueprintId || Boolean(busyAction)}
              onClick={() => void handleRestoreArchivedVersion()}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Restore v{versionMeta.versionNumber}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              pending={busyAction === "clone"}
              disabled={!selectedBlueprintId || Boolean(busyAction)}
              onClick={() => void handleOpenOrCreateDraft()}
            >
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              {existingDraftVersion
                ? `Open Draft (v${existingDraftVersion.versionNumber})`
                : "Create Draft"}
            </Button>
          )}
        </div>
      </div>

      {/* ── BLOCKING VALIDATION ERRORS BAR (Draft Mode — Prevents Publish) ── */}
      {isDraft && !loading && validation.errors.length > 0 && (() => {
        const primaryError = validation.errors[0];
        const startNode = nodes.find((n) => n.nodeType === "start");
        const canFixReturn =
          Boolean(primaryError.nodeId && startNode) &&
          (primaryError.code === "missing_return_path" || primaryError.code === "invalid_return");
        return (
          <div
            className="eflow-wf-lock-banner"
            role="alert"
            aria-label="Blocking workflow validation errors"
          >
            <div className="eflow-wf-lock-banner__top">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="min-w-0">
                  <span className="font-semibold">
                    Cannot publish — {validation.errors.length} blocking{" "}
                    {validation.errors.length === 1 ? "error" : "errors"}:
                  </span>{" "}
                  <span>{primaryError.message}</span>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {canFixReturn && primaryError.nodeId && startNode && (
                  <button
                    type="button"
                    className="eflow-wf-canvas-error-bar__action"
                    onClick={() => {
                      setSingleTransitionTarget(
                        primaryError.nodeId!,
                        "return_for_revision",
                        startNode.id,
                        "Request changes",
                      );
                      toast(
                        `Connected "Request changes" return path to "${startNode.label}".`,
                        "success",
                      );
                    }}
                  >
                    {primaryError.code === "invalid_return"
                      ? `Fix Return → ${startNode.label}`
                      : `Add Return → ${startNode.label}`}
                  </button>
                )}
                {primaryError.nodeId && (
                  <button
                    type="button"
                    className="eflow-wf-canvas-error-bar__action"
                    onClick={() => focusCanvasNode(primaryError.nodeId!)}
                  >
                    Focus stage
                  </button>
                )}
                {validation.errors.length > 1 && (
                  <button
                    type="button"
                    className="eflow-wf-canvas-error-bar__action"
                    onClick={() => setValidationOpen(true)}
                  >
                    View all ({validation.errors.length})
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── RULE 6: OFFICE BUDGET MONETARY LOCK BANNER (Monetary Flows Only) ── */}
      {monetaryLocked && monetaryLockStatus && (
        <div
          className="eflow-wf-fiscal-banner"
          role="status"
          aria-label="Office Budget monetary lock notice"
        >
          <div className="flex items-start gap-2 min-w-0">
            <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <span className="font-semibold">
                FY {monetaryLockStatus.fiscalYear} Office Budget is locked — ₱ thresholds are
                read-only.
              </span>{" "}
              <span className="opacity-90">
                You can still edit roles, stages, and SLAs.
                {lockedOfficeNames
                  ? ` Locked office${monetaryLockStatus.lockedBudgets.length === 1 ? "" : "s"}: ${lockedOfficeNames}.`
                  : ""}
              </span>
            </div>
          </div>

          <button
            type="button"
            className="eflow-wf-fiscal-banner__btn shrink-0"
            disabled={monetaryLockChecking}
            onClick={() => void refreshMonetaryLockStatus()}
            title="Re-check Office Budget lock status"
          >
            <RefreshCw
              className={`h-3 w-3 ${monetaryLockChecking ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            Re-check
          </button>
        </div>
      )}

      {/* ── STRICT ACTIVE-PROJECT PUBLISH LOCK BANNER (Draft Mode Only) ── */}
      {isDraft && publishLock && !publishLock.canPublish && (
        <div className="eflow-wf-lock-banner" role="alert" aria-label="Publish locked notice">
          <div className="eflow-wf-lock-banner__top">
            <div className="flex items-start gap-2 min-w-0">
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <span className="font-semibold">
                  Publish locked —{" "}
                  {[
                    publishLock.activeProjectCount > 0
                      ? `${publishLock.activeProjectCount} active ${
                          publishLock.activeProjectCount === 1 ? "project" : "projects"
                        }`
                      : "",
                    publishLock.openInstanceCount > 0
                      ? `${publishLock.openInstanceCount} open approval ${
                          publishLock.openInstanceCount === 1 ? "request" : "requests"
                        }`
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" and ")}{" "}
                  must be completed or archived first.
                </span>{" "}
                <span className="opacity-85">
                  You can keep editing and saving this draft.
                </span>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                className="eflow-wf-lock-banner__btn"
                aria-expanded={publishLockExpanded}
                onClick={() => setPublishLockExpanded((open) => !open)}
              >
                {publishLockExpanded ? "Hide list" : "View blocking items"}
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${
                    publishLockExpanded ? "rotate-180" : ""
                  }`}
                  aria-hidden="true"
                />
              </button>
              <button
                type="button"
                className="eflow-wf-lock-banner__btn"
                disabled={publishLockChecking}
                onClick={() => void refreshPublishLock()}
                title="Re-check active projects"
              >
                <RefreshCw
                  className={`h-3 w-3 ${publishLockChecking ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                Re-check
              </button>
            </div>
          </div>

          {publishLockExpanded && (
            <div className="eflow-wf-lock-banner__list">
              {publishLock.activeProjects.map((proj) => (
                <div key={proj.id} className="eflow-wf-lock-item">
                  <span className="truncate font-semibold text-[var(--eflow-text)]">
                    {proj.title}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {proj.orgName && (
                      <span className="eflow-wf-pill eflow-wf-pill--neutral">{proj.orgName}</span>
                    )}
                    <span className="eflow-wf-pill eflow-wf-pill--warning capitalize">
                      {proj.status.replace(/_/g, " ")}
                    </span>
                  </div>
                </div>
              ))}
              {publishLock.activeProjectCount > publishLock.activeProjects.length && (
                <div className="text-[11px] opacity-80">
                  +{publishLock.activeProjectCount - publishLock.activeProjects.length} more active
                  projects
                </div>
              )}
              {publishLock.openInstances.map((inst) => (
                <div key={inst.id} className="eflow-wf-lock-item">
                  <span className="truncate font-semibold text-[var(--eflow-text)]">
                    {inst.entityTitle}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="eflow-wf-pill eflow-wf-pill--neutral">
                      {inst.workflowName}
                    </span>
                    <span className="eflow-wf-pill eflow-wf-pill--info capitalize">
                      {inst.status.replace(/_/g, " ")}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── COLLAPSIBLE ROUTE SIMULATOR (LEDIPO-ONLY) ── */}
      {simOpen && simulation && (
        <WorkflowRouteSimulator
          assignableRoles={assignableRoles}
          allowAmountCheck={entityCapabilities.allowAmountCheck}
          allowedSubRoles={entityCapabilities.allowedSubRoles}
          amountRaw={simAmountRaw}
          onAmountChange={setSimAmountRaw}
          requesterRoleKey={simRequesterRole}
          onRequesterRoleChange={setSimRequesterRole}
          simulation={simulation}
          onFocusNode={(nodeId) => focusCanvasNode(nodeId)}
        />
      )}

      {/* ── MAIN STAGE: CANVAS OR TABLE + CONTEXTUAL INSPECTOR OR HELPER ── */}
      <div className={`eflow-wf-stage ${sidePanelOpen ? "" : "eflow-wf-stage--full"}`}>
        {viewMode === "table" ? (
          <WorkflowTableView
            nodes={nodes}
            edges={edges}
            staff={staff}
            entityType={selectedBlueprint?.entityType}
            assignableRoles={assignableRoles}
            roleLabelMap={roleLabelMap}
            isDraft={isDraft}
            monetaryLocked={monetaryLocked}
            monetaryLockTooltip={monetaryLockTooltip}
            selectedNodeId={selectedNodeId}
            errorsByNodeId={errorsByNodeId}
            warningsByNodeId={warningsByNodeId}
            onSelectNode={(nodeId) => {
              setSelectedNodeId(nodeId);
              setSelectedEdgeId(null);
              setHelperOpen(false);
              setAiBuilderOpen(false);
            }}
            onUpdateNode={(nodeId, patch) => {
              if ("targetRoleKey" in patch) {
                void handleSelectApproverRoleForNode(nodeId, patch.targetRoleKey ?? null, patch);
                return;
              }
              updateNodeById(nodeId, patch);
            }}
            onSetPrimaryForwardTarget={(srcId, tgtId) =>
              setSingleTransitionTarget(srcId, "approve", tgtId)
            }
            onInsertAfterNode={handleInsertAfterNode}
            onDuplicateNode={handleDuplicateNode}
            onDeleteNode={handleDeleteNode}
          />
        ) : (
          <div
            className="eflow-wf-canvas-shell"
            onDragOver={handleCanvasDragOver}
            onDrop={handleCanvasDrop}
          >
            {/* Floating Canvas Connection / Transition Error Tooltip Bar */}
            {canvasErrorTip && (
              <div
                className="eflow-wf-canvas-error-bar"
                role="alert"
                aria-live="assertive"
              >
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 font-medium">{canvasErrorTip.message}</span>
                {canvasErrorTip.quickFix && isDraft && (
                  <button
                    type="button"
                    className="eflow-wf-canvas-error-bar__action"
                    onClick={() => {
                      const fix = canvasErrorTip.quickFix!;
                      setSingleTransitionTarget(
                        fix.sourceNodeId,
                        "return_for_revision",
                        fix.startNodeId,
                        "Request changes",
                      );
                      setCanvasErrorTip(null);
                      toast('Connected "Request changes" return path to Submission.', "success");
                    }}
                  >
                    {canvasErrorTip.quickFix.label}
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Dismiss error"
                  className="eflow-wf-canvas-error-bar__close"
                  onClick={() => setCanvasErrorTip(null)}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            {/* Published / Archived Read-Only Banner */}
            {!loading && versionMeta && !isDraft && (
              <div className="eflow-wf-canvas-banner">
                <span
                  className={`eflow-wf-pill ${
                    isArchived ? "eflow-wf-pill--neutral" : "eflow-wf-pill--positive"
                  }`}
                >
                  v{versionMeta.versionNumber} · {formatVersionStatus(versionMeta.status)} · Read-only
                </span>
                {isArchived ? (
                  <button
                    type="button"
                    className="eflow-wf-link-btn"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleRestoreArchivedVersion()}
                  >
                    Restore v{versionMeta.versionNumber} as Draft
                  </button>
                ) : (
                  <button
                    type="button"
                    className="eflow-wf-link-btn"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleOpenOrCreateDraft()}
                  >
                    {existingDraftVersion
                      ? `Open Draft (v${existingDraftVersion.versionNumber})`
                      : "Create Draft to edit"}
                  </button>
                )}
              </div>
            )}

            {loading ? (
              <div className="flex h-full items-center justify-center text-[13px] text-[var(--eflow-text-muted)]">
                Loading approval flow…
              </div>
            ) : (
              <ReactFlow
                nodes={rfNodes}
                edges={rfEdges}
                nodeTypes={WORKFLOW_NODE_TYPES}
                edgeTypes={WORKFLOW_EDGE_TYPES}
                onInit={(instance) => {
                  rfInstanceRef.current = instance;
                  setZoomPercent(Math.round(instance.getZoom() * 100));
                }}
                onMoveEnd={(_event, viewport: Viewport) => {
                  setZoomPercent(Math.round(viewport.zoom * 100));
                }}
                onNodesChange={handleNodesChange}
                onConnect={handleConnect}
                onNodeClick={(_event, node) => {
                  setSelectedNodeId(node.id);
                  setSelectedEdgeId(null);
                  setHelperOpen(false);
                  setAiBuilderOpen(false);
                }}
                onEdgeClick={(_event, edge) => {
                  setSelectedEdgeId(edge.id);
                  setSelectedNodeId(null);
                  setHelperOpen(false);
                  setAiBuilderOpen(false);
                }}
                onPaneClick={() => {
                  setSelectedNodeId(null);
                  setSelectedEdgeId(null);
                }}
                nodesDraggable={isDraft}
                nodesConnectable={isDraft}
                panOnDrag={true}
                snapToGrid
                snapGrid={[16, 16]}
                deleteKeyCode={null}
                fitView
                fitViewOptions={{ padding: 0.22 }}
                proOptions={{ hideAttribution: true }}
              >
                <Background
                  variant={BackgroundVariant.Dots}
                  gap={16}
                  size={1}
                  color="var(--eflow-border)"
                />
                {showMinimap && (
                  <MiniMap
                    pannable
                    zoomable
                    nodeColor={(node) => {
                      const d = node.data as WorkflowCanvasNodeData | undefined;
                      if (d?.hasError) return "var(--eflow-negative-text)";
                      if (d?.nodeType === "start") return "var(--eflow-info-text)";
                      if (d?.nodeType === "terminal_approved") return "var(--eflow-positive-text)";
                      if (d?.nodeType === "terminal_rejected") return "var(--eflow-negative-text)";
                      if (d?.nodeType === "condition_gateway") return "var(--eflow-warning-text)";
                      return "var(--eflow-primary)";
                    }}
                    className="eflow-wf-minimap"
                  />
                )}
              </ReactFlow>
            )}

            {/* ── FLOATING BOTTOM CANVAS CONTROL DOCK ── */}
            {!loading && (
              <div className="eflow-wf-dock" role="toolbar" aria-label="Canvas controls">
                {isDraft && (
                  <>
                    <div className="eflow-wf-menu" ref={addMenuRef}>
                      <button
                        type="button"
                        className="eflow-wf-dock__primary"
                        aria-expanded={addMenuOpen}
                        onClick={() => setAddMenuOpen((open) => !open)}
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        Add Stage
                      </button>
                      {addMenuOpen && (
                        <div className="eflow-wf-menu__pop eflow-wf-menu__pop--up" role="menu">
                          <div className="eflow-wf-add-hint">
                            Click to auto-connect · or drag onto canvas
                          </div>
                          {(
                            [
                              {
                                type: "role_step" as WorkflowNodeType,
                                label: "Approval Stage",
                                Icon: UserCheck,
                                colorClass: "text-[var(--eflow-primary)]",
                              },
                              {
                                type: "condition_gateway" as WorkflowNodeType,
                                label: "Amount Check",
                                Icon: GitBranch,
                                colorClass: "text-[var(--eflow-warning-text)]",
                              },
                              {
                                type: "terminal_approved" as WorkflowNodeType,
                                label: "Final Approval",
                                Icon: CheckCircle2,
                                colorClass: "text-[var(--eflow-positive-text)]",
                              },
                              {
                                type: "terminal_rejected" as WorkflowNodeType,
                                label: "Rejection",
                                Icon: XCircle,
                                colorClass: "text-[var(--eflow-negative-text)]",
                              },
                            ] as const
                          )
                            .filter(
                              (item) =>
                                canAddStageType(item.type) ||
                                (item.type === "condition_gateway" &&
                                  entityCapabilities.allowAmountCheck &&
                                  monetaryLocked),
                            )
                            .map(({ type, label, Icon, colorClass }) => {
                              const isLockedGateway =
                                type === "condition_gateway" && monetaryLocked;
                              return (
                                <button
                                  key={type}
                                  type="button"
                                  role="menuitem"
                                  disabled={isLockedGateway}
                                  draggable={!isLockedGateway}
                                  title={isLockedGateway ? monetaryLockTooltip : undefined}
                                  className="eflow-wf-menu__item eflow-wf-menu__item--draggable"
                                  onDragStart={(e) => {
                                    if (isLockedGateway) {
                                      e.preventDefault();
                                      return;
                                    }
                                    e.dataTransfer.setData("application/eflow-stage-type", type);
                                    e.dataTransfer.effectAllowed = "copy";
                                  }}
                                  onClick={() => handleAddStageFromDock(type)}
                                >
                                  <span className="inline-flex items-center gap-2">
                                    <Icon className={`h-4 w-4 ${colorClass}`} />
                                    {label}
                                  </span>
                                  {isLockedGateway ? (
                                    <Lock
                                      className="h-3.5 w-3.5 text-[var(--eflow-warning-text)]"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <GripVertical
                                      className="h-3.5 w-3.5 opacity-45"
                                      aria-hidden="true"
                                    />
                                  )}
                                </button>
                              );
                            })}
                        </div>
                      )}
                    </div>

                    <span className="eflow-wf-dock__sep" aria-hidden="true" />

                    <button
                      type="button"
                      className="eflow-wf-dock__btn"
                      disabled={undoStack.length === 0}
                      title="Undo (Ctrl+Z)"
                      aria-label="Undo"
                      onClick={handleUndo}
                    >
                      <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="eflow-wf-dock__btn"
                      disabled={redoStack.length === 0}
                      title="Redo (Ctrl+Shift+Z)"
                      aria-label="Redo"
                      onClick={handleRedo}
                    >
                      <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>

                    <span className="eflow-wf-dock__sep" aria-hidden="true" />
                  </>
                )}

                {/* Orientation & Auto-Layout */}
                <button
                  type="button"
                  className="eflow-wf-dock__btn eflow-wf-dock__btn--wide"
                  title={`Switch to ${direction === "TB" ? "Horizontal" : "Vertical"} layout`}
                  onClick={() => handleAutoArrange(direction === "TB" ? "LR" : "TB")}
                >
                  {direction === "TB" ? (
                    <ArrowDownUp className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{direction === "TB" ? "Vertical" : "Horizontal"}</span>
                </button>
                <button
                  type="button"
                  className="eflow-wf-dock__btn eflow-wf-dock__btn--wide"
                  title="Auto-Layout stages cleanly"
                  onClick={() => handleAutoArrange(direction)}
                >
                  <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Auto-Layout</span>
                </button>

                <span className="eflow-wf-dock__sep" aria-hidden="true" />

                {/* Zoom & Fit */}
                <button
                  type="button"
                  className="eflow-wf-dock__btn"
                  title="Zoom out"
                  aria-label="Zoom out"
                  onClick={() => void rfInstanceRef.current?.zoomOut({ duration: 150 })}
                >
                  <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="eflow-wf-dock__zoom"
                  title="Reset zoom to 100%"
                  onClick={() => void rfInstanceRef.current?.zoomTo(1, { duration: 180 })}
                >
                  {zoomPercent}%
                </button>
                <button
                  type="button"
                  className="eflow-wf-dock__btn"
                  title="Zoom in"
                  aria-label="Zoom in"
                  onClick={() => void rfInstanceRef.current?.zoomIn({ duration: 150 })}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="eflow-wf-dock__btn"
                  title="Fit view (0)"
                  aria-label="Fit view"
                  onClick={() => scheduleFitView(200)}
                >
                  <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>

                <span className="eflow-wf-dock__sep" aria-hidden="true" />

                <button
                  type="button"
                  className={`eflow-wf-dock__btn ${showMinimap ? "is-active" : ""}`}
                  title="Toggle minimap"
                  aria-label="Toggle minimap"
                  aria-pressed={showMinimap}
                  onClick={() => setShowMinimap((v) => !v)}
                >
                  <MapIcon className="h-3.5 w-3.5" aria-hidden="true" />
                </button>

                <button
                  type="button"
                  className={`eflow-wf-dock__btn ${helperOpen ? "is-active" : ""}`}
                  title="Open Flow Helper (Walkthroughs, Audit & Q&A)"
                  aria-label="Open Flow Helper"
                  aria-pressed={helperOpen}
                  onClick={() => {
                    setHelperOpen((v) => {
                      const next = !v;
                      if (next) setAiBuilderOpen(false);
                      return next;
                    });
                    setHelperTab("watch");
                  }}
                >
                  <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* ── AI FLOW BUILDER, INTERACTIVE FLOW HELPER, OR CONTEXTUAL STAGE INSPECTOR ── */}
        {aiBuilderOpen && selectedBlueprint ? (
          <WorkflowAiBuilderDrawer
            open={aiBuilderOpen}
            blueprintId={selectedBlueprint.id}
            blueprintName={selectedBlueprint.name}
            entityType={selectedBlueprint.entityType}
            versionId={selectedVersionId}
            isDraft={Boolean(isDraft)}
            existingDraftVersionNumber={existingDraftVersion?.versionNumber ?? null}
            direction={direction}
            assignableRoles={assignableRoles}
            staff={staff}
            currentNodes={nodes}
            currentEdges={edges}
            budgetMonetaryLock={aiBudgetMonetaryLock}
            applying={busyAction === "clone"}
            onClose={() => setAiBuilderOpen(false)}
            onApplyToDraft={handleApplyAiGraph}
            onCreateOrOpenDraftAndApply={handleCreateOrOpenDraftAndApply}
          />
        ) : helperOpen ? (
          <WorkflowStudioHelper
            open={helperOpen}
            initialTab={helperTab}
            context={{
              blueprintName: selectedBlueprint?.name || "Approval Flow",
              entityType: selectedBlueprint?.entityType || "",
              isDraft: Boolean(isDraft),
              nodes,
              edges,
              validation,
              health: healthReport,
              publishLock,
              monetaryLock: monetaryLockStatus,
            }}
            onClose={() => setHelperOpen(false)}
            onFocusNode={(nodeId) => focusCanvasNode(nodeId)}
            onApplyQuickFix={handleApplyQuickFix}
            onOpenSimulator={() => setSimOpen(true)}
            onCreateOrOpenDraft={() => void handleOpenOrCreateDraft()}
            onOpenAiBuilder={() => {
              setHelperOpen(false);
              setSelectedNodeId(null);
              setSelectedEdgeId(null);
              setAiBuilderOpen(true);
            }}
          />
        ) : inspectorOpen ? (
          <aside className="eflow-wf-inspector" aria-label="Stage inspector">
            {selectedNode ? (
              <>
                <div className="eflow-wf-inspector__head">
                  <h4>
                    {selectedNode.nodeType === "start"
                      ? "Submission Stage"
                      : selectedNode.nodeType === "condition_gateway"
                        ? "Amount Check"
                        : selectedNode.nodeType === "terminal_approved"
                          ? "Final Approval"
                          : selectedNode.nodeType === "terminal_rejected"
                            ? "Rejection Stage"
                            : "Approval Stage"}
                  </h4>
                  <button
                    type="button"
                    aria-label="Close inspector"
                    className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
                    onClick={() => setSelectedNodeId(null)}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {/* Inline stage validation issues */}
                {(errorsByNodeId.get(selectedNode.id)?.length ?? 0) > 0 && (
                  <div className="eflow-wf-alert eflow-wf-alert--error" role="alert">
                    <span className="inline-flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      {errorsByNodeId.get(selectedNode.id)![0].message}
                    </span>
                  </div>
                )}

                <div className="eflow-wf-field">
                  <label htmlFor="wf-node-label">Stage Name</label>
                  <BoundedTextInput
                    id="wf-node-label"
                    value={selectedNode.label}
                    maxLength={80}
                    disabled={!isDraft}
                    onChange={(e) => updateSelectedNode({ label: e.target.value })}
                  />
                  {(() => {
                    const nameIssue = [
                      ...(errorsByNodeId.get(selectedNode.id) ?? []),
                      ...(warningsByNodeId.get(selectedNode.id) ?? []),
                    ].find(
                      (issue) =>
                        issue.code === "placeholder_stage_name" ||
                        issue.code === "role_label_mismatch",
                    );
                    if (!nameIssue) return null;
                    const assignedRoleName = selectedNode.targetRoleKey
                      ? getProjectSubRoleMeta(selectedNode.targetRoleKey)?.label ||
                        roleLabelMap[selectedNode.targetRoleKey] ||
                        selectedNode.targetRoleKey
                      : null;
                    const suggestedLabel = assignedRoleName
                      ? `${assignedRoleName} Review`.slice(0, 80)
                      : null;
                    return (
                      <div
                        role="alert"
                        className="mt-1 space-y-1.5 rounded-md border border-red-300 bg-[var(--eflow-negative-bg)] p-2 text-[11px] text-[var(--eflow-negative-text)]"
                      >
                        <div className="flex items-start gap-1.5">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>{nameIssue.message}</span>
                        </div>
                        {isDraft && suggestedLabel && (
                          <button
                            type="button"
                            className="eflow-wf-link-btn"
                            onClick={() => updateSelectedNode({ label: suggestedLabel })}
                          >
                            Rename to “{suggestedLabel}”
                          </button>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Submission Stage Routing */}
                {selectedNode.nodeType === "start" && (
                  <div className="eflow-wf-field">
                    <label htmlFor="wf-start-next">First Stage After Submission</label>
                    <select
                      id="wf-start-next"
                      disabled={!isDraft}
                      value={
                        edges.find(
                          (e) =>
                            e.sourceNodeId === selectedNode.id &&
                            e.edgeType !== "return_for_revision",
                        )?.targetNodeId || ""
                      }
                      onChange={(e) =>
                        setSingleTransitionTarget(selectedNode.id, "approve", e.target.value, "Submit")
                      }
                    >
                      <option value="">Select next stage…</option>
                      {inspectorForwardTargets.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Approval Stage Controls (LEDIPO-Native: Project Sub-Roles + Office Roles) */}
                {selectedNode.nodeType === "role_step" && (() => {
                  const selectedIsSubRole = isProjectSubRoleKey(selectedNode.targetRoleKey);
                  const selectedSubMeta = selectedIsSubRole
                    ? getProjectSubRoleMeta(selectedNode.targetRoleKey)
                    : null;
                  const selectedRolePermAudit =
                    rolePermissionsLoaded &&
                    selectedNode.targetRoleKey &&
                    !selectedIsSubRole
                      ? auditApproverRolePermissions(
                          selectedNode.targetRoleKey,
                          roleEffectivePermissions.get(selectedNode.targetRoleKey),
                          roleLabelMap[selectedNode.targetRoleKey] || selectedNode.targetRoleKey,
                          selectedBlueprint?.entityType,
                        )
                      : null;
                  return (
                  <>
                    <div className="eflow-wf-field">
                      <label htmlFor="wf-node-role">Approver Role or Sub-Role</label>
                      <div className="eflow-wf-inline-row">
                        <select
                          id="wf-node-role"
                          value={selectedNode.targetRoleKey || ""}
                          disabled={!isDraft}
                          onChange={(e) => {
                            void handleSelectApproverRole(e.target.value || null);
                          }}
                        >
                          <option value="">Select approver…</option>
                          {allowedSubRoleOptions.length > 0 && (
                            <optgroup label="Project & Work Sub-Roles (Dynamic per item)">
                              {allowedSubRoleOptions.map((sr) => (
                                <option key={sr.key} value={sr.key}>
                                  {sr.label} ({sr.shortBadge})
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {selectedIsSubRole &&
                            selectedNode.targetRoleKey &&
                            !entityCapabilities.allowedSubRoles.includes(
                              selectedNode.targetRoleKey as never,
                            ) && (
                              <option value={selectedNode.targetRoleKey}>
                                {selectedSubMeta?.label || selectedNode.targetRoleKey} (Not valid for
                                this flow)
                              </option>
                            )}
                          <optgroup label="LEDIPO Office Roles">
                            {assignableRoles.map((role) => (
                              <option key={role.key} value={role.key}>
                                {role.label}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                        {isDraft && (
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            title="Create new LEDIPO office role"
                            aria-label="Create new role"
                            onClick={() => void openInlineNewRoleModal()}
                          >
                            <UserPlus className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    </div>

                    {selectedRolePermAudit && !selectedRolePermAudit.hasRequiredAccess && (
                      <div
                        role="alert"
                        className="space-y-2 rounded-lg border border-amber-300 bg-[var(--eflow-warning-bg)] p-2.5 text-[11.5px] text-[var(--eflow-warning-text)]"
                      >
                        <div className="flex items-start gap-1.5 font-semibold">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            Review Queues {selectedRolePermAudit.allowedCount}/
                            {selectedRolePermAudit.totalCount} allowed for “
                            {selectedRolePermAudit.roleLabel}”
                          </span>
                        </div>
                        <ul className="m-0 list-none space-y-1 p-0 text-[11px]">
                          {selectedRolePermAudit.requiredItems.map((item) => (
                            <li
                              key={item.key}
                              className="flex items-center justify-between gap-2 rounded border border-amber-200/70 bg-white/70 px-2 py-1 text-[var(--eflow-text)]"
                            >
                              <span className="truncate font-medium">{item.label}</span>
                              <span
                                className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${
                                  item.allowed
                                    ? "bg-[var(--eflow-positive-bg)] text-[var(--eflow-positive-text)]"
                                    : "bg-[var(--eflow-negative-bg)] text-[var(--eflow-negative-text)]"
                                }`}
                              >
                                {item.allowed ? "Allowed" : "Denied"}
                              </span>
                            </li>
                          ))}
                        </ul>
                        <p className="m-0 leading-relaxed">
                          Users in this role will get an access error on approval notifications
                          until an admin allows Review Queues in <strong>Roles &amp; Access</strong>.
                        </p>
                      </div>
                    )}

                    {selectedIsSubRole && selectedSubMeta ? (
                      <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] p-2.5 text-[11.5px] text-[var(--eflow-text-secondary)]">
                        <div className="mb-1 flex items-center gap-1.5 font-semibold text-[var(--eflow-text)]">
                          <Sparkles className="h-3.5 w-3.5 text-[var(--eflow-primary)]" aria-hidden="true" />
                          Dynamic LEDIPO Sub-Role ({selectedSubMeta.shortBadge})
                        </div>
                        <p className="m-0 leading-relaxed">{selectedSubMeta.description}</p>
                      </div>
                    ) : (
                      <>
                        {selectedNode.targetRoleKey && selectedNode.targetRoleKey !== "admin" && (() => {
                          const escConfig = getNodeSodEscalation(selectedNode);
                          const isHeadRole = selectedNode.targetRoleKey === "head";
                          const isSingleOfficer = selectedNodeAssignees.length === 1;
                          const soleOfficer = isSingleOfficer ? selectedNodeAssignees[0] : null;
                          const escalationRequired = isSingleOfficer && !isHeadRole;
                          const autoTarget = resolveNodeAutoEscalationTarget(
                            selectedNode,
                            nodes,
                            edges,
                            selectedBlueprint?.entityType,
                          );
                          const headRootStaff = resolveStaffForNode(
                            {
                              nodeType: "role_step",
                              targetRoleKey: "head",
                              scopeResolution: selectedNode.scopeResolution,
                              specificOfficeId: selectedNode.specificOfficeId,
                            },
                            staff,
                            null,
                            soleOfficer?.id ?? null,
                          );
                          const autoTargetStaff =
                            autoTarget && !isProjectSubRoleKey(autoTarget.targetRoleKey)
                              ? resolveStaffForNode(
                                  {
                                    nodeType: "role_step",
                                    targetRoleKey: autoTarget.targetRoleKey,
                                    scopeResolution: selectedNode.scopeResolution,
                                    specificOfficeId: selectedNode.specificOfficeId,
                                  },
                                  staff,
                                  null,
                                  soleOfficer?.id ?? null,
                                )
                              : [];
                          const manualOptions = assignableRoles.filter(
                            (r) => r.key !== selectedNode.targetRoleKey && r.key !== "admin",
                          );
                          const canUseProjectLeadManual = entityCapabilities.allowedSubRoles.includes("project_lead");
                          const canUseNearestLeadManual = entityCapabilities.allowedSubRoles.includes("nearest_lead");
                          const manualStaff =
                            escConfig.mode === "manual" &&
                            escConfig.roleKey &&
                            !isProjectSubRoleKey(escConfig.roleKey)
                              ? resolveStaffForNode(
                                  {
                                    nodeType: "role_step",
                                    targetRoleKey: escConfig.roleKey,
                                    scopeResolution: selectedNode.scopeResolution,
                                    specificOfficeId: selectedNode.specificOfficeId,
                                  },
                                  staff,
                                  null,
                                  soleOfficer?.id ?? null,
                                )
                              : [];
                          const escError = (errorsByNodeId.get(selectedNode.id) ?? []).find(
                            (err) =>
                              err.code === "single_approver_sod_risk" ||
                              err.code === "invalid_escalation_config",
                          );
                          const updateEscalation = (
                            nextMode: WorkflowSodEscalationMode,
                            nextRoleKey?: string | null,
                          ) => {
                            const prevCfg = (selectedNode.configJson ?? {}) as Record<string, unknown>;
                            const nextCfg: Record<string, unknown> = { ...prevCfg };
                            if (nextMode === "none") {
                              delete nextCfg.sod_escalation_mode;
                              delete nextCfg.sod_escalation_role_key;
                            } else if (nextMode === "auto") {
                              nextCfg.sod_escalation_mode = "auto";
                              delete nextCfg.sod_escalation_role_key;
                            } else {
                              nextCfg.sod_escalation_mode = "manual";
                              const resolvedRole =
                                nextRoleKey !== undefined ? nextRoleKey : escConfig.roleKey;
                              if (resolvedRole) {
                                nextCfg.sod_escalation_role_key = resolvedRole;
                              } else {
                                delete nextCfg.sod_escalation_role_key;
                              }
                            }
                            updateSelectedNode({ configJson: nextCfg });
                          };

                          return (
                            <div className="eflow-wf-field">
                              <div className="flex items-center justify-between gap-2">
                                <label>Self-Submission Escalation (SoD)</label>
                                {escalationRequired && escConfig.mode === "none" ? (
                                  <span className="rounded bg-[var(--eflow-negative-bg)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--eflow-negative-text)]">
                                    Required · 1 officer
                                  </span>
                                ) : (
                                  <span className="text-[11px] text-[var(--eflow-text-muted)]">
                                    {escalationRequired ? "1 officer" : "Optional"}
                                  </span>
                                )}
                              </div>
                              <div
                                className="eflow-wf-seg eflow-wf-seg--full"
                                role="group"
                                aria-label="Self-submission escalation mode"
                              >
                                <button
                                  type="button"
                                  disabled={!isDraft}
                                  aria-pressed={escConfig.mode === "none"}
                                  onClick={() => updateEscalation("none")}
                                >
                                  None
                                </button>
                                <button
                                  type="button"
                                  disabled={!isDraft || isHeadRole}
                                  title={
                                    isHeadRole
                                      ? "Office Head is the root authority for all flows"
                                      : undefined
                                  }
                                  aria-pressed={escConfig.mode === "auto"}
                                  onClick={() => updateEscalation("auto")}
                                >
                                  Auto
                                </button>
                                <button
                                  type="button"
                                  disabled={!isDraft}
                                  aria-pressed={escConfig.mode === "manual"}
                                  onClick={() => updateEscalation("manual", escConfig.roleKey)}
                                >
                                  Manual
                                </button>
                              </div>

                              {escConfig.mode === "manual" && (
                                <div className="mt-1.5 space-y-1">
                                  <label
                                    htmlFor="wf-node-sod-escalation-role"
                                    className="text-[11px] font-medium text-[var(--eflow-text-secondary)]"
                                  >
                                    Escalate to role when approver submits own item
                                  </label>
                                  <select
                                    id="wf-node-sod-escalation-role"
                                    disabled={!isDraft}
                                    aria-invalid={Boolean(escError) || undefined}
                                    className={
                                      escError
                                        ? "border-red-400 focus:border-red-500"
                                        : undefined
                                    }
                                    value={escConfig.roleKey || ""}
                                    onChange={(e) =>
                                      updateEscalation("manual", e.target.value || null)
                                    }
                                  >
                                    <option value="">Select escalation role…</option>
                                    {canUseProjectLeadManual && (
                                      <option value="project_lead">
                                        Project Lead (Dynamic → Office Head fallback)
                                      </option>
                                    )}
                                    {canUseNearestLeadManual && (
                                      <option value="nearest_lead">
                                        Nearest Work Lead (Dynamic → Office Head fallback)
                                      </option>
                                    )}
                                    {manualOptions.map((role) => {
                                      const count = resolveStaffForNode(
                                        {
                                          nodeType: "role_step",
                                          targetRoleKey: role.key,
                                          scopeResolution: selectedNode.scopeResolution,
                                          specificOfficeId: selectedNode.specificOfficeId,
                                        },
                                        staff,
                                        null,
                                        soleOfficer?.id ?? null,
                                      ).length;
                                      return (
                                        <option key={role.key} value={role.key}>
                                          {role.label} ({count}{" "}
                                          {count === 1 ? "officer" : "officers"})
                                        </option>
                                      );
                                    })}
                                  </select>
                                </div>
                              )}

                              {escError ? (
                                <div
                                  role="alert"
                                  className="mt-1.5 flex items-start gap-1.5 rounded-md border border-red-300 bg-[var(--eflow-negative-bg)] p-2 text-[11px] text-[var(--eflow-negative-text)]"
                                >
                                  <AlertTriangle
                                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span>{escError.message}</span>
                                </div>
                              ) : escConfig.mode === "auto" && autoTarget ? (
                                <div className="mt-1.5 rounded-md border border-[#0d544f]/20 bg-teal-50/40 p-2 text-[11px] leading-relaxed text-[var(--eflow-text-secondary)]">
                                  <strong className="text-[#0d544f]">
                                    Auto → {autoTarget.targetNodeLabel}
                                  </strong>
                                  {autoTargetStaff.length > 0
                                    ? ` (${autoTargetStaff.map((p) => p.fullName).join(", ")})`
                                    : headRootStaff.length > 0
                                      ? ` (Root: ${headRootStaff.map((p) => p.fullName).join(", ")})`
                                      : ""}
                                  . If{" "}
                                  {soleOfficer
                                    ? soleOfficer.fullName
                                    : "the only available officer"}{" "}
                                  submits their own item, this stage automatically{" "}
                                  {autoTarget.explanation}
                                </div>
                              ) : escConfig.mode === "manual" && escConfig.roleKey ? (
                                <div className="mt-1.5 rounded-md border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] p-2 text-[11px] leading-relaxed text-[var(--eflow-text-secondary)]">
                                  <strong className="text-[var(--eflow-text)]">
                                    Manual →{" "}
                                    {getProjectSubRoleMeta(escConfig.roleKey)?.label ||
                                      roleLabelMap[escConfig.roleKey] ||
                                      escConfig.roleKey}
                                  </strong>
                                  {manualStaff.length > 0
                                    ? ` (${manualStaff.map((p) => p.fullName).join(", ")})`
                                    : isProjectSubRoleKey(escConfig.roleKey) && headRootStaff.length > 0
                                      ? ` (Office Head fallback: ${headRootStaff.map((p) => p.fullName).join(", ")})`
                                      : ""}
                                  . Used only if the primary approver submits their own item and cannot self-approve.
                                </div>
                              ) : isHeadRole && escConfig.mode === "none" ? (
                                <p className="mt-1 text-[11px] leading-relaxed text-[var(--eflow-text-muted)]">
                                  Office Head is the root authority for all flows. Leave on None, or switch to Manual only if you want to delegate to a specific role.
                                </p>
                              ) : null}
                            </div>
                          );
                        })()}

                        <div className="eflow-wf-field">
                          <label>Approval Policy</label>
                          <div className="eflow-wf-seg eflow-wf-seg--full" role="group" aria-label="Approval policy">
                            <button
                              type="button"
                              disabled={!isDraft}
                              aria-pressed={selectedNode.approvalPolicy !== "all_in_scope"}
                              onClick={() =>
                                updateSelectedNode({ approvalPolicy: "any_one" as WorkflowApprovalPolicy })
                              }
                            >
                              Any 1 Approver
                            </button>
                            <button
                              type="button"
                              disabled={!isDraft}
                              aria-pressed={selectedNode.approvalPolicy === "all_in_scope"}
                              onClick={() =>
                                updateSelectedNode({ approvalPolicy: "all_in_scope" as WorkflowApprovalPolicy })
                              }
                            >
                              All Required
                            </button>
                          </div>
                        </div>
                      </>
                    )}

                    <div className="eflow-wf-field">
                      <div className="flex items-center justify-between">
                        <label htmlFor="wf-node-sla">Target SLA (hours)</label>
                        <span className="text-[11px] text-[var(--eflow-text-muted)]">Optional</span>
                      </div>
                      <div className="relative">
                        <input
                          ref={slaInputRef}
                          id="wf-node-sla"
                          type="text"
                          inputMode="numeric"
                          maxLength={4}
                          disabled={!isDraft}
                          placeholder="No SLA limit"
                          aria-invalid={Boolean(slaTip) || undefined}
                          value={slaRaw}
                          onChange={(e) => handleSlaInput(e.target.value)}
                        />
                        <FieldValidationTooltip
                          anchorRef={slaInputRef}
                          message={slaTip || undefined}
                          open={Boolean(slaTip)}
                        />
                      </div>
                      {isDraft && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {[24, 48, 72].map((hrs) => (
                            <button
                              key={hrs}
                              type="button"
                              className={`eflow-wf-chip-btn ${
                                selectedNode.slaHours === hrs ? "is-active" : ""
                              }`}
                              onClick={() => {
                                setSlaRaw(String(hrs));
                                setSlaTip(null);
                                updateSelectedNode({ slaHours: hrs });
                              }}
                            >
                              {hrs}h
                            </button>
                          ))}
                          {selectedNode.slaHours != null && (
                            <button
                              type="button"
                              className="eflow-wf-chip-btn"
                              onClick={() => {
                                setSlaRaw("");
                                setSlaTip(null);
                                updateSelectedNode({ slaHours: null });
                              }}
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    <label className="flex cursor-pointer items-center gap-2 text-[12px] font-medium text-[var(--eflow-text)]">
                      <input
                        type="checkbox"
                        disabled={!isDraft}
                        checked={selectedNode.requireRemarksOnReturn}
                        onChange={(e) =>
                          updateSelectedNode({ requireRemarksOnReturn: e.target.checked })
                        }
                      />
                      Require reason when returning for revision
                    </label>

                    {(incomingCountMap.get(selectedNode.id) ?? 0) > 1 && (
                      <label className="flex cursor-pointer items-center gap-2 text-[12px] font-medium text-[var(--eflow-text)]">
                        <input
                          type="checkbox"
                          disabled={!isDraft}
                          checked={selectedNode.joinPolicy === "all_incoming"}
                          onChange={(e) =>
                            updateSelectedNode({
                              joinPolicy: e.target.checked ? "all_incoming" : "any_incoming",
                            })
                          }
                        />
                        Wait for all incoming branches before starting
                      </label>
                    )}

                    {/* Scalable Searchable Eligible Approvers List (LEDIPO office roles only) */}
                    {!selectedIsSubRole && (
                      <EligibleApproversList
                        assignees={selectedNodeAssignees}
                        approvalPolicy={selectedNode.approvalPolicy}
                      />
                    )}

                    {/* Point-and-Click Transitions (Zero Wire-Dragging Required) */}
                    <hr className="eflow-wf-divider" />
                    <div className="eflow-wf-section-eyebrow">Transitions</div>

                    {(() => {
                      const approveEdges = edges.filter(
                        (e) => e.sourceNodeId === selectedNode.id && e.edgeType === "approve",
                      );
                      const returnEdge = edges.find(
                        (e) =>
                          e.sourceNodeId === selectedNode.id &&
                          e.edgeType === "return_for_revision",
                      );
                      const rejectEdge = edges.find(
                        (e) => e.sourceNodeId === selectedNode.id && e.edgeType === "reject",
                      );
                      return (
                        <>
                          <div className="eflow-wf-field">
                            <label htmlFor="wf-route-approve">On Approve →</label>
                            {approveEdges.length <= 1 ? (
                              <select
                                id="wf-route-approve"
                                disabled={!isDraft}
                                value={approveEdges[0]?.targetNodeId || ""}
                                onChange={(e) =>
                                  setSingleTransitionTarget(
                                    selectedNode.id,
                                    "approve",
                                    e.target.value,
                                  )
                                }
                              >
                                <option value="">Select next stage…</option>
                                {inspectorForwardTargets.map((n) => (
                                  <option key={n.id} value={n.id}>
                                    {n.label}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <div className="flex flex-col gap-1.5">
                                {approveEdges.map((edge) => (
                                  <div
                                    key={edge.id}
                                    className="flex items-center justify-between gap-2 rounded-md border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] px-2.5 py-1.5 text-[12px]"
                                  >
                                    <span className="truncate font-medium">
                                      → {nodes.find((n) => n.id === edge.targetNodeId)?.label || "Stage"}
                                    </span>
                                    {isDraft && (
                                      <button
                                        type="button"
                                        aria-label="Remove branch"
                                        className="text-[var(--eflow-text-muted)] hover:text-[var(--eflow-negative-text)]"
                                        onClick={() => handleDeleteEdge(edge.id)}
                                      >
                                        <X className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>

                          {isDraft &&
                            approveEdges.length >= 1 &&
                            inspectorForwardTargets.some(
                              (t) =>
                                t.nodeType !== "terminal_approved" &&
                                t.nodeType !== "terminal_rejected" &&
                                !approveEdges.some((e) => e.targetNodeId === t.id),
                            ) && (
                              <div className="eflow-wf-field">
                                <label htmlFor="wf-route-parallel">Add Parallel Branch</label>
                                <select
                                  id="wf-route-parallel"
                                  value=""
                                  onChange={(e) => {
                                    if (e.target.value) {
                                      addParallelBranch(selectedNode.id, e.target.value);
                                    }
                                  }}
                                >
                                  <option value="">+ Fork to another stage…</option>
                                  {inspectorForwardTargets
                                    .filter(
                                      (t) =>
                                        t.nodeType !== "terminal_approved" &&
                                        t.nodeType !== "terminal_rejected" &&
                                        !approveEdges.some((e) => e.targetNodeId === t.id),
                                    )
                                    .map((n) => (
                                      <option key={n.id} value={n.id}>
                                        {n.label}
                                      </option>
                                    ))}
                                </select>
                              </div>
                            )}

                          <div className="eflow-wf-field">
                            <label htmlFor="wf-route-return">
                              On Return for Revision →{" "}
                              <span className="text-[var(--eflow-negative-text)]" aria-hidden="true">
                                *
                              </span>
                            </label>
                            <select
                              id="wf-route-return"
                              disabled={!isDraft}
                              value={returnEdge?.targetNodeId || ""}
                              aria-invalid={
                                !returnEdge ||
                                (returnEdge &&
                                  !inspectorReturnTargets.some(
                                    (t) => t.id === returnEdge.targetNodeId,
                                  )) ||
                                undefined
                              }
                              onChange={(e) =>
                                setSingleTransitionTarget(
                                  selectedNode.id,
                                  "return_for_revision",
                                  e.target.value,
                                  "Request changes",
                                )
                              }
                            >
                              <option value="">None (blocks publish — required)</option>
                              {inspectorReturnTargets.map((n) => (
                                <option key={n.id} value={n.id}>
                                  {n.label}
                                </option>
                              ))}
                              {returnEdge &&
                                !inspectorReturnTargets.some(
                                  (t) => t.id === returnEdge.targetNodeId,
                                ) && (
                                  <option value={returnEdge.targetNodeId}>
                                    {nodes.find((n) => n.id === returnEdge.targetNodeId)?.label ||
                                      "Invalid target"}{" "}
                                    (Not allowed — must return to Submission)
                                  </option>
                                )}
                            </select>
                            {(() => {
                              const startNode = nodes.find((n) => n.nodeType === "start");
                              const returnErr = (errorsByNodeId.get(selectedNode.id) ?? []).find(
                                (e) =>
                                  e.code === "missing_return_path" || e.code === "invalid_return",
                              );
                              if (!returnErr) return null;
                              return (
                                <div
                                  role="alert"
                                  className="mt-1 space-y-1.5 rounded-md border border-red-300 bg-[var(--eflow-negative-bg)] p-2 text-[11px] text-[var(--eflow-negative-text)]"
                                >
                                  <div className="flex items-start gap-1.5">
                                    <AlertTriangle
                                      className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                      aria-hidden="true"
                                    />
                                    <span>{returnErr.message}</span>
                                  </div>
                                  {isDraft && startNode && (
                                    <button
                                      type="button"
                                      className="eflow-wf-canvas-error-bar__action"
                                      onClick={() => {
                                        setSingleTransitionTarget(
                                          selectedNode.id,
                                          "return_for_revision",
                                          startNode.id,
                                          "Request changes",
                                        );
                                        toast(
                                          `Connected "Request changes" return path to "${startNode.label}".`,
                                          "success",
                                        );
                                      }}
                                    >
                                      {returnErr.code === "invalid_return"
                                        ? `Fix Return → ${startNode.label}`
                                        : `Add Return → ${startNode.label}`}
                                    </button>
                                  )}
                                </div>
                              );
                            })()}
                          </div>

                          {entityCapabilities.allowRejection && inspectorRejectTargets.length > 0 && (
                            <div className="eflow-wf-field">
                              <label htmlFor="wf-route-reject">On Reject →</label>
                              <select
                                id="wf-route-reject"
                                disabled={!isDraft}
                                value={rejectEdge?.targetNodeId || ""}
                                onChange={(e) =>
                                  setSingleTransitionTarget(
                                    selectedNode.id,
                                    "reject",
                                    e.target.value,
                                    "Reject",
                                  )
                                }
                              >
                                <option value="">None (disable Reject)</option>
                                {inspectorRejectTargets.map((n) => (
                                  <option key={n.id} value={n.id}>
                                    {n.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </>
                  );
                })()}

                {/* Amount Check Controls + Point-and-Click Branches */}
                {selectedNode.nodeType === "condition_gateway" &&
                  (() => {
                    const cond = getConditionAmount(selectedNode);
                    const condEdge = edges.find(
                      (e) =>
                        e.sourceNodeId === selectedNode.id && e.edgeType === "conditional",
                    );
                    const defaultEdge = edges.find(
                      (e) => e.sourceNodeId === selectedNode.id && e.edgeType === "default",
                    );
                    const isOfficePettyCash =
                      selectedBlueprint?.entityType === "office_petty_cash";
                    const exceedsOfficeCap =
                      isOfficePettyCash &&
                      cond.amount !== null &&
                      toCentavos(cond.amount) > toCentavos(liveOfficePettyCashCap);
                    const thresholdExternalError =
                      cond.amount === null
                        ? "Enter a peso threshold above ₱0.00."
                        : exceedsOfficeCap
                          ? `Exceeds Office Petty Cash Cap (${formatPeso(liveOfficePettyCashCap)}).`
                          : undefined;
                    return (
                      <>
                        {monetaryLocked && (
                          <div
                            className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--eflow-warning-text)_30%,transparent)] bg-[var(--eflow-warning-bg)] px-2.5 py-2 text-[11.5px] text-[var(--eflow-warning-text)]"
                            role="status"
                          >
                            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            <span>
                              FY {monetaryLockStatus?.fiscalYear ?? new Date().getFullYear()} Office
                              Budget is locked — condition, ₱ threshold, and delete are read-only.
                            </span>
                          </div>
                        )}

                        <div className="eflow-wf-field">
                          <div className="flex items-center justify-between gap-2">
                            <label htmlFor="wf-cond-op">Condition</label>
                            {monetaryLocked && (
                              <span
                                className="eflow-wf-pill eflow-wf-pill--neutral"
                                title={monetaryLockTooltip}
                              >
                                <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                                Locked
                              </span>
                            )}
                          </div>
                          <select
                            id="wf-cond-op"
                            value={cond.op}
                            disabled={!isDraft || monetaryLocked}
                            title={monetaryLockTooltip}
                            onChange={(e) =>
                              updateConditionThreshold(
                                cond.amount,
                                normalizeConditionOp(e.target.value),
                              )
                            }
                          >
                            <option value="gte">Amount is at least (≥)</option>
                            <option value="gt">Amount is over (&gt;)</option>
                            <option value="lte">Amount is at most (≤)</option>
                            <option value="lt">Amount is under (&lt;)</option>
                          </select>
                        </div>

                        <div className="eflow-wf-field">
                          <div className="flex items-center justify-between gap-2">
                            <label htmlFor="wf-cond-amount">Threshold Amount (₱)</label>
                            {monetaryLocked && (
                              <span
                                className="eflow-wf-pill eflow-wf-pill--neutral"
                                title={monetaryLockTooltip}
                              >
                                <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                                Locked
                              </span>
                            )}
                          </div>
                          <MoneyInput
                            id="wf-cond-amount"
                            value={condAmountRaw}
                            disabled={!isDraft || monetaryLocked}
                            title={monetaryLockTooltip}
                            min={0.01}
                            max={INPUT_LIMITS.MONEY_MAX_LINE}
                            availableMax={isOfficePettyCash ? liveOfficePettyCashCap : undefined}
                            showCeilingHint={isOfficePettyCash}
                            externalError={thresholdExternalError}
                            onValueChange={(raw) => {
                              setCondAmountRaw(raw);
                              const trimmed = raw.trim();
                              if (!trimmed) {
                                updateConditionThreshold(null, cond.op);
                                return;
                              }
                              const parsed = Number(trimmed);
                              updateConditionThreshold(
                                Number.isFinite(parsed) && parsed > 0 ? parsed : null,
                                cond.op,
                              );
                            }}
                          />
                        </div>

                        <hr className="eflow-wf-divider" />
                        <div className="eflow-wf-section-eyebrow">Branches</div>

                        <div className="eflow-wf-field">
                          <label htmlFor="wf-cond-match-target">If rule matches →</label>
                          <select
                            id="wf-cond-match-target"
                            disabled={!isDraft}
                            value={condEdge?.targetNodeId || ""}
                            onChange={(e) =>
                              setSingleTransitionTarget(
                                selectedNode.id,
                                "conditional",
                                e.target.value,
                                cond.amount !== null
                                  ? formatConditionBranchLabel(cond.op, cond.amount)
                                  : "Matches rule",
                                { field: "amount", op: cond.op, value: cond.amount },
                              )
                            }
                          >
                            {!(monetaryLocked && condEdge?.targetNodeId) && (
                              <option value="">Select matching target…</option>
                            )}
                            {inspectorForwardTargets.map((n) => (
                              <option key={n.id} value={n.id}>
                                {n.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="eflow-wf-field">
                          <label htmlFor="wf-cond-default-target">Otherwise (Default) →</label>
                          <select
                            id="wf-cond-default-target"
                            disabled={!isDraft}
                            value={defaultEdge?.targetNodeId || ""}
                            onChange={(e) =>
                              setSingleTransitionTarget(
                                selectedNode.id,
                                "default",
                                e.target.value,
                                "Otherwise",
                              )
                            }
                          >
                            <option value="">Select fallback target…</option>
                            {inspectorForwardTargets.map((n) => (
                              <option key={n.id} value={n.id}>
                                {n.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </>
                    );
                  })()}

                {/* Final Approval Controls (Protected single endpoint — flow-specific hooks only) */}
                {selectedNode.nodeType === "terminal_approved" && (
                  <>
                    <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] p-2.5 text-[11.5px] text-[var(--eflow-text-secondary)]">
                      Every approval path ends at this single <strong>Final Approval</strong> stage.
                    </div>
                    <div className="eflow-wf-field">
                      <label htmlFor="wf-term-hook">Automatic System Action</label>
                      <select
                        id="wf-term-hook"
                        value={selectedNode.actionHook || ""}
                        disabled={!isDraft}
                        onChange={(e) =>
                          updateSelectedNode({ actionHook: e.target.value || null })
                        }
                      >
                        {allowedActionHookOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                        {selectedNode.actionHook &&
                          !entityCapabilities.allowedActionHooks.includes(
                            selectedNode.actionHook,
                          ) && (
                            <option value={selectedNode.actionHook}>
                              {getActionHookShortLabel(selectedNode.actionHook) ||
                                selectedNode.actionHook}{" "}
                              (Not valid for this flow)
                            </option>
                          )}
                      </select>
                    </div>
                  </>
                )}

                {/* Rejection Controls (Explains exactly what Rejection does on this flow) */}
                {selectedNode.nodeType === "terminal_rejected" && (
                  <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-negative-bg)] p-3 text-[12px] text-[var(--eflow-negative-text)]">
                    <div className="mb-1 font-semibold">What Rejection Does</div>
                    <p className="m-0 leading-relaxed">
                      {entityCapabilities.allowRejection
                        ? entityCapabilities.rejectionDescription
                        : 'Work reviews and closeouts do not use permanent Rejection — remove this block and use "Send back for revision" instead.'}
                    </p>
                  </div>
                )}

                {isDraft &&
                  selectedNode.nodeType !== "start" &&
                  (() => {
                    const showDup =
                      selectedNode.nodeType === "role_step" ||
                      selectedNode.nodeType === "condition_gateway";
                    const showDel = !(
                      selectedNode.nodeType === "terminal_approved" &&
                      approvedTerminalCount <= 1
                    );
                    const lockedGatewayAction =
                      monetaryLocked && selectedNode.nodeType === "condition_gateway";
                    if (!showDup && !showDel) return null;
                    return (
                      <>
                        <hr className="eflow-wf-divider" />
                        <div className={showDup && showDel ? "grid grid-cols-2 gap-2" : "flex"}>
                          {showDup && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={lockedGatewayAction}
                              title={lockedGatewayAction ? monetaryLockTooltip : undefined}
                              className={!showDel ? "w-full" : undefined}
                              onClick={() => handleDuplicateNode(selectedNode.id)}
                            >
                              {lockedGatewayAction ? (
                                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              Duplicate
                            </Button>
                          )}
                          {showDel && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={lockedGatewayAction}
                              title={lockedGatewayAction ? monetaryLockTooltip : undefined}
                              className={`${!showDup ? "w-full " : ""}text-[var(--eflow-negative-text)] hover:bg-[var(--eflow-negative-bg)]`}
                              onClick={() => handleDeleteNode(selectedNode.id)}
                            >
                              {lockedGatewayAction ? (
                                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              Delete
                            </Button>
                          )}
                        </div>
                      </>
                    );
                  })()}
              </>
            ) : selectedEdge ? (
              (() => {
                const edgeSrcNode = nodes.find((n) => n.id === selectedEdge.sourceNodeId);
                const isFromLockedGateway = Boolean(
                  monetaryLocked && edgeSrcNode?.nodeType === "condition_gateway",
                );
                const isLockedMonetaryEdge = Boolean(
                  isFromLockedGateway && selectedEdge.edgeType === "conditional",
                );
                return (
              <>
                <div className="eflow-wf-inspector__head">
                  <h4>Transition</h4>
                  <button
                    type="button"
                    aria-label="Close inspector"
                    className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
                    onClick={() => setSelectedEdgeId(null)}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] px-3 py-2 text-[12px]">
                  <span className="font-semibold text-[var(--eflow-text)]">
                    {edgeSrcNode?.label || "Stage"}
                  </span>
                  <span className="mx-1.5 text-[var(--eflow-text-muted)]">→</span>
                  <span className="font-semibold text-[var(--eflow-text)]">
                    {nodes.find((n) => n.id === selectedEdge.targetNodeId)?.label || "Stage"}
                  </span>
                </div>

                <div className="eflow-wf-field">
                  <label htmlFor="wf-edge-type">Transition Type</label>
                  <select
                    id="wf-edge-type"
                    value={selectedEdge.edgeType}
                    disabled={!isDraft || isFromLockedGateway}
                    title={isFromLockedGateway ? monetaryLockTooltip : undefined}
                    onChange={(e) => {
                      const nextType = e.target.value as WorkflowEdgeType;
                      const gwCond =
                        edgeSrcNode?.nodeType === "condition_gateway"
                          ? getConditionAmount(edgeSrcNode)
                          : null;
                      const cond =
                        nextType === "conditional" && gwCond
                          ? {
                              field: "amount",
                              op: gwCond.op,
                              value: gwCond.amount,
                            }
                          : null;
                      updateSelectedEdge({
                        edgeType: nextType,
                        label:
                          nextType === "conditional" && gwCond && gwCond.amount !== null
                            ? formatConditionBranchLabel(gwCond.op, gwCond.amount)
                            : defaultEdgeLabel(nextType, edgeSrcNode?.nodeType),
                        conditionJson: cond,
                        priority: nextType === "default" ? 20 : 10,
                      });
                    }}
                  >
                    <option value="approve">Approve / Next Stage</option>
                    <option value="return_for_revision">Return for Revision</option>
                    {(entityCapabilities.allowRejection || selectedEdge.edgeType === "reject") && (
                      <option value="reject">Reject</option>
                    )}
                    {(entityCapabilities.allowAmountCheck ||
                      selectedEdge.edgeType === "conditional" ||
                      selectedEdge.edgeType === "default") && (
                      <>
                        <option value="conditional">Matches Amount Rule</option>
                        <option value="default">Otherwise (Default)</option>
                      </>
                    )}
                  </select>
                </div>

                <div className="eflow-wf-field">
                  <label htmlFor="wf-edge-label">Action Label</label>
                  <BoundedTextInput
                    id="wf-edge-label"
                    value={selectedEdge.label}
                    maxLength={80}
                    disabled={!isDraft}
                    onChange={(e) => updateSelectedEdge({ label: e.target.value })}
                  />
                </div>

                {isDraft && (
                  <>
                    <hr className="eflow-wf-divider" />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isLockedMonetaryEdge}
                      title={isLockedMonetaryEdge ? monetaryLockTooltip : undefined}
                      className="text-[var(--eflow-negative-text)] hover:bg-[var(--eflow-negative-bg)]"
                      onClick={() => handleDeleteEdge(selectedEdge.id)}
                    >
                      {isLockedMonetaryEdge ? (
                        <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      Delete Transition
                    </Button>
                  </>
                )}
              </>
                );
              })()
            ) : null}
          </aside>
        ) : null}
      </div>

      {/* Subtle footer metadata line */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--eflow-text-muted)] tabular-nums">
        <span>
          {selectedBlueprint?.description ? selectedBlueprint.description : ""}
        </span>
        {versionMeta?.publishedAt && (
          <span>Published {formatManilaDateTime(versionMeta.publishedAt)}</span>
        )}
      </div>

      {/* ── PRE-PUBLISH READINESS MODAL ── */}
      {publishModalOpen && selectedBlueprint && versionMeta && (
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="wf-publish-title"
        >
          <div className="w-full max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-surface)] p-5 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 id="wf-publish-title" className="text-[15px] font-semibold">
                Publish Approval Flow
              </h3>
              <button
                type="button"
                aria-label="Close"
                disabled={busyAction === "publish"}
                onClick={() => setPublishModalOpen(false)}
                className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] p-2.5">
                <div className="text-[10.5px] text-[var(--eflow-text-muted)]">Version</div>
                <div className="mt-0.5 text-[13px] font-semibold tabular-nums">
                  {publishedVersion ? `v${publishedVersion.versionNumber} → ` : ""}v
                  {versionMeta.versionNumber}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] p-2.5">
                <div className="text-[10.5px] text-[var(--eflow-text-muted)]">Stages</div>
                <div className="mt-0.5 text-[13px] font-semibold tabular-nums">
                  {nodes.filter((n) => n.nodeType === "role_step").length} approval
                </div>
              </div>
              <div className="rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)] p-2.5">
                <div className="text-[10.5px] text-[var(--eflow-text-muted)]">Total SLA</div>
                <div className="mt-0.5 text-[13px] font-semibold tabular-nums">
                  {formatSlaCompact(totalMaxSlaHours) || "No limit"}
                </div>
              </div>
            </div>

            {validation.warnings.length > 0 && (
              <div className="space-y-1.5 rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-warning-bg)] p-3 text-[12px] text-[var(--eflow-warning-text)]">
                <div className="font-semibold">
                  Advisory warnings ({validation.warnings.length})
                </div>
                <ul className="m-0 list-disc pl-4 space-y-1">
                  {validation.warnings.map((w, idx) => (
                    <li key={idx}>{w.message}</li>
                  ))}
                </ul>
              </div>
            )}

            {publishLock && !publishLock.canPublish && (
              <div className="space-y-2 rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-negative-bg)] p-3 text-[12px] text-[var(--eflow-negative-text)]">
                <div className="flex items-center gap-1.5 font-semibold">
                  <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Publish blocked ({publishLock.activeProjectCount} active{" "}
                  {publishLock.activeProjectCount === 1 ? "project" : "projects"}
                  {publishLock.openInstanceCount > 0
                    ? `, ${publishLock.openInstanceCount} open ${
                        publishLock.openInstanceCount === 1 ? "approval" : "approvals"
                      }`
                    : ""}
                  )
                </div>
                <div className="max-h-32 overflow-y-auto space-y-1">
                  {publishLock.activeProjects.map((proj) => (
                    <div key={proj.id} className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="truncate font-medium">{proj.title}</span>
                      <span className="shrink-0 capitalize opacity-85">
                        {proj.status.replace(/_/g, " ")}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {isMonetaryFlow && !monetaryLocked && monetaryLockStatus && (
              <div className="flex items-start gap-2 rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-positive-bg)] px-3 py-2 text-[11.5px] text-[var(--eflow-positive-text)]">
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Updated ₱ thresholds on this flow will also sync automatically with the unlocked
                  FY {monetaryLockStatus.fiscalYear} Office Budget.
                </span>
              </div>
            )}

            <p className="m-0 text-[12px] text-[var(--eflow-text-muted)]">
              All new submissions for <strong>{selectedBlueprint.name}</strong> will immediately
              follow <strong>v{versionMeta.versionNumber}</strong>.
            </p>

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busyAction === "publish"}
                onClick={() => setPublishModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                pending={busyAction === "publish"}
                disabled={
                  busyAction === "publish" ||
                  publishLockChecking ||
                  Boolean(publishLock && !publishLock.canPublish)
                }
                onClick={() => void handleExecutePublish()}
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                {validation.warnings.length > 0 ? "Publish with warnings" : "Publish Now"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ── NEW FLOW DIALOG ── */}
      {newFlowOpen && (
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="wf-new-flow-title"
        >
          <form
            onSubmit={(e) => void handleCreateFlow(e)}
            className="w-full max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-surface)] p-5 shadow-xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 id="wf-new-flow-title" className="text-[15px] font-semibold">
                New Approval Flow
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setNewFlowOpen(false)}
                className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-new-name">Flow Name</label>
              <BoundedTextInput
                id="wf-new-name"
                value={newFlowName}
                maxLength={INPUT_LIMITS.GROUP_TITLE}
                placeholder="e.g. Travel Allowance Approval"
                autoFocus
                required
                onChange={(e) => setNewFlowName(e.target.value)}
              />
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-new-entity">Applies To</label>
              <select
                id="wf-new-entity"
                value={newFlowEntity}
                onChange={(e) => setNewFlowEntity(e.target.value)}
              >
                {WORKFLOW_ENTITY_TYPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-new-desc">Description (optional)</label>
              <BoundedTextarea
                id="wf-new-desc"
                rows={2}
                maxLength={240}
                placeholder="Short summary of when offices should use this flow."
                value={newFlowDesc}
                onChange={(e) => setNewFlowDesc(e.target.value)}
              />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setNewFlowOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                pending={newFlowSaving}
                disabled={newFlowName.trim().length < 2 || newFlowSaving}
              >
                Create Draft
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* ── RENAME & DETAILS DIALOG ── */}
      {renameOpen && selectedBlueprint && (
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="wf-rename-title"
        >
          <form
            onSubmit={(e) => void handleRenameFlow(e)}
            className="w-full max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-surface)] p-5 shadow-xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 id="wf-rename-title" className="text-[15px] font-semibold">
                Rename &amp; Details
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setRenameOpen(false)}
                className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-rename-name">Flow Name</label>
              <BoundedTextInput
                id="wf-rename-name"
                value={renameName}
                maxLength={120}
                autoFocus
                required
                onChange={(e) => setRenameName(e.target.value)}
              />
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-rename-desc">Description</label>
              <BoundedTextarea
                id="wf-rename-desc"
                rows={2}
                maxLength={240}
                value={renameDesc}
                onChange={(e) => setRenameDesc(e.target.value)}
              />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRenameOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                pending={busyAction === "rename"}
                disabled={renameName.trim().length < 2 || Boolean(busyAction)}
              >
                Save Details
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* ── DUPLICATE FLOW DIALOG ── */}
      {duplicateOpen && selectedBlueprint && (
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="wf-dup-title"
        >
          <form
            onSubmit={(e) => void handleDuplicateFlow(e)}
            className="w-full max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-[var(--eflow-border)] bg-[var(--eflow-surface)] p-5 shadow-xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 id="wf-dup-title" className="text-[15px] font-semibold">
                Duplicate Approval Flow
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setDuplicateOpen(false)}
                className="rounded-md p-1 text-[var(--eflow-text-muted)] hover:bg-[var(--eflow-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="eflow-wf-field">
              <label htmlFor="wf-dup-name">New Flow Name</label>
              <BoundedTextInput
                id="wf-dup-name"
                value={duplicateName}
                maxLength={120}
                autoFocus
                required
                onChange={(e) => setDuplicateName(e.target.value)}
              />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDuplicateOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                pending={busyAction === "duplicate"}
                disabled={duplicateName.trim().length < 2 || Boolean(busyAction)}
              >
                Create Duplicate Draft
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Inline Create Custom Role Modal */}
      <CustomRoleModal
        open={newRoleModalOpen}
        mode="create"
        existingRoles={roleCatalog}
        roleRows={rolePermissionRows}
        saving={newRoleSaving}
        error={newRoleError}
        onClose={() => {
          if (!newRoleSaving) setNewRoleModalOpen(false);
        }}
        onSubmit={handleInlineCreateRole}
      />

      {confirmDialog}
    </div>
  );
}

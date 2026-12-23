import { isAdminRole } from "../../../../shared/roles";
import { isTemporaryGuestProfile } from '../../guests/types';
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CircleSlash,
  Eye,
  KeyRound,
  Mail,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  UserCheck,
  UsersRound,
  UserX,
} from "lucide-react";
import { useOrgs, useProfiles } from "../../../../hooks/useSupabaseData";
import { toggleUserActive } from "../../../../../lib/supabaseService";
import { useAuth } from "../../../../contexts/AuthContext";
import { Button } from "../../../../components/ui/button";
import { FeedbackState } from "../../../../components/ui/FeedbackState";
import { ActionMenu } from "../../../../components/ui/workspace";
import { WorkspaceTooltip } from "../../../../components/ui/workspace/WorkspaceTooltip";
import { DataTable, type Column, type DataTableViewState } from "../../../../components/ui/DataTable";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../../../components/ui/alert-dialog";
import { useToast } from "../../../../components/ui/Toast";
import type { UserProfile } from "../../../../types";
import { CreateUserModal } from "./CreateUserModal";
import { EditUserModal } from "./EditUserModal";
import { UserDirectoryFiltersBar } from "./UserDirectoryFiltersBar";
import {
  RoleBadge,
  StatusBadge,
  WorkloadBar,
} from "./userManagementPrimitives";
import { deleteManagedUser, sendManagedUserPasswordReset } from "../../services/managedUserService";
import { isManagedLeadershipRole } from "../../services/leadershipConstraints";
import { isLastActiveAdmin } from "../../selectors/adminAccountProtection";
import {
  DEFAULT_USER_DIRECTORY_FILTERS,
  filterAndSortUserDirectory,
  type UserDirectoryFilters,
} from "../../selectors/userDirectory";

import { AccountInspector } from "./AccountInspector";
import { useConfirmation } from "../../../../components/ui/useConfirmation";
import { useExplicitDraft } from "../../../../shared/useExplicitDraft";
import { resolveAccountRoleDisplay, useRoleCatalog } from "../../../permissions";
export function UsersTab({
  onOpenAccess,
  onInvitationCreated,
  directoryFilters,
  onDirectoryFiltersChange,
  tableViewState,
  onTableViewStateChange,
  focusAccountId,
  onFocusReturned,
}: {
  onOpenAccess: (userId: string) => void;
  onInvitationCreated?: () => void;
  directoryFilters?: UserDirectoryFilters;
  onDirectoryFiltersChange?: (filters: UserDirectoryFilters) => void;
  tableViewState?: DataTableViewState;
  onTableViewStateChange?: (state: DataTableViewState) => void;
  focusAccountId?: string;
  onFocusReturned?: () => void;
}) {
  const { profiles, loading } = useProfiles();
  const { orgs } = useOrgs();
  const { toast } = useToast();
  const { can, userProfile } = useAuth();
  const { roleCatalog } = useRoleCatalog();
  const resolveRoleDisplay = (profile: UserProfile) =>
    resolveAccountRoleDisplay(profile.role, profile.custom_role_key, roleCatalog);
  const roleFilterOptions = useMemo(
    () =>
      roleCatalog.length > 0
        ? roleCatalog.map((entry) => ({ value: entry.key, label: entry.label }))
        : undefined,
    [roleCatalog],
  );
  const [inspected, setInspected] = useState<UserProfile | null>(null);
  const confirmation = useConfirmation();
  const [lifecycleResult, setLifecycleResult] = useState("");
  const [lifecycleError, setLifecycleError] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  useEffect(() => { setShowCreate(false); }, [userProfile?.id]);
  const [editUser, setEditUser] = useState<UserProfile | null>(null);
  const [deleteUser, setDeleteUser] = useState<UserProfile | null>(null);
  const deletePending = useRef(false);
  const statusPending = useRef(false);
  const [changingStatus, setChangingStatus] = useState(false);
  const lifecycleDraft = useExplicitDraft(
    "Account lifecycle change",
    false,
    changingStatus,
    () => {},
  );
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [resettingPasswordId, setResettingPasswordId] = useState<string | null>(null);
  const [localFilters, setLocalFilters] = useState<UserDirectoryFilters>(
    DEFAULT_USER_DIRECTORY_FILTERS,
  );
  const [localTableView, setLocalTableView] = useState<DataTableViewState>({
    search: "",
    sortKey: null,
    sortDir: "asc",
  });
  const activeTableView = tableViewState ?? localTableView;
  const setActiveTableView = onTableViewStateChange ?? setLocalTableView;
  const storedFilters = directoryFilters ?? localFilters;
  // Old directory bookmarks must not invisibly keep a removed department filter.
  const filters = useMemo(() => ({ ...storedFilters, organizationId: 'all', sort: storedFilters.sort.startsWith('organization-') ? 'name-asc' as const : storedFilters.sort }), [storedFilters]);
  const rawSetFilters = onDirectoryFiltersChange ?? setLocalFilters;
  const setFilters = (next: UserDirectoryFilters) => {
    rawSetFilters(next);
    // Keep dropdown sort and table header sort as a single source of truth.
    if (next.sort !== filters.sort && activeTableView.sortKey !== null) {
      setActiveTableView({ ...activeTableView, sortKey: null, sortDir: "asc" });
    }
  };
  useEffect(() => {
    if (loading || !focusAccountId) return;
    const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-account-access-id]')).find(button => button.dataset.accountAccessId === focusAccountId);
    if (button && !button.disabled) button.focus();
    onFocusReturned?.();
  }, [loading, focusAccountId, onFocusReturned]);
  const orgMap = useMemo(
    () => Object.fromEntries(orgs.map((org) => [org.id, org.name])),
    [orgs],
  );
  const visibleProfiles = useMemo(
    () =>
      profiles.filter(
        (profile) =>
          !isTemporaryGuestProfile(profile) && (isAdminRole(userProfile?.role) || !isAdminRole(profile.role)),
      ),
    [profiles, userProfile?.role],
  );
  const directoryProfiles = useMemo(
    () => filterAndSortUserDirectory(visibleProfiles, orgMap, filters),
    [filters, orgMap, visibleProfiles],
  );

  const canManageUsers = can("users.manage");
  const canEditProfile = (profile: UserProfile) =>
    canManageUsers &&
    (isAdminRole(userProfile?.role) || !isAdminRole(profile.role));
  const canSendPasswordReset = (profile: UserProfile) =>
    canManageUsers &&
    profile.is_active &&
    (isAdminRole(userProfile?.role) ||
      (!isAdminRole(profile.role) && !isManagedLeadershipRole(profile.role)));
  const canManageAccountLifecycle = (profile: UserProfile) =>
    canManageUsers &&
    (isAdminRole(userProfile?.role) ||
      profile.role === "member" ||
      profile.role === "accounting_staff") &&
    !isLastActiveAdmin(profile, profiles) &&
    profile.id !== userProfile?.id;

  const handleToggleStatus = async (profile: UserProfile) => {
    if (statusPending.current || !canManageAccountLifecycle(profile)) return;
    statusPending.current = true;
    setLifecycleError("");
    try {
      if (
        !(await confirmation.confirm({
          title: `${profile.is_active ? "Deactivate" : "Activate"} account?`,
          description: `${profile.full_name} · ${profile.email}. ${profile.is_active ? "This removes active access; work and audit history remain. Any leadership assignment is still protected by the server." : "This restores active access under the current role."}`,
          actionLabel: profile.is_active
            ? "Deactivate account"
            : "Activate account",
          danger: profile.is_active,
        }))
      )
        return;
      lifecycleDraft.pendingRef.current = true;
      setChangingStatus(true);
      await toggleUserActive(profile.id, !profile.is_active);
      setLifecycleResult(
        `${profile.full_name}: ${profile.is_active ? "Inactive" : "Active"}. Saved.`,
      );
      toast(
        `${profile.full_name} ${profile.is_active ? "deactivated" : "activated"}`,
        profile.is_active ? "warning" : "success",
      );
    } catch (error: any) {
      setLifecycleError(error?.message || "Failed to update status");
      toast(error?.message || "Failed to update status", "error");
    } finally {
      statusPending.current = false;
      lifecycleDraft.pendingRef.current = false;
      setChangingStatus(false);
    }
  };

  const handleSendPasswordReset = async (profile: UserProfile) => {
    if (resettingPasswordId || !canSendPasswordReset(profile)) return;
    setLifecycleError("");
    if (
      !(await confirmation.confirm({
        title: "Send password reset link?",
        description: `Send a one-time password reset email to ${profile.full_name} (${profile.email})? They can choose a new password on the dedicated reset page.`,
        actionLabel: "Send reset link",
      }))
    ) {
      return;
    }
    setResettingPasswordId(profile.id);
    try {
      const result = await sendManagedUserPasswordReset(profile.id);
      const message = `Password reset link sent to ${result.email}.`;
      setLifecycleResult(message);
      toast(message, "success");
    } catch (error: any) {
      const message = error?.message || "Failed to send password reset link";
      setLifecycleError(message);
      toast(message, "error");
    } finally {
      setResettingPasswordId(null);
    }
  };

  const handleDelete = async () => {
    if (
      !deleteUser ||
      deleteUser.id === userProfile?.id ||
      deletePending.current
    )
      return;
    deletePending.current = true;
    setDeleteError(null);
    setDeleting(true);
    try {
      await deleteManagedUser(deleteUser.id);
      toast(`User "${deleteUser.full_name}" permanently deleted`, "success");
      setDeleteUser(null);
    } catch (error: any) {
      setDeleteError(error?.message || "Failed to delete account");
      toast(error?.message || "Failed to delete account", "error");
    } finally {
      deletePending.current = false;
      setDeleting(false);
    }
  };

  const columns: Column<UserProfile>[] = [
    {
      key: "name",
      header: "Name",
      sortable: true,
      sortValue: (profile) => profile.full_name,
      render: (profile) => (
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-secondary text-[10px] font-semibold text-secondary-foreground">
            {profile.full_name
              .split(" ")
              .map((part) => part[0])
              .join("")
              .slice(0, 2)
              .toUpperCase()}
          </div>
          <div>
            <button
              type="button"
              aria-label={`Inspect account ${profile.full_name}`}
              className="text-left text-[13px] font-medium text-primary underline-offset-2 hover:underline"
              onClick={(event) => {
                event.stopPropagation();
                setInspected(profile);
              }}
            >
              {profile.full_name}
            </button>
            <div className="text-[12px] text-muted-foreground">
              {profile.email}
            </div>
          </div>
        </div>
      ),
    },
    {
      key: "role",
      header: "Role",
      sortable: true,
      sortValue: (profile) => resolveRoleDisplay(profile).label,
      render: (profile) => (
        <RoleBadge
          role={profile.role}
          roleLabel={roleCatalog.length > 0 ? resolveRoleDisplay(profile).label : undefined}
        />
      ),
    },
    {
      key: "status",
      header: "Status",
      sortable: true,
      sortValue: (profile) => (profile.is_active ? 1 : 0),
      render: (profile) => <StatusBadge active={profile.is_active} />,
    },
    {
      key: "workload",
      header: "Workload",
      sortable: true,
      sortValue: (profile) => profile.workload,
      render: (profile) => <WorkloadBar value={profile.workload} />,
    },
    {
      key: "actions",
      header: "",
      action: true,
      width: "140px",
      render: (profile) => {
        const editable = canEditProfile(profile);
        const lifecycleManageable = canManageAccountLifecycle(profile);
        const protectedTitle = isLastActiveAdmin(profile, profiles)
          ? "The last active Admin account is protected"
          : profile.id === userProfile?.id
            ? "You cannot deactivate or delete the account you are using"
            : lifecycleManageable
              ? undefined
              : "Only Admin can change or delete a leadership account";
        const accessAllowed = isAdminRole(userProfile?.role) && !isAdminRole(profile.role);
        return (
          <div
            className="flex items-center justify-end gap-1.5"
            onClick={(event) => event.stopPropagation()}
          >
            <Button
              type="button"
              onClick={() => {
                if (editable) setEditUser(profile);
              }}
              disabled={!editable}
              title={
                editable
                  ? "Edit profile details"
                  : "User management permission is required"
              }
              variant="outline"
              size="sm"
              className="eflow-directory-action"
            >
              <Pencil size={12} aria-hidden="true" /> Edit
            </Button>
            <ActionMenu
              actions={[
                {
                  id: "inspect",
                  label: "View profile",
                  icon: <Eye size={14} aria-hidden="true" />,
                  onSelect: () => setInspected(profile),
                },
                {
                  id: "access",
                  label: "Individual access",
                  icon: <KeyRound size={14} aria-hidden="true" />,
                  disabled: !accessAllowed,
                  disabledReason: isAdminRole(profile.role)
                    ? "Admin accounts always keep full access"
                    : !isAdminRole(userProfile?.role)
                      ? "Only Admin can customize access"
                      : undefined,
                  onSelect: () => onOpenAccess(profile.id),
                },
                {
                  id: "reset-password",
                  label: "Send password reset",
                  icon: <Mail size={14} aria-hidden="true" />,
                  disabled: !canSendPasswordReset(profile) || resettingPasswordId === profile.id,
                  disabledReason: !canManageUsers
                    ? "User management permission is required"
                    : !profile.is_active
                      ? "Activate this account before sending a password reset link"
                      : !canSendPasswordReset(profile)
                        ? "Only Admin can reset a leadership or Admin account"
                        : undefined,
                  onSelect: () => {
                    if (canSendPasswordReset(profile)) void handleSendPasswordReset(profile);
                  },
                },
                {
                  id: "toggle-status",
                  label: profile.is_active ? "Deactivate account" : "Activate account",
                  icon: profile.is_active ? (
                    <UserX size={14} aria-hidden="true" />
                  ) : (
                    <UserCheck size={14} aria-hidden="true" />
                  ),
                  disabled: !lifecycleManageable || changingStatus,
                  disabledReason: protectedTitle,
                  onSelect: () => {
                    if (lifecycleManageable) void handleToggleStatus(profile);
                  },
                },
                {
                  id: "delete",
                  label: "Delete permanently",
                  icon: <Trash2 size={14} aria-hidden="true" />,
                  variant: "destructive",
                  disabled: !lifecycleManageable || profile.id === userProfile?.id,
                  disabledReason: protectedTitle,
                  onSelect: () => {
                    if (lifecycleManageable) {
                      setDeleteError(null);
                      setDeleteUser(profile);
                    }
                  },
                },
              ]}
              trigger={
                <Button
                  type="button"
                  data-account-access-id={profile.id}
                  variant="ghost"
                  size="icon"
                  aria-label={`More actions for ${profile.full_name}`}
                  className="h-8 w-8"
                >
                  <MoreHorizontal size={15} aria-hidden="true" />
                </Button>
              }
            />
          </div>
        );
      },
    },
  ];

  const activeCount = useMemo(
    () => visibleProfiles.filter((profile) => profile.is_active).length,
    [visibleProfiles],
  );
  const inactiveCount = visibleProfiles.length - activeCount;

  return (
    <div className="eflow-foundation-surface eflow-directory space-y-4">
      <div className="eflow-admin-kpi-strip" aria-label="Account summary">
        <button
          type="button"
          className="eflow-admin-kpi-card"
          aria-pressed={filters.status === "all"}
          onClick={() => setFilters({ ...filters, status: "all" })}
        >
          <div>
            <span>Total LEDIPO accounts</span>
            <strong>{visibleProfiles.length}</strong>
          </div>
          <span className="eflow-admin-icon-chip" aria-hidden="true">
            <UsersRound size={16} />
          </span>
        </button>
        <button
          type="button"
          className="eflow-admin-kpi-card"
          aria-pressed={filters.status === "active"}
          onClick={() =>
            setFilters({
              ...filters,
              status: filters.status === "active" ? "all" : "active",
            })
          }
        >
          <div>
            <span>Active accounts</span>
            <strong>{activeCount}</strong>
          </div>
          <span className="eflow-admin-icon-chip" aria-hidden="true">
            <CheckCircle2 size={16} />
          </span>
        </button>
        <button
          type="button"
          className="eflow-admin-kpi-card"
          aria-pressed={filters.status === "inactive"}
          onClick={() =>
            setFilters({
              ...filters,
              status: filters.status === "inactive" ? "all" : "inactive",
            })
          }
        >
          <div>
            <span>Inactive accounts</span>
            <strong>{inactiveCount}</strong>
          </div>
          <span className="eflow-admin-icon-chip" aria-hidden="true">
            <CircleSlash size={16} />
          </span>
        </button>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          onClick={() => setShowCreate(true)}
          disabled={!canManageUsers}
          title={
            canManageUsers
              ? "Create user"
              : "User management permission is required"
          }
        >
          <Plus size={14} aria-hidden="true" /> Create LEDIPO User
        </Button>
      </div>
      {confirmation.dialog}
      {lifecycleResult && (
        <FeedbackState tone="success" title="Saved account change">
          {lifecycleResult}
        </FeedbackState>
      )}
      {lifecycleError && (
        <FeedbackState tone="error" title="Account status needs review">
          {lifecycleError}
        </FeedbackState>
      )}
      {inspected && (
        <AccountInspector
          profile={inspected}
          roleLabel={roleCatalog.length > 0 ? resolveRoleDisplay(inspected).label : undefined}
          protection={
            isLastActiveAdmin(inspected, profiles)
              ? "The last active Admin must retain Admin access and cannot be deactivated or deleted."
              : inspected.id === userProfile?.id
                ? "You cannot deactivate or delete your own account."
                : !canManageAccountLifecycle(inspected)
                  ? "Leadership account status is managed by Admin."
                  : ""
          }
          onClose={() => setInspected(null)}
          onEdit={
            canEditProfile(inspected)
              ? () => {
                  setInspected(null);
                  window.requestAnimationFrame(() => setEditUser(inspected));
                }
              : undefined
          }
          onAccess={
            isAdminRole(userProfile?.role) && !isAdminRole(inspected.role)
              ? () => {
                  setInspected(null);
                  onOpenAccess(inspected.id);
                }
              : undefined
          }
          onResetPassword={
            canSendPasswordReset(inspected)
              ? () => void handleSendPasswordReset(inspected)
              : undefined
          }
          resettingPassword={resettingPasswordId === inspected.id}
        />
      )}
      <DataTable
        density="compact"
        data={directoryProfiles}
        totalRecords={visibleProfiles.length}
        columns={columns}
        keyExtractor={(profile) => profile.id}
        onRowClick={(profile) => {
          if (canEditProfile(profile)) setEditUser(profile);
        }}
        loading={loading}
        searchPlaceholder="Search by name, email, or role…"
        viewState={activeTableView}
        onViewStateChange={setActiveTableView}
        searchFilter={(profile, query) =>
          profile.full_name.toLowerCase().includes(query) ||
          profile.email.toLowerCase().includes(query) ||
          profile.role.toLowerCase().includes(query) ||
          resolveRoleDisplay(profile).label.toLowerCase().includes(query)
        }
        emptyIllustration="search" emptyMessage="No accounts match the current filters"
        toolbar={
          <UserDirectoryFiltersBar
            value={filters}
            onChange={setFilters}
            roleOptions={roleFilterOptions}
          />
        }
      />
      <CreateUserModal
        key={`ledipo-create:${userProfile?.id}`}
        isOpen={showCreate}
        onClose={() => setShowCreate(false)}
        organizations={orgs}
        profiles={visibleProfiles}
        roleCatalog={roleCatalog}
        onCreated={() => onInvitationCreated?.()}
      />
      <EditUserModal
        isOpen={Boolean(editUser)}
        onClose={() => setEditUser(null)}
        user={editUser}
        organizations={orgs}
        profiles={visibleProfiles}
        roleCatalog={roleCatalog}
      />
      <AlertDialog
        open={Boolean(deleteUser)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteUser(null);
        }}
      >
        <AlertDialogContent
          aria-busy={deleting || undefined}
          onEscapeKeyDown={(event) => {
            if (deleting) event.preventDefault();
          }}
        >
          <AlertDialogHeader>
            <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-full bg-red-50 text-red-700">
              <AlertTriangle size={19} />
            </div>
            <AlertDialogTitle>
              Delete this account permanently?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteUser ? (
                <>
                  This will remove{" "}
                  <strong className="font-semibold text-foreground">
                    {deleteUser.full_name}
                  </strong>{" "}
                  and their login account. This action cannot be undone.
                  Accounts linked to work or audit history must be deactivated
                  instead.
                </>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <FeedbackState tone="error" title="Account was not deleted">
              {deleteError} Use Delete account to retry.
            </FeedbackState>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <WorkspaceTooltip
              content={
                deleting
                  ? ""
                  : "Permanently deletes this account and removes login access. This action is irreversible."
              }
              disabled={deleting}
            >
              <span className="inline-flex">
                <Button
                  type="button"
                  onClick={() => void handleDelete()}
                  disabled={deleting}
                  variant="destructive"
                  pending={deleting}
                >
                  {deleting ? "Deleting…" : "Delete account"}
                </Button>
              </span>
            </WorkspaceTooltip>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

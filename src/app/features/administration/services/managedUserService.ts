import { useAccountEdge } from '../../../shared/accountBackend';
import { edgeRequest } from '../../../shared/edgeRequest';
import { refreshProfiles } from "../../../../lib/supabaseService";
import { controlPanelFetch } from "../../../shared/controlPanelClient";

export async function deleteManagedUser(userId: string): Promise<void> {
  if (useAccountEdge) {
    await edgeRequest('admin/users/' + encodeURIComponent(userId), { method: 'DELETE' });
    await refreshProfiles();
    return;
  }
  const response = await controlPanelFetch(
    `admin/users/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
    { retryOnEndpointChange: true },
  );

  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { detail?: string };
    throw new Error(payload.detail || "Failed to delete this account.");
  }

  await refreshProfiles();
}

export async function sendManagedUserPasswordReset(
  userId: string,
): Promise<{ sent: boolean; email: string }> {
  if (useAccountEdge) return edgeRequest('admin/users/' + encodeURIComponent(userId) + '/reset-password', { method: 'POST' });
  const response = await controlPanelFetch(
    `admin/users/${encodeURIComponent(userId)}/reset-password`,
    { method: "POST" },
    { retryOnEndpointChange: true },
  );

  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { detail?: string };
    throw new Error(payload.detail || "Failed to send password reset link.");
  }

  return (await response.json()) as { sent: boolean; email: string };
}

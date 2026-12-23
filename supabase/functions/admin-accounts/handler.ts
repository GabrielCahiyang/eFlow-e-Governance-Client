import {
  actor,
  checked,
  type Context,
  type DB,
  digest,
  email,
  field,
  limit,
  mail,
  managedFields,
  newToken,
  pick,
  Problem,
  projectOrigin,
  publicLimit,
  requireThat,
  rpc,
  sendInvite,
  skillMap,
  uuid,
} from "../_shared/lean.ts";

async function recovery(db: DB, address: string) {
  const target = projectOrigin() + "/reset-password";
  const { data, error } = await db.auth.admin.generateLink({
    type: "recovery",
    email: address,
    options: { redirectTo: target },
  });
  if (error || !data.properties?.hashed_token) {
    throw new Problem("Unable to issue recovery email.", 502);
  }
  const hash = data.properties.hashed_token;
  await mail(
    address,
    "Reset your LEDIPO eFlow password",
    "To choose a new password, open this private link. If you did not request it, ignore this email.\n\n" +
      target + "?token_hash=" + encodeURIComponent(hash) + "&type=recovery",
    "recovery/" + await digest(hash),
  );
}
async function ttl(db: DB) {
  const setting = checked(
    await db.from("system_config").select("value").eq(
      "key",
      "activation_expiry_hours",
    ).maybeSingle(),
  );
  const hours = Number(setting?.value);
  return [24, 72, 168].includes(hours) ? hours : 24;
}

export async function route(ctx: Context) {
  const { db, office, method, path, body } = ctx;
  if (path === "auth/forgot-password" && method === "POST") {
    const address = email(body.email);
    await publicLimit(ctx, address);
    await limit(db, "recover:" + await digest(address), 3);
    try {
      const target = checked(
        await db.from("profiles").select("id,org_id,role").eq("email", address)
          .eq("is_active", true).maybeSingle(),
      );
      if (
        target &&
        (target.org_id === office.id ||
          (!target.org_id &&
            await rpc(db, "is_admin", { caller_id: target.id })))
      ) {
        await recovery(db, address);
      }
    } catch {
      console.warn("Recovery delivery unavailable");
    }
    return { ok: true };
  }
  const { user, profile, admin, can, scoped } = await actor(ctx);
  if (path === "notifications/email" && method === "POST") {
    const row = checked(
      await db.from("notifications").select(
        "id,user_id,title,message,actor_id,created_at",
      )
        .eq("id", uuid(body.id)).eq("actor_id", user.id).gte(
          "created_at",
          new Date(Date.now() - 300000).toISOString(),
        ).single(),
    );
    requireThat(row);
    const target = checked(
      await db.from("profiles").select("email,email_notifications_enabled")
        .eq("id", row.user_id).eq("org_id", office.id).eq("is_active", true)
        .maybeSingle(),
    );
    if (!target?.email_notifications_enabled) return { sent: false };
    await limit(db, "notifications:" + user.id, 15);
    await mail(
      target.email,
      "LEDIPO eFlow update",
      "A new update is available in your Inbox.\n" + projectOrigin(),
      "notification/" + row.id,
    );
    return { sent: true };
  }
  if (path === "admin/chat/messages/update" && method === "POST") {
    const message = checked(
      await scoped.from("chat_messages").select("id,sender_id")
        .eq("id", uuid(body.messageId)).is("deleted_at", null).single(),
    );
    requireThat(
      message && (message.sender_id === user.id || profile.role === "head"),
    );
    if (message.sender_id !== user.id) {
      requireThat(checked(
        await db.from("profiles").select("id")
          .eq("id", message.sender_id).eq("org_id", office.id).maybeSingle(),
      ));
    }
    const content = String(body.newContent ?? "");
    requireThat(
      content.trim() && content.length <= 4000,
      "Invalid message.",
      422,
    );
    checked(
      await db.from("chat_messages").update({ content }).eq("id", message.id)
        .eq("sender_id", message.sender_id).is("deleted_at", null).select("id")
        .single(),
    );
    return { success: true };
  }
  if (path === "admin/backups/trigger-status" && method === "GET") {
    requireThat(admin);
    const repo = Deno.env.get("GITHUB_BACKUP_REPO")?.trim() ||
      "Rivaly-Kun/eFlow-e-Governance-Project";
    const workflow = Deno.env.get("GITHUB_BACKUP_WORKFLOW")?.trim() ||
      "weekly-backup.yml";
    const ref = Deno.env.get("GITHUB_BACKUP_REF")?.trim() || "main";
    return {
      configured: Boolean(Deno.env.get("GITHUB_BACKUP_TOKEN")?.trim()),
      repo,
      workflow,
      ref,
      workflowUrl: `https://github.com/${repo}/actions/workflows/${workflow}`,
    };
  }
  if (path === "admin/backups/trigger" && method === "POST") {
    requireThat(admin);
    const token = Deno.env.get("GITHUB_BACKUP_TOKEN")?.trim();
    requireThat(
      token,
      "One-click backup dispatch is not configured yet. Add GITHUB_BACKUP_TOKEN to Supabase Edge Function secrets or run the workflow directly in GitHub Actions.",
      503,
    );
    const repo = Deno.env.get("GITHUB_BACKUP_REPO")?.trim() ||
      "Rivaly-Kun/eFlow-e-Governance-Project";
    const workflow = Deno.env.get("GITHUB_BACKUP_WORKFLOW")?.trim() ||
      "weekly-backup.yml";
    const ref = Deno.env.get("GITHUB_BACKUP_REF")?.trim() || "main";
    const includeStorage = body.include_storage !== false;
    await limit(db, "cloud-backup-trigger:" + office.id, 3);
    const dispatchUrl =
      `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
    const response = await fetch(dispatchUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "eFlow-Admin-Backup-Dispatcher",
      },
      body: JSON.stringify({
        ref,
        inputs: { include_storage: includeStorage ? "true" : "false" },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 204 && !response.ok) {
      throw new Problem(
        `GitHub Actions refused the backup dispatch (${response.status}). Check GITHUB_BACKUP_TOKEN permissions.`,
        502,
      );
    }
    try {
      await db.from("audit_events").insert({
        actor_id: user.id,
        action: "backup.cloud_triggered",
        entity_type: "system",
        entity_id: office.id,
        org_id: office.id,
        after_data: { repo, workflow, ref, include_storage: includeStorage },
      });
    } catch {
      // Dispatch already succeeded; never fail the receipt on secondary audit insert.
    }
    return {
      dispatched: true,
      repo,
      workflow,
      ref,
      include_storage: includeStorage,
      workflowUrl: `https://github.com/${repo}/actions/workflows/${workflow}`,
    };
  }
  requireThat(await can("users.manage"));
  if (path === "admin/users/invite-options" && method === "GET") {
    return { offices: [{ id: office.id, name: office.name, slug: "ledipo" }] };
  }
  if (path === "admin/users/pending-activation" && method === "GET") {
    const data = await rpc(db, "eflow_list_managed_activations", {
      p_actor: user.id,
    });
    const items = Array.isArray(data) ? data : data?.invitations;
    requireThat(
      Array.isArray(items),
      "Cannot verify the pending account list.",
      503,
    );
    return {
      invitations: items.filter((item) => item.office_id === office.id).map(
        (item) => pick(item, managedFields),
      ),
    };
  }
  if (
    method === "POST" &&
    (path === "admin/users/create" || path === "admin/users/invite")
  ) {
    requireThat(
      body.org_id === office.id &&
        body.mode ===
          (path.endsWith("/create") ? "ledipo_create" : "office_invite"),
    );
    const token = newToken();
    const input = {
      mode: body.mode,
      request_id: uuid(body.request_id),
      email: email(body.email),
      full_name: body.full_name ? field(body.full_name, 160, 2) : null,
      role: field(body.role, 32),
      custom_role_key: body.custom_role_key
        ? field(body.custom_role_key, 48, 2)
        : null,
      skills: skillMap(body.skills ?? {}),
      org_id: office.id,
      pds_notes: null,
    };
    const row = await rpc(db, "eflow_create_managed_activation", {
      p_actor: user.id,
      p_data: input,
      p_hash: await digest(token),
      p_ttl: await ttl(db),
    });
    return sendInvite(db, row, token, true);
  }
  const change =
    /^admin\/users\/pending-activation\/([^/]+)\/(resend|revoke|approve|delete)$/
      .exec(path);
  if (change && method === "POST") {
    const id = uuid(change[1]), action = change[2];
    requireThat(
      checked(
        await db.from("user_invitations").select("id").eq("id", id)
          .eq("office_id", office.id).eq("invitation_type", "managed_account")
          .maybeSingle(),
      ),
    );
    const token = action === "resend" ? newToken() : null;
    const row = await rpc(db, "eflow_manage_managed_activation", {
      p_actor: user.id,
      p_id: id,
      p_action: action,
      p_hash: token ? await digest(token) : null,
      p_ttl: await ttl(db),
    });
    return token ? sendInvite(db, row, token, true) : pick(row, managedFields);
  }
  const targetPath = /^admin\/users\/([^/]+)(\/reset-password)?$/.exec(path);
  if (targetPath && method === (targetPath[2] ? "POST" : "DELETE")) {
    const id = uuid(targetPath[1]);
    const target = checked(
      await db.from("profiles").select("id,email,role,org_id,is_active").eq(
        "id",
        id,
      ).single(),
    );
    requireThat(target);
    const isAdmin = await rpc(db, "is_admin", { caller_id: id }) === true ||
      ["admin", "super_admin"].includes(target.role);
    requireThat(
      target.org_id === office.id || (admin && isAdmin && !target.org_id),
    );
    requireThat(
      admin ||
        (!isAdmin &&
          !["head", "dept_head", "department_head"].includes(target.role)),
    );
    if (targetPath[2]) {
      requireThat(target.is_active);
      await limit(db, "admin-reset:" + id, 3);
      await recovery(db, email(target.email));
      return { sent: true, email: target.email };
    }
    requireThat(user.id !== id, "You cannot delete your own account.");
    if (isAdmin && target.is_active) {
      const result = await db.from("profiles").select("id", {
        count: "exact",
        head: true,
      }).in("role", ["admin", "super_admin"]).eq("is_active", true);
      requireThat(
        !result.error && (result.count ?? 0) > 1,
        "The last Admin is protected.",
      );
    }
    const result = await db.auth.admin.deleteUser(id);
    if (result.error) {
      throw new Problem(
        "Deletion was not confirmed. Check linked work and history.",
        409,
      );
    }
    return { deleted: id };
  }
  throw new Problem("Unknown operation.", 404);
}

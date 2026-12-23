import {
  actor,
  type Body,
  checked,
  type Context,
  type DB,
  digest,
  email,
  field,
  identity,
  newToken,
  officeFields,
  password,
  pick,
  Problem,
  publicLimit,
  record,
  requireThat,
  rpc,
  sendInvite,
  skillMap,
  tags,
  uuid,
} from "../_shared/lean.ts";

async function labels(db: DB) {
  return (checked(
    await db.from("skill_tag_definitions").select("label").eq("retired", false)
      .order("label").limit(500),
  ) ?? []).map((item) => item.label);
}
async function staged(db: DB, id: string) {
  const row = checked(
    await db.from("audit_events").select("after_data").eq("entity_id", id)
      .eq("action", "invitation_skills_staged").order("created_at", {
        ascending: false,
      }).limit(1).maybeSingle(),
  );
  return tags(row?.after_data?.skills ?? []);
}
async function managed(ctx: Context, hash: string) {
  const { db, body, path } = ctx;
  if (path === "invitations/managed-account/validate") {
    const preview = await rpc(db, "eflow_validate_managed_activation", {
      p_hash: hash,
    });
    return {
      ...pick(
        preview,
        "email full_name office_name account_role requested_privileged_role expires_at skills",
      ),
      available_skills: await labels(db),
    };
  }
  const pass = password(body.password), attempt = uuid(body.attempt_id);
  const params = { p_hash: hash, p_claim: attempt };
  const name = body.full_name ? field(body.full_name, 160, 2) : null;
  const skills = body.skills ? skillMap(body.skills) : null;
  const claim = await rpc(db, "eflow_claim_managed_activation", params);
  if (claim.accepted) return { activated: true, next_step: claim.next_step };
  let uid = claim.auth_user_id;
  if (!uid) {
    const created = await db.auth.admin.createUser({
      email: email(claim.email),
      password: pass,
      email_confirm: true,
      app_metadata: {
        eflow_activation: claim.invitation_id,
        eflow_activation_attempt: attempt,
      },
    });
    requireThat(
      !created.error && created.data.user,
      "Account creation needs verification. Retry the same attempt.",
      409,
    );
    uid = created.data.user!.id;
  }
  try {
    return await rpc(db, "eflow_complete_managed_activation", {
      ...params,
      p_auth_user: uid,
      p_skills: skills,
      p_full_name: name,
    });
  } catch (failure) {
    if (!claim.auth_user_id) {
      const state = await rpc(db, "eflow_reconcile_managed_activation", {
        p_id: claim.invitation_id,
        p_claim: attempt,
        p_auth_user: uid,
      });
      if (state?.accepted) {
        return { activated: true, next_step: state.next_step };
      }
      // Compensation is allowed only for this attempt after a serialized database check.
      if (state?.discard_created_identity === true) {
        const deleted = await db.auth.admin.deleteUser(uid);
        if (deleted.error) {
          throw new Problem("Activation requires Admin review.", 409);
        }
      }
    }
    throw failure;
  }
}

async function accept(ctx: Context, hash: string, invitation: Body) {
  const { body, db, office, path } = ctx;
  const name = body.full_name ? field(body.full_name, 160, 2) : "";
  const skills = body.skills
    ? tags(body.skills)
    : await staged(db, uuid(invitation.id));
  let id: string, attempt: string | null = null;
  if (path === "invitations/create-account") {
    const pass = password(body.password);
    requireThat(name, "Enter your name.", 422);
    attempt = uuid(body.attempt_id);
    const claim = await rpc(db, "phase2_claim_invitation", {
      p_hash: hash,
      p_claim: attempt,
    });
    requireThat(
      claim?.office_id === office.id && claim.id === invitation.id &&
        claim.invitation_type === "office_member",
    );
    const created = await db.auth.admin.createUser({
      email: claim.email_normalized,
      password: pass,
      email_confirm: true,
      user_metadata: { full_name: name },
    });
    requireThat(
      !created.error && created.data.user,
      "Sign in with the invited address or ask your Head to check the invitation.",
      409,
    );
    id = created.data.user!.id;
  } else {
    const { user } = await identity(ctx);
    requireThat(
      user.email?.toLowerCase() === invitation.email_normalized &&
        user.email_confirmed_at,
    );
    const existing = checked(
      await db.from("profiles").select("org_id,is_active").eq("id", user.id)
        .maybeSingle(),
    );
    requireThat(
      !existing || (existing.is_active && existing.org_id === office.id),
    );
    id = user.id;
  }
  // An uncertain outcome must not remove an identity or create a second account.
  let profile;
  try {
    profile = await rpc(db, "phase2_accept_invitation", {
      p_hash: hash,
      p_user: id,
      p_name: name,
      p_claim: attempt,
    });
  } catch (error) {
    const saved = checked(
      await db.from("user_invitations").select("accepted_by,status").eq(
        "id",
        invitation.id,
      ).single(),
    );
    if (saved?.accepted_by !== id || saved.status !== "accepted") throw error;
    profile = checked(
      await db.from("profiles").select("id,role,org_id").eq("id", id).single(),
    );
  }
  requireThat(profile.id === id && profile.org_id === office.id);
  if (skills.length) {
    checked(
      await db.from("profiles").update({
        skills: Object.fromEntries(skills.map((s) => [s, true])),
      })
        .eq("id", id).eq("org_id", office.id).select("id").single(),
    );
  }
  return { accepted: true, user_id: id, account_role: profile.role };
}

const tourKeys: Record<string, string> = {
  head: "head-office-team-v1",
  member: "member-web-v1",
  accounting_staff: "accounting-web-v1",
  admin: "admin-web-v1",
};
export async function route(ctx: Context) {
  const { db, body, path, method, office } = ctx;
  if (
    method === "POST" &&
    [
      "invitations/managed-account/validate",
      "invitations/managed-account/activate",
      "invitations/validate",
      "invitations/create-account",
      "invitations/accept",
    ].includes(path)
  ) {
    const token = field(body.token, 256, 32);
    await publicLimit(ctx, token);
    const hash = await digest(token);
    const isManaged = path.startsWith("invitations/managed-account/");
    const row = checked(
      await db.from("user_invitations").select(
        "id,email,email_normalized,invited_by,account_role,status,expires_at",
      )
        .eq("token_hash", hash).eq("office_id", office.id).eq(
          "invitation_type",
          isManaged ? "managed_account" : "office_member",
        ).maybeSingle(),
    );
    requireThat(row, "This invitation is unavailable.", 400);
    if (isManaged) return managed(ctx, hash);
    requireThat(
      row.status === "pending" && Date.parse(row.expires_at) > Date.now() &&
        await rpc(db, "phase2_is_office_head", {
          p_user: row.invited_by,
          p_office: office.id,
        }),
      "Invitation expired or revoked.",
      400,
    );
    if (path === "invitations/validate") {
      const args = { p_email: row.email_normalized };
      const exists = await rpc(db, "phase2_identity_exists", args);
      return {
        ...pick(row, "email account_role expires_at"),
        office_name: office.name,
        existing_account: !!exists,
        needs_full_name: !!exists &&
          !await rpc(db, "phase2_profile_exists", args),
        skills: await staged(db, row.id),
        available_skills: await labels(db),
      };
    }
    return accept(ctx, hash, row);
  }

  const { user, profile, admin, can } = await actor(ctx);
  if (path === "onboarding/me" && ["GET", "PATCH"].includes(method)) {
    const key = tourKeys[admin ? "admin" : profile.role];
    requireThat(key);
    const keys = { user_id: user.id, tour_key: key };
    checked(
      await db.from("user_onboarding").upsert(keys, {
        onConflict: "user_id,tour_key",
        ignoreDuplicates: true,
      }),
    );
    const current = checked(
      await db.from("user_onboarding").select("*").match(keys).single(),
    );
    if (method === "GET") return current;
    const patch = pick(
      body,
      "status current_step completed_steps interests tour_progress",
    );
    requireThat(
      !patch.status ||
        ["not_started", "in_progress", "completed", "dismissed"].includes(
          String(patch.status),
        ),
      "Invalid progress.",
      422,
    );
    if (patch.current_step) field(patch.current_step, 100);
    for (
      const [k, max] of [["completed_steps", 20], ["interests", 10]] as const
    ) {
      if (patch[k]) {
        requireThat(tags(patch[k]).length <= max, "Too many selections.", 422);
      }
    }
    if (patch.tour_progress) record(patch.tour_progress);
    requireThat(
      JSON.stringify({ ...current.state, ...patch }).length <= 12000,
      "Progress is too large.",
      422,
    );
    return rpc(db, "phase2_save_onboarding", {
      p_user: user.id,
      p_key: key,
      p_patch: patch,
    });
  }
  const head = profile.role === "head" &&
    await rpc(db, "phase2_is_office_head", {
      p_user: user.id,
      p_office: office.id,
    });
  if (path === "office-team" && method === "GET") {
    requireThat(
      head ||
        (!admin && profile.role !== "head" &&
          await can("navigation.team_supervision")),
    );
    const members = [];
    for (let offset = 0;; offset += 200) {
      const rows = checked(
        await db.from("profiles").select("id,full_name,email,role,is_active")
          .eq("org_id", office.id).order("full_name").order("id").range(
            offset,
            offset + 199,
          ),
      ) ?? [];
      members.push(...rows);
      if (rows.length < 200) break;
    }
    return { office_name: office.name, members };
  }
  requireThat(head);
  const officeInvites = () =>
    db.from("user_invitations").select(officeFields.split(" ").join(","))
      .eq("office_id", office.id).eq("invitation_type", "office_member");
  if (path === "invitations" && method === "GET") {
    const invitations = checked(
      await officeInvites().order("created_at", { ascending: false }).limit(
        250,
      ),
    ) ?? [];
    return {
      invitations: invitations.map((r: unknown) => {
        const row = record(r);
        if (
          row.status === "pending" &&
          Date.parse(String(row.expires_at)) <= Date.now()
        ) row.status = "expired";
        return row;
      }),
    };
  }
  if (path === "invitations" && method === "POST") {
    requireThat(
      Array.isArray(body.invitations) && body.invitations.length > 0 &&
        body.invitations.length <= 20,
      "Invite 1 to 20 people.",
      422,
    );
    const results = [];
    for (const value of body.invitations) {
      const input = record(value);
      try {
        const address = email(input.email), skills = tags(input.skills ?? []);
        requireThat(
          ["member", "accounting_staff"].includes(String(input.account_role)),
        );
        const token = newToken();
        const item = await rpc(db, "phase2_create_invitation", {
          p_actor: user.id,
          p_email: address,
          p_role: input.account_role,
          p_hash: await digest(token),
          p_ttl: 168,
        });
        requireThat(item.office_id === office.id);
        if (skills.length) {
          checked(
            await db.from("audit_events").insert({
              actor_id: user.id,
              action: "invitation_skills_staged",
              entity_type: "account",
              entity_id: item.id,
              after_data: { skills, office_id: office.id },
            }),
          );
        }
        results.push({
          email: address,
          invitation: await sendInvite(db, item, token, false),
        });
      } catch {
        results.push({
          email: input.email,
          error: "Check the invitation list before retrying.",
        });
      }
    }
    return { results };
  }
  const action = /^invitations\/([^/]+)\/(resend|revoke)$/.exec(path);
  if (method === "POST" && action) {
    const id = uuid(action[1]);
    requireThat(checked(await officeInvites().eq("id", id).maybeSingle()));
    const token = action[2] === "resend" ? newToken() : null;
    const item = await rpc(db, "phase2_manage_invitation", {
      p_actor: user.id,
      p_id: id,
      p_action: action[2],
      p_hash: token ? await digest(token) : null,
      p_ttl: 168,
    });
    return token
      ? sendInvite(db, item, token, false, body.copy_link === true)
      : pick(item, officeFields);
  }
  throw new Problem("Unknown operation.", 404);
}

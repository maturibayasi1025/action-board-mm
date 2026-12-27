"use server";

import { getSiteUrl } from "@/lib/env";
import { fetchAllRows } from "@/lib/supabase/fetch-all-rows";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import {
  EXISTING_AUTH_INVITE_MESSAGES,
  INVITE_SET_PASSWORD_PATH,
  canDeleteUnusedInviteAuthUser,
  decideExistingAuthInvite,
  userInvitationsQueryErrorMessage,
} from "@/lib/utils/invite-auth-user";
import { isUserIdOwner, requireOwner } from "@/lib/utils/isOwner";
import { inviteUserFormSchema } from "@/lib/validation/auth";
import { revalidatePath } from "next/cache";
import { z } from "zod";

const INVALID_USER_ID = "対象のユーザーが正しくありません";

/**
 * 対象の ID を小文字の UUID にそろえる。UUID でなければ null。
 * DB は大文字や括弧付きの ID も同じ人とみなすが、Auth は受け付けない。そろえずに使うと片方だけが更新される。
 */
function normalizeUserId(userId: string): string | null {
  const parsed = z.string().uuid().safeParse(userId);
  return parsed.success ? parsed.data.toLowerCase() : null;
}

export type UserWithCompanyRow = {
  id: string;
  name: string;
  businessUnitId: string | null;
  businessUnitName: string | null;
  companyName: string | null;
  suspendedAt: string | null;
};

export async function listUsersWithCompanies(): Promise<
  | { success: true; users: UserWithCompanyRow[] }
  | { success: false; error: string }
> {
  try {
    await requireOwner();
    const supabase = await createServiceClient();

    const fetchPage = (from: number, to: number) =>
      supabase
        .from("public_user_profiles")
        .select(
          `
        id,
        name,
        suspended_at,
        business_unit_id,
        business_units (
          id,
          name,
          companies (
            name
          )
        )
      `,
        )
        .order("name", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);
    let data: NonNullable<Awaited<ReturnType<typeof fetchPage>>["data"]>;
    try {
      data = await fetchAllRows(fetchPage);
    } catch (error) {
      console.error("listUsersWithCompanies:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const users: UserWithCompanyRow[] = data.map((row) => {
      const bu = row.business_units;
      const unit =
        bu === null ? null : Array.isArray(bu) ? (bu[0] ?? null) : bu;
      const comp = unit?.companies;
      const companyName =
        comp === null || comp === undefined
          ? null
          : Array.isArray(comp)
            ? (comp[0]?.name ?? null)
            : comp.name;
      return {
        id: row.id,
        name: row.name,
        businessUnitId: row.business_unit_id,
        businessUnitName: unit?.name ?? null,
        companyName,
        suspendedAt: row.suspended_at,
      };
    });

    return { success: true, users };
  } catch (error) {
    if (error instanceof Error && error.message === "経営者権限が必要です") {
      return { success: false, error: "経営者権限が必要です" };
    }
    console.error(error);
    return { success: false, error: "一覧の取得に失敗しました" };
  }
}

/**
 * 経営者がユーザーを Auth および public/private プロフィールから削除する。
 * auth.users 参照で RESTRICT / NO ACTION になる行は事前に解消する。
 */
export async function adminDeleteUser(
  requestedUserId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    await requireOwner();
    const supabaseAnon = await createClient();
    const {
      data: { user: operator },
    } = await supabaseAnon.auth.getUser();
    if (!operator?.id) {
      return { success: false, error: "ログインが必要です" };
    }
    const targetUserId = normalizeUserId(requestedUserId);
    if (!targetUserId) {
      return { success: false, error: INVALID_USER_ID };
    }
    if (targetUserId === operator.id) {
      return { success: false, error: "自分自身は削除できません" };
    }
    if (await isUserIdOwner(targetUserId)) {
      return { success: false, error: "経営者アカウントは削除できません" };
    }
    const supabase = await createServiceClient();
    const { error: mErr } = await supabase
      .from("user_missions")
      .update({ approved_by: null })
      .eq("approved_by", targetUserId);
    if (mErr) {
      console.error("adminDeleteUser user_missions:", mErr);
      return { success: false, error: "関連グッジョブの更新に失敗しました" };
    }
    const { error: xpErr } = await supabase
      .from("external_user_pending_xp")
      .update({ claimed_by_user_id: null })
      .eq("claimed_by_user_id", targetUserId);
    if (xpErr) {
      console.error("adminDeleteUser external_user_pending_xp:", xpErr);
      return { success: false, error: "保留ポイントの更新に失敗しました" };
    }
    const { error: enpsGrantErr } = await supabase
      .from("enps_late_submission_grants")
      .update({ created_by_user_id: operator.id })
      .eq("created_by_user_id", targetUserId);
    if (enpsGrantErr) {
      console.error(
        "adminDeleteUser enps_late_submission_grants:",
        enpsGrantErr,
      );
      return { success: false, error: "eNPS付与の更新に失敗しました" };
    }
    const { error: awardGrantErr } = await supabase
      .from("award_late_submission_grants")
      .update({ created_by_user_id: operator.id })
      .eq("created_by_user_id", targetUserId);
    if (awardGrantErr) {
      console.error(
        "adminDeleteUser award_late_submission_grants:",
        awardGrantErr,
      );
      return { success: false, error: "表彰付与の更新に失敗しました" };
    }
    const { error: authErr } =
      await supabase.auth.admin.deleteUser(targetUserId);
    if (authErr) {
      console.error("adminDeleteUser auth:", authErr);
      return { success: false, error: authErr.message };
    }
    await supabase.from("public_user_profiles").delete().eq("id", targetUserId);
    await supabase.from("private_users").delete().eq("id", targetUserId);
    revalidatePath("/admin/users-and-companies");
    return { success: true };
  } catch (error) {
    if (error instanceof Error && error.message === "経営者権限が必要です") {
      return { success: false, error: "経営者権限が必要です" };
    }
    console.error(error);
    return { success: false, error: "ユーザーの削除に失敗しました" };
  }
}

export type InvitationRow = {
  id: string;
  email: string;
  status: string;
  createdAt: string;
  businessUnitId: string | null;
  businessUnitName: string | null;
  companyName: string | null;
};

function ownerAuthError(
  error: unknown,
): { success: false; error: string } | null {
  if (error instanceof Error && error.message === "経営者権限が必要です") {
    return { success: false, error: "経営者権限が必要です" };
  }
  return null;
}

export async function listPendingInvitations(): Promise<
  | { success: true; invitations: InvitationRow[] }
  | { success: false; error: string }
> {
  try {
    await requireOwner();
    const supabase = await createServiceClient();
    const fetchPage = (from: number, to: number) =>
      supabase
        .from("user_invitations")
        .select(
          `
        id,
        email,
        status,
        created_at,
        business_unit_id,
        business_units (
          name,
          companies (
            name
          )
        )
      `,
        )
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to);
    let data: NonNullable<Awaited<ReturnType<typeof fetchPage>>["data"]>;
    try {
      data = await fetchAllRows(fetchPage);
    } catch (error) {
      console.error("listPendingInvitations:", error);
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: userInvitationsQueryErrorMessage({ message }, message),
      };
    }

    const invitations: InvitationRow[] = data.map((row) => {
      const bu = row.business_units;
      const unit =
        bu === null ? null : Array.isArray(bu) ? (bu[0] ?? null) : bu;
      const comp = unit?.companies;
      const companyName =
        comp === null || comp === undefined
          ? null
          : Array.isArray(comp)
            ? (comp[0]?.name ?? null)
            : comp.name;
      return {
        id: row.id,
        email: row.email,
        status: row.status,
        createdAt: row.created_at,
        businessUnitId: row.business_unit_id,
        businessUnitName: unit?.name ?? null,
        companyName,
      };
    });

    return { success: true, invitations };
  } catch (error) {
    const ownerError = ownerAuthError(error);
    if (ownerError) return ownerError;
    console.error(error);
    return { success: false, error: "招待一覧の取得に失敗しました" };
  }
}

export async function inviteUser(input: {
  email: string;
  businessUnitId?: string | null;
}): Promise<{ success: true } | { success: false; error: string }> {
  try {
    await requireOwner();
    const parsed = inviteUserFormSchema.safeParse({
      email: input.email,
      business_unit_id: input.businessUnitId ?? "",
    });
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.errors.map((e) => e.message).join("\n"),
      };
    }

    const email = parsed.data.email;
    const businessUnitId = parsed.data.business_unit_id || null;
    const supabaseAnon = await createClient();
    const {
      data: { user: operator },
    } = await supabaseAnon.auth.getUser();
    if (!operator?.id) {
      return { success: false, error: "ログインが必要です" };
    }

    const supabase = await createServiceClient();

    if (businessUnitId) {
      const { data: unit, error: unitError } = await supabase
        .from("business_units")
        .select("id")
        .eq("id", businessUnitId)
        .maybeSingle();
      if (unitError || !unit) {
        return { success: false, error: "指定した事業部が見つかりません" };
      }
    }

    const { data: existingUsers, error: userFetchError } = await supabase.rpc(
      "get_user_by_email",
      { user_email: email },
    );
    if (userFetchError) {
      console.error("inviteUser get_user_by_email:", userFetchError);
      return { success: false, error: "ユーザーの確認に失敗しました" };
    }

    const existingAuthUser = existingUsers?.[0] ?? null;
    if (existingAuthUser) {
      const { data: profile } = await supabase
        .from("private_users")
        .select("id")
        .eq("id", existingAuthUser.id)
        .maybeSingle();
      const { data: pendingForExisting, error: pendingForExistingError } =
        await supabase
          .from("user_invitations")
          .select("id")
          .eq("status", "pending")
          .eq("email", email)
          .maybeSingle();
      if (pendingForExistingError) {
        console.error(
          "inviteUser pending lookup for existing user:",
          pendingForExistingError,
        );
        return {
          success: false,
          error: userInvitationsQueryErrorMessage(
            pendingForExistingError,
            "招待の確認に失敗しました",
          ),
        };
      }
      const decision = decideExistingAuthInvite({
        hasProfile: Boolean(profile),
        hasPendingInvite: Boolean(pendingForExisting),
      });
      return {
        success: false,
        error: EXISTING_AUTH_INVITE_MESSAGES[decision],
      };
    }

    const { data: pending, error: pendingError } = await supabase
      .from("user_invitations")
      .select("id")
      .eq("status", "pending")
      .eq("email", email)
      .maybeSingle();
    if (pendingError) {
      console.error("inviteUser pending lookup:", pendingError);
      return {
        success: false,
        error: userInvitationsQueryErrorMessage(
          pendingError,
          "招待の確認に失敗しました",
        ),
      };
    }
    if (pending) {
      return {
        success: false,
        error:
          "このメールアドレスには未完了の招待があります。再送してください。",
      };
    }

    const siteUrl = getSiteUrl();
    const { data: invited, error: inviteError } =
      await supabase.auth.admin.inviteUserByEmail(email, {
        data: {
          invited_by: operator.id,
          ...(businessUnitId ? { business_unit_id: businessUnitId } : {}),
        },
        redirectTo: `${siteUrl}/auth/callback?redirect_to=${INVITE_SET_PASSWORD_PATH}`,
      });

    if (inviteError || !invited.user) {
      console.error("inviteUser inviteUserByEmail:", inviteError);
      if (inviteError?.message?.toLowerCase().includes("already")) {
        return {
          success: false,
          error: "このメールアドレスは既に登録されています",
        };
      }
      return {
        success: false,
        error: inviteError?.message ?? "招待メールの送信に失敗しました",
      };
    }

    const { error: insertError } = await supabase
      .from("user_invitations")
      .insert({
        email,
        invited_by: operator.id,
        auth_user_id: invited.user.id,
        business_unit_id: businessUnitId,
        status: "pending",
      });
    if (insertError) {
      console.error("inviteUser insert:", insertError);
      // 招待メール送信後に行が作れないと、Auth ユーザーだけ残って再招待不能になる
      const { error: deleteError } = await supabase.auth.admin.deleteUser(
        invited.user.id,
      );
      if (deleteError) {
        console.error("inviteUser rollback deleteUser:", deleteError);
      }
      return {
        success: false,
        error: userInvitationsQueryErrorMessage(
          insertError,
          "招待の保存に失敗しました",
        ),
      };
    }

    revalidatePath("/admin/users-and-companies");
    return { success: true };
  } catch (error) {
    const ownerError = ownerAuthError(error);
    if (ownerError) return ownerError;
    console.error(error);
    return { success: false, error: "招待の送信に失敗しました" };
  }
}

export async function resendInvitation(
  invitationId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    await requireOwner();
    const supabase = await createServiceClient();
    const { data: invitation, error } = await supabase
      .from("user_invitations")
      .select("id, email, auth_user_id, business_unit_id, status")
      .eq("id", invitationId)
      .maybeSingle();

    if (error || !invitation) {
      return { success: false, error: "招待が見つかりません" };
    }
    if (invitation.status !== "pending") {
      return { success: false, error: "再送できる未完了の招待ではありません" };
    }

    if (invitation.auth_user_id) {
      const { data: profile } = await supabase
        .from("private_users")
        .select("id")
        .eq("id", invitation.auth_user_id)
        .maybeSingle();
      if (profile) {
        return { success: false, error: "この招待はすでに登録済みです" };
      }

      const { error: deleteError } = await supabase.auth.admin.deleteUser(
        invitation.auth_user_id,
      );
      if (deleteError) {
        console.error("resendInvitation deleteUser:", deleteError);
        return { success: false, error: "招待メールの再送に失敗しました" };
      }
    }

    const siteUrl = getSiteUrl();
    const { data: invited, error: inviteError } =
      await supabase.auth.admin.inviteUserByEmail(invitation.email, {
        data: {
          ...(invitation.business_unit_id
            ? { business_unit_id: invitation.business_unit_id }
            : {}),
        },
        redirectTo: `${siteUrl}/auth/callback?redirect_to=${INVITE_SET_PASSWORD_PATH}`,
      });

    if (inviteError || !invited.user) {
      console.error("resendInvitation inviteUserByEmail:", inviteError);
      return {
        success: false,
        error: inviteError?.message ?? "招待メールの再送に失敗しました",
      };
    }

    const { error: updateError } = await supabase
      .from("user_invitations")
      .update({
        auth_user_id: invited.user.id,
        updated_at: new Date().toISOString(),
      })
      .eq("id", invitation.id);

    if (updateError) {
      console.error("resendInvitation update:", updateError);
      return { success: false, error: "招待の更新に失敗しました" };
    }

    revalidatePath("/admin/users-and-companies");
    return { success: true };
  } catch (error) {
    const ownerError = ownerAuthError(error);
    if (ownerError) return ownerError;
    console.error(error);
    return { success: false, error: "招待の再送に失敗しました" };
  }
}

export async function cancelInvitation(
  invitationId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    await requireOwner();
    const supabase = await createServiceClient();
    const { data: invitation, error } = await supabase
      .from("user_invitations")
      .select("id, auth_user_id, status")
      .eq("id", invitationId)
      .maybeSingle();

    if (error || !invitation) {
      return { success: false, error: "招待が見つかりません" };
    }
    if (invitation.status !== "pending") {
      return { success: false, error: "取り消せる未完了の招待ではありません" };
    }

    if (invitation.auth_user_id) {
      const { data: profile } = await supabase
        .from("private_users")
        .select("id")
        .eq("id", invitation.auth_user_id)
        .maybeSingle();
      if (
        canDeleteUnusedInviteAuthUser({
          hasProfile: Boolean(profile),
        })
      ) {
        const { error: deleteError } = await supabase.auth.admin.deleteUser(
          invitation.auth_user_id,
        );
        if (deleteError) {
          console.error("cancelInvitation deleteUser:", deleteError);
        }
      }
    }

    const now = new Date().toISOString();
    const { error: updateError } = await supabase
      .from("user_invitations")
      .update({
        status: "cancelled",
        cancelled_at: now,
        updated_at: now,
        auth_user_id: null,
      })
      .eq("id", invitation.id);

    if (updateError) {
      console.error("cancelInvitation update:", updateError);
      return { success: false, error: "招待の取消に失敗しました" };
    }

    revalidatePath("/admin/users-and-companies");
    return { success: true };
  } catch (error) {
    const ownerError = ownerAuthError(error);
    if (ownerError) return ownerError;
    console.error(error);
    return { success: false, error: "招待の取消に失敗しました" };
  }
}

async function resolveTarget(
  requestedUserId: string,
): Promise<{ targetUserId: string } | { error: string }> {
  await requireOwner();
  const supabaseAnon = await createClient();
  const {
    data: { user: operator },
  } = await supabaseAnon.auth.getUser();
  if (!operator?.id) {
    return { error: "ログインが必要です" };
  }
  const targetUserId = normalizeUserId(requestedUserId);
  if (!targetUserId) {
    return { error: INVALID_USER_ID };
  }
  if (targetUserId === operator.id) {
    return { error: "自分自身は停止できません" };
  }
  return { targetUserId };
}

async function resolveSuspendTarget(
  requestedUserId: string,
): Promise<{ targetUserId: string } | { error: string }> {
  const target = await resolveTarget(requestedUserId);
  if ("error" in target) {
    return target;
  }
  if (await isUserIdOwner(target.targetUserId)) {
    return { error: "経営者アカウントは停止できません" };
  }
  return target;
}

/**
 * アプリでの停止状態を返す。
 * @throws 読めなかったとき、対象の行がないとき
 */
async function fetchIsSuspended(userId: string): Promise<boolean> {
  const supabase = await createServiceClient();
  const { data, error } = await supabase
    .from("private_users")
    .select("suspended_at")
    .eq("id", userId)
    .single();
  if (error) {
    throw error;
  }
  return data.suspended_at !== null;
}

/**
 * 経営者がユーザーを停止する。XP・達成データは残し、公開面と集計から除外する。
 */
export async function adminSuspendUser(
  requestedUserId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    const target = await resolveSuspendTarget(requestedUserId);
    if ("error" in target) {
      return { success: false, error: target.error };
    }
    const { targetUserId } = target;
    // 停止状態を記録できない人のログインだけを禁止すると、再開で戻せなくなる
    await fetchIsSuspended(targetUserId);
    const supabase = await createServiceClient();
    // 先に Auth を更新する。失敗しても一覧の状態は変わらないので、同じ操作をそのまま再試行できる
    const { error: banError } = await supabase.auth.admin.updateUserById(
      targetUserId,
      { ban_duration: "876600h" },
    );
    if (banError) {
      console.error("adminSuspendUser auth ban:", banError);
      return {
        success: false,
        error: "ログインの禁止に失敗しました。もう一度停止してください",
      };
    }
    const { error: updateError } = await supabase
      .from("private_users")
      .update({ suspended_at: new Date().toISOString() })
      .eq("id", targetUserId);
    if (updateError) {
      console.error("adminSuspendUser private_users:", updateError);
      return {
        success: false,
        error:
          "ログインは禁止しましたが、停止状態の更新に失敗しました。もう一度停止してください",
      };
    }
    const { error: referralError } = await supabase
      .from("user_referral")
      .update({ del_flg: true })
      .eq("user_id", targetUserId);
    if (referralError) {
      console.error("adminSuspendUser user_referral:", referralError);
    }
    revalidatePath("/admin/users-and-companies");
    return { success: true };
  } catch (error) {
    if (error instanceof Error && error.message === "経営者権限が必要です") {
      return { success: false, error: "経営者権限が必要です" };
    }
    console.error(error);
    return {
      success: false,
      error: "ユーザーの停止に失敗しました。もう一度停止してください",
    };
  }
}

/**
 * 経営者が停止ユーザーを再開する。
 * 取り消し中に停止した人へ権限を再付与すると保護対象に戻るので、管理者の保護は掛けない。
 * 代わりに、アプリの外で掛けたログイン禁止を解除しないよう、アプリで停止中の人だけに限る。
 */
export async function adminUnsuspendUser(
  requestedUserId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    const target = await resolveTarget(requestedUserId);
    if ("error" in target) {
      return { success: false, error: target.error };
    }
    const { targetUserId } = target;
    if (!(await fetchIsSuspended(targetUserId))) {
      return { success: false, error: "停止中のユーザーではありません" };
    }
    const supabase = await createServiceClient();
    // 先に Auth を更新する。失敗しても一覧の状態は変わらないので、同じ操作をそのまま再試行できる
    const { error: banError } = await supabase.auth.admin.updateUserById(
      targetUserId,
      { ban_duration: "none" },
    );
    if (banError) {
      console.error("adminUnsuspendUser auth unban:", banError);
      return {
        success: false,
        error: "ログイン禁止の解除に失敗しました。もう一度再開してください",
      };
    }
    const { error: updateError } = await supabase
      .from("private_users")
      .update({ suspended_at: null })
      .eq("id", targetUserId);
    if (updateError) {
      console.error("adminUnsuspendUser private_users:", updateError);
      return {
        success: false,
        error:
          "ログイン禁止は解除しましたが、停止状態の更新に失敗しました。もう一度再開してください",
      };
    }
    const { error: referralError } = await supabase
      .from("user_referral")
      .update({ del_flg: false })
      .eq("user_id", targetUserId);
    if (referralError) {
      console.error("adminUnsuspendUser user_referral:", referralError);
    }
    revalidatePath("/admin/users-and-companies");
    return { success: true };
  } catch (error) {
    if (error instanceof Error && error.message === "経営者権限が必要です") {
      return { success: false, error: "経営者権限が必要です" };
    }
    console.error(error);
    return {
      success: false,
      error: "ユーザーの再開に失敗しました。もう一度再開してください",
    };
  }
}

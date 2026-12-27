import "server-only";
import { createServiceClient } from "@/lib/supabase/server";
import {
  type AdminKind,
  fetchAuthUser,
  fetchRevokedUserIds,
  getAdminKind,
  getConfiguredAdmins,
} from "@/lib/utils/isOwner";
import { z } from "zod";

// ここの関数は操作者の権限を確かめない。必ず確認済みの Server Action から呼ぶこと。

export type AdminPermissionRow = {
  /** user_id。アカウントが見つからないときは環境変数の値 */
  key: string;
  name: string | null;
  email: string | null;
  kind: AdminKind;
  /** not_found: 環境変数にあるが、一致するアカウントがない */
  status: "active" | "revoked" | "not_found";
};

export type AdminPermissionResult =
  | { success: true }
  | { success: false; error: string };

const UNIQUE_VIOLATION = "23505";
const uuidSchema = z.string().uuid();

type AuthUser = NonNullable<Awaited<ReturnType<typeof fetchAuthUser>>>;

async function fetchAuthUserByEmail(email: string): Promise<AuthUser | null> {
  const supabase = await createServiceClient();
  const { data, error } = await supabase.rpc("get_user_by_email", {
    user_email: email,
  });
  if (error) {
    throw error;
  }
  return data[0] ?? null;
}

export async function fetchAdminPermissions(): Promise<AdminPermissionRow[]> {
  const { userIds, emails } = getConfiguredAdmins();
  const entries = await Promise.all([
    ...emails.map(async (email) => ({
      key: email,
      kind: "existing_owner" as const,
      user: await fetchAuthUserByEmail(email),
    })),
    ...userIds.map(async (id) => ({
      key: id,
      kind: "granted_admin" as const,
      user: uuidSchema.safeParse(id).success ? await fetchAuthUser(id) : null,
    })),
  ]);

  // ID とメールの両方で載る人は、user_id で1人にまとめる
  const users = new Map<string, AuthUser>();
  const notFound = new Map<string, AdminPermissionRow>();
  for (const { key, kind, user } of entries) {
    if (user) {
      users.set(user.id, user);
    } else {
      notFound.set(key, {
        key,
        name: null,
        email: kind === "existing_owner" ? key : null,
        kind,
        status: "not_found",
      });
    }
  }

  const foundIds = Array.from(users.keys());
  const supabase = await createServiceClient();
  const [revoked, profiles] = await Promise.all([
    fetchRevokedUserIds(foundIds),
    supabase.from("public_user_profiles").select("id, name").in("id", foundIds),
  ]);
  if (profiles.error) {
    throw profiles.error;
  }
  const names = new Map(profiles.data.map(({ id, name }) => [id, name]));

  const rows: AdminPermissionRow[] = [];
  for (const user of Array.from(users.values())) {
    const kind = getAdminKind(user);
    if (!kind) continue;
    rows.push({
      key: user.id,
      name: names.get(user.id) ?? null,
      email: user.email,
      kind,
      status:
        kind === "granted_admin" && revoked.has(user.id) ? "revoked" : "active",
    });
  }
  return [...rows, ...Array.from(notFound.values())];
}

async function findChangeableTarget(
  operatorId: string,
  targetUserId: string,
): Promise<{ target: AuthUser } | { error: string }> {
  if (!uuidSchema.safeParse(targetUserId).success) {
    return { error: "対象のユーザーが正しくありません" };
  }
  const target = await fetchAuthUser(targetUserId);
  if (!target) {
    return { error: "対象のユーザーが見つかりません" };
  }
  if (target.id === operatorId) {
    return { error: "自分自身の権限は変更できません" };
  }
  const kind = getAdminKind(target);
  if (kind === "existing_owner") {
    return { error: "既存の経営者の権限は変更できません" };
  }
  if (kind !== "granted_admin") {
    return { error: "付与された管理者ではないため変更できません" };
  }
  return { target };
}

/** 権限を取り消す。すでに取り消し中なら何も変えずに成功とする */
export async function revokeAdminPermission(
  operatorId: string,
  targetUserId: string,
): Promise<AdminPermissionResult> {
  const found = await findChangeableTarget(operatorId, targetUserId);
  if ("error" in found) {
    return { success: false, error: found.error };
  }
  const supabase = await createServiceClient();
  const { error } = await supabase.from("admin_permission_revocations").insert({
    user_id: found.target.id,
    email: found.target.email?.toLowerCase() ?? null,
    revoked_by: operatorId,
  });
  // 取り消し中の行は user_id ごとに1件だけ。重複は、先に取り消されていたことを意味する
  if (error && error.code !== UNIQUE_VIOLATION) {
    throw error;
  }
  return { success: true };
}

/** 取り消し中の行を閉じて権限を戻す。取り消し中でなければ何も変えずに成功とする */
export async function restoreAdminPermission(
  operatorId: string,
  targetUserId: string,
): Promise<AdminPermissionResult> {
  const found = await findChangeableTarget(operatorId, targetUserId);
  if ("error" in found) {
    return { success: false, error: found.error };
  }
  const supabase = await createServiceClient();
  const { error } = await supabase
    .from("admin_permission_revocations")
    .update({
      restored_by: operatorId,
      restored_at: new Date().toISOString(),
    })
    .eq("user_id", found.target.id)
    .is("restored_at", null);
  if (error) {
    throw error;
  }
  return { success: true };
}

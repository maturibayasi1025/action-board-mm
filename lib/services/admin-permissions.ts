import "server-only";
import { fetchAllRows, fetchByIdChunks } from "@/lib/supabase/fetch-all-rows";
import { createServiceClient } from "@/lib/supabase/server";
import {
  type AdminKind,
  fetchActiveRevocations,
  fetchAuthUser,
  getAdminKind,
  getConfiguredAdmins,
} from "@/lib/utils/isOwner";
import { z } from "zod";

// ここの関数は操作者の権限を確かめない。必ず確認済みの Server Action から呼ぶこと。

export type AdminPermissionRow = {
  /** user_id。環境変数の値と一致するアカウントがないときは、その設定値 */
  key: string;
  name: string | null;
  email: string | null;
  kind: AdminKind;
  /**
   * not_found: 環境変数にあるが、アカウントがない
   * id_mismatch: アカウントはあるが、設定値の書き方が違う（大文字など）ため権限が付いていない
   */
  status: "active" | "revoked" | "not_found" | "id_mismatch";
  /** 取り消し中のとき、その取り消しの行の id。再付与はこの行だけを対象にする */
  revocationId: string | null;
};

export type AdminPermissionResult =
  | { success: true }
  | { success: false; error: string };

const UNIQUE_VIOLATION = "23505";
const STALE_REVOCATION =
  "取り消しの状態が変わっています。画面を更新して、もう一度確認してください";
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

async function fetchNames(userIds: string[]): Promise<Map<string, string>> {
  const supabase = await createServiceClient();
  const profiles = await fetchByIdChunks(userIds, async (chunk) => ({
    data: await fetchAllRows((from, to) =>
      supabase
        .from("public_user_profiles")
        .select("id, name")
        .in("id", chunk)
        .order("id")
        .range(from, to),
    ),
    error: null,
  }));
  return new Map(profiles.map(({ id, name }) => [id, name]));
}

export async function fetchAdminPermissions(): Promise<AdminPermissionRow[]> {
  const { userIds, emails } = getConfiguredAdmins();
  const entries = await Promise.all([
    ...emails.map(async (value) => ({
      value,
      kind: "existing_owner" as const,
      user: await fetchAuthUserByEmail(value),
    })),
    ...userIds.map(async (value) => ({
      value,
      kind: "granted_admin" as const,
      // Auth の取得は小文字の ID しか受け付けない。設定値との一致は、あとで元の値のまま確かめる
      user: uuidSchema.safeParse(value).success
        ? await fetchAuthUser(value.toLowerCase())
        : null,
    })),
  ]);

  const foundIds = new Set<string>();
  for (const { user } of entries) {
    if (user) foundIds.add(user.id);
  }
  const [revoked, names] = await Promise.all([
    fetchActiveRevocations(Array.from(foundIds)),
    fetchNames(Array.from(foundIds)),
  ]);

  // ID とメールの両方で載る人は、user_id で1行にまとめる
  const admins = new Map<string, AdminPermissionRow>();
  // 権限につながっていない設定値は、間違いに気づけるよう設定値ごとに1行出す
  const unmatched = new Map<string, AdminPermissionRow>();
  for (const { value, kind: configuredKind, user } of entries) {
    // 同じ人の別の設定値が有効でも、この設定値そのものが一致しなければ不一致として出す
    const isMatched =
      value === (configuredKind === "existing_owner" ? user?.email : user?.id);
    const kind = user && isMatched ? getAdminKind(user) : null;
    if (user && kind) {
      const revocationId =
        kind === "granted_admin" ? (revoked.get(user.id) ?? null) : null;
      admins.set(user.id, {
        key: user.id,
        name: names.get(user.id) ?? null,
        email: user.email,
        kind,
        status: revocationId ? "revoked" : "active",
        revocationId,
      });
    } else {
      unmatched.set(value, {
        key: value,
        name: user ? (names.get(user.id) ?? null) : null,
        email: user
          ? user.email
          : configuredKind === "existing_owner"
            ? value
            : null,
        kind: configuredKind,
        status: user ? "id_mismatch" : "not_found",
        revocationId: null,
      });
    }
  }
  return [...Array.from(admins.values()), ...Array.from(unmatched.values())];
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

/**
 * 画面で確認した取り消しの行だけを閉じて権限を戻す。
 * その行がもう取り消し中でなければ、あとからの別の取り消しを巻き込まないよう、何も変えずに失敗とする。
 */
export async function restoreAdminPermission(
  operatorId: string,
  targetUserId: string,
  revocationId: string,
): Promise<AdminPermissionResult> {
  const found = await findChangeableTarget(operatorId, targetUserId);
  if ("error" in found) {
    return { success: false, error: found.error };
  }
  if (!uuidSchema.safeParse(revocationId).success) {
    return { success: false, error: STALE_REVOCATION };
  }
  const supabase = await createServiceClient();
  const { data, error } = await supabase
    .from("admin_permission_revocations")
    .update({
      restored_by: operatorId,
      restored_at: new Date().toISOString(),
    })
    .eq("id", revocationId)
    .eq("user_id", found.target.id)
    .is("restored_at", null)
    .select("id");
  if (error) {
    throw error;
  }
  if (data.length === 0) {
    return { success: false, error: STALE_REVOCATION };
  }
  return { success: true };
}

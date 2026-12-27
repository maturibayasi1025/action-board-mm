import "server-only";
import { DEFAULT_IN_CHUNK_SIZE } from "@/lib/supabase/fetch-all-rows";
import { createClient, createServiceClient } from "@/lib/supabase/server";

/**
 * 管理者の区分。
 * - existing_owner: 既存の経営者。メールが OWNER_EMAILS にある人（OWNER_USER_IDS にも載っていてもこちら）
 * - granted_admin: 付与された管理者。user_id が OWNER_USER_IDS にあり、メールは OWNER_EMAILS にない人
 */
export type AdminKind = "existing_owner" | "granted_admin";

type AdminIdentity = { id: string; email?: string | null };

function splitEnvList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

export function getConfiguredAdmins(): { userIds: string[]; emails: string[] } {
  return {
    userIds: splitEnvList(process.env.OWNER_USER_IDS),
    emails: splitEnvList(process.env.OWNER_EMAILS),
  };
}

/** 環境変数との照合（完全一致）。取り消しの有無は見ない */
export function getAdminKind(user: AdminIdentity): AdminKind | null {
  const { userIds, emails } = getConfiguredAdmins();
  if (user.email && emails.includes(user.email)) {
    return "existing_owner";
  }
  if (userIds.includes(user.id)) {
    return "granted_admin";
  }
  return null;
}

/**
 * 指定した user_id のうち、取り消し中のものを、取り消しの行の id とともに返す（user_id → 行の id）。
 * 返却行数の上限で結果が切れても取りこぼさないよう、見つかった人を除いて、該当なしになるまで問い合わせる。
 * @throws 読めなかったとき。安全側の扱いは呼び出し側が決める
 */
export async function fetchActiveRevocations(
  userIds: string[],
): Promise<Map<string, string>> {
  const revoked = new Map<string, string>();
  if (userIds.length === 0) {
    return revoked;
  }
  const supabase = await createServiceClient();
  for (let i = 0; i < userIds.length; i += DEFAULT_IN_CHUNK_SIZE) {
    // DB は小文字で返す。書き方が違うと除外できず、終わらなくなる
    let remaining = userIds
      .slice(i, i + DEFAULT_IN_CHUNK_SIZE)
      .map((id) => id.toLowerCase());
    while (remaining.length > 0) {
      const { data, error } = await supabase
        .from("admin_permission_revocations")
        .select("id, user_id")
        .in("user_id", remaining)
        .is("restored_at", null);
      if (error) {
        throw error;
      }
      if (data.length === 0) {
        break;
      }
      for (const row of data) {
        revoked.set(row.user_id, row.id);
      }
      remaining = remaining.filter((id) => !revoked.has(id));
    }
  }
  return revoked;
}

/** エラー本文にはメールや ID が入りうるので、種類が分かる値だけを残す */
export function logAdminPermissionError(label: string, error: unknown): void {
  const { name, code, status } = (error ?? {}) as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
  };
  console.error(label, { name, code, status });
}

/**
 * 現在のユーザーが管理者（既存の経営者、または取り消されていない付与された管理者）かどうかを判定する。
 * 全ページのヘッダーから呼ばれるので例外を投げず、確かめられないときは false を返す。
 */
export async function isOwner(): Promise<boolean> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return false;
    }

    const kind = getAdminKind(user);
    if (kind !== "granted_admin") {
      return kind === "existing_owner";
    }
    const revoked = await fetchActiveRevocations([user.id]);
    return !revoked.has(user.id);
  } catch (error) {
    logAdminPermissionError("isOwner:", error);
    return false;
  }
}

/**
 * 経営者権限チェック（エラーをthrowする版）
 * @throws Error 経営者でない場合
 */
export async function requireOwner(): Promise<void> {
  const owner = await isOwner();
  if (!owner) {
    throw new Error("経営者権限が必要です");
  }
}

/** 現在のユーザーが既存の経営者ならその ID を返す。違うとき、確かめられないときは null */
export async function getExistingOwnerId(): Promise<string | null> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    return user && getAdminKind(user) === "existing_owner" ? user.id : null;
  } catch (error) {
    logAdminPermissionError("getExistingOwnerId:", error);
    return null;
  }
}

/**
 * Auth からユーザーを取得する。存在しないときは null。
 * @throws ユーザーなし以外の理由で取得できなかったとき
 */
export async function fetchAuthUser(
  userId: string,
): Promise<{ id: string; email: string | null } | null> {
  const supabase = await createServiceClient();
  const { data, error } = await supabase.auth.admin.getUserById(userId);
  if (error) {
    if (error.code === "user_not_found") {
      return null;
    }
    throw error;
  }
  return data.user
    ? { id: data.user.id, email: data.user.email ?? null }
    : null;
}

/**
 * 指定ユーザーを削除・停止から保護するか。既存の経営者と、取り消されていない付与された管理者を保護する。
 * 確かめられないときは保護する。
 */
export async function isUserIdOwner(userId: string): Promise<boolean> {
  try {
    const user = await fetchAuthUser(userId);
    if (!user) {
      return false;
    }
    const kind = getAdminKind(user);
    if (kind !== "granted_admin") {
      return kind === "existing_owner";
    }
    const revoked = await fetchActiveRevocations([user.id]);
    return !revoked.has(user.id);
  } catch (error) {
    logAdminPermissionError("isUserIdOwner:", error);
    return true;
  }
}

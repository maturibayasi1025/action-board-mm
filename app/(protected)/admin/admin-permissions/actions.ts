"use server";

import {
  type AdminPermissionResult,
  type AdminPermissionRow,
  fetchAdminPermissions,
  restoreAdminPermission,
  revokeAdminPermission,
} from "@/lib/services/admin-permissions";
import {
  getExistingOwnerId,
  logAdminPermissionError,
} from "@/lib/utils/isOwner";
import { revalidatePath } from "next/cache";

const NOT_ALLOWED = {
  success: false,
  error: "既存の経営者だけが操作できます",
} as const;

export async function listAdminPermissions(): Promise<
  | { success: true; admins: AdminPermissionRow[] }
  | { success: false; error: string }
> {
  if (!(await getExistingOwnerId())) {
    return NOT_ALLOWED;
  }
  try {
    return { success: true, admins: await fetchAdminPermissions() };
  } catch (error) {
    logAdminPermissionError("listAdminPermissions:", error);
    return { success: false, error: "管理者の一覧を取得できませんでした" };
  }
}

export async function revokeAdmin(
  targetUserId: string,
): Promise<AdminPermissionResult> {
  const operatorId = await getExistingOwnerId();
  if (!operatorId) {
    return NOT_ALLOWED;
  }
  try {
    const result = await revokeAdminPermission(operatorId, targetUserId);
    revalidatePath("/admin/admin-permissions");
    return result;
  } catch (error) {
    logAdminPermissionError("revokeAdmin:", error);
    return { success: false, error: "権限を取り消せませんでした" };
  }
}

export async function restoreAdmin(
  targetUserId: string,
  revocationId: string,
): Promise<AdminPermissionResult> {
  const operatorId = await getExistingOwnerId();
  if (!operatorId) {
    return NOT_ALLOWED;
  }
  try {
    const result = await restoreAdminPermission(
      operatorId,
      targetUserId,
      revocationId,
    );
    revalidatePath("/admin/admin-permissions");
    return result;
  } catch (error) {
    logAdminPermissionError("restoreAdmin:", error);
    return { success: false, error: "権限を再付与できませんでした" };
  }
}

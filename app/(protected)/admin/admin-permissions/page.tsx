import { listAdminPermissions } from "@/app/(protected)/admin/admin-permissions/actions";
import { AdminPermissionButton } from "@/components/admin/admin-permission-button";
import { Badge } from "@/components/ui/badge";
import { getExistingOwnerId } from "@/lib/utils/isOwner";
import { redirect } from "next/navigation";

export const runtime = "edge";

const KIND_LABELS = {
  existing_owner: "既存の経営者",
  granted_admin: "付与された管理者",
} as const;

const STATUS_BADGES = {
  active: { label: "有効", variant: "secondary" },
  revoked: { label: "取り消し済み", variant: "destructive" },
  not_found: { label: "アカウントなし", variant: "outline" },
  id_mismatch: { label: "設定値の不一致", variant: "outline" },
} as const;

export default async function AdminPermissionsPage() {
  if (!(await getExistingOwnerId())) {
    redirect("/");
  }

  const result = await listAdminPermissions();
  if (!result.success) {
    return (
      <div className="container mx-auto py-8 px-4">
        <p className="text-destructive">{result.error}</p>
      </div>
    );
  }

  return (
    <div className="container mx-auto py-8 px-4">
      <div className="max-w-4xl mx-auto space-y-8">
        <div>
          <h1 className="text-3xl font-bold mb-2">管理者権限</h1>
          <p className="text-muted-foreground">
            付与された管理者の権限を取り消し、再付与できます。取り消すと、その人は次の操作から管理画面を使えなくなります。既存の経営者の権限は変更できません。
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            MCP の権限は対象外です。ここで取り消しても、MCP
            からのアクセスは止まりません。
          </p>
        </div>

        <div className="rounded-lg border border-border overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm text-left">
            <thead className="bg-muted/50 border-b border-border">
              <tr>
                {["名前", "メール", "区分", "状態"].map((label) => (
                  <th key={label} className="px-4 py-2 font-medium" scope="col">
                    {label}
                  </th>
                ))}
                <th className="px-4 py-2 font-medium text-right" scope="col">
                  操作
                </th>
              </tr>
            </thead>
            <tbody>
              {result.admins.map((admin) => {
                const status = STATUS_BADGES[admin.status];
                const isLinkedToAccount =
                  admin.status === "active" || admin.status === "revoked";
                return (
                  <tr
                    key={admin.key}
                    className="border-b border-border last:border-0"
                  >
                    <td className="px-4 py-2.5 font-medium">
                      {admin.name ?? "（名前なし）"}
                      {!isLinkedToAccount && (
                        <p className="text-xs font-normal text-muted-foreground break-all">
                          設定値: {admin.key}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {admin.email ?? "—"}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      {KIND_LABELS[admin.kind]}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {admin.kind === "granted_admin" && isLinkedToAccount ? (
                        <AdminPermissionButton
                          userId={admin.key}
                          userName={admin.name ?? admin.email ?? "このユーザー"}
                          isRevoked={admin.status === "revoked"}
                        />
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

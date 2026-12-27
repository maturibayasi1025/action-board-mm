"use client";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  restoreAdmin,
  revokeAdmin,
} from "@/lib/actions/admin/admin-permissions";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

type Props = {
  userId: string;
  userName: string;
  /** 取り消し中なら、その取り消しの行の id */
  revocationId: string | null;
};

const REVOKE = {
  label: "取り消し",
  title: "管理者権限を取り消しますか？",
  describe: (name: string) =>
    `「${name}」は次の操作から管理画面を使えなくなります。通常のログインと投稿はこれまでどおり使えます。あとから再付与できます。`,
  submit: "取り消す",
  done: "管理者権限を取り消しました",
  variant: "destructive",
} as const;

const RESTORE = {
  label: "再付与",
  title: "管理者権限を再付与しますか？",
  describe: (name: string) =>
    `「${name}」が再び管理画面を使えるようになります。`,
  submit: "再付与する",
  done: "管理者権限を再付与しました",
  variant: "default",
} as const;

export function AdminPermissionButton({
  userId,
  userName,
  revocationId,
}: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  // 確認中に一覧が更新されても、確認画面を開いたときに見た取り消しだけを対象にする
  const [confirmingId, setConfirmingId] = useState(revocationId);
  const operation = confirmingId ? RESTORE : REVOKE;
  const label = (revocationId ? RESTORE : REVOKE).label;

  function openDialog() {
    setConfirmingId(revocationId);
    setOpen(true);
  }

  function confirm() {
    startTransition(async () => {
      const result = confirmingId
        ? await restoreAdmin(userId, confirmingId)
        : await revokeAdmin(userId);
      if (result.success) {
        toast.success(operation.done);
      } else {
        toast.error(result.error);
      }
      setOpen(false);
      router.refresh();
    });
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`${userName}の管理者権限を${label}`}
        onClick={openDialog}
        disabled={isPending}
      >
        {label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{operation.title}</DialogTitle>
            <DialogDescription>
              {operation.describe(userName)}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
              disabled={isPending}
            >
              キャンセル
            </Button>
            <Button
              type="button"
              variant={operation.variant}
              onClick={confirm}
              disabled={isPending}
            >
              {isPending ? "処理中…" : operation.submit}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

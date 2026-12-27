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
  isRevoked: boolean;
};

const REVOKE = {
  label: "取り消し",
  title: "管理者権限を取り消しますか？",
  describe: (name: string) =>
    `「${name}」は次の操作から管理画面を使えなくなります。通常のログインと投稿はこれまでどおり使えます。あとから再付与できます。`,
  submit: "取り消す",
  done: "管理者権限を取り消しました",
  variant: "destructive",
  run: revokeAdmin,
} as const;

const RESTORE = {
  label: "再付与",
  title: "管理者権限を再付与しますか？",
  describe: (name: string) =>
    `「${name}」が再び管理画面を使えるようになります。`,
  submit: "再付与する",
  done: "管理者権限を再付与しました",
  variant: "default",
  run: restoreAdmin,
} as const;

export function AdminPermissionButton({ userId, userName, isRevoked }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const operation = isRevoked ? RESTORE : REVOKE;

  function confirm() {
    startTransition(async () => {
      const result = await operation.run(userId);
      if (result.success) {
        toast.success(operation.done);
        setOpen(false);
        router.refresh();
      } else {
        toast.error(result.error);
      }
    });
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`${userName}の管理者権限を${operation.label}`}
        onClick={() => setOpen(true)}
        disabled={isPending}
      >
        {operation.label}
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

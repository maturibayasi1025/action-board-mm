import { AdminPermissionButton } from "@/components/admin/admin-permission-button";
import {
  restoreAdmin,
  revokeAdmin,
} from "@/lib/actions/admin/admin-permissions";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";

const refresh = jest.fn();
// 共通モックには、ダイアログの閉じるアイコンがない
jest.mock("lucide-react", () => ({ X: () => null }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("@/lib/actions/admin/admin-permissions", () => ({
  restoreAdmin: jest.fn(),
  revokeAdmin: jest.fn(),
}));

const button = (revocationId: string | null) => (
  <AdminPermissionButton
    userId="user-1"
    userName="対象の人"
    revocationId={revocationId}
  />
);
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => jest.clearAllMocks());

it("確認中に一覧が更新されて別の取り消しに変わっても、確認した取り消しだけを再付与の対象にし、失敗したら確認画面を閉じる", async () => {
  jest
    .mocked(restoreAdmin)
    .mockResolvedValue({ success: false, error: "確認し直してください" });
  const { rerender } = render(button("row-1"));
  click("対象の人の管理者権限を再付与");
  rerender(button("row-2"));
  click("再付与する");

  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("確認し直してください"),
  );
  expect(restoreAdmin).toHaveBeenCalledWith("user-1", "row-1");
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(refresh).toHaveBeenCalled();

  // 開き直すと、更新後の取り消しが対象になる
  click("対象の人の管理者権限を再付与");
  click("再付与する");
  await waitFor(() =>
    expect(restoreAdmin).toHaveBeenLastCalledWith("user-1", "row-2"),
  );
});

it("再付与の確認中に権限が戻っても、取り消しの操作に変わらない", async () => {
  jest
    .mocked(restoreAdmin)
    .mockResolvedValue({ success: false, error: "確認し直してください" });
  const { rerender } = render(button("row-1"));
  click("対象の人の管理者権限を再付与");
  rerender(button(null));
  click("再付与する");
  await waitFor(() =>
    expect(restoreAdmin).toHaveBeenCalledWith("user-1", "row-1"),
  );
  expect(revokeAdmin).not.toHaveBeenCalled();
});

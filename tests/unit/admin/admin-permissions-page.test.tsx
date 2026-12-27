import AdminPermissionsPage from "@/app/(protected)/admin/admin-permissions/page";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { render, screen, within } from "@testing-library/react";
import {
  type FakeAdminState,
  fakeServiceClient,
  fakeSessionClient,
  newFakeAdminState,
} from "./fake-admin-supabase";

jest.mock("@/lib/supabase/server", () => ({
  createClient: jest.fn(),
  createServiceClient: jest.fn(),
}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  // 本物と同じく、例外でその場の処理を止める
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

const OWNER = {
  id: "eeeeeeee-0000-4000-8000-000000000001",
  email: "owner@example.com",
};
const GRANTED = {
  id: "eeeeeeee-0000-4000-8000-000000000002",
  email: "granted@example.com",
};
const REVOKED = {
  id: "eeeeeeee-0000-4000-8000-000000000003",
  email: "revoked@example.com",
};
const UPPERCASE = {
  id: "eeeeeeee-0000-4000-8000-000000000004",
  email: "uppercase@example.com",
};
const DELETED_ID = "eeeeeeee-0000-4000-8000-000000000005";

const originalEnv = process.env;
let state: FakeAdminState;

beforeEach(() => {
  process.env = {
    ...originalEnv,
    OWNER_EMAILS: OWNER.email,
    OWNER_USER_IDS: [
      GRANTED.id,
      REVOKED.id,
      UPPERCASE.id.toUpperCase(),
      DELETED_ID,
    ].join(","),
  };
  state = newFakeAdminState({
    authUsers: [OWNER, GRANTED, REVOKED, UPPERCASE],
    revocations: [
      { id: "row-revoked", user_id: REVOKED.id, restored_at: null },
    ],
  });
  jest
    .mocked(createClient)
    .mockImplementation(async () => fakeSessionClient(state));
  jest
    .mocked(createServiceClient)
    .mockReset()
    .mockImplementation(async () => fakeServiceClient(state));
});

afterEach(() => {
  process.env = originalEnv;
});

describe("/admin/admin-permissions", () => {
  it.each([
    ["付与された管理者", GRANTED],
    ["取り消された人", REVOKED],
    ["未ログインの人", null],
  ])("%sが直接開くと、一覧を読まずにトップへ戻る", async (_label, user) => {
    state.currentUser = user;
    await expect(AdminPermissionsPage()).rejects.toThrow("redirect:/");
    expect(createServiceClient).not.toHaveBeenCalled();
  });

  it("既存の経営者は開けて、権限につながっていない設定値も分かる", async () => {
    state.currentUser = OWNER;
    render(await AdminPermissionsPage());

    expect(
      screen.getByRole("heading", { name: "管理者権限" }),
    ).toBeInTheDocument();
    const [, ...rows] = screen.getAllByRole("row");
    const summary = rows.map((row) => ({
      text: row.textContent,
      buttons: within(row)
        .queryAllByRole("button")
        .map((button) => button.textContent),
    }));
    expect(summary).toEqual([
      {
        text: expect.stringMatching(`${OWNER.email}既存の経営者有効`),
        buttons: [],
      },
      {
        text: expect.stringMatching(`${GRANTED.email}付与された管理者有効`),
        buttons: ["取り消し"],
      },
      {
        text: expect.stringMatching(
          `${REVOKED.email}付与された管理者取り消し済み`,
        ),
        buttons: ["再付与"],
      },
      {
        text: expect.stringMatching(
          `設定値: ${UPPERCASE.id.toUpperCase()}${UPPERCASE.email}付与された管理者設定値の不一致`,
        ),
        buttons: [],
      },
      {
        text: expect.stringMatching(
          `設定値: ${DELETED_ID}—付与された管理者アカウントなし`,
        ),
        buttons: [],
      },
    ]);
  });
});

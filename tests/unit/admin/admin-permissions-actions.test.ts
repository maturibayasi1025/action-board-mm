/**
 * @jest-environment node
 */
import {
  listAdminPermissions,
  restoreAdmin,
  revokeAdmin,
} from "@/app/(protected)/admin/admin-permissions/actions";
import { createClient, createServiceClient } from "@/lib/supabase/server";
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

const OWNER = {
  id: "bbbbbbbb-0000-4000-8000-000000000001",
  email: "owner@example.com",
};
const OWNER_IN_BOTH = {
  id: "bbbbbbbb-0000-4000-8000-000000000002",
  email: "owner-both@example.com",
};
const GRANTED = {
  id: "bbbbbbbb-0000-4000-8000-000000000003",
  email: "granted@example.com",
};
const REVOKED = {
  id: "bbbbbbbb-0000-4000-8000-000000000004",
  email: "revoked@example.com",
};
const MEMBER = {
  id: "bbbbbbbb-0000-4000-8000-000000000005",
  email: "member@example.com",
};
const DELETED_ID = "bbbbbbbb-0000-4000-8000-000000000006";

const originalEnv = process.env;
let state: FakeAdminState;

beforeEach(() => {
  process.env = {
    ...originalEnv,
    OWNER_EMAILS: `${OWNER.email},${OWNER_IN_BOTH.email}, ,unregistered@example.com`,
    OWNER_USER_IDS: `${OWNER_IN_BOTH.id},${GRANTED.id},,${REVOKED.id},${DELETED_ID},not-a-uuid`,
  };
  state = newFakeAdminState({
    currentUser: OWNER,
    authUsers: [OWNER, OWNER_IN_BOTH, GRANTED, REVOKED, MEMBER],
    revocations: [{ user_id: REVOKED.id, restored_at: null }],
    profiles: [
      { id: OWNER.id, name: "経営者" },
      { id: OWNER_IN_BOTH.id, name: "両方に載る経営者" },
      { id: GRANTED.id, name: "付与された人" },
      { id: REVOKED.id, name: "取り消された人" },
    ],
  });
  jest
    .mocked(createClient)
    .mockImplementation(async () => fakeSessionClient(state));
  jest
    .mocked(createServiceClient)
    .mockReset()
    .mockImplementation(async () => fakeServiceClient(state));
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
});

const rejected = (error: string) => ({ success: false, error });

describe("操作者の確認", () => {
  it.each([
    ["未ログイン", null],
    ["一般ユーザー", MEMBER],
    ["付与された管理者", GRANTED],
    ["取り消された人", REVOKED],
  ])("%sは、一覧・取り消し・再付与のどれも拒否される", async (_label, user) => {
    state.currentUser = user;
    const before = structuredClone(state.revocations);
    const denied = rejected("既存の経営者だけが操作できます");

    expect(await listAdminPermissions()).toEqual(denied);
    expect(await revokeAdmin(GRANTED.id)).toEqual(denied);
    expect(await restoreAdmin(REVOKED.id)).toEqual(denied);
    expect(createServiceClient).not.toHaveBeenCalled();
    expect(state.revocations).toEqual(before);
  });

  it("操作者を確かめられないときは拒否される", async () => {
    jest.mocked(createClient).mockRejectedValue(new Error("auth down"));
    expect(await revokeAdmin(GRANTED.id)).toEqual(
      rejected("既存の経営者だけが操作できます"),
    );
  });
});

describe("対象の確認", () => {
  it.each([
    ["自分自身", OWNER.id, "自分自身の権限は変更できません"],
    [
      "既存の経営者（両方の環境変数に載る人）",
      OWNER_IN_BOTH.id,
      "既存の経営者の権限は変更できません",
    ],
    [
      "OWNER_USER_IDS にいない人",
      MEMBER.id,
      "付与された管理者ではないため変更できません",
    ],
    ["アカウントがない人", DELETED_ID, "対象のユーザーが見つかりません"],
    ["user_id でない値", GRANTED.email, "対象のユーザーが正しくありません"],
  ])("%sは取り消しも再付与もできない", async (_label, targetId, error) => {
    const before = structuredClone(state.revocations);
    expect(await revokeAdmin(targetId)).toEqual(rejected(error));
    expect(await restoreAdmin(targetId)).toEqual(rejected(error));
    expect(state.revocations).toEqual(before);
  });

  it("OWNER_USER_IDS から外れた人は、取り消し中でも再付与できない", async () => {
    process.env.OWNER_USER_IDS = GRANTED.id;
    expect(await restoreAdmin(REVOKED.id)).toEqual(
      rejected("付与された管理者ではないため変更できません"),
    );
    expect(state.revocations[0].restored_at).toBeNull();
  });
});

describe("取得や保存の失敗", () => {
  it("DB が失敗したときは、一覧・取り消し・再付与のどれも失敗を返す", async () => {
    state.dbError = { code: "42501", message: "permission denied" };
    expect(await listAdminPermissions()).toEqual(
      rejected("管理者の一覧を取得できませんでした"),
    );
    expect(await revokeAdmin(GRANTED.id)).toEqual(
      rejected("権限を取り消せませんでした"),
    );
    expect(await restoreAdmin(REVOKED.id)).toEqual(
      rejected("権限を再付与できませんでした"),
    );
  });

  it("Auth で対象を確かめられないときは、取り消しも再付与もしない", async () => {
    state.authError = { message: "timeout", status: 503 };
    const before = structuredClone(state.revocations);
    expect((await revokeAdmin(GRANTED.id)).success).toBe(false);
    expect((await restoreAdmin(REVOKED.id)).success).toBe(false);
    expect(state.revocations).toEqual(before);
  });
});

it("一覧は判定と同じ区分で、両方に載る人を1行にまとめ、空の要素を無視する", async () => {
  // 既存の経営者は、取り消し行があっても有効のまま
  state.revocations.push({ user_id: OWNER_IN_BOTH.id, restored_at: null });

  const result = await listAdminPermissions();
  if (!result.success) throw new Error(result.error);

  expect(result.admins).toEqual([
    {
      key: OWNER.id,
      name: "経営者",
      email: OWNER.email,
      kind: "existing_owner",
      status: "active",
    },
    {
      key: OWNER_IN_BOTH.id,
      name: "両方に載る経営者",
      email: OWNER_IN_BOTH.email,
      kind: "existing_owner",
      status: "active",
    },
    {
      key: GRANTED.id,
      name: "付与された人",
      email: GRANTED.email,
      kind: "granted_admin",
      status: "active",
    },
    {
      key: REVOKED.id,
      name: "取り消された人",
      email: REVOKED.email,
      kind: "granted_admin",
      status: "revoked",
    },
    {
      key: "unregistered@example.com",
      name: null,
      email: "unregistered@example.com",
      kind: "existing_owner",
      status: "not_found",
    },
    {
      key: DELETED_ID,
      name: null,
      email: null,
      kind: "granted_admin",
      status: "not_found",
    },
    {
      key: "not-a-uuid",
      name: null,
      email: null,
      kind: "granted_admin",
      status: "not_found",
    },
  ]);
});

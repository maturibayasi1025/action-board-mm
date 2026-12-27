import { createClient, createServiceClient } from "@/lib/supabase/server";
import { isOwner, isUserIdOwner, requireOwner } from "@/lib/utils/isOwner";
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

const OWNER = {
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  email: "owner@example.com",
};
const OWNER_IN_BOTH = {
  id: "aaaaaaaa-0000-4000-8000-000000000002",
  email: "owner-both@example.com",
};
const GRANTED = {
  id: "aaaaaaaa-0000-4000-8000-000000000003",
  email: "granted@example.com",
};
const MEMBER = {
  id: "aaaaaaaa-0000-4000-8000-000000000004",
  email: "member@example.com",
};

const DB_ERRORS = [
  [
    "テーブルがない",
    { code: "PGRST205", message: "Could not find the table", status: 404 },
  ],
  ["権限がない", { code: "42501", message: "permission denied", status: 403 }],
  ["その他の失敗", { code: "", message: "TypeError: fetch failed" }],
] as const;

const originalEnv = process.env;
let state: FakeAdminState;
let consoleError: jest.SpyInstance;

const active = (user_id: string) => ({ user_id, restored_at: null });

beforeEach(() => {
  process.env = {
    ...originalEnv,
    OWNER_EMAILS: ` ${OWNER.email}, ,${OWNER_IN_BOTH.email},`,
    OWNER_USER_IDS: `,${GRANTED.id} , ${OWNER_IN_BOTH.id}`,
  };
  state = newFakeAdminState({
    authUsers: [OWNER, OWNER_IN_BOTH, GRANTED, MEMBER],
  });
  jest
    .mocked(createClient)
    .mockReset()
    .mockImplementation(async () => fakeSessionClient(state));
  jest
    .mocked(createServiceClient)
    .mockReset()
    .mockImplementation(async () => fakeServiceClient(state));
  consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.env = originalEnv;
  consoleError.mockRestore();
});

function expectLogWithoutIdentity() {
  expect(consoleError).toHaveBeenCalled();
  const logged = JSON.stringify(consoleError.mock.calls);
  expect(logged).not.toContain(GRANTED.id);
  expect(logged).not.toContain(GRANTED.email);
}

describe("isOwner", () => {
  it("OWNER_EMAILS に一致する人は、DB を読まずに true", async () => {
    state.currentUser = OWNER;
    expect(await isOwner()).toBe(true);
    expect(createServiceClient).not.toHaveBeenCalled();
  });

  it("両方の環境変数に載る人は、取り消し行があっても true", async () => {
    state.currentUser = OWNER_IN_BOTH;
    state.revocations = [active(OWNER_IN_BOTH.id)];
    expect(await isOwner()).toBe(true);
    expect(createServiceClient).not.toHaveBeenCalled();
  });

  it("OWNER_USER_IDS だけに載る人は、取り消し中の間だけ拒否される", async () => {
    state.currentUser = GRANTED;
    expect(await isOwner()).toBe(true);
    await expect(requireOwner()).resolves.toBeUndefined();

    state.revocations = [active(GRANTED.id)];
    expect(await isOwner()).toBe(false);
    await expect(requireOwner()).rejects.toThrow("経営者権限が必要です");

    state.revocations = [
      { user_id: GRANTED.id, restored_at: "2026-12-01T00:00:00Z" },
    ];
    expect(await isOwner()).toBe(true);
    await expect(requireOwner()).resolves.toBeUndefined();
  });

  it("他の人の取り消しには影響されない", async () => {
    state.currentUser = GRANTED;
    state.revocations = [active(MEMBER.id)];
    expect(await isOwner()).toBe(true);
  });

  it("取り消された人は、メールを変えても false のまま", async () => {
    state.revocations = [{ ...active(GRANTED.id), email: GRANTED.email }];
    state.currentUser = { ...GRANTED, email: "changed@example.com" };
    expect(await isOwner()).toBe(false);
  });

  it.each(DB_ERRORS)(
    "%sときは、例外を投げずに false を返し、ログに ID とメールを出さない",
    async (_label, dbError) => {
      state.currentUser = GRANTED;
      state.dbError = {
        ...dbError,
        message: `${dbError.message}: ${GRANTED.id} ${GRANTED.email}`,
      };
      expect(await isOwner()).toBe(false);
      expectLogWithoutIdentity();
    },
  );

  it("クライアントを作れないときも、例外を投げずに false", async () => {
    state.currentUser = GRANTED;
    jest.mocked(createServiceClient).mockRejectedValue(new Error("no env"));
    expect(await isOwner()).toBe(false);

    jest.mocked(createClient).mockRejectedValue(new Error("no env"));
    expect(await isOwner()).toBe(false);
  });

  it.each([
    ["どちらの環境変数にもいない人", MEMBER],
    ["未ログイン", null],
    [
      "メールの大文字・小文字が違う人",
      { ...OWNER, email: "Owner@example.com" },
    ],
    ["メールも ID も空の要素とは一致しない人", { id: "", email: "" }],
  ])("%sは、DB を読まずに false", async (_label, user) => {
    state.currentUser = user;
    expect(await isOwner()).toBe(false);
    expect(createServiceClient).not.toHaveBeenCalled();
  });
});

describe("isUserIdOwner", () => {
  it("既存の経営者は、取り消し行があっても保護する", async () => {
    state.revocations = [active(OWNER.id), active(OWNER_IN_BOTH.id)];
    expect(await isUserIdOwner(OWNER.id)).toBe(true);
    expect(await isUserIdOwner(OWNER_IN_BOTH.id)).toBe(true);
  });

  it("付与された管理者は、取り消し中の間だけ保護しない", async () => {
    expect(await isUserIdOwner(GRANTED.id)).toBe(true);
    state.revocations = [active(GRANTED.id)];
    expect(await isUserIdOwner(GRANTED.id)).toBe(false);
  });

  it("ID を大文字で渡しても、付与された管理者の保護を外せない", async () => {
    expect(await isUserIdOwner(GRANTED.id.toUpperCase())).toBe(true);
  });

  it("一般ユーザーと、存在しないユーザーは保護しない", async () => {
    expect(await isUserIdOwner(MEMBER.id)).toBe(false);
    expect(await isUserIdOwner("aaaaaaaa-0000-4000-8000-00000000dead")).toBe(
      false,
    );
  });

  it.each(DB_ERRORS)("%sときは保護する", async (_label, dbError) => {
    state.dbError = dbError;
    state.revocations = [active(GRANTED.id)];
    expect(await isUserIdOwner(GRANTED.id)).toBe(true);
  });

  it("Auth の取得が一時的に失敗したときは保護する", async () => {
    state.authError = { message: `timeout ${GRANTED.id}`, status: 503 };
    expect(await isUserIdOwner(GRANTED.id)).toBe(true);
    expect(await isUserIdOwner(MEMBER.id)).toBe(true);
    expectLogWithoutIdentity();
  });
});

import {
  createClient,
  createServiceClient,
  getCurrentUserSafe,
} from "@/lib/supabase/server";
import {
  type FakeAdminState,
  fakeServiceClient,
  fakeSessionClient,
  newFakeAdminState,
} from "@/tests/unit/admin/fake-admin-supabase";
import type { User } from "@supabase/supabase-js";
import { render, screen } from "@testing-library/react";
import HeaderAuth from "./header-auth";

jest.mock("@/lib/supabase/server", () => ({
  createClient: jest.fn(),
  createServiceClient: jest.fn(),
  getCurrentUserSafe: jest.fn(),
}));
jest.mock("@/components/my-avatar", () => () => <div />);
jest.mock("@/lib/actions", () => ({ signOutAction: jest.fn() }));
// 開いた状態のメニューの中身を確かめるため、そのまま描画する
jest.mock("./ui/dropdown-menu", () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  return {
    DropdownMenu: Passthrough,
    DropdownMenuContent: Passthrough,
    DropdownMenuGroup: Passthrough,
    DropdownMenuItem: Passthrough,
    DropdownMenuSeparator: () => null,
    DropdownMenuTrigger: Passthrough,
  };
});

const OWNER = {
  id: "cccccccc-0000-4000-8000-000000000001",
  email: "owner@example.com",
};
const GRANTED = {
  id: "cccccccc-0000-4000-8000-000000000002",
  email: "granted@example.com",
};
const MEMBER = {
  id: "cccccccc-0000-4000-8000-000000000003",
  email: "member@example.com",
};

const originalEnv = process.env;
let state: FakeAdminState;

beforeEach(() => {
  process.env = {
    ...originalEnv,
    OWNER_EMAILS: OWNER.email,
    OWNER_USER_IDS: GRANTED.id,
  };
  state = newFakeAdminState();
  jest
    .mocked(createClient)
    .mockImplementation(async () => fakeSessionClient(state));
  jest
    .mocked(createServiceClient)
    .mockImplementation(async () => fakeServiceClient(state));
  jest
    .mocked(getCurrentUserSafe)
    .mockImplementation(async () => state.currentUser as User | null);
});

afterEach(() => {
  process.env = originalEnv;
});

async function renderAdminLinks(user: { id: string; email: string }) {
  state.currentUser = user;
  render(await HeaderAuth());
  return screen
    .getAllByRole("link")
    .map((link) => link.getAttribute("href"))
    .filter((href) => href?.startsWith("/admin/"));
}

describe("ヘッダーの管理リンク", () => {
  it("既存の経営者には「管理者権限」を含む管理リンクが出る", async () => {
    const links = await renderAdminLinks(OWNER);
    expect(links).toContain("/admin/statistics");
    expect(links).toContain("/admin/admin-permissions");
  });

  it("付与された管理者には管理リンクが出るが、「管理者権限」は出ない", async () => {
    const links = await renderAdminLinks(GRANTED);
    expect(links).toContain("/admin/statistics");
    expect(links).not.toContain("/admin/admin-permissions");
  });

  it("取り消された人には管理リンクが1つも出ない", async () => {
    state.revocations = [{ user_id: GRANTED.id, restored_at: null }];
    expect(await renderAdminLinks(GRANTED)).toEqual([]);
  });

  it("一般ユーザーには管理リンクが1つも出ない", async () => {
    expect(await renderAdminLinks(MEMBER)).toEqual([]);
  });
});

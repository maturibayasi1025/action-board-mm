/** @jest-environment node */

import { submitSurveyResponse } from "@/app/(protected)/surveys/[id]/actions";
import { submitAwardResponse } from "@/app/(protected)/surveys/award/[id]/actions";
import { createClient } from "@/lib/supabase/server";

jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}));

jest.mock("@/lib/supabase/server", () => ({
  createClient: jest.fn(),
}));

const USER_ID = "9f3c0000-0000-4000-8000-000000000001";
const SURVEY_ID = "9f3c0000-0000-4000-8000-000000000002";
const QUESTION_ID = "9f3c0000-0000-4000-8000-000000000003";
const GRANT_ID = "9f3c0000-0000-4000-8000-000000000004";
const TOKEN = "fixture-grant-token-9f3c";
const ANSWER = "fixture-answer-9f3c";
const DIGEST_ERROR = "function digest(bytea, unknown) does not exist";

const endedSurvey = {
  id: SURVEY_ID,
  is_active: true,
  start_date: "2020-01-01T00:00:00.000Z",
  end_date: "2020-01-02T00:00:00.000Z",
};

function chain(load: () => { data: unknown; error: unknown }) {
  const self: Record<string, unknown> = {};
  const next = () => self;
  self.select = next;
  self.eq = next;
  self.order = next;
  self.range = next;
  self.single = () => Promise.resolve(load());
  self.maybeSingle = () => Promise.resolve(load());
  self.returns = () => Promise.resolve(load());
  return self;
}

function mockClient(
  table: "award_questions" | "enps_questions",
  question: unknown,
) {
  let questionPages = 0;
  return {
    auth: {
      getUser: async () => ({ data: { user: { id: USER_ID } }, error: null }),
    },
    from(name: string) {
      if (name === table) {
        return chain(() => {
          questionPages += 1;
          if (questionPages === 1) {
            return { data: [question], error: null };
          }
          return { data: [], error: null };
        });
      }
      if (name === "award_surveys" || name === "enps_surveys") {
        return chain(() => ({ data: endedSurvey, error: null }));
      }
      if (name === "survey_submit_throttle") {
        return chain(() => ({ data: null, error: null }));
      }
      throw new Error(`unexpected table ${name}`);
    },
    rpc: async () => ({
      data: null,
      error: {
        name: "PostgrestError",
        message: DIGEST_ERROR,
        code: "42883",
        details: "No function matches the given name and argument types.",
        hint: "You might need to add explicit type casts.",
      },
    }),
  };
}

function loggedText(calls: unknown[][]): string {
  return calls.map((args) => JSON.stringify(args)).join("\n");
}

describe("unexpected survey RPC errors", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("logs the award digest failure without the token, answer, or user id", async () => {
    jest.mocked(createClient).mockImplementation(async () => {
      return mockClient("award_questions", {
        id: QUESTION_ID,
        question_text: "fixture",
        question_type: "text",
        question_group: "team_value",
        display_order: 1,
        is_required: true,
        placeholder: null,
        help_text: null,
      }) as never;
    });
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});

    const result = await submitAwardResponse(
      SURVEY_ID,
      [{ question_id: QUESTION_ID, text_value: ANSWER }],
      { grantId: GRANT_ID, token: TOKEN },
    );

    expect(result).toEqual({
      ok: false,
      message: "回答の送信に失敗しました",
    });
    const text = loggedText(spy.mock.calls);
    expect(text).toContain(DIGEST_ERROR);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(ANSWER);
    expect(text).not.toContain(USER_ID);
  });

  it("logs the eNPS digest failure without the token, answer, or user id", async () => {
    jest.mocked(createClient).mockImplementation(async () => {
      return mockClient("enps_questions", {
        id: QUESTION_ID,
        question_text: "fixture",
        question_type: "text",
        display_order: 1,
        is_required: true,
        is_active: true,
        parent_question_id: null,
        created_at: "2020-01-01T00:00:00.000Z",
        updated_at: "2020-01-01T00:00:00.000Z",
      }) as never;
    });
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});

    const result = await submitSurveyResponse(
      SURVEY_ID,
      [{ question_id: QUESTION_ID, text_value: ANSWER }],
      { grantId: GRANT_ID, token: TOKEN },
    );

    expect(result).toEqual({
      ok: false,
      message: "回答の送信に失敗しました",
    });
    const text = loggedText(spy.mock.calls);
    expect(text).toContain(DIGEST_ERROR);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(ANSWER);
    expect(text).not.toContain(USER_ID);
  });
});

/** @jest-environment node */

import { submitSurveyResponse } from "@/app/(protected)/surveys/[id]/actions";
import { submitAwardResponse } from "@/app/(protected)/surveys/award/[id]/actions";
import { createClient } from "@/lib/supabase/server";
import * as Sentry from "@sentry/nextjs";

jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}));

jest.mock("@/lib/supabase/server", () => ({
  createClient: jest.fn(),
}));

jest.mock("@sentry/nextjs", () => ({
  captureMessage: jest.fn(),
}));

const USER_ID = "9f3c0000-0000-4000-8000-000000000001";
const SURVEY_ID = "9f3c0000-0000-4000-8000-000000000002";
const QUESTION_ID = "9f3c0000-0000-4000-8000-000000000003";
const GRANT_ID = "9f3c0000-0000-4000-8000-000000000004";
const TOKEN = "fixture-grant-token-9f3c";
const ANSWER = "fixture-answer-9f3c";
const DIGEST_ERROR = "function digest(bytea, unknown) does not exist";
const UNIQUE_DETAIL = `Key (survey_id, user_id, question_id)=(${SURVEY_ID}, ${USER_ID}, ${QUESTION_ID}) already exists.`;

type RpcError = {
  name: string;
  message: string;
  code: string;
  details: string | null;
  hint: string | null;
};

const digestError: RpcError = {
  name: "PostgrestError",
  message: DIGEST_ERROR,
  code: "42883",
  details: UNIQUE_DETAIL,
  hint: "You might need to add explicit type casts.",
};

const knownLateGrantError: RpcError = {
  name: "PostgrestError",
  message: "invalid late grant",
  code: "P0001",
  details: null,
  hint: null,
};

const DETAIL_MARKER = "fixture-detail-marker";
const HINT_MARKER = "fixture-hint-marker";
const messageWithUserId = `duplicate key value violates unique constraint "fixture_responses_survey_id_user_id_question_id_key" (${USER_ID})`;

const unexpectedMessageWithUserId: RpcError = {
  name: "PostgrestError",
  message: messageWithUserId,
  code: "23505",
  details: `${DETAIL_MARKER} ${UNIQUE_DETAIL}`,
  hint: HINT_MARKER,
};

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
  rpcError: RpcError = digestError,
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
      error: rpcError,
    }),
  };
}

function loggedText(calls: unknown[][]): string {
  return calls.map((args) => JSON.stringify(args)).join("\n");
}

async function sentryExtraText(): Promise<string> {
  await new Promise((resolve) => setImmediate(resolve));
  return JSON.stringify(jest.mocked(Sentry.captureMessage).mock.calls);
}

describe("unexpected survey RPC errors", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(Sentry.captureMessage).mockClear();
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
    expect(text).not.toContain("already exists");
    const sentryText = await sentryExtraText();
    expect(sentryText).toContain(DIGEST_ERROR);
    expect(sentryText).not.toContain(TOKEN);
    expect(sentryText).not.toContain(ANSWER);
    expect(sentryText).not.toContain(USER_ID);
    expect(sentryText).not.toContain("already exists");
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
    expect(text).not.toContain("already exists");
    const sentryText = await sentryExtraText();
    expect(sentryText).toContain(DIGEST_ERROR);
    expect(sentryText).not.toContain(TOKEN);
    expect(sentryText).not.toContain(ANSWER);
    expect(sentryText).not.toContain(USER_ID);
    expect(sentryText).not.toContain("already exists");
  });

  it.each([
    ["award", submitAwardResponse],
    ["eNPS", submitSurveyResponse],
  ] as const)(
    "keeps surveyId, userId, rowCount, code, and message for a known %s RPC error",
    async (kind, submit) => {
      const question =
        kind === "award"
          ? {
              id: QUESTION_ID,
              question_text: "fixture",
              question_type: "text",
              question_group: "team_value",
              display_order: 1,
              is_required: true,
              placeholder: null,
              help_text: null,
            }
          : {
              id: QUESTION_ID,
              question_text: "fixture",
              question_type: "text",
              display_order: 1,
              is_required: true,
              is_active: true,
              parent_question_id: null,
              created_at: "2020-01-01T00:00:00.000Z",
              updated_at: "2020-01-01T00:00:00.000Z",
            };
      const table = kind === "award" ? "award_questions" : "enps_questions";
      jest.mocked(createClient).mockImplementation(async () => {
        return mockClient(table, question, knownLateGrantError) as never;
      });
      const spy = jest.spyOn(console, "error").mockImplementation(() => {});

      const result = await submit(
        SURVEY_ID,
        [{ question_id: QUESTION_ID, text_value: ANSWER }],
        { grantId: GRANT_ID, token: TOKEN },
      );

      expect(result).toEqual({
        ok: false,
        message:
          "期限後回答のリンクが無効か、期限切れです。管理者に再発行を依頼してください。",
      });
      const text = loggedText(spy.mock.calls);
      expect(text).toContain(SURVEY_ID);
      expect(text).toContain(USER_ID);
      expect(text).toContain('"rowCount":1');
      expect(text).toContain('"code":"P0001"');
      expect(text).toContain("invalid late grant");
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(ANSWER);
      const sentryText = await sentryExtraText();
      expect(sentryText).toContain(USER_ID);
      expect(sentryText).toContain("invalid late grant");
      expect(sentryText).not.toContain(TOKEN);
      expect(sentryText).not.toContain(ANSWER);
    },
  );

  it.each([
    ["award", "award_questions", submitAwardResponse],
    ["eNPS", "enps_questions", submitSurveyResponse],
  ] as const)(
    "masks a user id inside an unexpected %s RPC message",
    async (kind, table, submit) => {
      const question =
        kind === "award"
          ? {
              id: QUESTION_ID,
              question_text: "fixture",
              question_type: "text",
              question_group: "team_value",
              display_order: 1,
              is_required: true,
              placeholder: null,
              help_text: null,
            }
          : {
              id: QUESTION_ID,
              question_text: "fixture",
              question_type: "text",
              display_order: 1,
              is_required: true,
              is_active: true,
              parent_question_id: null,
              created_at: "2020-01-01T00:00:00.000Z",
              updated_at: "2020-01-01T00:00:00.000Z",
            };
      jest.mocked(createClient).mockImplementation(async () => {
        return mockClient(
          table,
          question,
          unexpectedMessageWithUserId,
        ) as never;
      });
      const spy = jest.spyOn(console, "error").mockImplementation(() => {});

      const result = await submit(
        SURVEY_ID,
        [{ question_id: QUESTION_ID, text_value: ANSWER }],
        { grantId: GRANT_ID, token: TOKEN },
      );

      expect(result).toEqual({
        ok: false,
        message: "回答の送信に失敗しました",
      });
      const text = loggedText(spy.mock.calls);
      const sentryText = await sentryExtraText();
      for (const logged of [text, sentryText]) {
        expect(logged).toContain("[uuid]");
        expect(logged).not.toContain(USER_ID);
        expect(logged).not.toContain(TOKEN);
        expect(logged).not.toContain(ANSWER);
        expect(logged).not.toContain(DETAIL_MARKER);
        expect(logged).not.toContain(HINT_MARKER);
        expect(logged).not.toContain("already exists");
      }
    },
  );
});

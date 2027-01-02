// What a refused message leaves behind: a row an admin can read, and nothing in any conversation.
//
// The collection exists because a message row with a blocked status cannot be made safe: every
// reader in this tree builds its own where clause, so one forgotten filter would put a refused
// message in somebody's inbox. These cases pin the write, its retention, and the one reader.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    chat_moderation_blocks: {
      create: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
  },
}));

import prisma from "@packages/libs/prisma";
import { blockExpiry, writeModerationBlock, MODERATION_RETENTION_DAYS } from "../../apps/chatting-service/src/moderation-blocks";
import { getModerationBlocks } from "../../apps/admin-service/src/controllers/admin/moderation-blocks";

const create = prisma.chat_moderation_blocks.create as unknown as jest.Mock;
const findMany = prisma.chat_moderation_blocks.findMany as unknown as jest.Mock;
const count = prisma.chat_moderation_blocks.count as unknown as jest.Mock;

const verdict = {
  allowed: false as const,
  layer: "contact" as const,
  ruleId: "contact:phone",
  rulesetVersion: "chat-guard/v1",
  reason: "Phone numbers can't be sent in chat.",
  matchedSpan: "01012345678",
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  create.mockResolvedValue({});
  findMany.mockResolvedValue([]);
  count.mockResolvedValue(0);
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("a refused message is recorded for review", () => {
  it("stores the raw text, the rule and the layer, with a 90-day expiry", async () => {
    const at = new Date("2027-01-02T00:00:00.000Z");

    const result = await writeModerationBlock(
      {
        conversationId: "conv-1",
        senderId: "user-1",
        senderType: "user",
        clientMessageId: "client-1",
        rawContent: "كلمني على 01012345678",
        verdict,
      },
      at,
    );

    expect(result.written).toBe(true);
    const data = create.mock.calls[0][0].data;
    expect(data.layer).toBe("contact");
    expect(data.ruleId).toBe("contact:phone");
    expect(data.rulesetVersion).toBe("chat-guard/v1");
    // The original sentence, not a hash: reviewing a false positive needs the words.
    expect(data.rawContent).toBe("كلمني على 01012345678");
    expect(data.expiresAt).toEqual(blockExpiry(at));
    expect(data.createdAt).toEqual(at);
  });

  it("keeps the evidence 90 days from the write", () => {
    const at = new Date("2027-01-02T00:00:00.000Z");
    const days = (blockExpiry(at).getTime() - at.getTime()) / (24 * 60 * 60 * 1000);
    expect(days).toBe(MODERATION_RETENTION_DAYS);
  });

  it("does not turn a storage failure into an error the sender sees", async () => {
    create.mockRejectedValue(new Error("write failed"));

    const result = await writeModerationBlock({ rawContent: "x", verdict });

    // The message is refused either way; a failed record is logged, not thrown.
    expect(result.written).toBe(false);
  });
});

describe("the admin list reads the collection and nothing else", () => {
  const request = (query: Record<string, string> = {}) => ({ query }) as any;

  it("filters by layer and pages newest first", async () => {
    const res = makeRes();
    count.mockResolvedValue(45);

    await getModerationBlocks(request({ layer: "abuse", page: "2", limit: "20" }), res, jest.fn());

    const args = findMany.mock.calls[0][0];
    expect(args.where).toEqual({ layer: "abuse" });
    expect(args.orderBy).toEqual({ createdAt: "desc" });
    expect(args.skip).toBe(20);
    expect(args.take).toBe(20);
    expect(res.json.mock.calls[0][0].data.pagination).toMatchObject({
      currentPage: 2,
      totalPages: 3,
      totalItems: 45,
    });
  });

  it("refuses a layer it does not know, rather than answering an empty list", async () => {
    const res = makeRes();

    await getModerationBlocks(request({ layer: "spam" }), res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("returns the raw text an operator has to read to judge a false positive", async () => {
    const res = makeRes();
    findMany.mockResolvedValue([{ rawContent: "كلمني على 01012345678", ruleId: "contact:phone" }]);

    await getModerationBlocks(request(), res, jest.fn());

    expect(res.json.mock.calls[0][0].data.blocks[0].rawContent).toBe("كلمني على 01012345678");
  });
});

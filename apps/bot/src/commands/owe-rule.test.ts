import type { ScreenshotReading } from "@potbot/ai";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { leagueLedger } from "../services/ledger.js";
import { ALICE, BOB, clearDatabase, createHarness, GROUP_ID, LEAGUE_ID, OWNER } from "../testing/harness.js";

const harness = createHarness();
const { db, reader, clock, calls, world, posts } = harness;

const KIBROM = { id: 200, first_name: "Kibrom", language_code: "en" };
const MENTION = "paid @pot_test_bot";
const JAZZ = 7789411;
const KINGS = 4161001;

const GW10_DEADLINE = new Date("2026-11-06T18:30:00Z");
const GW11_DEADLINE = new Date("2026-11-21T11:00:00Z");
const AFTER_MATCHES = new Date("2026-11-10T12:00:00Z");
const HOUR = 60 * 60 * 1000;

let txnCounter = 0;
const screenshot = (overrides: Partial<ScreenshotReading> = {}): ScreenshotReading => ({
  isTelebirrReceipt: true,
  successful: true,
  transactionNumber: `OWE${String(++txnCounter).padStart(7, "0")}`,
  transactionTo: "Kibrom",
  transactionTime: "2026/11/05 14:00:00",
  amount: 101,
  ...overrides,
});

const memberOf = (entry: number) => db.member.findFirstOrThrow({ where: { fplEntryId: entry } });
const feeOf = (entry: number, gw: number) =>
  db.obligation.findFirstOrThrow({
    where: { member: { fplEntryId: entry }, gameweek: { fplEventId: gw } },
    include: { payments: true },
  });
const textsTo = (chatId: number) =>
  calls
    .filter((call) => call.payload.chat_id === chatId && call.method === "sendMessage")
    .map((call) => String(call.payload.text));
const postsTo = (chatId: number) => posts.filter((post) => post.chatId === BigInt(chatId)).map((post) => post.text);

/** Bob (kings) misses GW10, and GW11's window is open. */
async function missGw10() {
  await harness.tick(GW10_DEADLINE);
  clock.now = new Date("2026-11-08T07:00:00Z");
  reader.reading = screenshot({ transactionTime: "2026/11/08 10:00:00" });
}

function finishGw10(scores: Record<number, { points: number }>) {
  world.finished = { ...world.finished, [10]: {} };
  world.scores = { ...world.scores, [10]: scores };
  world.eventStatus = {
    status: [{ bonus_added: true, date: "2026-11-09", event: 10, points: "r" }],
    leagues: "Updated",
  };
}

async function settleGw10() {
  await harness.tick(AFTER_MATCHES);
  await harness.tick(new Date(AFTER_MATCHES.getTime() + HOUR));
}

beforeEach(async () => {
  await clearDatabase(db);
  calls.length = 0;
  posts.length = 0;
  for (const key of Object.keys(world)) delete world[key as keyof typeof world];
  Object.assign(reader, { reading: screenshot(), fails: false, calls: 0 });
  clock.now = new Date("2026-11-05T12:00:00Z");
  harness.blockedChats.clear();

  await harness.say(OWNER, GROUP_ID, `/setup ${LEAGUE_ID}`);
  await harness.tap(OWNER, GROUP_ID, "setup:confirm");
  await harness.say(OWNER, GROUP_ID, "/setrule lateRule owe");
  await harness.say(OWNER, GROUP_ID, "/setrule whoCanWin everyone");
  await harness.tick(clock.now);
  await harness.say(OWNER, GROUP_ID, "/coordinator", {
    reply_to_message: { message_id: 5, date: 0, chat: { id: GROUP_ID, type: "supergroup" }, from: KIBROM },
  });
  await harness.say(OWNER, GROUP_ID, "/settelebirr Kibrom");

  const { joinToken } = await db.league.findFirstOrThrow();
  await harness.say(ALICE, ALICE.id, `/start join_${joinToken}`);
  await harness.tap(ALICE, ALICE.id, `claim:${(await memberOf(JAZZ)).id}`);
  await harness.say(BOB, BOB.id, `/start join_${joinToken}`);
  await harness.tap(BOB, BOB.id, `claim:${(await memberOf(KINGS)).id}`);
  await harness.photo(ALICE, GROUP_ID, { caption: MENTION });
  calls.length = 0;
  posts.length = 0;
});
afterAll(() => db.$disconnect());

describe("every gameweek is owed", () => {
  it("a missed fee stays owed, the pot counts it, and the deadline post says who still owes", async () => {
    const owed = await db.obligation.count({ where: { gameweek: { fplEventId: 10 }, reason: "entry" } });
    await harness.tick(GW10_DEADLINE);

    expect((await feeOf(KINGS, 10)).status).toBe("due");
    const post = postsTo(GROUP_ID).find((text) => text.includes("GW10 deadline has passed"))!;
    expect(post).toContain("Still to pay for GW10:");
    expect(post).toContain("KB Gselassie");
    expect(post).toContain(`Pot: ${owed * 100} birr`);
  });

  it("an unpaid winner can win, and what they owe comes off their prize", async () => {
    await harness.tick(GW10_DEADLINE);
    finishGw10({ [KINGS]: { points: 95 }, [JAZZ]: { points: 90 } });
    await settleGw10();

    const result = await db.result.findFirstOrThrow({ where: { gameweek: { fplEventId: 10 } } });
    expect(result.winnerMemberIds).toEqual([(await memberOf(KINGS)).id]);
    const fee = await feeOf(KINGS, 10);
    expect(fee.status).toBe("paid");
    expect(fee.payments[0]?.verifyReason).toBe(`prize_offset:result${result.id}`);

    const prize = result.payoutAmount;
    const card = postsTo(KIBROM.id).find((text) => text.includes("KB Gselassie"))!;
    expect(card).toContain(`send ${prize - 100} birr (${prize} prize minus 100 birr they owed)`);

    const league = await db.league.findFirstOrThrow();
    const row = (await leagueLedger(db, league.id)).members.find((item) => item.manager === "KB Gselassie")!;
    expect(row).toMatchObject({ paidIn: 100, won: prize, owes: 0 });
  });

  it("a corrected winner gets the offsets redone", async () => {
    await harness.tick(GW10_DEADLINE);
    finishGw10({ [KINGS]: { points: 95 }, [JAZZ]: { points: 90 } });
    await settleGw10();

    await harness.say(OWNER, GROUP_ID, `/override winner 10 ${JAZZ}`);
    expect((await feeOf(KINGS, 10)).status).toBe("due");
    expect((await feeOf(KINGS, 10)).payments).toEqual([]);
  });
});

describe("paying for a missed week", () => {
  it("asks which week when one fee could be for either, and only the payer can answer", async () => {
    await missGw10();
    await harness.photo(BOB, GROUP_ID, { caption: MENTION });

    const buttons = harness.lastKeyboard().flat();
    expect(buttons.map((button) => button.text)).toEqual(["GW10 (missed)", "GW11 (this week)"]);
    expect((await feeOf(KINGS, 10)).status).toBe("due");

    await harness.tap(ALICE, GROUP_ID, buttons[0]!.callback_data!);
    expect(calls.at(-1)?.payload).toMatchObject({ text: "Only the person who paid can choose the week." });
    expect((await feeOf(KINGS, 10)).status).toBe("due");

    await harness.tap(BOB, GROUP_ID, buttons[0]!.callback_data!);
    expect((await feeOf(KINGS, 10)).status).toBe("paid");
    expect((await feeOf(KINGS, 11)).status).toBe("due");
    expect(textsTo(GROUP_ID)).toContain("KB Gselassie paid for GW10, a week they missed. Thanks for settling up.");

    await harness.tap(BOB, GROUP_ID, buttons[1]!.callback_data!);
    expect((await feeOf(KINGS, 11)).status).toBe("due");
  });

  it("a screenshot the coordinator has to check can be approved for either week", async () => {
    await missGw10();
    reader.fails = true;
    await harness.photo(BOB, GROUP_ID, { caption: MENTION });

    const buttons = harness.lastKeyboard().flat();
    expect(buttons.map((button) => button.text)).toEqual(["Approve for GW10", "Approve for GW11", "Reject"]);
    await harness.tap(KIBROM, KIBROM.id, buttons[0]!.callback_data!);

    expect((await feeOf(KINGS, 10)).status).toBe("paid");
    expect((await feeOf(KINGS, 11)).status).toBe("due");
    expect(textsTo(GROUP_ID)).toContain("KB Gselassie paid for GW10, a week they missed. Thanks for settling up.");
  });

  it("follows what they wrote, like 'for previous' or 'GW10'", async () => {
    await missGw10();
    await harness.photo(BOB, GROUP_ID, { caption: "this is for previous @pot_test_bot" });
    expect((await feeOf(KINGS, 10)).status).toBe("paid");
    expect((await feeOf(KINGS, 11)).status).toBe("due");
  });

  it("enough for two weeks clears both", async () => {
    await missGw10();
    reader.reading = screenshot({ transactionTime: "2026/11/08 10:00:00", amount: 201 });
    await harness.photo(BOB, GROUP_ID, { caption: MENTION });

    expect((await feeOf(KINGS, 10)).status).toBe("paid");
    expect((await feeOf(KINGS, 11)).status).toBe("paid");
    expect(textsTo(GROUP_ID).at(-1)).toContain("KB Gselassie paid for GW11, plus GW10 they missed.");
  });

  it("if they never choose, it counts for this week at the deadline", async () => {
    await missGw10();
    await harness.photo(BOB, GROUP_ID, { caption: MENTION });
    await harness.tick(GW11_DEADLINE);

    expect((await feeOf(KINGS, 11)).status).toBe("paid");
    expect((await feeOf(KINGS, 10)).status).toBe("due");
  });

  it("a debt can be paid or marked after its week settles, and the result doesn't change", async () => {
    await harness.tick(GW10_DEADLINE);
    finishGw10({ [JAZZ]: { points: 95 }, [KINGS]: { points: 90 } });
    await settleGw10();
    const before = await db.result.findFirstOrThrow({ where: { gameweek: { fplEventId: 10 } } });

    await harness.say(OWNER, GROUP_ID, `/markpaid ${KINGS} 10`);
    expect((await feeOf(KINGS, 10)).status).toBe("paid");
    const after = await db.result.findFirstOrThrow({ where: { gameweek: { fplEventId: 10 } } });
    expect(after).toEqual(before);
  });
});

describe("chasing debts", () => {
  it("reminds people privately of earlier weeks, once per round", async () => {
    await missGw10();
    const twoDaysBefore = new Date(GW11_DEADLINE.getTime() - 48 * HOUR);
    await harness.tick(twoDaysBefore);
    await harness.tick(new Date(twoDaysBefore.getTime() + 60_000));

    const reminders = postsTo(BOB.id).filter((text) => text.includes("You still owe 100 birr for GW10"));
    expect(reminders).toHaveLength(1);
    expect(postsTo(ALICE.id).some((text) => text.includes("You still owe"))).toBe(false);
  });

  it("/owe and /status show weeks still owed", async () => {
    await missGw10();
    await harness.say(BOB, BOB.id, "/owe");
    expect(textsTo(BOB.id).at(-1)).toContain("100 birr still owed for GW10");

    await harness.say(ALICE, GROUP_ID, "/status");
    expect(textsTo(GROUP_ID).at(-1)).toContain("Still owed from earlier weeks: KB Gselassie (GW10)");
  });
});

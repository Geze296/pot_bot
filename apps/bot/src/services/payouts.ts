import { parseRules, prizeOffsets } from "@potbot/core";
import type { League, Member, Prisma, PrismaClient } from "@potbot/db";
import { InlineKeyboard } from "grammy";
import { t } from "../i18n/index.js";
import { claimMessage, releaseMessage } from "./message-log.js";
import type { SettlementDeps } from "./settlement.js";
import { isUniqueViolation } from "./users.js";

export interface Share {
  memberId: number;
  amount: number;
}

type Db = Prisma.TransactionClient | PrismaClient;

/** Marks the payments that settled a winner's debts out of their prize, per result. */
export const prizeOffsetReason = (resultId: number) => `prize_offset:result${resultId}`;

/** What was taken from each winner's prize for fees they owed, by member. */
export async function prizeOffsetsTaken(db: Db, resultId: number): Promise<Map<number, number>> {
  const payments = await db.payment.findMany({
    where: { verifyReason: prizeOffsetReason(resultId), verifyStatus: "verified" },
    include: { obligation: true },
  });
  const taken = new Map<number, number>();
  for (const payment of payments) {
    const memberId = payment.obligation.memberId;
    taken.set(memberId, (taken.get(memberId) ?? 0) + payment.amount);
  }
  return taken;
}

/**
 * Under "owe", an unpaid winner's fees come off their prize, oldest first: those fees are marked paid from the prize,
 * and the coordinator sends the rest. Done again from scratch whenever the result changes. A winner left with
 * nothing to send counts as paid out. Safe to run twice.
 */
export async function syncPrizeOffsets(tx: Prisma.TransactionClient, league: League, resultId: number) {
  const reason = prizeOffsetReason(resultId);
  const result = await tx.result.findUniqueOrThrow({ where: { id: resultId }, include: { gameweek: true } });

  // Undo the last calculation first, so a corrected result starts clean. A winner the coordinator already paid keeps
  // theirs: what was sent was worked out from it.
  await tx.payout.deleteMany({ where: { resultId, amount: 0 } });
  const sent = new Set((await tx.payout.findMany({ where: { resultId } })).map((payout) => payout.memberId));
  const previous = await tx.payment.findMany({ where: { verifyReason: reason }, include: { obligation: true } });
  for (const payment of previous) {
    if (sent.has(payment.obligation.memberId)) continue;
    await tx.payment.delete({ where: { id: payment.id } });
    await tx.obligation.update({ where: { id: payment.obligationId }, data: { status: "due" } });
  }
  if (parseRules(league.rules).lateRule !== "owe") return;

  for (const share of result.payoutShares as unknown as Share[]) {
    if (share.amount <= 0 || sent.has(share.memberId)) continue;
    const debts = await tx.obligation.findMany({
      where: {
        memberId: share.memberId,
        status: "due",
        gameweek: { leagueId: league.id, fplEventId: { lte: result.gameweek.fplEventId } },
      },
      include: { gameweek: true },
    });
    const { taken, toSend } = prizeOffsets(
      share.amount,
      debts.map((debt) => ({ obligationId: debt.id, gameweek: debt.gameweek.fplEventId, amount: debt.amountDue })),
    );
    for (const fee of taken) {
      await tx.payment.create({
        data: {
          obligationId: fee.obligationId,
          amount: fee.amount,
          method: "manual",
          verifyStatus: "verified",
          verifyReason: reason,
        },
      });
      await tx.obligation.update({ where: { id: fee.obligationId }, data: { status: "paid" } });
    }
    if (taken.length > 0 && toSend === 0) {
      await tx.payout.create({
        data: {
          resultId,
          memberId: share.memberId,
          amount: 0,
          paidAt: new Date(),
          recordedBy: league.coordinatorUserId ?? league.ownerUserId,
        },
      });
    }
  }
}

/** What each winner is owed and hasn't been recorded as receiving: their prize, less any fees taken from it. */
export async function unpaidShares(
  db: PrismaClient,
  gameweekId: number,
): Promise<(Share & { member: Member; prize: number; offset: number })[]> {
  const result = await db.result.findUnique({ where: { gameweekId }, include: { payouts: true } });
  if (!result) return [];

  const taken = await prizeOffsetsTaken(db, result.id);
  const shares = (result.payoutShares as unknown as Share[]).filter(
    (share) => share.amount > 0 && !result.payouts.some((payout) => payout.memberId === share.memberId),
  );
  const members = await db.member.findMany({ where: { id: { in: shares.map((share) => share.memberId) } } });
  return shares.map((share) => {
    const offset = taken.get(share.memberId) ?? 0;
    return {
      memberId: share.memberId,
      amount: share.amount - offset,
      prize: share.amount,
      offset,
      member: members.find((member) => member.id === share.memberId)!,
    };
  });
}

export function payoutCard(
  fplEventId: number,
  gameweekId: number,
  shares: (Share & { member: Member; prize?: number; offset?: number })[],
) {
  const lines = shares.map(({ member, amount, prize, offset }) => {
    const vars = { name: member.fplManagerName, team: member.fplTeamName, entry: member.fplEntryId, amount };
    return offset
      ? t("en", "payout.lineOffset", { ...vars, prize: prize ?? amount, owed: offset })
      : t("en", "payout.line", vars);
  });
  const keyboard = new InlineKeyboard();
  for (const { member } of shares) {
    keyboard.text(t("en", "payout.button", { name: member.fplManagerName }), `payout:${gameweekId}:${member.id}`).row();
  }
  return {
    text: t("en", "payout.card", { gw: fplEventId, lines: lines.join("\n") }),
    reply_markup: keyboard,
  };
}

/**
 * Tells the coordinator who to pay. It goes privately because it's a to-do list, not news. If they never pressed
 * Start, the group gets it instead, since only they and the owner can tap it. The key includes who is owed, so a
 * correction that changes the winners sends a fresh card.
 */
export async function sendPayoutCard(
  { db, send }: Pick<SettlementDeps, "db" | "send">,
  league: League,
  gameweekId: number,
): Promise<void> {
  const gameweek = await db.gameweek.findUniqueOrThrow({ where: { id: gameweekId } });
  const shares = await unpaidShares(db, gameweekId);
  if (shares.length === 0) return;

  const owed = shares.map((share) => `${share.memberId}=${share.amount}`).join(",");
  const key = `payout-card:gw${gameweek.fplEventId}:${owed}`;
  if (!(await claimMessage(db, league.id, key, "payout_card"))) return;

  const { text, reply_markup } = payoutCard(gameweek.fplEventId, gameweek.id, shares);
  const coordinator = await db.user.findUniqueOrThrow({
    where: { id: league.coordinatorUserId ?? league.ownerUserId },
  });
  try {
    await send(coordinator.telegramId, text, { reply_markup });
  } catch {
    try {
      await send(league.telegramChatId, text, { reply_markup });
    } catch (error) {
      await releaseMessage(db, league.id, key);
      throw error;
    }
  }
}

export type PayoutResult =
  { kind: "done"; amount: number; member: Member } | { kind: "already" | "not_settled" | "not_winner" | "txn_used" };

/** Records that a winner got their share, once. The amount always comes from the result, never from what's typed. */
export async function recordPayout(
  db: PrismaClient,
  input: { gameweekId: number; memberId: number; txnId?: string; actorId: number; leagueId: number; now: Date },
): Promise<PayoutResult> {
  const { gameweekId, memberId, txnId, actorId, leagueId, now } = input;
  const result = await db.result.findUnique({ where: { gameweekId } });
  if (!result) return { kind: "not_settled" };

  const prize = (result.payoutShares as unknown as Share[]).find((item) => item.memberId === memberId);
  if (!prize || prize.amount <= 0) return { kind: "not_winner" };
  // Only what's actually sent: fees they owed were already taken from the prize.
  const share = { ...prize, amount: prize.amount - ((await prizeOffsetsTaken(db, result.id)).get(memberId) ?? 0) };

  // Hard rule 6 is about proof being reused, so a payment's number can't double as a payout's.
  if (txnId && (await db.payment.findUnique({ where: { txnId } }))) return { kind: "txn_used" };

  try {
    return await db.$transaction(async (tx) => {
      const payout = await tx.payout.create({
        data: {
          resultId: result.id,
          memberId,
          amount: share.amount,
          txnId: txnId ?? null,
          paidAt: now,
          recordedBy: actorId,
        },
        include: { member: true },
      });
      await tx.auditLog.create({
        data: {
          leagueId,
          actorId,
          action: "payout.record",
          entity: "payout",
          entityId: payout.id,
          after: { gameweekId, memberId, amount: share.amount, txnId: txnId ?? null },
        },
      });

      const paid = await tx.payout.count({ where: { resultId: result.id } });
      const owed = (result.payoutShares as unknown as Share[]).filter((item) => item.amount > 0).length;
      if (paid >= owed) await tx.result.update({ where: { id: result.id }, data: { paidOutAt: now } });

      return { kind: "done" as const, amount: share.amount, member: payout.member };
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const existing = await db.payout.findUnique({ where: { resultId_memberId: { resultId: result.id, memberId } } });
    return { kind: existing ? "already" : "txn_used" };
  }
}

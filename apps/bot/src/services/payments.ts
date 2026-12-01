import { captionWeekHint, parseRules, pickPaymentTargets, potFor, type OpenFee } from "@potbot/core";
import type { Gameweek, League, Member, Obligation, Prisma, PrismaClient } from "@potbot/db";
import type { ReviewReason, ScreenshotDecision } from "@potbot/payments";
import { collectorOf } from "./collector.js";
import { asOpenFee, openDebts } from "./debts.js";
import { ensureObligations } from "./settlement.js";
import { isUniqueViolation } from "./users.js";

type Tx = Prisma.TransactionClient;

export type AnyReviewReason = ReviewReason | "out_of_window";

export interface ScreenshotRef {
  fileId: string;
  isPhoto: boolean;
}

/** A payment that could be for more than one week waits for the payer to choose. */
export const CHOOSE_WEEK = "choose_week";

export type SubmitResult =
  | {
      kind: "paid";
      /** The latest week paid. */
      gameweek: number;
      pot: number;
      lateFor?: number;
      /** False when only earlier weeks were paid. */
      currentPaid: boolean;
      earlierWeeks: number[];
    }
  | { kind: "choose"; paymentId: number; options: OpenFee[] }
  | { kind: "duplicate" }
  | { kind: "short"; amount: number; due: number }
  | { kind: "review"; paymentId: number; gameweek: number; reason: AnyReviewReason }
  | { kind: "no_gameweek" };

export function currentGameweek(db: PrismaClient | Tx, leagueId: number): Promise<Gameweek | null> {
  return db.gameweek.findFirst({ where: { leagueId, status: "open" }, orderBy: { fplEventId: "asc" } });
}

/** The obligation for the first open gameweek, creating it if the 15-minute job hasn't yet. */
export async function currentObligation(db: PrismaClient, league: League, member: Member) {
  const gameweek = await currentGameweek(db, league.id);
  if (!gameweek) return null;
  await db.$transaction((tx) => ensureObligations(tx, league, gameweek));
  const obligation = await db.obligation.findFirst({ where: { gameweekId: gameweek.id, memberId: member.id } });
  return obligation ? { gameweek, obligation } : null;
}

interface PaymentTarget {
  gameweek: Gameweek;
  obligation: Obligation;
  /** The gameweek whose window the payment's date falls in. */
  windowGameweek: Gameweek;
}

/**
 * Payment windows run from one deadline to the next, so a date always points at one gameweek. A payment dated after
 * a deadline therefore lands on the next gameweek. If that fee is already covered (paid, or a free pass), it moves
 * on as credit. A payment dated before the deadline still counts for that gameweek if it arrives before settling.
 */
async function findTarget(tx: Tx, league: League, member: Member, paidAt: Date): Promise<PaymentTarget | null> {
  const gameweeks = await tx.gameweek.findMany({ where: { leagueId: league.id }, orderBy: { fplEventId: "asc" } });
  const start = gameweeks.findIndex((item) => paidAt >= item.paymentOpensAt && paidAt < item.paymentClosesAt);
  const windowGameweek = gameweeks[start];
  if (!windowGameweek) return null;

  for (const gameweek of gameweeks.slice(start)) {
    const canTake = gameweek.status === "open" || (gameweek.status === "locked" && gameweek.id === windowGameweek.id);
    if (!canTake) continue;

    if (gameweek.status === "open") await ensureObligations(tx, league, gameweek);
    const obligation = await tx.obligation.findFirst({ where: { gameweekId: gameweek.id, memberId: member.id } });
    if (obligation && obligation.status !== "paid") return { gameweek, obligation, windowGameweek };
  }
  return null;
}

async function potOf(tx: Tx | PrismaClient, league: League, gameweek: Gameweek): Promise<number> {
  const obligations = await tx.obligation.findMany({ where: { gameweekId: gameweek.id } });
  return potFor(parseRules(league.rules), obligations, gameweek.carryIn);
}

async function wasWaived(tx: Tx, league: League, member: Member, target: PaymentTarget): Promise<number | undefined> {
  const event = target.gameweek.fplEventId - 1;
  const previous = await tx.obligation.findFirst({
    where: { memberId: member.id, status: "waived", gameweek: { leagueId: league.id, fplEventId: event } },
  });
  return previous ? event : undefined;
}

async function createReview(
  tx: Tx,
  league: League,
  member: Member,
  decision: { txnId?: string; amount?: number; paidAt?: Date },
  reason: AnyReviewReason,
  now: Date,
  screenshot?: ScreenshotRef,
): Promise<SubmitResult> {
  const target = decision.paidAt ? await findTarget(tx, league, member, decision.paidAt) : null;
  let gameweek = target?.gameweek ?? (await currentGameweek(tx, league.id));
  if (!gameweek) return { kind: "no_gameweek" };
  let obligation = target?.obligation;

  if (!obligation) {
    await ensureObligations(tx, league, gameweek);
    obligation =
      (await tx.obligation.findFirst({ where: { gameweekId: gameweek.id, memberId: member.id } })) ?? undefined;
  }
  if (!obligation) return { kind: "no_gameweek" };
  gameweek = target?.gameweek ?? gameweek;

  const payment = await tx.payment.create({
    data: {
      obligationId: obligation.id,
      txnId: decision.txnId ?? null,
      amount: obligation.amountDue,
      paidAt: decision.paidAt ?? null,
      method: "screenshot",
      verifyStatus: "needs_review",
      verifyReason: reason,
      createdAt: now,
      screenshotFileId: screenshot?.fileId ?? null,
      screenshotIsPhoto: screenshot?.isPhoto ?? null,
    },
  });
  return { kind: "review", paymentId: payment.id, gameweek: gameweek.fplEventId, reason };
}

/** Turns a screenshot decision into a payment. A reused transaction number always fails here (hard rule 6). */
/** What the group is told: the latest week paid, its pot, and any earlier weeks cleared with it. */
async function paidResult(
  tx: Tx,
  league: League,
  member: Member,
  fees: OpenFee[],
  target: PaymentTarget | null,
): Promise<SubmitResult> {
  const latest = [...fees].sort((a, b) => b.gameweek - a.gameweek)[0]!;
  const gameweek = await tx.gameweek.findFirstOrThrow({ where: { leagueId: league.id, fplEventId: latest.gameweek } });
  const currentPaid = target !== null && fees.some((fee) => fee.obligationId === target.obligation.id);
  const lateFor = currentPaid ? await wasWaived(tx, league, member, target) : undefined;
  return {
    kind: "paid",
    gameweek: latest.gameweek,
    pot: await potOf(tx, league, gameweek),
    currentPaid,
    earlierWeeks: fees
      .filter((fee) => fee.obligationId !== target?.obligation.id)
      .map((fee) => fee.gameweek)
      .sort((a, b) => a - b),
    ...(lateFor !== undefined ? { lateFor } : {}),
  };
}

export async function recordDecision(
  db: PrismaClient,
  input: {
    league: League;
    member: Member;
    decision: Extract<ScreenshotDecision, { kind: "accepted" | "review" }>;
    now: Date;
    screenshot?: ScreenshotRef;
    /** What the payer wrote with the screenshot, like "for GW12" or "previous". */
    caption?: string;
  },
): Promise<SubmitResult> {
  const { league, member, decision, now, screenshot } = input;
  try {
    return await db.$transaction(async (tx) => {
      // Payouts keep their own numbers, and proof can't be used twice in any table (hard rule 6).
      if (decision.txnId && (await tx.payout.findUnique({ where: { txnId: decision.txnId } }))) {
        return { kind: "duplicate" };
      }
      if (decision.kind === "review") {
        return createReview(tx, league, member, decision, decision.reason, now, screenshot);
      }

      const target = await findTarget(tx, league, member, decision.paidAt);
      // Earlier weeks still owed, as long as the payment isn't older than the week it would pay for.
      const debts = (await openDebts(tx, league.id, member.id)).filter(
        (debt) => debt.id !== target?.obligation.id && decision.paidAt >= debt.gameweek.paymentOpensAt,
      );
      if (!target && debts.length === 0) {
        return createReview(tx, league, member, decision, "out_of_window", now, screenshot);
      }

      const current = target ? { ...asOpenFee({ ...target.obligation, gameweek: target.gameweek }) } : null;
      const pick = pickPaymentTargets({
        amount: decision.amount,
        debts: debts.map(asOpenFee),
        current,
        hint: captionWeekHint(input.caption),
      });
      if (pick.kind === "none") return createReview(tx, league, member, decision, "out_of_window", now, screenshot);
      if (pick.kind === "short") return { kind: "short", amount: decision.amount, due: pick.due };

      if (pick.kind === "ask") {
        // Held on this week's fee until they choose. If they never do, it counts for this week at the deadline.
        const holder = pick.fees.at(-1)!;
        const payment = await tx.payment.create({
          data: {
            obligationId: holder.obligationId,
            txnId: decision.txnId,
            amount: holder.amount,
            paidAt: decision.paidAt,
            receiverMatch: true,
            method: "screenshot",
            verifyStatus: "pending",
            verifyReason: CHOOSE_WEEK,
            createdAt: now,
          },
        });
        return { kind: "choose", paymentId: payment.id, options: pick.fees };
      }

      // One screenshot can clear several weeks. Its transaction number goes on the first, since it's unique.
      for (const [index, fee] of pick.fees.entries()) {
        await tx.payment.create({
          data: {
            obligationId: fee.obligationId,
            txnId: index === 0 ? decision.txnId : null,
            // The fee, not the screenshot's amount, which includes Telebirr's own charge.
            amount: fee.amount,
            paidAt: decision.paidAt,
            receiverMatch: true,
            method: "screenshot",
            verifyStatus: "verified",
            ...(index > 0 ? { verifyReason: `same_transfer:${decision.txnId}` } : {}),
            createdAt: now,
          },
        });
        await tx.obligation.update({ where: { id: fee.obligationId }, data: { status: "paid" } });
      }
      return paidResult(tx, league, member, pick.fees, target);
    });
  } catch (error) {
    if (isUniqueViolation(error)) return { kind: "duplicate" };
    throw error;
  }
}

export interface ReviewOutcome {
  league: League;
  member: Member;
  gameweek: number;
  pot: number;
  /** It paid a week whose deadline had passed: a fee still owed under "owe". */
  earlier: boolean;
}

/** Approves or rejects a payment under review, once. Null means someone already decided it. */
export async function decideReview(
  db: PrismaClient,
  input: {
    paymentId: number;
    actorId: number;
    approve: boolean;
    /** The week it's approved for, when they owe several. */ obligationId?: number;
  },
): Promise<ReviewOutcome | null> {
  const { paymentId, actorId, approve } = input;
  return db.$transaction(async (tx) => {
    const { count } = await tx.payment.updateMany({
      where: { id: paymentId, verifyStatus: "needs_review" },
      data: {
        verifyStatus: approve ? "verified" : "rejected",
        reviewedBy: actorId,
        screenshotFileId: null,
        screenshotIsPhoto: null,
      },
    });
    if (count === 0) return null;

    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: { obligation: { include: { gameweek: { include: { league: true } }, member: true } } },
    });
    const { obligation } = payment;
    const { league } = obligation.gameweek;
    let gameweek: Gameweek = obligation.gameweek;

    if (approve) {
      let target: Obligation | null = obligation;
      const chosen = input.obligationId
        ? await tx.obligation.findFirst({
            where: { id: input.obligationId, memberId: obligation.memberId, status: "due" },
            include: { gameweek: true },
          })
        : null;
      if (chosen) {
        target = chosen;
        gameweek = chosen.gameweek;
      } else if (obligation.status === "paid" || (gameweek.status === "settled" && obligation.status !== "due")) {
        // A fee still owed from a settled week can be paid: the pot already counted it.
        // That fee is covered or that gameweek is over, so this becomes credit toward the next open fee.
        target = null;
        const open = await tx.gameweek.findMany({
          where: { leagueId: league.id, status: "open" },
          orderBy: { fplEventId: "asc" },
        });
        for (const candidate of open) {
          await ensureObligations(tx, league, candidate);
          target = await tx.obligation.findFirst({
            where: { gameweekId: candidate.id, memberId: obligation.memberId, status: "due" },
          });
          if (target) {
            gameweek = candidate;
            break;
          }
        }
      }
      if (target) {
        await tx.payment.update({
          where: { id: payment.id },
          data: { obligationId: target.id, amount: target.amountDue },
        });
        await tx.obligation.update({ where: { id: target.id }, data: { status: "paid" } });
      }
    }

    await tx.auditLog.create({
      data: {
        leagueId: league.id,
        actorId,
        action: approve ? "payment.approve" : "payment.reject",
        entity: "payment",
        entityId: payment.id,
        before: { verifyStatus: "needs_review" },
        after: { verifyStatus: approve ? "verified" : "rejected" },
      },
    });
    return {
      league,
      member: obligation.member,
      gameweek: gameweek.fplEventId,
      pot: await potOf(tx, league, gameweek),
      earlier: parseRules(league.rules).lateRule === "owe" && gameweek.status !== "open",
    };
  });
}

export type ManualResult = "done" | "already" | "settled" | "not_paid";

/** Cash or another payment the coordinator vouches for (SPEC, payment flow step 7). */
export async function markPaid(
  db: PrismaClient,
  input: { league: League; member: Member; gameweek: Gameweek; actorId: number; now: Date },
): Promise<ManualResult> {
  const { league, member, gameweek, actorId, now } = input;
  return db.$transaction(async (tx) => {
    if (gameweek.status === "open") await ensureObligations(tx, league, gameweek);
    const obligation = await tx.obligation.findFirst({ where: { gameweekId: gameweek.id, memberId: member.id } });
    // A settled week can only take a fee that's still owed. Paying it changes no result: the pot already counted it.
    if (gameweek.status === "settled" && obligation?.status !== "due") return obligation ? "settled" : "already";
    if (!obligation || obligation.status === "paid") return "already";

    await tx.payment.create({
      data: {
        obligationId: obligation.id,
        amount: obligation.amountDue,
        paidAt: now,
        method: "manual",
        verifyStatus: "verified",
        reviewedBy: actorId,
        createdAt: now,
      },
    });
    await tx.obligation.update({ where: { id: obligation.id }, data: { status: "paid" } });
    await tx.auditLog.create({
      data: {
        leagueId: league.id,
        actorId,
        action: "payment.mark_paid",
        entity: "obligation",
        entityId: obligation.id,
        before: { status: obligation.status },
        after: { status: "paid" },
      },
    });
    return "done";
  });
}

/** Undoes a payment, for example a screenshot that turned out to be fake. Its transaction number stays used. */
export async function markUnpaid(
  db: PrismaClient,
  input: { league: League; member: Member; gameweek: Gameweek; actorId: number },
): Promise<ManualResult> {
  const { league, member, gameweek, actorId } = input;
  const owe = parseRules(league.rules).lateRule === "owe";
  // Under "owe" the pot counted the fee either way, so undoing a payment on a settled week changes no result.
  if (gameweek.status === "settled" && !owe) return "settled";
  return db.$transaction(async (tx) => {
    const obligation = await tx.obligation.findFirst({ where: { gameweekId: gameweek.id, memberId: member.id } });
    if (!obligation || obligation.status !== "paid" || obligation.reason === "free_pass") return "not_paid";
    // The collector's fee isn't a payment that can be undone. The next job would only count it again.
    if (member.id === (await collectorOf(tx, league))?.id) return "not_paid";

    const status = gameweek.status === "open" || owe ? ("due" as const) : ("waived" as const);
    const rules = parseRules(league.rules);
    const amountDue = obligation.reason === "late_fee" ? rules.lateFee : obligation.amountDue;
    await tx.payment.updateMany({
      where: { obligationId: obligation.id, verifyStatus: "verified" },
      data: { verifyStatus: "rejected", reviewedBy: actorId },
    });
    await tx.obligation.update({ where: { id: obligation.id }, data: { status, amountDue } });
    await tx.auditLog.create({
      data: {
        leagueId: league.id,
        actorId,
        action: "payment.mark_unpaid",
        entity: "obligation",
        entityId: obligation.id,
        before: { status: "paid" },
        after: { status },
      },
    });
    return "done";
  });
}

export type ChoiceResult =
  | { kind: "paid"; member: Member; league: League; gameweek: number; pot: number; earlier: boolean }
  | { kind: "gone" }
  | { kind: "not_yours" };

/**
 * The payer says which week a payment was for. Only they (or the owner or coordinator) can choose, only once, and
 * only a week they still owe.
 */
export async function applyChoice(
  db: PrismaClient,
  input: { paymentId: number; obligationId: number; telegramId: number },
): Promise<ChoiceResult> {
  return db.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({
      where: { id: input.paymentId },
      include: {
        obligation: { include: { member: { include: { user: true } }, gameweek: { include: { league: true } } } },
      },
    });
    if (!payment || payment.verifyStatus !== "pending" || payment.verifyReason !== CHOOSE_WEEK) return { kind: "gone" };
    const { member, gameweek } = payment.obligation;
    const { league } = gameweek;
    const asker = await tx.user.findUnique({ where: { telegramId: BigInt(input.telegramId) } });
    const allowed =
      asker !== null &&
      (asker.id === member.userId || asker.id === league.ownerUserId || asker.id === league.coordinatorUserId);
    if (!allowed) return { kind: "not_yours" };

    const chosen = await tx.obligation.findUnique({ where: { id: input.obligationId }, include: { gameweek: true } });
    if (!chosen || chosen.memberId !== member.id || chosen.status === "paid") return { kind: "gone" };

    await tx.payment.update({
      where: { id: payment.id },
      data: { obligationId: chosen.id, amount: chosen.amountDue, verifyStatus: "verified", verifyReason: null },
    });
    await tx.obligation.update({ where: { id: chosen.id }, data: { status: "paid" } });
    return {
      kind: "paid",
      member,
      league,
      gameweek: chosen.gameweek.fplEventId,
      pot: await potOf(tx, league, chosen.gameweek),
      earlier: chosen.gameweek.status !== "open",
    };
  });
}

/** Before a deadline is applied: a payment nobody chose a week for counts for the week it was held on. */
export async function settleUnchosen(tx: Tx, gameweekId: number): Promise<void> {
  const waiting = await tx.payment.findMany({
    where: { verifyStatus: "pending", verifyReason: CHOOSE_WEEK, obligation: { gameweekId } },
    include: { obligation: true },
  });
  for (const payment of waiting) {
    await tx.payment.update({ where: { id: payment.id }, data: { verifyStatus: "verified", verifyReason: null } });
    if (payment.obligation.status !== "paid") {
      await tx.obligation.update({ where: { id: payment.obligationId }, data: { status: "paid" } });
    }
  }
}

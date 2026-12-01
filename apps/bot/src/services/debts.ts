import type { OpenFee } from "@potbot/core";
import type { Prisma, PrismaClient } from "@potbot/db";

type Db = Prisma.TransactionClient | PrismaClient;

/**
 * Fees still owed for gameweeks whose deadline has passed: under "owe" a missed week stays owed. Oldest first. Paying
 * one never changes a result, because the pot already counted it.
 */
export function openDebts(db: Db, leagueId: number, memberId?: number) {
  return db.obligation.findMany({
    where: {
      status: "due",
      gameweek: { leagueId, status: { not: "open" } },
      ...(memberId !== undefined ? { memberId } : {}),
    },
    include: { gameweek: true, member: { include: { user: true } } },
    orderBy: [{ gameweek: { fplEventId: "asc" } }, { memberId: "asc" }],
  });
}

export type Debt = Awaited<ReturnType<typeof openDebts>>[number];

export const asOpenFee = (debt: { id: number; amountDue: number; gameweek: { fplEventId: number } }): OpenFee => ({
  obligationId: debt.id,
  gameweek: debt.gameweek.fplEventId,
  amount: debt.amountDue,
});

/** "GW11, GW12" */
export const weekList = (debts: { gameweek: { fplEventId: number } }[]) =>
  debts.map((debt) => `GW${debt.gameweek.fplEventId}`).join(", ");

/** "Nat FC (GW12), asrat (GW11, GW12)": one entry per person, in the order given. */
export function debtorList(debts: Debt[]): string {
  const byMember = new Map<number, Debt[]>();
  for (const debt of debts) byMember.set(debt.memberId, [...(byMember.get(debt.memberId) ?? []), debt]);
  return [...byMember.values()].map((own) => `${own[0]!.member.fplManagerName} (${weekList(own)})`).join(", ");
}

export const totalOf = (debts: { amountDue: number }[]) => debts.reduce((sum, debt) => sum + debt.amountDue, 0);

/** A fee someone still owes: a missed gameweek (a debt), or this week's. Whole birr. */
export interface OpenFee {
  obligationId: number;
  gameweek: number;
  amount: number;
}

const oldestFirst = (fees: OpenFee[]) => [...fees].sort((a, b) => a.gameweek - b.gameweek);

/**
 * An unpaid winner's debts come off their prize, oldest first. Only whole fees are taken, so a fee bigger than what's
 * left of the prize stays owed.
 */
export function prizeOffsets(share: number, debts: OpenFee[]): { taken: OpenFee[]; toSend: number } {
  const taken: OpenFee[] = [];
  let toSend = share;
  for (const debt of oldestFirst(debts)) {
    if (debt.amount > toSend) continue;
    taken.push(debt);
    toSend -= debt.amount;
  }
  return { taken, toSend };
}

export type WeekHint =
  { kind: "none" } | { kind: "previous" } | { kind: "current" } | { kind: "gameweek"; gameweek: number };

/** What a screenshot's caption says about which week it pays for, as people write it in the group. */
export function captionWeekHint(text: string | undefined): WeekHint {
  const caption = (text ?? "").toLowerCase();
  const numbered = /\b(?:gw|gameweek)\s*(\d{1,2})\b/.exec(caption);
  if (numbered) return { kind: "gameweek", gameweek: Number(numbered[1]) };
  if (/\b(previous|prev|last week|last gw|missed)\b/.test(caption) || caption.includes("ያለፈ")) {
    return { kind: "previous" };
  }
  if (/\b(this week|this gw|current)\b/.test(caption)) return { kind: "current" };
  return { kind: "none" };
}

export type PaymentPick =
  | { kind: "pay"; fees: OpenFee[] }
  | { kind: "ask"; fees: OpenFee[] }
  | { kind: "short"; due: number }
  | { kind: "none" };

/**
 * Which fees a payment clears. One fee owed: that one. Enough for several: the week the caption names, then the
 * oldest. Enough for just one when more are owed: the caption decides, or the payer is asked.
 */
export function pickPaymentTargets(input: {
  amount: number;
  debts: OpenFee[];
  current: OpenFee | null;
  hint: WeekHint;
}): PaymentPick {
  const { amount, hint } = input;
  const debts = oldestFirst(input.debts);
  const owed = input.current ? [...debts, input.current] : debts;
  if (owed.length === 0) return { kind: "none" };

  const smallest = Math.min(...owed.map((fee) => fee.amount));
  if (amount < smallest) return { kind: "short", due: smallest };

  const named =
    hint.kind === "previous"
      ? debts[0]
      : hint.kind === "current"
        ? (input.current ?? undefined)
        : hint.kind === "gameweek"
          ? owed.find((fee) => fee.gameweek === hint.gameweek)
          : undefined;

  // Fill with the named week first, then the oldest, while the amount lasts.
  const order = named ? [named, ...owed.filter((fee) => fee !== named)] : owed;
  const fees: OpenFee[] = [];
  let left = amount;
  for (const fee of order) {
    if (fee.amount > left) continue;
    fees.push(fee);
    left -= fee.amount;
  }

  if (owed.length > 1 && fees.length === 1 && !named) return { kind: "ask", fees: owed };
  return { kind: "pay", fees };
}

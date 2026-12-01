import { describe, expect, it } from "vitest";
import { captionWeekHint, pickPaymentTargets, prizeOffsets, type OpenFee } from "./debts.js";

const fee = (obligationId: number, gameweek: number, amount = 100): OpenFee => ({ obligationId, gameweek, amount });

describe("prizeOffsets", () => {
  it("takes what a winner owes from their prize, oldest first", () => {
    expect(prizeOffsets(800, [fee(2, 13), fee(1, 12)])).toEqual({ taken: [fee(1, 12), fee(2, 13)], toSend: 600 });
  });

  it("takes nothing from someone who owes nothing", () => {
    expect(prizeOffsets(800, [])).toEqual({ taken: [], toSend: 800 });
  });

  it("takes only whole fees that fit, and the rest stays owed", () => {
    expect(prizeOffsets(150, [fee(1, 12), fee(2, 13)])).toEqual({ taken: [fee(1, 12)], toSend: 50 });
    expect(prizeOffsets(100, [fee(1, 12)])).toEqual({ taken: [fee(1, 12)], toSend: 0 });
    expect(prizeOffsets(60, [fee(1, 12)])).toEqual({ taken: [], toSend: 60 });
  });
});

describe("captionWeekHint", () => {
  it("reads a gameweek number", () => {
    expect(captionWeekHint("this is for GW12")).toEqual({ kind: "gameweek", gameweek: 12 });
    expect(captionWeekHint("gw 9 payment @pot_bot")).toEqual({ kind: "gameweek", gameweek: 9 });
    expect(captionWeekHint("Gameweek 13")).toEqual({ kind: "gameweek", gameweek: 13 });
  });

  it("reads 'previous' and friends, in English or Amharic", () => {
    for (const text of ["this is for previous", "for the prev week", "last week's fee", "missed one", "ያለፈው"]) {
      expect(captionWeekHint(text)).toEqual({ kind: "previous" });
    }
  });

  it("reads 'this week'", () => {
    expect(captionWeekHint("for this week")).toEqual({ kind: "current" });
  });

  it("says nothing when there's no hint", () => {
    expect(captionWeekHint("@pot_bot paid")).toEqual({ kind: "none" });
    expect(captionWeekHint(undefined)).toEqual({ kind: "none" });
  });
});

describe("pickPaymentTargets", () => {
  const none = { kind: "none" } as const;
  const current = fee(3, 13);

  it("pays the only fee owed", () => {
    expect(pickPaymentTargets({ amount: 101, debts: [], current, hint: none })).toEqual({
      kind: "pay",
      fees: [current],
    });
    expect(pickPaymentTargets({ amount: 101, debts: [fee(1, 12)], current: null, hint: none })).toEqual({
      kind: "pay",
      fees: [fee(1, 12)],
    });
  });

  it("asks when one fee could be for either week", () => {
    expect(pickPaymentTargets({ amount: 101, debts: [fee(1, 12)], current, hint: none })).toEqual({
      kind: "ask",
      fees: [fee(1, 12), current],
    });
  });

  it("follows the caption instead of asking", () => {
    const debts = [fee(1, 11), fee(2, 12)];
    expect(pickPaymentTargets({ amount: 101, debts, current, hint: { kind: "previous" } })).toEqual({
      kind: "pay",
      fees: [fee(1, 11)],
    });
    expect(pickPaymentTargets({ amount: 101, debts, current, hint: { kind: "gameweek", gameweek: 12 } })).toEqual({
      kind: "pay",
      fees: [fee(2, 12)],
    });
    expect(pickPaymentTargets({ amount: 101, debts, current, hint: { kind: "current" } })).toEqual({
      kind: "pay",
      fees: [current],
    });
  });

  it("asks when the caption names a week that isn't owed", () => {
    const pick = pickPaymentTargets({
      amount: 101,
      debts: [fee(1, 12)],
      current,
      hint: { kind: "gameweek", gameweek: 9 },
    });
    expect(pick.kind).toBe("ask");
  });

  it("clears several fees when the amount covers them, oldest first", () => {
    const debts = [fee(2, 12), fee(1, 11)];
    expect(pickPaymentTargets({ amount: 205, debts, current, hint: none })).toEqual({
      kind: "pay",
      fees: [fee(1, 11), fee(2, 12)],
    });
    expect(pickPaymentTargets({ amount: 300, debts, current, hint: none })).toEqual({
      kind: "pay",
      fees: [fee(1, 11), fee(2, 12), current],
    });
  });

  it("with a caption and enough for two, pays the named week first, then the oldest", () => {
    const debts = [fee(1, 11), fee(2, 12)];
    expect(pickPaymentTargets({ amount: 200, debts, current, hint: { kind: "current" } })).toEqual({
      kind: "pay",
      fees: [current, fee(1, 11)],
    });
  });

  it("is short when it doesn't cover any fee, and none when nothing is owed", () => {
    expect(pickPaymentTargets({ amount: 50, debts: [fee(1, 12)], current, hint: none })).toEqual({
      kind: "short",
      due: 100,
    });
    expect(pickPaymentTargets({ amount: 100, debts: [], current: null, hint: none })).toEqual({ kind: "none" });
  });
});

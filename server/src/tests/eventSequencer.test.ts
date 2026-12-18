import { describe, expect, it } from "vitest";
import { sequenceEvents, type SequencedEvent } from "../services/eventSequencer";

const ev = (id: string, ledger: number, txIndex = 0, opIndex = 0, eventIndex = 0): SequencedEvent => ({
  id, ledger, txIndex, opIndex, eventIndex,
});
const EVENTS = [ev("e", 10, 1), ev("a", 9), ev("c", 10, 0, 1), ev("b", 10, 0, 0, 2), ev("d", 10, 0, 0, 1)];

describe("eventSequencer (#1395)", () => {
  it("orders by ledger, tx, op, event index", () => {
    expect(sequenceEvents(EVENTS).map((e) => e.id)).toEqual(["a", "d", "b", "c", "e"]);
  });

  it("is independent of arrival order", () => {
    expect(sequenceEvents([...EVENTS].reverse()).map((e) => e.id)).toEqual(sequenceEvents(EVENTS).map((e) => e.id));
  });

  it("drops duplicates and breaks ties by id", () => {
    expect(sequenceEvents([ev("z", 1), ev("m", 1), ev("m", 1)]).map((e) => e.id)).toEqual(["m", "z"]);
  });

  it("resumes strictly after a checkpoint", () => {
    expect(sequenceEvents(EVENTS, ev("d", 10, 0, 0, 1)).map((e) => e.id)).toEqual(["b", "c", "e"]);
  });
});

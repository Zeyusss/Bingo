// Row 194: `attempts` was reset in `onopen`, so a connection that opened and
// dropped immediately never exhausted its retry budget - the delay stayed at one
// second and the socket reconnected forever. The budget now resets only for a
// connection that stayed open long enough to be a working one.

import {
  ReconnectBudget,
  RETRY_MAX_MS,
  STABLE_OPEN_MS,
} from "@packages/utils/socket-retry";

const t0 = 1_000_000;

it("doubles the wait for a connection that never opens", () => {
  const budget = new ReconnectBudget();

  expect(budget.noteClosed(t0)).toBe(1_000);
  expect(budget.noteClosed(t0)).toBe(2_000);
  expect(budget.noteClosed(t0)).toBe(4_000);
});

it("keeps growing when a connection opens and drops straight away", () => {
  const budget = new ReconnectBudget();

  // Twelve flaps of a connection that opened and closed at once. Before the fix
  // every one of these returned 1000 and the socket never stopped reconnecting.
  const delays = Array.from({ length: 12 }, (_, i) => {
    budget.noteOpen(t0 + i * 10);
    return budget.noteClosed(t0 + i * 10);
  });

  expect(delays[0]).toBe(1_000);
  expect(delays[1]).toBe(2_000);
  expect(delays[5]).toBe(RETRY_MAX_MS);
  expect(delays[11]).toBe(RETRY_MAX_MS);
  // The budget is spent, not reset: the eleventh wait is not back to one second.
  expect(delays[11]).toBeGreaterThan(delays[0]);
});

it("resets for a connection that stayed up", () => {
  const budget = new ReconnectBudget();

  budget.noteClosed(t0);
  budget.noteClosed(t0);
  expect(budget.noteClosed(t0)).toBe(4_000);

  budget.noteOpen(t0);
  // One millisecond short of stable is not stable.
  expect(budget.noteClosed(t0 + STABLE_OPEN_MS - 1)).toBe(8_000);

  budget.noteOpen(t0);
  expect(budget.noteClosed(t0 + STABLE_OPEN_MS)).toBe(1_000);
});

it("caps the wait at thirty seconds", () => {
  const budget = new ReconnectBudget();

  for (let i = 0; i < 20; i += 1) budget.noteClosed(t0);

  expect(budget.noteClosed(t0)).toBe(RETRY_MAX_MS);
});

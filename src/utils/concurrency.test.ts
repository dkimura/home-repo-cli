import { describe, expect, test } from "bun:test";

import { mapWithConcurrency } from "./concurrency.ts";

describe("mapWithConcurrency", () => {
  test("enforces bounded concurrency and preserves result order", async () => {
    const items = [10, 20, 30, 40, 50];
    let active = 0;
    let maxActive = 0;
    const gates = items.map(() => Promise.withResolvers<boolean>());
    let startedCount = 0;

    const twoStarted = Promise.withResolvers<boolean>();

    const taskPromise = mapWithConcurrency(items, 2, async (item, index) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      startedCount += 1;

      if (startedCount === 2) {
        twoStarted.resolve(true);
      }

      await gates[index]?.promise;
      active -= 1;

      return `${index}:${item * 2}`;
    });

    await twoStarted.promise;
    expect(maxActive).toBe(2);

    for (const gate of gates) {
      gate.resolve(true);
    }

    const results = await taskPromise;

    expect(maxActive).toBe(2);
    expect(results).toEqual(["0:20", "1:40", "2:60", "3:80", "4:100"]);
  });

  test("handles NaN concurrency and arrays containing undefined", async () => {
    const items: (string | undefined)[] = ["a", undefined, "c"];

    const results = await mapWithConcurrency(
      items,
      Number.NaN,
      async (item) => {
        await Promise.resolve();

        return item === undefined ? "none" : item.toUpperCase();
      }
    );

    expect(results).toEqual(["A", "none", "C"]);
  });
});

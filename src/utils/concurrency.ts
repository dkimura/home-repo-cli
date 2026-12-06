/**
 * Run async tasks over an array with bounded concurrency while preserving result order.
 */
export const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
) => {
  const limit = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency))
    : 1;

  const results: R[] = Array.from({ length: items.length });
  const iterator = items.entries();

  const runNext = async () => {
    const step = iterator.next();

    if (step.done === true) {
      return;
    }

    const [currentIndex, item] = step.value;
    results[currentIndex] = await worker(item, currentIndex);

    await runNext();
  };

  const workerCount = Math.min(limit, items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      await runNext();
    })
  );

  return results;
};

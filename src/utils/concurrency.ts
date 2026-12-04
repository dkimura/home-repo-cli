/**
 * Run async tasks over an array with bounded concurrency while preserving result order.
 */
export const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
) => {
  const limit = Math.max(1, Math.floor(concurrency));
  const results: R[] = Array.from({ length: items.length });
  let nextIndex = 0;

  const runNext = async () => {
    const currentIndex = nextIndex;

    if (currentIndex >= items.length) {
      return;
    }

    nextIndex += 1;
    const item = items[currentIndex];

    if (item !== undefined) {
      results[currentIndex] = await worker(item, currentIndex);
    }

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

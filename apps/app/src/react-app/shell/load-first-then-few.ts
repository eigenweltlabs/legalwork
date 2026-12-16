/** Load the first item at once and the rest at most `limit` at a time, in order. */
export async function loadFirstThenFew<T>(items: T[], limit: number, load: (item: T) => Promise<void>): Promise<void> {
  const [first, ...queue] = items;
  await Promise.all([
    ...(first === undefined ? [] : [load(first)]),
    ...Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) await load(next);
    }),
  ]);
}

/** Preserve input order. Stop taking work after the first failed read so a
 * failed report cannot continue issuing page requests in the background. */
export async function boundedReads<T>(reads: Array<() => Promise<T>>, concurrency = 3): Promise<T[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("Invalid read concurrency.");
  const results: T[] = [];
  let next = 0;
  const worker = async () => {
    while (next < reads.length) {
      const index = next++;
      try {
        results[index] = await reads[index]();
      } catch (error) {
        next = reads.length;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, reads.length) }, worker));
  return results;
}

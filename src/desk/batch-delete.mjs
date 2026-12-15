/**
 * Delete each unique file with at most three requests in flight. Failed files
 * stay separate so callers can retry them without repeating successful work.
 * @template {{id: string}} T
 * @param {T[]} files
 * @param {(file: T) => Promise<unknown>} remove
 * @param {(completed: number, total: number) => void} [onProgress]
 */
export async function batchDelete(files, remove, onProgress = () => {}) {
  const unique = [...new Map(files.map(file => [file.id, file])).values()];
  /** @type {{file: T, error?: string}[]} */
  const results = new Array(unique.length);
  let next = 0, completed = 0;
  const worker = async () => {
    while (next < unique.length) {
      const index = next++, file = unique[index];
      try { await remove(file); results[index] = { file }; }
      catch (error) { results[index] = { file, error: error instanceof Error ? error.message : '删除失败，请重试' }; }
      onProgress(++completed, unique.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, unique.length) }, worker));
  return {
    deleted: results.filter(result => result.error === undefined).map(result => result.file),
    failed: results.filter(result => result.error !== undefined).map(result => ({ file: result.file, error: result.error ?? '删除失败，请重试' })),
  };
}

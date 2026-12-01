/**
 * Run `worker` over `items` with at most `limit` running at once. Results keep input order.
 * A failing item yields `undefined` and is reported through `onError` instead of aborting the batch.
 */
export async function mapLimit<T, R>(
    items: T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>,
    onError?: (item: T, error: unknown) => void
): Promise<(R | undefined)[]> {
    const results: (R | undefined)[] = new Array(items.length);
    let next = 0;
    const run = async () => {
        while (next < items.length) {
            const i = next++;
            try {
                results[i] = await worker(items[i], i);
            } catch (e) {
                results[i] = undefined;
                onError?.(items[i], e);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
    return results;
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void {
    let t: number | undefined;
    return (...args: A) => {
        window.clearTimeout(t);
        t = window.setTimeout(() => fn(...args), ms);
    };
}

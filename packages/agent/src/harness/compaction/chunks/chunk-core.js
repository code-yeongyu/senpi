/**
 * Reference implementation of the append-only compaction chunk log.
 *
 * Pure and dependency-free on purpose: the tla-ts models import these functions directly, and the
 * implementation PR is expected to ship them (same names, same semantics) so the models keep checking
 * the code that runs. Text is abstract here (short ids); the product passes rendered chunk text and a
 * token estimator as `cost`.
 */
const utf8ByteLength = (text) => new TextEncoder().encode(text).byteLength;
/** Truncate by UTF-8 bytes without splitting a code point, with a visible omission marker. */
export const truncateUtf8 = (text, maxBytes = 4096) => {
    if (utf8ByteLength(text) <= maxBytes)
        return text;
    const marker = "… [truncated]";
    const budget = Math.max(0, maxBytes - utf8ByteLength(marker));
    let end = Math.min(text.length, budget);
    while (end > 0 && utf8ByteLength(text.slice(0, end)) > budget)
        end--;
    return `${text.slice(0, end)}${marker}`;
};
export const buildChunk = (seq, slots, anchor) => {
    const tag = (text) => ({ text, seq });
    const work = (item) => typeof item === "string" ? { id: item, seq } : { id: item.id, text: item.text, seq };
    return {
        seq,
        lo: seq,
        kind: slots.opaque.length > 0 ? "plain" : "model",
        anchor,
        goal: slots.goal.map(tag),
        decisions: slots.decisions.map((decision) => ({
            key: decision.key,
            decision: decision.decision ?? decision.value ?? "",
            why: decision.why,
            seq,
        })),
        facts: slots.facts.map(tag),
        // A chunk that lists one id under both Done and Todo is settled here: Done wins.
        done: slots.done.map(work),
        todo: slots.todo
            .filter((item) => {
            const id = typeof item === "string" ? item : item.id;
            return !slots.done.some((done) => (typeof done === "string" ? done : done.id) === id);
        })
            .map(work),
        forbidden: slots.forbidden.map(tag),
        opaque: slots.opaque.map(tag),
        evicted: 0,
    };
};
/** Exact-text union. A repeated string keeps its newest occurrence; nothing is paraphrased or merged. */
const unionByText = (items) => items.filter((item, index) => items.findLastIndex((other) => other.text === item.text) === index);
/** Newer supersedes older: one decision per key, the one with the highest sequence number. */
const newestPerKey = (decisions) => decisions.filter((decision, index) => decisions.findLastIndex((other) => other.key === decision.key) === index);
const newest = (items, id) => items.reduce((seq, item) => (item.id === id && item.seq > seq ? item.seq : seq), 0);
/** Done removes Todo: an id ends in the state of its newest mention, and Done wins a tie. */
const reconcile = (done, todo) => {
    const ids = [...done, ...todo].map((item) => item.id).filter((id, index, all) => all.indexOf(id) === index);
    const bySeq = (left, right) => left.seq - right.seq;
    const settled = ids.map((id) => ({ id, doneSeq: newest(done, id), todoSeq: newest(todo, id) }));
    return {
        done: settled
            .filter((item) => item.doneSeq >= item.todoSeq)
            .map((item) => ({ id: item.id, seq: item.doneSeq }))
            .sort(bySeq),
        todo: settled
            .filter((item) => item.doneSeq < item.todoSeq)
            .map((item) => ({ id: item.id, seq: item.todoSeq }))
            .sort(bySeq),
    };
};
/** Merge consecutive chunks without a model call. Lossless for Goal, Facts, Forbidden and opaque text. */
export const rollup = (batch) => {
    const first = batch[0];
    const last = batch[batch.length - 1];
    if (first === undefined || last === undefined)
        throw new Error("rollup needs at least one chunk");
    const work = reconcile(batch.flatMap((chunk) => chunk.done), batch.flatMap((chunk) => chunk.todo));
    return {
        seq: last.seq,
        lo: first.lo,
        kind: "rollup",
        anchor: first.anchor,
        goal: unionByText(batch.flatMap((chunk) => chunk.goal)),
        decisions: newestPerKey(batch.flatMap((chunk) => chunk.decisions)),
        facts: unionByText(batch.flatMap((chunk) => chunk.facts)),
        done: work.done,
        todo: work.todo,
        forbidden: unionByText(batch.flatMap((chunk) => chunk.forbidden)),
        opaque: batch.flatMap((chunk) => chunk.opaque),
        evicted: batch.reduce((count, chunk) => count + chunk.evicted, 0),
    };
};
/** The decision a reader must follow for `key`: the newest one anywhere in the log. */
export const decisionFor = (log, key) => newestPerKey(log.flatMap((chunk) => chunk.decisions)).find((decision) => decision.key === key);
/** Open and finished work across the whole log, after Done-removes-Todo. */
export const resolveWork = (log) => reconcile(log.flatMap((chunk) => chunk.done), log.flatMap((chunk) => chunk.todo));
/** Eviction order under the hard cap. Forbidden goes last and only when nothing else is left; the anchor never goes. */
const EVICTION_ORDER = ["done", "opaque", "facts", "decisions", "goal", "todo"];
const pickVictim = (head, allowForbidden) => {
    const slot = EVICTION_ORDER.find((name) => head[name].length > 0);
    if (slot !== undefined)
        return slot;
    return allowForbidden && head.forbidden.length > 0 ? "forbidden" : undefined;
};
const label = (item) => {
    if ("text" in item && item.text !== undefined)
        return item.text;
    if ("key" in item)
        return `${item.key}=${item.decision ?? item.value ?? ""}${item.why ? ` (${item.why})` : ""}`;
    if ("id" in item)
        return item.id;
    return item.text;
};
/** Remove the oldest item of `slot` and return its ledger line. Lists are kept in ascending seq order. */
const evictOldest = (head, slot) => {
    const [victim, ...rest] = head[slot];
    if (victim === undefined)
        throw new Error(`nothing to evict from ${slot}`);
    return {
        head: { ...head, [slot]: rest, evicted: head.evicted + 1 },
        line: `${slot}:${label(victim)}@${victim.seq}`,
    };
};
/**
 * Bring a log that just received one appended chunk back inside its bounds, in code only.
 *
 * 1. Too many live chunks: roll the oldest `batch` into one. Nothing is lost.
 * 2. Over the hard cap: roll everything into one chunk (still nothing lost), then evict oldest-first in
 *    EVICTION_ORDER until the cap holds, and on down to `lowWater` so the next append does not evict again.
 *    Every eviction returns a ledger line and raises the head's visible tombstone count.
 *
 * A log already inside its bounds comes back unchanged, which is what makes replay idempotent.
 */
export const enforce = (log, config, cost) => {
    let out = [...log];
    const evicted = [];
    const total = () => out.reduce((sum, chunk) => sum + cost(chunk), 0);
    const evict = (allowForbidden) => {
        const head = out[0];
        const slot = head === undefined ? undefined : pickVictim(head, allowForbidden);
        if (head === undefined || slot === undefined)
            return false;
        const result = evictOldest(head, slot);
        out = [result.head, ...out.slice(1)];
        evicted.push(result.line);
        return true;
    };
    if (out.length > config.maxLive)
        out = [rollup(out.slice(0, config.batch)), ...out.slice(config.batch)];
    if (total() <= config.cap)
        return { log: out, evicted };
    out = [rollup(out)];
    if (total() <= config.cap)
        return { log: out, evicted };
    while (total() > config.cap && evict(true)) { }
    while (total() > config.lowWater && evict(false)) { }
    return { log: out, evicted };
};
//# sourceMappingURL=chunk-core.js.map
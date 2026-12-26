const KEYS = ["goal", "decisions", "facts", "done", "todo", "forbidden"];
const strings = (value, name, errors) => {
    if (!Array.isArray(value)) {
        errors.push(`${name} must be an array`);
        return [];
    }
    const result = [];
    for (const item of value) {
        if (typeof item !== "string" || item.trim() === "" || item.length > 2000)
            errors.push(`${name} has invalid item`);
        else
            result.push(item);
    }
    if (result.length > 64)
        errors.push(`${name} has too many items`);
    return result;
};
export function parseChunkAnswer(answer, sourceText, seq, knownTodoIds = []) {
    let text = answer.trim();
    if (text.startsWith("```")) {
        const lines = text.split("\n");
        if (lines.at(-1)?.trim() !== "```")
            return { errors: ["unclosed code fence"] };
        text = lines.slice(1, -1).join("\n").trim();
    }
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        return { errors: ["invalid JSON"] };
    }
    const errors = [];
    if (value === null || typeof value !== "object" || Array.isArray(value))
        return { errors: ["answer must be an object"] };
    for (const key of Object.keys(value))
        if (!KEYS.includes(key))
            errors.push(`unknown key: ${key}`);
    for (const key of KEYS)
        if (!(key in value))
            errors.push(`missing key: ${key}`);
    const goal = strings(value.goal, "goal", errors);
    const facts = strings(value.facts, "facts", errors);
    const todo = [];
    if (!Array.isArray(value.todo))
        errors.push("todo must be an array");
    else
        for (const [index, item] of value.todo.entries()) {
            const explicitId = typeof item === "string"
                ? undefined
                : item && typeof item === "object" && typeof item.id === "string"
                    ? item.id
                    : undefined;
            const text = typeof item === "string"
                ? item
                : item && typeof item === "object" && typeof item.text === "string"
                    ? item.text
                    : undefined;
            if (!text || text.length > 2000) {
                errors.push("todo has invalid item");
                continue;
            }
            todo.push({ id: explicitId ?? `t${seq}.${index + 1}`, text });
        }
    const forbidden = strings(value.forbidden, "forbidden", errors);
    const decisions = [];
    if (!Array.isArray(value.decisions))
        errors.push("decisions must be an array");
    else
        for (const item of value.decisions) {
            if (!item ||
                typeof item !== "object" ||
                typeof item.key !== "string" ||
                (typeof item.decision !== "string" && typeof item.value !== "string"))
                errors.push("decisions has invalid item");
            else
                decisions.push({
                    key: item.key,
                    value: item.decision ?? item.value,
                    ...(item.why ? { why: item.why } : {}),
                });
        }
    const done = [];
    if (!Array.isArray(value.done))
        errors.push("done must be an array");
    else
        for (const [index, item] of value.done.entries()) {
            const explicitId = typeof item === "string"
                ? item
                : item && typeof item === "object" && typeof item.id === "string"
                    ? item.id
                    : undefined;
            const text = item && typeof item === "object" && typeof item.text === "string" ? item.text : undefined;
            const id = explicitId ?? (text === undefined ? undefined : `t${seq}.${index + 1}`);
            if (id === undefined)
                errors.push("done has invalid item");
            else if (explicitId !== undefined && knownTodoIds.length > 0 && !knownTodoIds.includes(id))
                errors.push(`unknown done id: ${id}`);
            else
                done.push(id);
        }
    for (const fact of facts)
        for (const literal of fact.match(/`([^`]+)`/g) ?? [])
            if (!sourceText.includes(literal.slice(1, -1)))
                errors.push(`fact lacks provenance: ${literal}`);
    for (const constraint of forbidden)
        if (!sourceText.includes(constraint))
            errors.push("forbidden lacks provenance");
    if (errors.length > 0)
        return { errors };
    return { slots: { goal, decisions, facts, done, todo, forbidden, opaque: [] }, errors: [] };
}
//# sourceMappingURL=chunk-schema.js.map
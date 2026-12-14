/** Runtime validation helpers for values crossing the App Server JSON boundary. */
/** Return a JSON object or reject the named protocol value. */
export function object(value, label) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`codex-plugin-dsh: App Server returned invalid ${label}`);
    }
    return value;
}
/** Return a non-empty string or reject the named protocol value. */
export function string(value, label) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`codex-plugin-dsh: App Server returned invalid ${label}`);
    }
    return value;
}
/** Normalize an unknown rejection into an Error without discarding its text. */
export function thrown(value) {
    return value instanceof Error ? value : new Error(String(value));
}
/** Read an optional string field from a JSON object. */
export function optionalString(value) {
    return typeof value === 'string' ? value : undefined;
}

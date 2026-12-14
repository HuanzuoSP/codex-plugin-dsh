/** Runtime validation helpers for values crossing the App Server JSON boundary. */
/** Return a JSON object or reject the named protocol value. */
export declare function object(value: unknown, label: string): Record<string, unknown>;
/** Return a non-empty string or reject the named protocol value. */
export declare function string(value: unknown, label: string): string;
/** Normalize an unknown rejection into an Error without discarding its text. */
export declare function thrown(value: unknown): Error;
/** Read an optional string field from a JSON object. */
export declare function optionalString(value: unknown): string | undefined;

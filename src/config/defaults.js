/** Reply reserve per request. Room for reasoning plus a large edit, far below 256k. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384
/** Cap in characters (~1k tokens) for one `read` or `bash` result, vs dsh's own 51,200 bytes. */
export const DEFAULT_BASH_MAX_CHARS = 8_000

/**
 * One character of whitespace or the invisible format characters copy-paste
 * carries around an address (zero-width space/joiners, word joiner, BOM, soft
 * hyphen, bidi marks, embeddings and isolates). `\s` covers Unicode whitespace
 * including NBSP and the BOM but not NEL (U+0085), which Rust's
 * `char::is_whitespace` does include, so it is listed. Mirrors
 * `tls.rs::clean_endpoint_input` - keep the two sets in step.
 */
const EDGE_JUNK_CHAR = /[\s\u0085\u00AD\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069]/;

/**
 * Clean an endpoint as the user entered it, typed or pasted (#675): strip
 * leading/trailing whitespace and invisible characters, keep everything inside.
 * The backend applies the same cleaning before it validates and stores, so this
 * only keeps the field showing what will actually be saved.
 *
 * A two-index scan, not a `^[..]+|[..]+$` regex: that pattern backtracks across
 * every interior run, which is quadratic, and endpoints read from a shared
 * `.stalx` reach this through `endpointsMatch`.
 */
export function cleanEndpointInput(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && EDGE_JUNK_CHAR.test(input.charAt(start))) start += 1;
  while (end > start && EDGE_JUNK_CHAR.test(input.charAt(end - 1))) end -= 1;
  return input.slice(start, end);
}

/**
 * The one spelling of the SpeleoDB server `endpoint` names: what to compare and key
 * by, never the text. Scheme, host, port and path each name another deployment;
 * everything else is spelling (docs/SpeleoDB.md, Server identity).
 *
 * Mirrors `auth.rs::normalize_endpoint` rather than asking it: the comparison runs
 * before any IPC. Keep the two in step - both test the same table.
 */
export function normalizeEndpoint(endpoint: string): string {
  const trimmed = cleanEndpointInput(endpoint);
  try {
    // Without a scheme `URL` refuses a bare host, and reads `host:8000` as the
    // scheme `host:`.
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    // `URL` already lowercases the scheme and host and drops a port that is its
    // scheme's default, so `:443` on https and the implicit form are identical.
    return `${url.protocol}//${url.host}${withoutTrailingSlashes(url.pathname)}`;
  } catch {
    // Anything `URL` will not parse: the same lightweight fallback the Rust
    // takes, rather than an error the caller cannot act on.
    return withoutTrailingSlashes(trimmed).toLowerCase();
  }
}

/** A scan, not a `/\/+$/` regex, for the reason {@link cleanEndpointInput} gives. */
function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === '/') end -= 1;
  return text.slice(0, end);
}

/** Whether `a` and `b` name the same deployment. */
export function endpointsMatch(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  return !!a && !!b && normalizeEndpoint(a) === normalizeEndpoint(b);
}

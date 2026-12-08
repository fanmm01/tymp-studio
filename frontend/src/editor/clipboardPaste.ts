import type { VoiceClipboardBundle } from './auxTransaction';

export const TYMP_BUNDLE_MIME = 'application/x-tymp-bundle';
export const TYMP_BUNDLE_WEB_MIME = 'web application/x-tymp-bundle';

export type ResolvedPastePayload =
  | { kind: 'bundle'; bundle: VoiceClipboardBundle; includeAux: boolean }
  | { kind: 'plain'; text: string }
  | { kind: 'empty' };

/**
 * Resolves clipboard data for a grid paste event.
 *
 * SECURITY / CORRECTNESS (#16):
 * Structured aux rows are restored ONLY when the clipboard event explicitly carries
 * `application/x-tymp-bundle` (or its Async Clipboard API `web ` counterpart).
 * If only `text/plain` arrives (for example, copied from an external editor whose digits
 * happen to match a previous in-app copy), we ALWAYS paste strictly as plain text so
 * stale in-app aux symbols can never leak into unrelated pastes.
 */
export function resolveGridPastePayload(
  getData: (mime: string) => string | undefined | null,
  includeAux: boolean
): ResolvedPastePayload {
  const rawCustom = (getData(TYMP_BUNDLE_MIME) || getData(TYMP_BUNDLE_WEB_MIME) || '').trim();
  if (rawCustom) {
    try {
      const parsed = JSON.parse(rawCustom) as Partial<VoiceClipboardBundle>;
      if (
        parsed &&
        parsed.kind === 'tymp-voice-bundle' &&
        typeof parsed.numericSlice === 'string' &&
        typeof parsed.width === 'number' &&
        Array.isArray(parsed.auxAboveSlices)
      ) {
        return { kind: 'bundle', bundle: parsed as VoiceClipboardBundle, includeAux };
      }
    } catch {
      // Malformed custom payload falls through to plain text safely.
    }
  }

  const rawPlain = getData('text/plain') ?? '';
  if (!rawPlain) return { kind: 'empty' };
  return { kind: 'plain', text: rawPlain };
}

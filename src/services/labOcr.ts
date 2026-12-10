/**
 * Lab OCR client — Master Refactor Plan v3.1 §10.1.
 *
 * Sends a photo (or PDF rendered to image) to the Supabase `lab-scan`
 * edge function, which routes the image through a vision model and
 * returns structured lab values that match PepTalk's `LabValue` shape.
 *
 * Mirrors the working `food-scan` pattern in app/nutrition/meal-scan.tsx
 * (image → base64 → edge fn → structured items).
 *
 * Server-side `lab-scan` edge function ships separately. Until it's
 * deployed, this adapter resolves to `{ ok: false, reason: 'unavailable' }`
 * and the caller falls back to manual entry — same fail-soft behaviour
 * as the side-effect store sync.
 */

import type { LabParsedValue } from './labParsers/types';

export interface LabOcrResult {
  ok: boolean;
  /** Structured values ready to merge into useLabResultsStore. */
  values: LabParsedValue[];
  /** Optional draw date pulled from the report header. */
  drawDate?: string;
  /** Vendor the model identified, if any. */
  vendor?: string;
  /** Lines the model surfaced for manual review. */
  unmappedLines: string[];
  reason?: 'unavailable' | 'failed' | 'no_match';
  error?: string;
}

export async function recognizeLabPhoto(uri: string): Promise<LabOcrResult> {
  // App Review 5.1.2: explicit consent before sending the lab photo to the vision model.
  const { ensureAiConsent } = await import('../utils/ensureAiConsent');
  if (!(await ensureAiConsent())) {
    return { ok: false, values: [], unmappedLines: [], reason: 'unavailable' };
  }
  try {
    const { supabase } = await import('./supabase');
    // Match the food-scan pattern: read the image as base64 client-side
    // and POST it to the edge function. PDFs require a render-to-image
    // step first which is out of scope here — manual paste-text is the
    // fall-through for PDF inputs.
    // lib/imageBase64 reads the photo on native AND the PWA (expo-file-system
    // has no readAsStringAsync on web, so lab OCR always failed there).
    const { readImageAsBase64 } = await import('../lib/imageBase64');
    const base64 = await readImageAsBase64(uri);

    const { data, error } = await (supabase as any).functions.invoke(
      'lab-scan',
      { body: { imageBase64: base64 } },
    );

    if (error) {
      // Edge fn missing → manual entry stays the path. The status is on
      // error.context, not error.status (which never exists), so every
      // refusal used to read as 'unavailable' and the screen said OCR was
      // "rolling out" for a daily limit or a tier gate.
      const { readEdgeFunctionError } = await import('../lib/edgeFunctionError');
      const e = await readEdgeFunctionError(error);
      const serverSaid = e.status !== null && e.status !== 404 && e.status !== 503 && !!e.message;
      return {
        ok: false,
        values: [],
        unmappedLines: [],
        reason: serverSaid || (e.status ?? 0) >= 500 ? 'failed' : 'unavailable',
        error: e.message ?? 'Edge function unavailable',
      };
    }

    // The lab-scan edge function returns markers under `results` and notes
    // under `unmappedNotes` (not values/unmappedLines). Reading the wrong keys
    // made this always return ok:false — the Pro lab-photo scan never worked.
    if (!data || !Array.isArray(data.results) || data.results.length === 0) {
      return {
        ok: false,
        values: [],
        unmappedLines: data?.unmappedNotes ?? [],
        reason: 'no_match',
      };
    }

    return {
      ok: true,
      values: data.results as LabParsedValue[],
      drawDate: data.drawDate,
      vendor: data.vendor,
      unmappedLines: data.unmappedNotes ?? [],
    };
  } catch (err) {
    return {
      ok: false,
      values: [],
      unmappedLines: [],
      reason: 'unavailable',
      error: err instanceof Error ? err.message : 'OCR pipeline error',
    };
  }
}

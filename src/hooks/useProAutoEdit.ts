import { useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'react-toastify';
import { useTranslation } from 'react-i18next';
import { v4 as uuidv4 } from 'uuid';
import { useEditorStore } from '../store/useEditorStore';
import { useProcessStore } from '../store/useProcessStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { useEditorActions, withRotation } from './useEditorActions';
import { Invokes } from '../types/invokes';
import { Mask, SubMask, SubMaskMode } from '../types/masks';
import type { SelectedImage } from '../types/editor';
import {
  Adjustments,
  AutoAdjustMode,
  INITIAL_MASK_ADJUSTMENTS,
  INITIAL_MASK_CONTAINER,
  MaskAdjustments,
  MaskContainer,
  mergeActiveTools,
} from '../utils/adjustments';
import { formatMaskTypeName } from '../utils/maskNames';
import {
  WhiteBalance,
  WhiteBalanceMode,
  getWhiteBalanceMode,
  resolveWhiteBalance,
  toRelativeWhiteBalance,
  withKelvinWhiteBalance,
  withRelativeWhiteBalance,
} from '../utils/whiteBalance';

/**
 * "Pro auto edit": one click that applies the basics a retoucher would do on
 * almost every photo, and keeps every step subtle so it reads as a natural
 * starting point rather than a look.
 *
 *  1. Tone: the existing auto analysis, pulled into a gentle, pro-style range.
 *  2. White balance: a partial correction toward neutral, capped so warm or
 *     cool scenes (sunsets, blue hour) keep their mood.
 *  3. Straighten: only small tilts, so deliberate angles are left alone.
 *  4. Detail: light sharpening, and noise reduction only at high ISO.
 *  5. Local masks: subject, background, sky (or a top gradient fallback) and a
 *     soft radial vignette, each as its own named mask the user can tweak.
 *
 * Masks it creates carry an id prefix so running it again replaces them
 * instead of stacking a second set.
 */

export const PRO_AUTO_MASK_PREFIX = 'pro-auto-';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number, digits = 0) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

// Tone limits. The auto analysis is good at finding the problem; these keep the
// fix restrained.
const TONE = {
  maxContrast: 20,
  minContrast: 6,
  minHighlightRecovery: -15,
  maxHighlightRecovery: -50,
  minShadowLift: 10,
  maxShadowLift: 35,
  minVibrance: 8,
  maxVibrance: 22,
  maxClarity: 12,
  minClarity: 4,
  maxDehaze: 10,
  maxExposure: 1.5,
};

// White balance: move this share of the way to neutral, and never more than
// this many mireds, so a sunset is cooled a little but never turned grey.
const WB_STRENGTH = 0.6;
const WB_MAX_MIRED_SHIFT = 40;
const WB_MAX_TINT_SHIFT = 12;
const WB_MIN_MIRED_SHIFT = 4;

// Straighten only small tilts; larger angles are usually intentional.
const MAX_AUTO_STRAIGHTEN_DEG = 5;
const MIN_AUTO_STRAIGHTEN_DEG = 0.2;

const LIGHT_SHARPENING = 15;
const NOISE_REDUCTION_BY_ISO: Array<[number, number, number]> = [
  // [minimum ISO, luma NR, color NR]
  [6400, 35, 35],
  [3200, 25, 30],
  [1600, 15, 25],
];

const SOFT_AI_FEATHER = 35;

const MASK_ADJUSTMENTS = {
  subject: { exposure: 0.15, shadows: 8, clarity: 10, vibrance: 5 },
  background: { exposure: -0.12, saturation: -8, clarity: -4 },
  sky: { exposure: -0.2, highlights: -20, vibrance: 12, dehaze: 6 },
  topGradient: { exposure: -0.15, highlights: -12 },
  vignette: { exposure: -0.22 },
};

const toMired = (kelvin: number) => 1_000_000 / kelvin;

const getIso = (image: SelectedImage | null): number | null => {
  const raw = image?.exif?.PhotographicSensitivity ?? image?.exif?.ISOSpeedRatings;
  const value = parseFloat(String(raw ?? '').split(/[ ,]/)[0]);
  return Number.isFinite(value) ? value : null;
};

const getTransformAdjustments = (adj: Adjustments) => ({
  transformDistortion: adj.transformDistortion,
  transformVertical: adj.transformVertical,
  transformHorizontal: adj.transformHorizontal,
  transformRotate: adj.transformRotate,
  transformAspect: adj.transformAspect,
  transformScale: adj.transformScale,
  transformXOffset: adj.transformXOffset,
  transformYOffset: adj.transformYOffset,
  lensDistortionAmount: adj.lensDistortionAmount,
  lensVignetteAmount: adj.lensVignetteAmount,
  lensTcaAmount: adj.lensTcaAmount,
  lensCorrectionMode: adj.lensCorrectionMode,
  lensMaker: adj.lensMaker,
  lensModel: adj.lensModel,
  lensDistortionEnabled: adj.lensDistortionEnabled,
  lensTcaEnabled: adj.lensTcaEnabled,
  lensVignetteEnabled: adj.lensVignetteEnabled,
});

/** The visible frame in oriented, uncropped image pixels (the space shape masks use). */
const getFrame = (image: SelectedImage, adj: Adjustments) => {
  const steps = adj.orientationSteps || 0;
  const rotated = steps === 1 || steps === 3;
  const width = (rotated ? image.height : image.width) || 1000;
  const height = (rotated ? image.width : image.height) || 1000;
  const crop = adj.crop as { unit?: string; x?: number; y?: number; width: number; height: number } | null;
  if (crop && crop.unit !== '%' && crop.width > 0 && crop.height > 0) {
    return { x: crop.x || 0, y: crop.y || 0, width: crop.width, height: crop.height };
  }
  return { x: 0, y: 0, width, height };
};

export const shapeToneAdjustments = (auto: Partial<Adjustments>): Partial<Adjustments> => ({
  exposure: round(clamp(auto.exposure ?? 0, -TONE.maxExposure, TONE.maxExposure), 2),
  contrast: round(clamp(auto.contrast ?? 0, TONE.minContrast, TONE.maxContrast)),
  highlights: round(clamp(auto.highlights ?? 0, TONE.maxHighlightRecovery, TONE.minHighlightRecovery)),
  shadows: round(clamp(auto.shadows ?? 0, TONE.minShadowLift, TONE.maxShadowLift)),
  whites: round(auto.whites ?? 0),
  blacks: round(auto.blacks ?? 0),
  vibrance: round(clamp(auto.vibrance ?? 0, TONE.minVibrance, TONE.maxVibrance)),
  clarity: round(clamp((auto.clarity ?? 0) * 0.5, TONE.minClarity, TONE.maxClarity)),
  dehaze: round(clamp((auto.dehaze ?? 0) * 0.5, 0, TONE.maxDehaze)),
});

/** Moves part of the way from the current white balance to the estimated neutral one. */
export const blendWhiteBalance = (current: WhiteBalance, neutral: WhiteBalance): WhiteBalance | null => {
  const miredShift = clamp(
    (toMired(neutral.temperature) - toMired(current.temperature)) * WB_STRENGTH,
    -WB_MAX_MIRED_SHIFT,
    WB_MAX_MIRED_SHIFT,
  );
  const tintShift = clamp((neutral.tint - current.tint) * WB_STRENGTH, -WB_MAX_TINT_SHIFT, WB_MAX_TINT_SHIFT);
  if (Math.abs(miredShift) < WB_MIN_MIRED_SHIFT && Math.abs(tintShift) < 2) return null;
  return {
    temperature: 1_000_000 / (toMired(current.temperature) + miredShift),
    tint: current.tint + tintShift,
  };
};

const makeSubMask = (type: Mask, parameters: Record<string, unknown>, invert = false): SubMask => ({
  id: uuidv4(),
  visible: true,
  invert,
  opacity: 100,
  mode: SubMaskMode.Additive,
  name: formatMaskTypeName(type),
  type,
  parameters,
});

const makeContainer = (
  key: string,
  name: string,
  subMask: SubMask,
  adjustments: Partial<MaskAdjustments>,
): MaskContainer => ({
  ...INITIAL_MASK_CONTAINER,
  id: `${PRO_AUTO_MASK_PREFIX}${key}-${uuidv4()}`,
  name,
  subMasks: [subMask],
  adjustments: { ...INITIAL_MASK_ADJUSTMENTS, ...adjustments },
});

type AiMaskResult = { status: 'ok'; parameters: Record<string, unknown> } | { status: 'none' } | { status: 'failed' };

export function useProAutoEdit() {
  const { t } = useTranslation();
  const { setAdjustments } = useEditorActions();
  const registerAiTask = useProcessStore((s) => s.registerAiTask);
  const unregisterAiTask = useProcessStore((s) => s.unregisterAiTask);

  const runAiMask = useCallback(
    async (
      command: Invokes.GenerateAiForegroundMask | Invokes.GenerateAiSkyMask,
      kind: string,
      adjustments: Adjustments,
      path: string,
    ): Promise<AiMaskResult> => {
      const taskId = `${PRO_AUTO_MASK_PREFIX}${kind}-${uuidv4()}`;
      registerAiTask(taskId, kind);
      try {
        const { noResult, ...parameters } = await invoke<Record<string, unknown>>(command, {
          jsAdjustments: getTransformAdjustments(adjustments),
          path,
          flipHorizontal: adjustments.flipHorizontal,
          flipVertical: adjustments.flipVertical,
          orientationSteps: adjustments.orientationSteps,
          rotation: adjustments.rotation,
          taskId,
        });
        if (noResult || !parameters.maskDataBase64) return { status: 'none' };
        return { status: 'ok', parameters };
      } catch (err) {
        if (!String(err).includes('cancelled')) console.warn(`Pro auto edit: ${kind} mask unavailable:`, err);
        return { status: 'failed' };
      } finally {
        unregisterAiTask(taskId);
      }
    },
    [registerAiTask, unregisterAiTask],
  );

  const handleProAutoEdit = useCallback(async () => {
    const { selectedImage, adjustments: start } = useEditorStore.getState();
    if (!selectedImage?.isReady) return;
    const path = selectedImage.path;
    const toastId = toast.info(t('editor.adjustments.proAutoEdit.working'), { autoClose: false });

    try {
      // Straighten first: the masks below depend on the final rotation and crop.
      let base: Adjustments = start;
      try {
        const rotation = await invoke<number | null>(Invokes.CalculateAutoStraighten, { jsAdjustments: start });
        if (
          rotation !== null &&
          Math.abs(rotation) <= MAX_AUTO_STRAIGHTEN_DEG &&
          Math.abs(rotation - (start.rotation || 0)) >= MIN_AUTO_STRAIGHTEN_DEG
        ) {
          base = withRotation(start, selectedImage, rotation);
        }
      } catch (err) {
        console.warn('Pro auto edit: straighten skipped:', err);
      }

      const [toneResult, wbResult, foreground, sky] = await Promise.all([
        invoke<Partial<Adjustments>>(Invokes.CalculateAutoAdjustments, {
          jsAdjustments: base,
          mode: AutoAdjustMode.Normal,
        }),
        invoke<WhiteBalance | null>(Invokes.CalculateAutoWhiteBalance, { jsAdjustments: base }).catch((err) => {
          console.warn('Pro auto edit: white balance skipped:', err);
          return null;
        }),
        runAiMask(Invokes.GenerateAiForegroundMask, 'foreground', base, path),
        runAiMask(Invokes.GenerateAiSkyMask, 'sky', base, path),
      ]);

      if (useEditorStore.getState().selectedImage?.path !== path) return;

      // Global corrections.
      const global: Partial<Adjustments> = shapeToneAdjustments(toneResult);
      // The radial mask below replaces the auto vignette and centre adjustments.
      global.vignetteAmount = start.vignetteAmount;
      global['centré'] = start['centré'];

      let wbPatch: (adj: Adjustments) => Adjustments = (adj) => adj;
      const asShot = selectedImage.asShotWhiteBalance;
      if (asShot && wbResult) {
        const current = resolveWhiteBalance(asShot, base);
        const target = blendWhiteBalance(current, wbResult);
        if (target) {
          const kelvin = getWhiteBalanceMode(useSettingsStore.getState().appSettings) === WhiteBalanceMode.Kelvin;
          wbPatch = (adj) =>
            kelvin
              ? withKelvinWhiteBalance(adj, target)
              : withRelativeWhiteBalance(adj, toRelativeWhiteBalance(asShot, target));
        }
      }

      if (!base.sharpness) global.sharpness = LIGHT_SHARPENING;
      const iso = getIso(selectedImage);
      const nr = iso !== null ? NOISE_REDUCTION_BY_ISO.find(([minIso]) => iso >= minIso) : undefined;
      if (nr) {
        global.lumaNoiseReduction = Math.max(base.lumaNoiseReduction || 0, nr[1]);
        global.colorNoiseReduction = Math.max(base.colorNoiseReduction || 0, nr[2]);
      }

      // Local masks.
      const frame = getFrame(selectedImage, base);
      const masks: MaskContainer[] = [];
      const aiParams = (parameters: Record<string, unknown>) => ({ grow: 0, ...parameters, feather: SOFT_AI_FEATHER });

      if (foreground.status === 'ok') {
        masks.push(
          makeContainer(
            'subject',
            t('editor.adjustments.proAutoEdit.masks.subject'),
            makeSubMask(Mask.AiForeground, aiParams(foreground.parameters)),
            MASK_ADJUSTMENTS.subject,
          ),
          makeContainer(
            'background',
            t('editor.adjustments.proAutoEdit.masks.background'),
            makeSubMask(Mask.AiForeground, aiParams(foreground.parameters), true),
            MASK_ADJUSTMENTS.background,
          ),
        );
      }

      if (sky.status === 'ok') {
        masks.push(
          makeContainer(
            'sky',
            t('editor.adjustments.proAutoEdit.masks.sky'),
            makeSubMask(Mask.AiSky, aiParams(sky.parameters)),
            MASK_ADJUSTMENTS.sky,
          ),
        );
      } else if (sky.status === 'failed') {
        // Sky detection couldn't run, so fall back to a soft graduated filter
        // over the top third. When it ran and found no sky, add nothing.
        const lineY = frame.y + frame.height * 0.3;
        masks.push(
          makeContainer(
            'top-gradient',
            t('editor.adjustments.proAutoEdit.masks.topGradient'),
            makeSubMask(Mask.Linear, {
              startX: frame.x,
              startY: lineY,
              endX: frame.x + frame.width,
              endY: lineY,
              range: frame.height * 0.2,
            }),
            MASK_ADJUSTMENTS.topGradient,
          ),
        );
      }

      masks.push(
        makeContainer(
          'vignette',
          t('editor.adjustments.proAutoEdit.masks.vignette'),
          makeSubMask(
            Mask.Radial,
            {
              centerX: frame.x + frame.width / 2,
              centerY: frame.y + frame.height / 2,
              radiusX: frame.width * 0.62,
              radiusY: frame.height * 0.62,
              rotation: 0,
              feather: 0.75,
            },
            true,
          ),
          MASK_ADJUSTMENTS.vignette,
        ),
      );

      setAdjustments((prev: Adjustments) => {
        const next = wbPatch({
          ...prev,
          rotation: base.rotation,
          crop: base.crop,
          ...global,
          masks: [...(prev.masks || []).filter((m) => !String(m.id ?? '').startsWith(PRO_AUTO_MASK_PREFIX)), ...masks],
        } as Adjustments);
        return {
          ...next,
          activeTools: mergeActiveTools(prev, {
            activeTools: {
              basic: true,
              whiteBalance: true,
              colorPresence: true,
              presence: true,
              sharpening: true,
              ...(nr ? { noiseReduction: true } : {}),
            },
          }),
        };
      }, t('editor.adjustments.proAutoEdit.label'));

      const skipped = [
        foreground.status === 'failed' ? t('editor.adjustments.proAutoEdit.masks.subject') : null,
        sky.status === 'failed' ? t('editor.adjustments.proAutoEdit.masks.sky') : null,
      ].filter(Boolean);
      toast.update(toastId, {
        render: skipped.length
          ? t('editor.adjustments.proAutoEdit.doneWithSkipped', { masks: skipped.join(', ') })
          : t('editor.adjustments.proAutoEdit.done'),
        type: 'success',
        autoClose: 3000,
      });
    } catch (err) {
      toast.update(toastId, {
        render: t('editor.adjustments.proAutoEdit.failed', { error: String(err) }),
        type: 'error',
        autoClose: 5000,
      });
    }
  }, [runAiMask, setAdjustments, t]);

  return { handleProAutoEdit };
}

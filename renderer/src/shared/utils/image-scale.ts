import { clamp } from './clamp';

export const MIN_IMAGE_SCALE = 0.1;
export const MAX_IMAGE_SCALE = 8;

export function clampImageScale(scale: number): number {
  return clamp(scale, MIN_IMAGE_SCALE, MAX_IMAGE_SCALE);
}

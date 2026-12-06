export const MAX_REGION_MEMORY = 16;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, Number(value) || 0));
}

export function findStoredRegion(regions, displayId) {
  if (!Array.isArray(regions)) return null;
  return (
    regions.find((item) => String(item?.displayId) === String(displayId)) || null
  );
}

export function regionToStored(display, rect) {
  const bounds = display?.bounds;
  if (!bounds || !rect) return null;
  const width = Math.max(1, Number(bounds.width) || 1);
  const height = Math.max(1, Number(bounds.height) || 1);
  const stored = {
    displayId: String(display.id),
    x: clamp(rect.x / width, 0, 1),
    y: clamp(rect.y / height, 0, 1),
    width: clamp(rect.width / width, 0.001, 1),
    height: clamp(rect.height / height, 0.001, 1),
  };
  if (stored.x + stored.width > 1) stored.width = 1 - stored.x;
  if (stored.y + stored.height > 1) stored.height = 1 - stored.y;
  return stored;
}

export function storedRegionToRect(display, stored) {
  const bounds = display?.bounds;
  if (!bounds || !stored) return null;
  const x = clamp(stored.x, 0, 1) * Number(bounds.width);
  const y = clamp(stored.y, 0, 1) * Number(bounds.height);
  const width = clamp(stored.width, 0.001, 1) * Number(bounds.width);
  const height = clamp(stored.height, 0.001, 1) * Number(bounds.height);
  const rect = {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(Math.min(width, bounds.width - x)),
    height: Math.round(Math.min(height, bounds.height - y)),
  };
  return rect.width >= 4 && rect.height >= 4 ? rect : null;
}

export function updateStoredRegions(regions, display, rect) {
  const next = regionToStored(display, rect);
  if (!next) return Array.isArray(regions) ? regions : [];
  const kept = (Array.isArray(regions) ? regions : []).filter(
    (item) => String(item?.displayId) !== String(next.displayId),
  );
  return [next, ...kept].slice(0, MAX_REGION_MEMORY);
}

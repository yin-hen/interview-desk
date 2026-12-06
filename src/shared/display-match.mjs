function normalizedName(value) {
  return String(value || '').trim().toLowerCase();
}

export function matchScreenSource(
  sources,
  display,
  { displayCount = 0 } = {},
) {
  if (!sources.length) throw new Error('no screen source available');

  const byId = sources.filter(
    (source) => source.display_id && String(source.display_id) === String(display.id),
  );
  if (byId.length === 1) return { source: byId[0], matchedBy: 'display-id' };
  if (byId.length > 1) {
    throw new Error(`显示器 ${display.id} 对应多个截屏源；已取消截图，避免截错屏幕`);
  }

  const label = normalizedName(display.label);
  if (label) {
    const byLabel = sources.filter((source) => normalizedName(source.name) === label);
    if (byLabel.length === 1) return { source: byLabel[0], matchedBy: 'label' };
    if (byLabel.length > 1) {
      throw new Error(`显示器 ${display.id} 的截屏源名称不唯一；已取消截图`);
    }
  }

  if (sources.length === 1 && displayCount <= 1) {
    return { source: sources[0], matchedBy: 'single-source' };
  }

  throw new Error(
    `无法确认显示器 ${display.id}（${display.size.width}x${display.size.height}）对应的截屏源；` +
      '已取消截图，避免截错屏幕',
  );
}

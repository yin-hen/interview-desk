import { app, desktopCapturer, screen } from 'electron';

function displayInfo(display) {
  return {
    id: String(display.id),
    label: display.label,
    bounds: display.bounds,
    size: display.size,
    scaleFactor: display.scaleFactor,
    rotation: display.rotation,
    internal: display.internal,
  };
}

app.whenReady().then(async () => {
  const displays = screen.getAllDisplays();
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 3840, height: 2160 },
    fetchWindowIcons: false,
  });

  console.log(
    'DISPLAY_INFO',
    JSON.stringify(
      {
        primary: String(screen.getPrimaryDisplay().id),
        displays: displays.map(displayInfo),
        sources: sources.map((source) => ({
          id: source.id,
          name: source.name,
          displayId: String(source.display_id),
          thumbnailSize: source.thumbnail.getSize(),
        })),
      },
      null,
      2,
    ),
  );
  app.quit();
});

// Stay within both the canvas dimension limit and WebKit's pixel budget.
const MAX_SIDE = 16384;
const MAX_PIXELS = 16_000_000;

// Reuse the app's CSS once. Inlining computed styles on every icon and
// button in a 256-tab workspace can produce hundreds of MB of temporary data.
// Resolve viewport queries here, since the exported image has its own size.
function snapshotStyles(rules: CSSRuleList): string {
  return Array.from(rules, rule => {
    if (rule instanceof CSSMediaRule) {
      return matchMedia(rule.conditionText).matches ? snapshotStyles(rule.cssRules) : "";
    }
    return rule instanceof CSSFontFaceRule ? "" : rule.cssText;
  }).join("\n");
}

async function captureNavigator(navigation: HTMLElement): Promise<Blob> {
  const viewport = navigation.querySelector<HTMLElement>(".workspace-tab-viewport")!;
  const width = navigation.offsetWidth;
  const height = navigation.offsetHeight + viewport.scrollHeight - viewport.clientHeight;
  if (!width || !height) throw new Error("Navigator is hidden");

  // Freeze only the navigator. Expand its viewport once so the list is
  // continuous and the stationary controls appear just once.
  const root = document.documentElement.cloneNode(false) as HTMLElement;
  const host = document.createElement("div");
  host.dataset.desktopTabs = "vertical";
  if (navigation.closest(".desktop-workspace-navigation")) host.className = "desktop-workspace-navigation";
  host.style.height = `${height}px`;
  const copy = navigation.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[role="dialog"], .workspace-tab-rail-resize-handle').forEach(element => element.remove());
  Object.assign(copy.style, { width: "100%", maxWidth: "none", height: "100%" });
  Object.assign(copy.querySelector<HTMLElement>(".workspace-tab-viewport")!.style,
    { overflow: "visible", maskImage: "none" });
  host.append(copy);

  const style = document.createElement("style");
  const css = Array.from(document.styleSheets)
    .filter(sheet => !sheet.disabled && (sheet.href
      ? new URL(sheet.href).origin === location.origin
      : sheet.ownerNode instanceof HTMLStyleElement && sheet.ownerNode.hasAttribute("data-vite-dev-id")))
    .map(sheet => snapshotStyles(sheet.cssRules)).join("\n");
  const { getFontEmbedCSS } = await import("html-to-image");
  style.textContent = await getFontEmbedCSS(navigation, { preferredFontFormat: "woff2" }) + css;
  root.append(style, host);

  const html = new XMLSerializer().serializeToString(root);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`
    + `<foreignObject width="100%" height="100%">${html}</foreignObject></svg>`;
  const image = new Image();
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await image.decode();
  const ratio = Math.min(2, window.devicePixelRatio || 1,
    MAX_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(width * ratio);
  canvas.height = Math.floor(height * ratio);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Image capture is unavailable");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(new Error("Unable to encode navigator image")), "image/png"));
}

export async function downloadNavigatorPng(navigation: HTMLElement) {
  const url = URL.createObjectURL(await captureNavigator(navigation));
  const link = document.createElement("a");
  link.href = url;
  link.download = "muxdeck-navigator.png";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

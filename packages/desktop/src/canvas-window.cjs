// The admin's second-window canvas (packages/admin/src/features/workspace/
// canvas-window.ts opens it by this name). Pure (no electron import) so
// test/canvas-window.test.cjs can run it under plain `node --test`.
const CANVAS_WINDOW_NAME = 'halo-canvas'

// BrowserWindow options for it: full screen on the first display the main
// window isn't on, a normal window when there is no other.
function canvasWindowOptions(displays, currentId) {
  const other = displays.find((d) => d.id !== currentId)
  if (!other) return { width: 1280, height: 840 }
  const { x, y, width, height } = other.bounds
  return { x, y, width, height, fullscreen: true }
}

module.exports = { CANVAS_WINDOW_NAME, canvasWindowOptions }

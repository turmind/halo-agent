// node --test packages/desktop/test/canvas-window.test.cjs
const test = require('node:test')
const assert = require('node:assert/strict')
const { canvasWindowOptions } = require('../src/canvas-window.cjs')

const A = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }
const B = { id: 2, bounds: { x: 1920, y: -200, width: 2560, height: 1440 } }
const C = { id: 3, bounds: { x: -1280, y: 0, width: 1280, height: 720 } }

test('one display: a normal window', () => {
  assert.deepEqual(canvasWindowOptions([A], 1), { width: 1280, height: 840 })
})

test('full screen on the first display the main window is not on', () => {
  assert.deepEqual(canvasWindowOptions([A, B], 1), { ...B.bounds, fullscreen: true })
  assert.deepEqual(canvasWindowOptions([A, B], 2), { ...A.bounds, fullscreen: true })
  assert.deepEqual(canvasWindowOptions([A, B, C], 2), { ...A.bounds, fullscreen: true })
})

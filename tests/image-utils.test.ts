import assert from "node:assert/strict";
import test from "node:test";
import { createInitialEdit, cropPixelDimensions, dimensionsForLongEdge, outputFilename } from "../app/image-utils.ts";

test("640×623を長辺320pxへ表示サイズを変更する", () => {
  assert.deepEqual(dimensionsForLongEdge(320, 640 / 623), { width: 320, height: 312 });
});

test("640×623を各プリセットへアスペクト比維持で計算する", () => {
  assert.deepEqual(dimensionsForLongEdge(3200, 640 / 623), { width: 3200, height: 3115 });
  assert.deepEqual(dimensionsForLongEdge(1200, 640 / 623), { width: 1200, height: 1168 });
  assert.deepEqual(dimensionsForLongEdge(800, 640 / 623), { width: 800, height: 779 });
});

test("中央50%トリミングは画像データのpx数を半分にする", () => {
  assert.deepEqual(cropPixelDimensions(2000, 1200, { x: .25, y: .25, w: .5, h: .5 }), { width: 1000, height: 600 });
});

test("旧JPEG設定でもPNGファイル名を使う", () => {
  const edit = createInitialEdit(640, 623);
  edit.output.format = "image/jpeg";
  edit.output.suffix = "resized_320";
  assert.equal(outputFilename("IMG_1234.PNG", edit), "IMG_1234_resized_320.png");
  edit.output.format = "image/png";
  edit.output.filenameMode = "sequence";
  assert.equal(outputFilename("anything.jpg", edit, 9), "IMG_010_resized_320.png");
});

import { axisWeights, horizontal, vertical, enhanceRow } from "../app/resample.ts";

test("拡大・縮小ともに端の画素まで重みを正規化する", () => {
  for (const [input, output] of [[1, 10], [1600, 1], [320, 1200], [1200, 320], [256, 256]]) {
    const axis = axisWeights(input, output);
    for (const { start, weights } of axis) {
      assert.ok(start >= 0 && start + weights.length <= input);
      assert.ok(Math.abs(weights.reduce((sum, value) => sum + value, 0) - 1) < 1e-6);
    }
  }
});

test("透明部分の色がPNGの輪郭に混ざらない", () => {
  const row = new Float32Array(4);
  horizontal(Uint8ClampedArray.of(255, 0, 0, 0, 0, 120, 240, 255), axisWeights(2, 1), row);
  const output = new Uint8ClampedArray(4);
  vertical([row], Float32Array.of(1), output);
  assert.deepEqual([...output], [0, 120, 240, 128]);
});

test("縞模様を1pxに縮小しても特定の1点に偏らない", () => {
  const row = new Float32Array(4);
  const stripes = Uint8ClampedArray.from({ length: 4 * 64 }, (_, i) => i % 4 === 3 || i % 8 >= 4 ? 255 : 0);
  horizontal(stripes, axisWeights(64, 1), row);
  const output = new Uint8ClampedArray(4);
  vertical([row], Float32Array.of(1), output);
  assert.ok(Math.abs(output[0] - 127.5) <= 1);
  assert.equal(output[3], 255);
});

import { exportDimensions, flattenCanvasScaleToPixels } from "../app/image-utils.ts";

test("旧版の容量制限に関係なく指定サイズと倍率をPNGに反映する", () => {

  const edit = createInitialEdit(2000,1600,{format:"image/jpeg", targetBytes:1000}, {x:.25,y:.25,w:.5,h:.5});
  for (const scale of [.25, 1, 2]) {
    edit.transform.scale = scale;
    const display = flattenCanvasScaleToPixels(edit);
    assert.equal(display.outputWidth, 1000 * scale);
    assert.deepEqual(exportDimensions(edit), {width:1000 * scale,height:800 * scale});
  }
  edit.transform.scale=1;
  edit.outputWidth=320;
  edit.outputHeight=100;
  assert.deepEqual(exportDimensions(edit), {width:320,height:100});
});

test("縮小後の細線を強調し、平坦部や半透明の境界は保持する", () => {
  const row = Uint8ClampedArray.of(220,220,220,255, 120,120,120,255, 220,220,220,255);
  const out = new Uint8ClampedArray(row.length);
  enhanceRow(row, row, row, out, .4);
  assert.ok(out[4] < 108 && out[4] >= 84);
  assert.equal(out[7], 255);
  row[7] = 128;
  enhanceRow(row, row, row, out, .4);
  assert.deepEqual(out, row);
  row.fill(255);
  row[4] = 253;
  enhanceRow(row, row, row, out, .4);
  assert.deepEqual(out, row);
});

test("白地と黒地の細線を対称に補正し、片側だけの段差は強調しすぎない", () => {
  function correct(values: number[]) {
    const row = Uint8ClampedArray.from(values.flatMap(v => [v,v,v,255]));
    const out = new Uint8ClampedArray(row.length);
    enhanceRow(row, row, row, out, .4);
    return out[4];
  }
  const dark = correct([255,190,255]);
  assert.ok(dark < 170);
  assert.equal(correct([0,65,0]), 255 - dark);
  assert.equal(correct([190,190,255]), 185);
  assert.equal(correct([128,128,128]), 128);
});

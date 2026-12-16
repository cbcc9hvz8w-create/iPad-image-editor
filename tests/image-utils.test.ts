import assert from "node:assert/strict";
import test from "node:test";
import { createInitialEdit, cropPixelDimensions, dimensionsForLongEdge, outputFilename } from "../app/image-utils.ts";

test("640×623を長辺320pxへ実寸リサイズする", () => {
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

test("PNG/JPEGの出力名を正しい拡張子で作る", () => {
  const edit = createInitialEdit(640, 623);
  edit.output.format = "image/jpeg";
  edit.output.suffix = "resized_320";
  assert.equal(outputFilename("IMG_1234.PNG", edit), "IMG_1234_resized_320.jpg");
  edit.output.format = "image/png";
  edit.output.filenameMode = "sequence";
  assert.equal(outputFilename("anything.jpg", edit, 9), "IMG_010_resized_320.png");
});

import { axisWeights, horizontal, vertical } from "../app/resample.ts";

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

import { detailShift } from "../app/image-utils.ts";
test("細線補正は均一な部分を保ち、明暗差を最大22階調に制限する", () => {
  assert.equal(detailShift(80,320), 0);
  assert.ok(detailShift(120,600) < 0);
  assert.ok(detailShift(160,480) > 0);
  assert.equal(detailShift(0,1020), -22);
  assert.equal(detailShift(255,0), 22);
});

import { exportDimensions } from "../app/image-utils.ts";
test("縮小後の表示サイズとPNGの画素数を分ける", () => {
  const source = {width: 2000, height: 1600};
  const edit = createInitialEdit(2000,1600,{}, {x: .25,y: .25,w:.5,h:.5});
  edit.outputWidth = 250;
  edit.outputHeight = 200;
  assert.equal(exportDimensions(source, edit).width, 250);
  edit.retainPixels = true;
  assert.equal(exportDimensions(source, edit).width, 1000);
  assert.equal(exportDimensions(source, edit).height, 800);
  edit.output.format = "image/jpeg";
  assert.equal(exportDimensions(source, edit).width, 250);
});

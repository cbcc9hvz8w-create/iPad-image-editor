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

import { axisWeights, horizontal, vertical, enhanceRow, hasPaperBackground, restoreStrokes } from "../app/resample.ts";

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
  // A one-sided transition should not develop a prominent dark rim.
  assert.equal(correct([190,190,255]), 188);
  assert.equal(correct([128,128,128]), 128);
});

test("白地、黒地、淡色の背景を識別し、透明部分や色のグラデーションを除外する", () => {
  function sample(pixel: (i: number) => number[]) {
    return Uint8ClampedArray.from(Array.from({length: 256}, (_, i) => pixel(i)).flat());
  }
  for (const rgb of [[255,255,255], [24,24,24], [236,243,255]]) {
    assert.ok(hasPaperBackground(sample(i => [...(i % 2 ? rgb : [100,80,10]),255])));
  }
  assert.equal(hasPaperBackground(sample(i => [i,i,i,255])), false);
  assert.equal(hasPaperBackground(sample(() => [255,255,255,0])), false);
  assert.equal(hasPaperBackground(sample(i => i < 93 ? [0,0,0,255] : [255,255,255,0])), false);
  assert.equal(hasPaperBackground(sample(() => [0,220,60,255])), false);
});

test("教材の縮小でも均一な色を保持し、等倍の軸は変更しない", () => {
  for (const [input, output] of [[1,1], [1920,320], [1024,1001], [17,1], [7,7]]) {
    const axis = axisWeights(input, output, true);
    for (const {start, weights} of axis) {
      assert.ok(start >= 0 && start + weights.length <= input);
      assert.ok(Math.abs(weights.reduce((a, b) => a + b, 0) - 1) < 1e-6);
      if (input === output) assert.deepEqual([...weights], [1]);
    }
    const row = new Float32Array(output * 5);
    horizontal(Uint8ClampedArray.from({length: input * 4}, (_, i) => [34,55,89,255][i%4]), axis, row);
    const rgba = new Uint8ClampedArray(output * 4);
    const variance = new Float32Array(output);
    vertical([row], Float32Array.of(1), rgba, variance);
    assert.ok(variance.every(value => value < 0.01));
    assert.ok(rgba.every((value, i) => value === [34,55,89,255][i%4]));
  }
});

test("平均色が同じでも、元の明暗差がある細線だけを補正する", () => {
  const row = Uint8ClampedArray.of(255,255,255,255, 190,190,190,255, 255,255,255,255);
  const out = new Uint8ClampedArray(row.length);
  const variance = Float32Array.of(0, 0, 0);
  restoreStrokes(row,row,row,out,variance,1);
  assert.deepEqual(out,row);
  variance[1] = 8500;
  restoreStrokes(row,row,row,out,variance,1);
  assert.ok(out[4] < 170 && out[4] >= 130);
  const inverse = row.map((v,i) => i%4 === 3 ? v : 255 - v);
  const light = new Uint8ClampedArray(row.length);
  restoreStrokes(inverse,inverse,inverse,light,variance,1);
  assert.equal(light[4]+out[4],255);
  row[3] = 120;
  restoreStrokes(row,row,row,out,variance,1);
  assert.deepEqual(out,row);
});

test("半透明部分の色は明暗差の計算にも混入しない", () => {
  const row = new Float32Array(5);
  horizontal(Uint8ClampedArray.of(255,255,255,0, 40,40,40,255), axisWeights(2,1,true), row);
  const rgba = new Uint8ClampedArray(4);
  const variance = new Float32Array(1);
  vertical([row], Float32Array.of(1), rgba, variance);
  assert.deepEqual([...rgba], [40,40,40,128]);
  assert.ok(variance[0] < 0.01);
});

test("1pxの平行線を縮小しても線の間が埋まらず、位置によらず両方が残る", () => {
  for (const scale of [2, 3, 4, 6]) {
    const axis = axisWeights(15 * scale, 15, true);
    for (let phase = 0; phase < scale; phase++) {
      const pixels = new Uint8ClampedArray(15 * scale * 4).fill(255);
      for (const x of [5 * scale + phase, 9 * scale + phase]) pixels.fill(20, x * 4, x * 4 + 3);
      const filtered = new Float32Array(15 * 5);
      const row = new Uint8ClampedArray(15 * 4);
      const out = new Uint8ClampedArray(row.length);
      const variance = new Float32Array(15);
      horizontal(pixels, axis, filtered);
      vertical([filtered], Float32Array.of(1), row, variance);
      restoreStrokes(row, row, row, out, variance, 1);
      assert.ok(out[5 * 4] < row[5 * 4] && out[5 * 4] < 220);
      assert.equal(out[5 * 4], out[9 * 4]);
      assert.equal(out[7 * 4], 255);
    }
  }
});

test("教材を1/6に縮小しても1pxの線とその隣の空白が区別できる", () => {
  const axis = axisWeights(126, 21, true);
  for (let phase = 0; phase < 6; phase++) {
    const pixels = new Uint8ClampedArray(126 * 4).fill(255);
    for (const x of [48 + phase, 60 + phase]) pixels.fill(20, x * 4, x * 4 + 3);
    const filtered = new Float32Array(21 * 5);
    const row = new Uint8ClampedArray(84);
    const variance = new Float32Array(21);
    horizontal(pixels, axis, filtered);
    vertical([filtered], Float32Array.of(1), row, variance);
    const out = new Uint8ClampedArray(84);
    restoreStrokes(row, row, row, out, variance, 1);
    assert.ok(out[36] - Math.max(out[32], out[40]) >= 19);
  }
});

test("中間色の細い線を残し、強い段差の片側には縁取りを加えない", () => {
  const out = new Uint8ClampedArray(12);
  for (const [left, center, right, expected] of [[140,120,140,113],[30,30,200,30]]) {
    const row = Uint8ClampedArray.from([left,center,right].flatMap(v => [v,v,v,255]));
    enhanceRow(row,row,row,out,.4);
    assert.equal(out[4],expected);
  }
});

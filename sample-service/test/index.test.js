import { test } from "node:test";
import assert from "node:assert/strict";
import { totalWithTax, formatPrice, discountLabel } from "../src/index.js";

test("totalWithTax adds 10%", () => {
  assert.equal(totalWithTax(100), 110);
  assert.equal(totalWithTax(0), 0);
});

test("formatPrice", () => {
  assert.equal(formatPrice(3.5), "$3.50");
});

test("discountLabel", () => {
  assert.equal(discountLabel(60), "half price");
  assert.equal(discountLabel(10), "small saving");
});

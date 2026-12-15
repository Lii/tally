import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMoney, formatPercent, formatQuantity, invoiceTotals, lineTotal, parseMoney, parseQuantity } from "../src/money";

test("parseMoney reads amounts as cents", () => {
  assert.equal(parseMoney("12"), 1200);
  assert.equal(parseMoney("12.5"), 1250);
  assert.equal(parseMoney(" 0.07 "), 7);
  assert.equal(parseMoney("8.25"), 825);
});

test("parseMoney rejects anything that is not a plain amount", () => {
  for (const bad of ["", "abc", "-5", "1.234", "1,000", "1e3", ".5"]) {
    assert.throws(() => parseMoney(bad), RangeError, bad);
  }
});

test("parseQuantity reads up to three decimals", () => {
  assert.equal(parseQuantity("3"), 3000);
  assert.equal(parseQuantity("1.5"), 1500);
  assert.equal(parseQuantity("0.125"), 125);
  assert.throws(() => parseQuantity("1.2345"), RangeError);
});

test("lineTotal rounds each line to the cent", () => {
  assert.equal(lineTotal(1500, 12000), 18000);
  assert.equal(lineTotal(3000, 999), 2997);
  assert.equal(lineTotal(333, 1000), 333);
  assert.equal(lineTotal(1, 1005), 1);
});

test("invoiceTotals adds lines, then applies tax once", () => {
  const lines = [
    { qtyMilli: 1500, unitCents: 12000 },
    { qtyMilli: 3000, unitCents: 999 },
  ];
  assert.deepEqual(invoiceTotals(lines, 825), { subtotal: 20997, tax: 1732, total: 22729 });
  assert.deepEqual(invoiceTotals(lines, 0), { subtotal: 20997, tax: 0, total: 20997 });
  assert.deepEqual(invoiceTotals([], 825), { subtotal: 0, tax: 0, total: 0 });
});

test("totals stay exact where floating point would drift", () => {
  const lines = Array.from({ length: 10 }, () => ({ qtyMilli: 1000, unitCents: 10 }));
  assert.equal(invoiceTotals(lines, 0).total, 100);
});

test("formatting", () => {
  assert.equal(formatMoney(22729), "$227.29");
  assert.equal(formatMoney(5, "EUR"), "€0.05");
  assert.equal(formatQuantity(1500), "1.5");
  assert.equal(formatPercent(825), "8.25%");
});

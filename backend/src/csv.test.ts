import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell, parseCsv, toCsv } from "./csv.js";

test("csvCell: plain values pass through", () => {
  assert.equal(csvCell("Sony WH-1000XM5"), "Sony WH-1000XM5");
  assert.equal(csvCell(249.99), "249.99");
  assert.equal(csvCell(false), "false");
});

test("csvCell: commas, quotes, and newlines are quoted", () => {
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell("line\nbreak"), '"line\nbreak"');
});

test("csvCell: missing values become empty cells", () => {
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
});

test("csvCell: formula-looking strings are defused", () => {
  assert.equal(csvCell("=HYPERLINK(\"http://evil\")"), `"'=HYPERLINK(""http://evil"")"`);
  assert.equal(csvCell("+1+1"), "'+1+1");
  assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
  // spreadsheet parsers ignore leading whitespace before the formula
  assert.equal(csvCell("  =1+1"), "'  =1+1");
  assert.equal(csvCell("\t=cmd"), "'\t=cmd");
  // a newline also forces quoting, after the apostrophe is added
  assert.equal(csvCell("\n@SUM(A1)"), `"'\n@SUM(A1)"`);
});

test("toCsv: header plus CRLF rows and a trailing newline", () => {
  assert.equal(
    toCsv(["item", "price"], [["A", 1], ["B", 2]]),
    "item,price\r\nA,1\r\nB,2\r\n",
  );
});

test("parseCsv: splits rows and keeps quoted commas and quotes", () => {
  assert.deepEqual(parseCsv("a,b\r\n1,2\r\n"), [
    ["a", "b"],
    ["1", "2"],
  ]);
  assert.deepEqual(
    parseCsv('title,price\n"Sony, WH",249.99\n"say ""hi""",10'),
    [
      ["title", "price"],
      ["Sony, WH", "249.99"],
      ['say "hi"', "10"],
    ],
  );
});

test("parseCsv: drops a BOM and blank lines, keeps empty cells", () => {
  assert.deepEqual(parseCsv("\uFEFFa,b\n\n1,2\n,3\n"), [
    ["a", "b"],
    ["1", "2"],
    ["", "3"],
  ]);
  assert.deepEqual(parseCsv(""), []);
});

test("parseCsv: an export round-trips through parseCsv", () => {
  const rows = [
    ["Sony WH-1000XM5", 328, "https://example.com/p?a=1,b=2"],
    ['"Quoted" title', 0, "http://example.com/x?y=1"],
  ];
  const text = toCsv(["title", "price", "url"], rows);
  assert.deepEqual(parseCsv(text), [
    ["title", "price", "url"],
    ["Sony WH-1000XM5", "328", "https://example.com/p?a=1,b=2"],
    ['"Quoted" title', "0", "http://example.com/x?y=1"],
  ]);
});

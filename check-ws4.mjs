import { readFileSync } from "node:fs";
const lines = readFileSync("tests/m07-breaking.test.ts", "utf8").split("\n");
for (let i = 188; i < 200; i++) {
  console.log(i + 1, JSON.stringify(lines[i]));
}

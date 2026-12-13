import { readFileSync } from "node:fs";
const lines = readFileSync("tests/m07-public-delivery.test.ts", "utf8").split("\n");
for (let i = 217; i < 228; i++) {
  console.log(i + 1, JSON.stringify(lines[i]));
}

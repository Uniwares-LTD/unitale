import "server-only";
import sharp from "sharp";
import { fingerprint } from "../foundation/canonical";

// A built-in 5x7 block font. Server images may have no fonts installed, and a
// placeholder with an invisible label would look like an ordinary picture.
const glyphs: Record<string, string> = {
  "0": "01110 10001 10011 10101 11001 10001 01110",
  "1": "00100 01100 00100 00100 00100 00100 01110",
  "2": "01110 10001 00001 00110 01000 10000 11111",
  "3": "11110 00001 00001 01110 00001 00001 11110",
  "4": "00010 00110 01010 10010 11111 00010 00010",
  "5": "11111 10000 11110 00001 00001 10001 01110",
  "6": "01110 10000 10000 11110 10001 10001 01110",
  "7": "11111 00001 00010 00100 01000 01000 01000",
  "8": "01110 10001 10001 01110 10001 10001 01110",
  "9": "01110 10001 10001 01111 00001 00001 01110",
  A: "01110 10001 10001 11111 10001 10001 10001",
  B: "11110 10001 10001 11110 10001 10001 11110",
  C: "01111 10000 10000 10000 10000 10000 01111",
  D: "11110 10001 10001 10001 10001 10001 11110",
  E: "11111 10000 10000 11110 10000 10000 11111",
  F: "11111 10000 10000 11110 10000 10000 10000",
  H: "10001 10001 10001 11111 10001 10001 10001",
  L: "10000 10000 10000 10000 10000 10000 11111",
  O: "01110 10001 10001 10001 10001 10001 01110",
  P: "11110 10001 10001 11110 10000 10000 10000",
  R: "11110 10001 10001 11110 10100 10010 10001",
  S: "01111 10000 10000 01110 00001 00001 11110",
  T: "11111 00100 00100 00100 00100 00100 00100",
};

export type Placeholder = {
  callId: string;
  output: number;
  width: number;
  height: number;
  format: "png" | "jpeg" | "webp";
};

/** A labelled test picture at the exact requested size and format. The same
 * request always draws the same picture, so a retry never changes it. */
export async function renderPlaceholder(input: Placeholder) {
  const { callId, output, width, height, format } = input;
  const seed = fingerprint(["placeholder-v1", callId, output]);
  const hue = parseInt(seed.slice(0, 4), 16) % 360;
  const lines = [
    "TEST",
    "PLACEHOLDER",
    fingerprint([callId]).slice(0, 8).toUpperCase(),
    String(output + 1),
  ];
  // Whole cells keep every edge sharp. The widest line sets the size.
  const cell = Math.max(
    1,
    Math.floor(Math.min((width * 0.8) / (11 * 6), (height * 0.6) / (4 * 9))),
  );
  const top = Math.floor((height - lines.length * 9 * cell) / 2);
  const blocks = lines.flatMap((line, row) => {
    const left = Math.floor((width - (line.length * 6 - 1) * cell) / 2);
    return [...line].flatMap((letter, column) =>
      glyphs[letter]
        .split(" ")
        .flatMap((bits, y) =>
          [...bits].flatMap((bit, x) =>
            bit === "1"
              ? [
                  `<rect x="${left + (column * 6 + x) * cell}" y="${top + (row * 9 + y) * cell}" width="${cell}" height="${cell}"/>`,
                ]
              : [],
          ),
        ),
    );
  });
  const band = Math.max(8, Math.round(Math.min(width, height) / 12));
  const angle = (parseInt(seed.slice(4, 8), 16) % 12) * 15;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
<defs><pattern id="p" width="${band * 2}" height="${band * 2}" patternUnits="userSpaceOnUse" patternTransform="rotate(${angle})">
<rect width="${band * 2}" height="${band * 2}" fill="hsl(${hue},60%,88%)"/><rect width="${band}" height="${band * 2}" fill="hsl(${hue},60%,78%)"/></pattern></defs>
<rect width="${width}" height="${height}" fill="url(#p)"/><g fill="#111" shape-rendering="crispEdges">${blocks.join("")}</g></svg>`;
  const image = sharp(Buffer.from(svg)).removeAlpha();
  return format === "png"
    ? image.png().toBuffer()
    : format === "jpeg"
      ? image.jpeg({ quality: 85 }).toBuffer()
      : image.webp({ quality: 85 }).toBuffer();
}

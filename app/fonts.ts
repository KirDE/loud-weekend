import { Archivo_Black, DM_Sans } from "next/font/google";

// Next downloads the files at build time and serves them from this site.
// Neither typeface has Cyrillic. The generated fallback is off because it has a single regular
// weight and would draw Russian text in place of the visitor's own sans-serif font.
const display = Archivo_Black({
  weight: "400",
  subsets: ["latin"],
  adjustFontFallback: false,
  variable: "--font-display",
});

const text = DM_Sans({
  weight: ["400", "500", "600", "700"],
  subsets: ["latin"],
  adjustFontFallback: false,
  variable: "--font-text",
});

export const fontVariables = `${display.variable} ${text.variable}`;

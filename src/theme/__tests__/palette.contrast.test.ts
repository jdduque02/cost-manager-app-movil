import { PALETTE, type Scheme, type TokenSet } from "../palette";

/**
 * Espejo del test de contraste de la web (RF-10, spec graficas-libres-web):
 * cada color de serie debe tener ≥3:1 (WCAG 1.4.11) contra `card` y
 * `background` en ambos esquemas. La paridad con `global.css` la cubre
 * `palette.parity.test.ts`.
 */

const MIN_CONTRAST = 3;
const SERIES = ["chart1", "chart2", "chart3", "chart4", "chart5"] as const;
const SURFACES = ["card", "background"] as const;

// Ya incumplían antes de RF-10 y quedan fuera de su alcance. `it.failing`
// se vuelve rojo cuando alguien los arregle: entonces hay que quitarlos de aquí.
const KNOWN_BELOW = new Set([
  "light.chart2.card",
  "light.chart2.background",
  "light.chart4.card",
  "light.chart4.background",
  "dark.chart4.card",
]);

function luminance(color: string): number {
  const channels = color.match(/\d+/g)!.slice(0, 3).map(Number);
  const [r, g, b] = channels.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("palette contrast: series de gráficas ≥3:1", () => {
  for (const scheme of ["light", "dark"] as Scheme[]) {
    const tokens: TokenSet = PALETTE[scheme];
    for (const series of SERIES) {
      for (const surface of SURFACES) {
        const key = `${scheme}.${series}.${surface}`;
        (KNOWN_BELOW.has(key) ? it.failing : it)(key, () => {
          expect(contrast(tokens[series], tokens[surface])).toBeGreaterThanOrEqual(MIN_CONTRAST);
        });
      }
    }
  }

  it("dark.chart5 es #A3A9AE (enmienda RF-10, 2026-11-24)", () => {
    expect(PALETTE.dark.chart5).toBe("rgb(163, 169, 174)");
  });
});

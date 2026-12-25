import { dec, LedgerError } from "../ledger.js";

export const PTKP: Record<string, number> = {
  "TK/0": 54_000_000,
  "TK/1": 58_500_000,
  "TK/2": 63_000_000,
  "TK/3": 67_500_000,
  "K/0": 58_500_000,
  "K/1": 63_000_000,
  "K/2": 67_500_000,
  "K/3": 72_000_000,
  "K/I/0": 112_500_000,
  "K/I/1": 117_000_000,
  "K/I/2": 121_500_000,
  "K/I/3": 126_000_000,
};

export const PTKP_STATUSES = Object.keys(PTKP);

export function ptkpAmount(status: string): number {
  if (!Object.prototype.hasOwnProperty.call(PTKP, status)) {
    throw new LedgerError("Invalid PTKP status", 400);
  }
  return PTKP[status];
}

export type TerCategory = "A" | "B" | "C";

export interface TerBracket {
  min: number;
  max: number | null;
  rate: number;
}

export function terCategory(status: string): TerCategory {
  ptkpAmount(status);
  if (status === "TK/0" || status === "TK/1" || status === "K/0") return "A";
  if (status === "TK/2" || status === "TK/3" || status === "K/1" || status === "K/2") return "B";
  return "C";
}

// Lampiran PP 58/2023 - Tarif Efektif Rata-rata (TER) bulanan
export const TER_TABLE_A: TerBracket[] = [
  { min: 0, max: 5_400_000, rate: 0 },
  { min: 5_400_000, max: 5_650_000, rate: 0.25 },
  { min: 5_650_000, max: 5_950_000, rate: 0.5 },
  { min: 5_950_000, max: 6_300_000, rate: 0.75 },
  { min: 6_300_000, max: 6_750_000, rate: 1 },
  { min: 6_750_000, max: 7_500_000, rate: 1.25 },
  { min: 7_500_000, max: 8_550_000, rate: 1.5 },
  { min: 8_550_000, max: 9_650_000, rate: 1.75 },
  { min: 9_650_000, max: 10_050_000, rate: 2 },
  { min: 10_050_000, max: 10_350_000, rate: 2.25 },
  { min: 10_350_000, max: 10_700_000, rate: 2.5 },
  { min: 10_700_000, max: 11_050_000, rate: 3 },
  { min: 11_050_000, max: 11_600_000, rate: 3.5 },
  { min: 11_600_000, max: 12_500_000, rate: 4 },
  { min: 12_500_000, max: 13_750_000, rate: 5 },
  { min: 13_750_000, max: 15_100_000, rate: 6 },
  { min: 15_100_000, max: 16_950_000, rate: 7 },
  { min: 16_950_000, max: 19_750_000, rate: 8 },
  { min: 19_750_000, max: 24_150_000, rate: 9 },
  { min: 24_150_000, max: 26_450_000, rate: 10 },
  { min: 26_450_000, max: 28_000_000, rate: 11 },
  { min: 28_000_000, max: 30_050_000, rate: 12 },
  { min: 30_050_000, max: 32_400_000, rate: 13 },
  { min: 32_400_000, max: 35_400_000, rate: 14 },
  { min: 35_400_000, max: 39_100_000, rate: 15 },
  { min: 39_100_000, max: 43_850_000, rate: 16 },
  { min: 43_850_000, max: 47_800_000, rate: 17 },
  { min: 47_800_000, max: 51_400_000, rate: 18 },
  { min: 51_400_000, max: 56_300_000, rate: 19 },
  { min: 56_300_000, max: 62_200_000, rate: 20 },
  { min: 62_200_000, max: 68_600_000, rate: 21 },
  { min: 68_600_000, max: 74_500_000, rate: 22 },
  { min: 74_500_000, max: 83_200_000, rate: 23 },
  { min: 83_200_000, max: 91_000_000, rate: 24 },
  { min: 91_000_000, max: 102_000_000, rate: 25 },
  { min: 102_000_000, max: 115_000_000, rate: 26 },
  { min: 115_000_000, max: 130_000_000, rate: 27 },
  { min: 130_000_000, max: 146_000_000, rate: 28 },
  { min: 146_000_000, max: 164_000_000, rate: 29 },
  { min: 164_000_000, max: 184_000_000, rate: 30 },
  { min: 184_000_000, max: 205_000_000, rate: 31 },
  { min: 205_000_000, max: 228_000_000, rate: 32 },
  { min: 228_000_000, max: 252_000_000, rate: 33 },
  { min: 252_000_000, max: 278_000_000, rate: 34 },
  { min: 278_000_000, max: null, rate: 35 },
];

export const TER_TABLE_B: TerBracket[] = [
  { min: 0, max: 6_200_000, rate: 0 },
  { min: 6_200_000, max: 6_500_000, rate: 0.25 },
  { min: 6_500_000, max: 6_850_000, rate: 0.5 },
  { min: 6_850_000, max: 7_300_000, rate: 0.75 },
  { min: 7_300_000, max: 9_200_000, rate: 1 },
  { min: 9_200_000, max: 10_750_000, rate: 1.5 },
  { min: 10_750_000, max: 11_250_000, rate: 2 },
  { min: 11_250_000, max: 11_600_000, rate: 2.5 },
  { min: 11_600_000, max: 12_600_000, rate: 3 },
  { min: 12_600_000, max: 13_600_000, rate: 4 },
  { min: 13_600_000, max: 14_950_000, rate: 5 },
  { min: 14_950_000, max: 16_400_000, rate: 6 },
  { min: 16_400_000, max: 18_450_000, rate: 7 },
  { min: 18_450_000, max: 21_850_000, rate: 8 },
  { min: 21_850_000, max: 26_000_000, rate: 9 },
  { min: 26_000_000, max: 27_700_000, rate: 10 },
  { min: 27_700_000, max: 29_350_000, rate: 11 },
  { min: 29_350_000, max: 31_450_000, rate: 12 },
  { min: 31_450_000, max: 33_950_000, rate: 13 },
  { min: 33_950_000, max: 37_100_000, rate: 14 },
  { min: 37_100_000, max: 41_100_000, rate: 15 },
  { min: 41_100_000, max: 45_800_000, rate: 16 },
  { min: 45_800_000, max: 49_500_000, rate: 17 },
  { min: 49_500_000, max: 53_800_000, rate: 18 },
  { min: 53_800_000, max: 59_100_000, rate: 19 },
  { min: 59_100_000, max: 65_400_000, rate: 20 },
  { min: 65_400_000, max: 72_600_000, rate: 21 },
  { min: 72_600_000, max: 78_700_000, rate: 22 },
  { min: 78_700_000, max: 88_000_000, rate: 23 },
  { min: 88_000_000, max: 96_000_000, rate: 24 },
  { min: 96_000_000, max: 107_000_000, rate: 25 },
  { min: 107_000_000, max: 120_000_000, rate: 26 },
  { min: 120_000_000, max: 136_000_000, rate: 27 },
  { min: 136_000_000, max: 153_000_000, rate: 28 },
  { min: 153_000_000, max: 171_000_000, rate: 29 },
  { min: 171_000_000, max: 192_000_000, rate: 30 },
  { min: 192_000_000, max: 214_000_000, rate: 31 },
  { min: 214_000_000, max: 238_000_000, rate: 32 },
  { min: 238_000_000, max: 263_000_000, rate: 33 },
  { min: 263_000_000, max: 290_000_000, rate: 34 },
  { min: 290_000_000, max: null, rate: 35 },
];

export const TER_TABLE_C: TerBracket[] = [
  { min: 0, max: 6_600_000, rate: 0 },
  { min: 6_600_000, max: 6_950_000, rate: 0.25 },
  { min: 6_950_000, max: 7_350_000, rate: 0.5 },
  { min: 7_350_000, max: 7_800_000, rate: 0.75 },
  { min: 7_800_000, max: 8_850_000, rate: 1 },
  { min: 8_850_000, max: 9_800_000, rate: 1.25 },
  { min: 9_800_000, max: 10_950_000, rate: 1.5 },
  { min: 10_950_000, max: 11_200_000, rate: 1.75 },
  { min: 11_200_000, max: 12_050_000, rate: 2 },
  { min: 12_050_000, max: 12_950_000, rate: 3 },
  { min: 12_950_000, max: 14_150_000, rate: 4 },
  { min: 14_150_000, max: 15_550_000, rate: 5 },
  { min: 15_550_000, max: 17_050_000, rate: 6 },
  { min: 17_050_000, max: 19_500_000, rate: 7 },
  { min: 19_500_000, max: 22_700_000, rate: 8 },
  { min: 22_700_000, max: 26_600_000, rate: 9 },
  { min: 26_600_000, max: 28_100_000, rate: 10 },
  { min: 28_100_000, max: 30_100_000, rate: 11 },
  { min: 30_100_000, max: 32_600_000, rate: 12 },
  { min: 32_600_000, max: 35_400_000, rate: 13 },
  { min: 35_400_000, max: 38_900_000, rate: 14 },
  { min: 38_900_000, max: 43_000_000, rate: 15 },
  { min: 43_000_000, max: 47_400_000, rate: 16 },
  { min: 47_400_000, max: 51_200_000, rate: 17 },
  { min: 51_200_000, max: 55_800_000, rate: 18 },
  { min: 55_800_000, max: 60_100_000, rate: 19 },
  { min: 60_100_000, max: 64_000_000, rate: 20 },
  { min: 64_000_000, max: 71_000_000, rate: 21 },
  { min: 71_000_000, max: 80_000_000, rate: 22 },
  { min: 80_000_000, max: 96_000_000, rate: 23 },
  { min: 96_000_000, max: 109_000_000, rate: 24 },
  { min: 109_000_000, max: 121_000_000, rate: 25 },
  { min: 121_000_000, max: 135_000_000, rate: 26 },
  { min: 135_000_000, max: 152_000_000, rate: 27 },
  { min: 152_000_000, max: 169_000_000, rate: 28 },
  { min: 169_000_000, max: 186_000_000, rate: 29 },
  { min: 186_000_000, max: 206_000_000, rate: 30 },
  { min: 206_000_000, max: 226_000_000, rate: 31 },
  { min: 226_000_000, max: 249_000_000, rate: 32 },
  { min: 249_000_000, max: 274_000_000, rate: 33 },
  { min: 274_000_000, max: 302_000_000, rate: 34 },
  { min: 302_000_000, max: null, rate: 35 },
];

const TABLES: Record<TerCategory, TerBracket[]> = {
  A: TER_TABLE_A,
  B: TER_TABLE_B,
  C: TER_TABLE_C,
};

function bracket(gross: string | number, status: string): TerBracket {
  const cat = terCategory(status);
  const grossDec = dec(gross);
  for (const b of TABLES[cat]) {
    if (b.max === null) return b;
    if (grossDec <= dec(b.max)) return b;
  }
  return TABLES[cat][TABLES[cat].length - 1];
}

export function terRate(gross: string | number, status: string): number {
  return bracket(gross, status).rate;
}

function rateBasisPoints(rate: number): bigint {
  return BigInt(Math.round(rate * 100));
}

export function pph21Ter(gross: string | number, status: string): number {
  const rate = terRate(gross, status);
  const grossDec = dec(gross);
  if (grossDec < 0n) throw new LedgerError("Gross must be non-negative", 400);
  const taxRupiah = (grossDec * rateBasisPoints(rate)) / 100_000_000n;
  return Number(taxRupiah);
}

export interface Pph21AnnualResult {
  ptkp: number;
  biayaJabatan: number;
  pension: number;
  pkp: number;
  tax: number;
}

const MAX_BIAYA_JABATAN = 6_000_000;

export function pph21Annual(grossAnnual: string | number, status: string, pensionAnnual: string | number = 0): Pph21AnnualResult {
  const ptkp = ptkpAmount(status);
  const grossDec = dec(grossAnnual);
  if (grossDec < 0n) throw new LedgerError("Gross must be non-negative", 400);
  const pensionDec = dec(pensionAnnual);
  if (pensionDec < 0n) throw new LedgerError("Pension contribution must be non-negative", 400);
  const grossRupiah = grossDec / 10000n;
  const pensionRupiah = pensionDec / 10000n;
  const biayaRaw = grossRupiah / 20n;
  const biayaJabatan = biayaRaw > BigInt(MAX_BIAYA_JABATAN) ? BigInt(MAX_BIAYA_JABATAN) : biayaRaw;
  let pkpRaw = grossRupiah - biayaJabatan - pensionRupiah - BigInt(ptkp);
  if (pkpRaw < 0n) pkpRaw = 0n;
  const pkp = (pkpRaw / 1000n) * 1000n;

  const bands: { upTo: bigint; rate: bigint }[] = [
    { upTo: 60_000_000n, rate: 5n },
    { upTo: 250_000_000n, rate: 15n },
    { upTo: 500_000_000n, rate: 25n },
    { upTo: 5_000_000_000n, rate: 30n },
    { upTo: 9_007_199_254_740_991n, rate: 35n },
  ];
  let tax = 0n;
  let lower = 0n;
  for (const band of bands) {
    if (pkp <= lower) break;
    const upper = pkp < band.upTo ? pkp : band.upTo;
    const taxable = upper - lower;
    tax += (taxable * band.rate) / 100n;
    lower = band.upTo;
  }

  return {
    ptkp,
    biayaJabatan: Number(biayaJabatan),
    pension: Number(pensionRupiah),
    pkp: Number(pkp),
    tax: Number(tax),
  };
}

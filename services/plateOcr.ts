import { NativeModules } from "react-native";

interface NativeOcrLine {
  text: string;
  top?: number;
  left?: number;
}

interface NativeOcrResult {
  fullText: string;
  lines: NativeOcrLine[];
}

interface NativeMlKitModule {
  recognizeText(imageUri: string): Promise<NativeOcrResult>;
}

export interface DetectedPlate {
  formatted: string;
  compact: string;
  stateCode: string;
  stateName: string;
  rtoCode: string;
  series: string;
  regNumber: string;
  isBharatSeries: boolean;
  rawMatch: string;
}

const INDIAN_STATES: Record<string, string> = {
  AN: "Andaman & Nicobar",
  AP: "Andhra Pradesh",
  AR: "Arunachal Pradesh",
  AS: "Assam",
  BH: "Bharat Series (All India)",
  BR: "Bihar",
  CG: "Chhattisgarh",
  CH: "Chandigarh",
  DD: "Dadra & Nagar Haveli and Daman & Diu",
  DL: "Delhi",
  DN: "Dadra & Nagar Haveli and Daman & Diu",
  GA: "Goa",
  GJ: "Gujarat",
  HP: "Himachal Pradesh",
  HR: "Haryana",
  JH: "Jharkhand",
  JK: "Jammu & Kashmir",
  KA: "Karnataka",
  KL: "Kerala",
  LA: "Ladakh",
  LD: "Lakshadweep",
  MH: "Maharashtra",
  ML: "Meghalaya",
  MN: "Manipur",
  MP: "Madhya Pradesh",
  MZ: "Mizoram",
  NL: "Nagaland",
  OD: "Odisha",
  OR: "Odisha",
  PB: "Punjab",
  PY: "Puducherry",
  RJ: "Rajasthan",
  SK: "Sikkim",
  TG: "Telangana",
  TN: "Tamil Nadu",
  TR: "Tripura",
  TS: "Telangana",
  UA: "Uttarakhand",
  UK: "Uttarakhand",
  UP: "Uttar Pradesh",
  WB: "West Bengal",
};

function fixDigits(str: string): string {
  return str
    .replace(/O/g, "0")
    .replace(/Q/g, "0")
    .replace(/D/g, "0")
    .replace(/I/g, "1")
    .replace(/L/g, "1")
    .replace(/Z/g, "2")
    .replace(/S/g, "5")
    .replace(/B/g, "8");
}

function fixLetters(str: string): string {
  return str
    .replace(/0/g, "O")
    .replace(/1/g, "I")
    .replace(/2/g, "Z")
    .replace(/5/g, "S")
    .replace(/8/g, "B");
}

function matchExactCandidate(cleaned: string, rawSource: string): DetectedPlate | null {
  if (cleaned.length < 6 || cleaned.length > 10) return null;
  if (!/[A-Z]/.test(cleaned) || !/[0-9]/.test(cleaned)) return null;

  // Bharat Series: e.g., 22BH1234AA
  const bhMatch = cleaned.match(
    /^([0-9OILS]{2})(BH)([0-9OILZSBQ]{4})([A-Z0-9]{1,2})$/
  );
  if (bhMatch) {
    const yy = fixDigits(bhMatch[1]);
    const num = fixDigits(bhMatch[3]);
    const series = fixLetters(bhMatch[4]);
    const formatted = `${yy} BH ${num} ${series}`;
    return {
      formatted,
      compact: `${yy}BH${num}${series}`,
      stateCode: yy,
      stateName: INDIAN_STATES.BH,
      rtoCode: "BH",
      series,
      regNumber: num,
      isBharatSeries: true,
      rawMatch: rawSource,
    };
  }

  // Standard Indian HSRP with 4-digit registration number (e.g., OD02BP2697, KA41ER4547)
  const std4Match = cleaned.match(
    /^([A-Z01258]{2})([0-9OILZSBQ]{1,2})([A-Z01258]{1,3}?)([0-9OILZSBQ]{4})$/
  );
  if (std4Match) {
    const stateCode = fixLetters(std4Match[1]);
    const rtoCode = fixDigits(std4Match[2]).padStart(2, "0");
    const series = fixLetters(std4Match[3]);
    const regNumber = fixDigits(std4Match[4]);
    if (INDIAN_STATES[stateCode]) {
      return {
        formatted: `${stateCode} ${rtoCode} ${series} ${regNumber}`,
        compact: `${stateCode}${rtoCode}${series}${regNumber}`,
        stateCode,
        stateName: INDIAN_STATES[stateCode],
        rtoCode,
        series,
        regNumber,
        isBharatSeries: false,
        rawMatch: rawSource,
      };
    }
  }

  // Older 1-to-3-digit registration numbers
  const stdShortMatch = cleaned.match(
    /^([A-Z01258]{2})([0-9OILZSBQ]{1,2})([A-Z01258]{1,3})([0-9OILZSBQ]{1,3})$/
  );
  if (stdShortMatch) {
    const stateCode = fixLetters(stdShortMatch[1]);
    const rtoCode = fixDigits(stdShortMatch[2]).padStart(2, "0");
    const series = fixLetters(stdShortMatch[3]);
    const regNumber = fixDigits(stdShortMatch[4]);
    if (INDIAN_STATES[stateCode]) {
      return {
        formatted: `${stateCode} ${rtoCode} ${series} ${regNumber}`,
        compact: `${stateCode}${rtoCode}${series}${regNumber}`,
        stateCode,
        stateName: INDIAN_STATES[stateCode],
        rtoCode,
        series,
        regNumber,
        isBharatSeries: false,
        rawMatch: rawSource,
      };
    }
  }

  return null;
}

export function parseIndianPlate(rawText: string): DetectedPlate | null {
  const upper = rawText.toUpperCase().replace(/^IND\b/i, "");
  const cleanedFull = upper.replace(/[^A-Z0-9]/g, "");
  const strippedInd =
    cleanedFull.startsWith("IND") && cleanedFull.length >= 10
      ? cleanedFull.slice(3)
      : cleanedFull;

  const baseCandidates = [
    strippedInd,
    cleanedFull,
    ...(upper.match(/[A-Z0-9]{6,13}/g) || []),
  ];

  // Expand with edge-trimmed variants so HSRP hologram/rivet noise
  // (e.g. "F0DO2BP2697" or "eKA 41ER 4547") is stripped automatically
  const expanded: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (s: string) => {
    if (s.length >= 6 && s.length <= 10 && !seen.has(s)) {
      seen.add(s);
      expanded.push(s);
    }
  };

  for (const base of baseCandidates) {
    pushUnique(base);
    if (base.length >= 7) {
      pushUnique(base.slice(1));
      pushUnique(base.slice(0, -1));
    }
    if (base.length >= 8) {
      pushUnique(base.slice(2));
      pushUnique(base.slice(1, -1));
    }
    if (base.length >= 9) {
      pushUnique(base.slice(3));
    }
  }

  for (const candidate of expanded) {
    const match = matchExactCandidate(candidate, rawText.trim());
    if (match) return match;
  }

  return null;
}

export function buildPlateFromManualEdit(input: string): DetectedPlate {
  const parsed = parseIndianPlate(input);
  if (parsed) return parsed;

  const clean = input.toUpperCase().replace(/[^A-Z0-9 ]/g, "").trim();
  const compact = clean.replace(/\s+/g, "");
  const prefix = compact.slice(0, 2);
  return {
    formatted: clean || "CUSTOM PLATE",
    compact: compact || "CUSTOM",
    stateCode: prefix || "--",
    stateName: INDIAN_STATES[prefix] || "Custom / Unverified Format",
    rtoCode: compact.slice(2, 4) || "--",
    series: compact.slice(4, 6) || "--",
    regNumber: compact.slice(6) || "--",
    isBharatSeries: false,
    rawMatch: input,
  };
}

export async function scanImageWithMlKit(imageUri: string): Promise<{
  plates: DetectedPlate[];
  rawLines: string[];
  latencyMs: number;
}> {
  const mod = NativeModules.MlKitOcrModule as NativeMlKitModule | undefined;
  if (!mod) {
    throw new Error("MlKitOcrModule not found. Rebuild the Android APK.");
  }

  const t0 = Date.now();
  const res = await mod.recognizeText(imageUri);
  const latencyMs = Date.now() - t0;

  const sortedLines = [...(res.lines || [])].sort((a, b) => {
    const ay = a.top ?? 0;
    const by = b.top ?? 0;
    if (Math.abs(ay - by) > 25) return ay - by;
    return (a.left ?? 0) - (b.left ?? 0);
  });

  const meaningful = sortedLines
    .map((l) => l.text.trim())
    .filter((s) => s.length > 0 && s.replace(/[^A-Za-z0-9]/g, "").toUpperCase() !== "IND");

  const combos: string[] = [...meaningful];
  for (let i = 0; i < meaningful.length - 1; i++) {
    combos.push(`${meaningful[i]} ${meaningful[i + 1]}`);
  }
  for (let i = 0; i < meaningful.length - 2; i++) {
    combos.push(`${meaningful[i]} ${meaningful[i + 1]} ${meaningful[i + 2]}`);
  }
  if (res.fullText) {
    combos.push(res.fullText);
  }

  const seen = new Set<string>();
  const plates: DetectedPlate[] = [];
  for (const candidate of combos) {
    const parsed = parseIndianPlate(candidate);
    if (parsed && !seen.has(parsed.formatted)) {
      seen.add(parsed.formatted);
      plates.push(parsed);
    }
  }

  return {
    plates,
    rawLines: meaningful,
    latencyMs,
  };
}
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import QRCode from "qrcode";

export interface MatterCodes {
  passcode: number;
  discriminator: number;
}

/** 8-digit setup passcodes the Matter specification forbids (§5.1.7.1). */
const INVALID_PASSCODES: ReadonlySet<number> = new Set([
  0, 11111111, 22222222, 33333333, 44444444, 55555555, 66666666, 77777777, 88888888, 99999999,
  12345678, 87654321,
]);

export function isValidPasscode(passcode: number): boolean {
  return (
    Number.isInteger(passcode) && passcode >= 1 && passcode <= 99999998 && !INVALID_PASSCODES.has(passcode)
  );
}

export function isValidDiscriminator(discriminator: number): boolean {
  return Number.isInteger(discriminator) && discriminator >= 0 && discriminator <= 4095;
}

export function generateCodes(): MatterCodes {
  let passcode: number;
  do {
    passcode = randomInt(1, 99999999);
  } while (!isValidPasscode(passcode));
  return { passcode, discriminator: randomInt(0, 4096) };
}

const CODES_FILE = "sowel-codes.json";

/** Read the codes kept in `dir`; a missing or damaged file gives fresh ones, persisted. */
export function loadOrCreateCodes(dir: string): MatterCodes {
  const path = resolve(dir, CODES_FILE);
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<MatterCodes>;
      if (isValidPasscode(parsed.passcode as number) && isValidDiscriminator(parsed.discriminator as number)) {
        return { passcode: parsed.passcode as number, discriminator: parsed.discriminator as number };
      }
    } catch {
      // fall through: regenerate
    }
  }
  return writeNewCodes(dir);
}

/** Generate new codes and persist them (reset). */
export function writeNewCodes(dir: string): MatterCodes {
  const codes = generateCodes();
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, CODES_FILE);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(codes), { mode: 0o600 });
  renameSync(tmp, path);
  return codes;
}

/** The pairing QR as an SVG string (no external resource, scales to its container). */
export function qrSvg(qrPairingCode: string): Promise<string> {
  return QRCode.toString(qrPairingCode, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
}

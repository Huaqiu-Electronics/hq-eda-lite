/** 25.1 UPREV uses the 0x160100 database layout. The low byte is the revision. */
export function isLayout25(magic: number): boolean {
  return (magic & 0xffffff00) === 0x00160100;
}

/** 14.2 shares shifted record tags with 15.x, but padstack names are inline. */
export function isLayout142(magic: number): boolean {
  return (magic & 0xffffff00) === 0x00110600;
}

/** Allegro 15 (`0x0012xxxx`) uses a separate object layout from Native16. */
export function isLayout15(magic: number): boolean {
  const family = magic & 0xffffff00;
  return family >= 0x00120000 && family < 0x00130000;
}

/** 15.x and 16.x share the pre-17 record family used by silk, films and tracks. */
export function isNative16Family(magic: number): boolean {
  const family = magic >>> 16;
  return family === 0x12 || family === 0x13;
}

/** The board-owned pointer lists begin at 0x60 instead of 0x3c.
 * This displacement applies to list heads only, never to object payloads. */
export function listShift(magic: number): number {
  return isLayout25(magic) ? 0x24 : 0;
}

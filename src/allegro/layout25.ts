/** 25.1 UPREV uses the 0x160100 database layout. The low byte is the revision. */
export function isLayout25(magic: number): boolean {
  return (magic & 0xffffff00) === 0x00160100;
}

/** The board-owned pointer lists begin at 0x60 instead of 0x3c.
 * This displacement applies to list heads only, never to object payloads. */
export function listShift(magic: number): number {
  return isLayout25(magic) ? 0x24 : 0;
}

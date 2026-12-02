import { boardError, type Input } from "../board/boardEdit";
import { MAX_FPT_BYTES } from "../board/footprint";

interface ConversionWarning {
  message: string;
  line: number;
  column: number;
}

export async function prepareComponentPlacement(
  body: Input,
): Promise<{ args: Input; warnings?: ConversionWarning[] }> {
  const { kicadMod, ...placement } = body;
  if (kicadMod === undefined) return { args: body };
  if (placement.action !== "place") {
    throw boardError(400, "kicadMod requires action place");
  }
  if (["fpt", "fptXml", "symbolDefId"].some((key) => placement[key] !== undefined)) {
    throw boardError(400, "provide only one of kicadMod, fpt, fptXml, symbolDefId");
  }
  if (typeof kicadMod !== "string" || !kicadMod.trim()) {
    throw boardError(400, "kicadMod must contain KiCad footprint text");
  }
  if (Buffer.byteLength(kicadMod, "utf8") > MAX_FPT_BYTES) {
    throw boardError(400, "KiCad footprint exceeds 10 MB limit");
  }

  const { convertFootprint } = await import("kicad-to-venus");
  try {
    const { xml, warnings } = convertFootprint(kicadMod);
    return { args: { ...placement, fptXml: xml }, warnings };
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    const location = "line" in error && "column" in error
      ? ` (line ${error.line}, column ${error.column})`
      : "";
    throw boardError(400, `KiCad ${error.code}${location}: ${error.message}`);
  }
}

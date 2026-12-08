import { boardError, type Input } from "../board/boardEdit";
import { MAX_FPT_BYTES } from "../board/footprint";
import { loadLocalFootprintXml } from "../board/footprintLibrary";
import { convertFootprint } from "../kicadToVenus/index";
import {
  fetchXinlingAsset,
  resolveXinlingPartAssets,
  type XinlingResolveQuery,
} from "../service/xinlingLibrary";

export interface PlacementWarning {
  message: string;
  line?: number;
  column?: number;
}

export interface PreparedComponentPlacement {
  args: Input;
  warnings?: PlacementWarning[];
  stepBytes?: Buffer;
  stepName?: string;
  componentAttrs?: Record<string, string | undefined>;
  libraryPart?: Record<string, unknown>;
}

const ALL_SOURCE_KEYS = [
  "kicadMod",
  "kicadFootprint",
  "footprintUrl",
  "xinling",
  "fpt",
  "fptXml",
  "symbolDefId",
] as const;

function parseXinlingQuery(raw: unknown): XinlingResolveQuery {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) throw boardError(400, "xinling query string must not be empty");
    return { mpn: trimmed, desc: trimmed };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw boardError(400, "xinling must be an object or search string");
  }
  const obj = raw as Record<string, unknown>;
  const strField = (k: string) =>
    typeof obj[k] === "string" && obj[k].trim() ? obj[k].trim() : undefined;
  return {
    strHtml: strField("strHtml"),
    mpn: strField("mpn"),
    manufacturerId: strField("manufacturerId") ?? strField("manufacturer_id"),
    mfgMpnCode: strField("mfgMpnCode"),
    desc: strField("desc"),
    package: strField("package"),
    includeStep: obj.includeStep !== false,
  };
}

function convertWithFriendlyError(kicadText: string): {
  xml: string;
  warnings: PlacementWarning[];
} {
  if (Buffer.byteLength(kicadText, "utf8") > MAX_FPT_BYTES) {
    throw boardError(400, "KiCad footprint exceeds 10 MB limit");
  }
  try {
    return convertFootprint(kicadText, { lenient: true, lenientCourtyard: true });
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    const location =
      "line" in error && "column" in error
        ? ` (line ${(error as { line: unknown }).line}, column ${(error as { column: unknown }).column})`
        : "";
    throw boardError(
      400,
      `KiCad ${(error as { code: unknown }).code}${location}: ${error.message}`,
    );
  }
}

export async function prepareComponentPlacement(
  body: Input,
): Promise<PreparedComponentPlacement> {
  const {
    kicadMod,
    kicadFootprint,
    footprintUrl,
    xinling,
    footprintDirs,
    ...rest
  } = body;

  const extraAttrs: Record<string, string | undefined> = {
    ...(typeof body.value === "string" ? { value: body.value } : {}),
    ...(typeof body.mpn === "string" ? { mpn: body.mpn } : {}),
  };

  const resolvedDirs = Array.isArray(footprintDirs)
    ? footprintDirs.filter((d): d is string => typeof d === "string")
    : undefined;

  const newSources = (
    ["kicadMod", "kicadFootprint", "footprintUrl", "xinling"] as const
  ).filter((k) => body[k] !== undefined);
  if (!newSources.length) {
    return {
      args: rest,
      ...(Object.keys(extraAttrs).length ? { componentAttrs: extraAttrs } : {}),
    };
  }

  const providedSources = ALL_SOURCE_KEYS.filter((k) => body[k] !== undefined);
  if (providedSources.length > 1) {
    throw boardError(400, `provide only one of ${ALL_SOURCE_KEYS.join(", ")}`);
  }
  if (rest.action !== "place") {
    throw boardError(400, `${newSources[0]} requires action place`);
  }

  if (kicadMod !== undefined) {
    if (typeof kicadMod !== "string" || !kicadMod.trim()) {
      throw boardError(400, "kicadMod must contain KiCad footprint text");
    }
    const { xml, warnings } = convertWithFriendlyError(kicadMod);
    return {
      args: { ...rest, fptXml: xml },
      warnings,
      ...(Object.keys(extraAttrs).length ? { componentAttrs: extraAttrs } : {}),
    };
  }

  if (kicadFootprint !== undefined) {
    if (typeof kicadFootprint !== "string" || !kicadFootprint.trim()) {
      throw boardError(400, "kicadFootprint must be a non-empty string");
    }
    const loaded = loadLocalFootprintXml(kicadFootprint, resolvedDirs);
    if (!loaded) {
      throw boardError(404, "local KiCad/FPT footprint not found: " + kicadFootprint);
    }
    return {
      args: { ...rest, fptXml: loaded.fptXml },
      ...(loaded.warnings.length ? { warnings: loaded.warnings } : {}),
      ...(Object.keys(extraAttrs).length ? { componentAttrs: extraAttrs } : {}),
    };
  }

  if (footprintUrl !== undefined) {
    if (typeof footprintUrl !== "string" || !footprintUrl.trim()) {
      throw boardError(400, "footprintUrl must be a non-empty URL");
    }
    const fpBuf = await fetchXinlingAsset(footprintUrl);
    const { xml, warnings } = convertWithFriendlyError(fpBuf.toString("utf8"));
    return {
      args: { ...rest, fptXml: xml },
      warnings,
      ...(Object.keys(extraAttrs).length ? { componentAttrs: extraAttrs } : {}),
    };
  }

  const resolved = await resolveXinlingPartAssets(parseXinlingQuery(xinling));
  return {
    args: { ...rest, fptXml: resolved.fptXml },
    warnings: resolved.warnings,
    ...(resolved.stepBytes
      ? { stepBytes: resolved.stepBytes, stepName: resolved.stepName }
      : {}),
    componentAttrs: {
      value: resolved.part.value,
      mpn: resolved.part.mpn,
      manufacturer: resolved.part.manufacturer,
      datasheet: resolved.part.datasheet,
      strHtml: resolved.part.strHtml,
      ...extraAttrs,
    },
    libraryPart: resolved.part,
  };
}

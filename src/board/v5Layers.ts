import { BoardEdit } from "./boardEdit";
import { normalizeCopperLayerId } from "./layerSpan";

export interface V5LayerSpec {
  id: number;
  name: string;
  group: string;
  color: [number, number, number, number];
}

export const V5_LAYER_TYPE = {
  Conductor1: 0,
  SoldermaskTop: 1000,
  SoldermaskBottom: 1001,
  PastemaskTop: 1002,
  PastemaskBottom: 1003,
  SilkscreenTop: 1004,
  SilkscreenBottom: 1005,
  CoverlayTop: 1006,
  CoverlayBottom: 1007,
  StiffenerTop: 1008,
  StiffenerBottom: 1009,
  ComponentAreaTop: 2000,
  ComponentAreaBottom: 2001,
  AssemblyTop: 2002,
  AssemblyBottom: 2003,
  BoardOutline: 3000,
  ThroughViaHole: 3001,
  BlindBuriedViaHole: 3002,
  PinHole: 3003,
  MechanicalHole: 3004,
  TestpointHole: 3005,
  BackdrillHole: 3006,
  PanelOutline: 3007,
  ZoneOutline: 3008,
  BendArea: 3009,
  BendLine: 3010,
  FpcArea: 3011,
  Cavity: 3012,
  RouteKeepin: 4000,
  FootprintKeepin: 4001,
  HeightArea: 4002,
  RuleArea: 4003,
  PolarGrid: 4004,
  ComponentGroupTop: 4005,
  ComponentGroupBottom: 4006,
  Keepout1: 5000,
  Keepout2: 5001,
  Keepout3: 5002,
  Keepout4: 5003,
  Keepout5: 5004,
  Keepout6: 5005,
  DimensionTop: 6000,
  DimensionBottom: 6001,
  ProbTop: 6002,
  ProbBottom: 6003,
  NCDrillFigure: 6004,
  NCDrillLegend: 6005,
  PlotOutline: 6006,
  CrossSectionChart: 6007,
  RoutePath: 6008,
  UserLayer1: 7000,
  UserLayer2: 7001,
  UserLayer3: 7002,
  UserLayer4: 7003,
  UserLayer5: 7004,
  UserLayer6: 7005,
  UserLayer7: 7006,
  UserLayer8: 7007,
  UserLayer9: 7008,
  UserLayer10: 7009,
  UserLayer11: 7010,
  UserLayer12: 7011,
  UserLayer13: 7012,
  UserLayer14: 7013,
  UserLayer15: 7014,
  UserLayer16: 7015,
} as const;

const V5_LAYER_SPECS: readonly V5LayerSpec[] = [
  { id: 0, name: "Conductor1", group: "conductor", color: [200, 52, 52, 255] },
  { id: 1, name: "Conductor2", group: "conductor", color: [77, 127, 196, 255] },
  { id: 2, name: "Conductor3", group: "conductor", color: [52, 168, 83, 255] },
  { id: 3, name: "Conductor4", group: "conductor", color: [251, 188, 5, 255] },
  { id: 4, name: "Conductor5", group: "conductor", color: [156, 39, 176, 255] },
  { id: 5, name: "Conductor6", group: "conductor", color: [0, 188, 212, 255] },
  { id: 6, name: "Conductor7", group: "conductor", color: [255, 112, 67, 255] },
  { id: 7, name: "Conductor8", group: "conductor", color: [121, 85, 72, 255] },
  { id: 8, name: "Conductor9", group: "conductor", color: [200, 52, 52, 255] },
  { id: 9, name: "Conductor10", group: "conductor", color: [77, 127, 196, 255] },
  { id: 10, name: "Conductor11", group: "conductor", color: [52, 168, 83, 255] },
  { id: 11, name: "Conductor12", group: "conductor", color: [251, 188, 5, 255] },
  { id: 12, name: "Conductor13", group: "conductor", color: [156, 39, 176, 255] },
  { id: 13, name: "Conductor14", group: "conductor", color: [0, 188, 212, 255] },
  { id: 14, name: "Conductor15", group: "conductor", color: [255, 112, 67, 255] },
  { id: 15, name: "Conductor16", group: "conductor", color: [121, 85, 72, 255] },
  { id: 1000, name: "Soldermask Top", group: "mask", color: [216, 100, 255, 102] },
  { id: 1001, name: "Soldermask Bottom", group: "mask", color: [2, 255, 238, 102] },
  { id: 1002, name: "Pastemask Top", group: "paste", color: [180, 160, 154, 230] },
  { id: 1003, name: "Pastemask Bottom", group: "paste", color: [0, 194, 194, 255] },
  { id: 1004, name: "Silkscreen Top", group: "silkscreen", color: [242, 237, 161, 255] },
  { id: 1005, name: "Silkscreen Bottom", group: "silkscreen", color: [232, 178, 167, 255] },
  { id: 1006, name: "Coverlay Top", group: "coverlay", color: [245, 73, 186, 128] },
  { id: 1007, name: "Coverlay Bottom", group: "coverlay", color: [76, 83, 184, 128] },
  { id: 1008, name: "Stiffener Top", group: "stiffener", color: [7, 209, 190, 128] },
  { id: 1009, name: "Stiffener Bottom", group: "stiffener", color: [203, 29, 233, 128] },
  { id: 2000, name: "Component Area Top", group: "component", color: [48, 137, 114, 51] },
  { id: 2001, name: "Component Area Bottom", group: "component", color: [207, 157, 242, 51] },
  { id: 2002, name: "Assembly Top", group: "component", color: [186, 176, 138, 128] },
  { id: 2003, name: "Assembly Bottom", group: "component", color: [128, 0, 128, 128] },
  { id: 3000, name: "Board Outline", group: "board", color: [208, 210, 205, 255] },
  { id: 3001, name: "Through Via Hole", group: "board", color: [236, 236, 236, 255] },
  { id: 3002, name: "Blind & Buried Via Hole", group: "board", color: [187, 151, 38, 255] },
  { id: 3003, name: "Pin Hole", group: "board", color: [56, 128, 54, 128] },
  { id: 3004, name: "Mechanical Hole", group: "board", color: [56, 128, 54, 128] },
  { id: 3005, name: "Testpoint Hole", group: "board", color: [56, 128, 54, 128] },
  { id: 3006, name: "Backdrill Hole", group: "board", color: [223, 47, 13, 191] },
  { id: 3007, name: "Panel Outline", group: "board", color: [160, 35, 138, 128] },
  { id: 3008, name: "Zone Outline", group: "board", color: [224, 137, 18, 128] },
  { id: 3009, name: "Bend Area", group: "board", color: [22, 251, 98, 128] },
  { id: 3010, name: "Bend Line", group: "board", color: [152, 14, 59, 128] },
  { id: 3011, name: "FPC Area", group: "board", color: [56, 255, 54, 128] },
  { id: 3012, name: "Cavity", group: "board", color: [203, 29, 133, 128] },
  { id: 4000, name: "Route Keepin", group: "constraint", color: [149, 239, 68, 128] },
  { id: 4001, name: "Footprint Keepin", group: "constraint", color: [255, 165, 0, 128] },
  { id: 4002, name: "Height Area", group: "constraint", color: [61, 12, 75, 128] },
  { id: 4003, name: "Rule Area", group: "constraint", color: [97, 29, 206, 128] },
  { id: 4004, name: "Polar Grid", group: "constraint", color: [11, 144, 229, 128] },
  { id: 4005, name: "Component Group Top", group: "constraint", color: [228, 21, 125, 191] },
  { id: 4006, name: "Component Group Bottom", group: "constraint", color: [192, 140, 171, 191] },
  { id: 5000, name: "Keepout1", group: "keepout", color: [75, 238, 192, 191] },
  { id: 5001, name: "Keepout2", group: "keepout", color: [183, 56, 60, 191] },
  { id: 5002, name: "Keepout3", group: "keepout", color: [69, 106, 40, 191] },
  { id: 5003, name: "Keepout4", group: "keepout", color: [10, 149, 25, 191] },
  { id: 5004, name: "Keepout5", group: "keepout", color: [104, 101, 43, 191] },
  { id: 5005, name: "Keepout6", group: "keepout", color: [203, 31, 14, 191] },
  { id: 6000, name: "Dimension Top", group: "manufacturing", color: [175, 59, 210, 128] },
  { id: 6001, name: "Dimension Bottom", group: "manufacturing", color: [76, 75, 115, 128] },
  { id: 6002, name: "Prob Top", group: "manufacturing", color: [65, 72, 206, 128] },
  { id: 6003, name: "Prob Bottom", group: "manufacturing", color: [151, 13, 47, 128] },
  { id: 6004, name: "NC Drill Figure", group: "manufacturing", color: [132, 250, 86, 128] },
  { id: 6005, name: "NC Drill Legend", group: "manufacturing", color: [53, 251, 24, 128] },
  { id: 6006, name: "Plot Outline", group: "manufacturing", color: [255, 255, 0, 255] },
  { id: 6007, name: "Cross Section Chart", group: "manufacturing", color: [57, 37, 92, 128] },
  { id: 6008, name: "Route Path", group: "manufacturing", color: [247, 43, 186, 128] },
  { id: 7000, name: "User Layer 1", group: "user", color: [13, 51, 163, 128] },
  { id: 7001, name: "User Layer 2", group: "user", color: [222, 250, 235, 128] },
  { id: 7002, name: "User Layer 3", group: "user", color: [54, 45, 49, 128] },
  { id: 7003, name: "User Layer 4", group: "user", color: [29, 96, 183, 128] },
  { id: 7004, name: "User Layer 5", group: "user", color: [191, 47, 96, 128] },
  { id: 7005, name: "User Layer 6", group: "user", color: [67, 32, 60, 128] },
  { id: 7006, name: "User Layer 7", group: "user", color: [192, 220, 4, 128] },
  { id: 7007, name: "User Layer 8", group: "user", color: [197, 199, 36, 128] },
  { id: 7008, name: "User Layer 9", group: "user", color: [83, 163, 13, 128] },
  { id: 7009, name: "User Layer 10", group: "user", color: [235, 110, 64, 128] },
  { id: 7010, name: "User Layer 11", group: "user", color: [121, 164, 73, 191] },
  { id: 7011, name: "User Layer 12", group: "user", color: [233, 59, 2, 191] },
  { id: 7012, name: "User Layer 13", group: "user", color: [87, 18, 133, 191] },
  { id: 7013, name: "User Layer 14", group: "user", color: [31, 188, 95, 191] },
  { id: 7014, name: "User Layer 15", group: "user", color: [77, 70, 17, 191] },
  { id: 7015, name: "User Layer 16", group: "user", color: [110, 250, 14, 191] },
];

export const V5_LAYER_META: ReadonlyMap<number, V5LayerSpec> = new Map(
  V5_LAYER_SPECS.map((spec) => [spec.id, spec]),
);

export function normalizeLayerNameKey(input: string): string {
  return String(input || "")
    .replace(/^.*\//, "")
    .replace(/[_\s.\-&]/g, "")
    .toLowerCase();
}

const ALIASES: Record<string, string> = {
  soldertop: "1000",
  soldermasktop: "1000",
  fsolder: "1000",
  fmask: "1000",
  solderbottom: "1001",
  soldermaskbottom: "1001",
  bsolder: "1001",
  bmask: "1001",
  pastetop: "1002",
  pastemasktop: "1002",
  solderpastetop: "1002",
  fpaste: "1002",
  pastebottom: "1003",
  pastemaskbottom: "1003",
  solderpastebottom: "1003",
  bpaste: "1003",
  silktop: "1004",
  silkscreentop: "1004",
  fsilks: "1004",
  fsilkscreen: "1004",
  silkbottom: "1005",
  silkscreenbottom: "1005",
  bsilks: "1005",
  bsilkscreen: "1005",
  coverlaytop: "1006",
  filmtop: "1006",
  adhestop: "1006",
  adhesivetop: "1006",
  fadhes: "1006",
  fadhesive: "1006",
  fcoverlay: "1006",
  coverlaybottom: "1007",
  filmbottom: "1007",
  adhesbottom: "1007",
  adhesivebottom: "1007",
  badhes: "1007",
  badhesive: "1007",
  bcoverlay: "1007",
  stiffenertop: "1008",
  fstiffener: "1008",
  stiffenerbottom: "1009",
  bstiffener: "1009",
  courtyardtop: "2000",
  componentareatop: "2000",
  fcrtyd: "2000",
  courtyardbottom: "2001",
  componentareabottom: "2001",
  bcrtyd: "2001",
  assemblytop: "2002",
  fabtop: "2002",
  ffab: "2002",
  assemblybottom: "2003",
  fabbottom: "2003",
  bfab: "2003",
  boardoutline: "3000",
  outline: "3000",
  edgecuts: "3000",
  throughviahole: "3001",
  throughvia: "3001",
  blindburiedviahole: "3002",
  blindvia: "3002",
  pinhole: "3003",
  mechanicalhole: "3004",
  testpointhole: "3005",
  backdrillhole: "3006",
  paneloutline: "3007",
  zoneoutline: "3008",
  bendarea: "3009",
  bendline: "3010",
  fpcarea: "3011",
  cavity: "3012",
  routekeepin: "4000",
  margin: "4000",
  footprintkeepin: "4001",
  heightarea: "4002",
  rulearea: "4003",
  polargrid: "4004",
  componentgrouptop: "4005",
  fcomponentgroup: "4005",
  componentgroupbottom: "4006",
  bcomponentgroup: "4006",
  keepout: "5000",
  keepout1: "5000",
  keepout2: "5001",
  keepout3: "5002",
  keepout4: "5003",
  keepout5: "5004",
  keepout6: "5005",
  dimensiontop: "6000",
  fdimension: "6000",
  dimensionbottom: "6001",
  bdimension: "6001",
  probtop: "6002",
  probetop: "6002",
  fprob: "6002",
  fprobe: "6002",
  probbottom: "6003",
  probebottom: "6003",
  bprob: "6003",
  bprobe: "6003",
  ncdrillfigure: "6004",
  ncdrilllegend: "6005",
  plotoutline: "6006",
  crosssectionchart: "6007",
  routepath: "6008",
  dwgsuser: "7002",
  userdrawings: "7002",
  eco1user: "7003",
  usereco1: "7003",
  eco2user: "7004",
  usereco2: "7004",
  cmtsuser: "7005",
  usercomments: "7005",
};

for (let n = 1; n <= 16; n++) {
  const id = String(7000 + n - 1);
  ALIASES["userlayer" + n] = id;
  ALIASES["userdefined" + n] = id;
}
for (let n = 1; n <= 10; n++) {
  ALIASES["user" + n] = String(7006 + n - 1);
}

export const V5_LAYER_ALIASES: Readonly<Record<string, string>> = ALIASES;

const LAYER_TABLE_TYPE_ID = 13;

export function ensureBoardLayer(
  board: BoardEdit,
  layerIdStr: string,
): string | undefined {
  if (!board.hasTable("layer")) return undefined;
  const normalized = normalizeCopperLayerId(layerIdStr);
  const existing = board
    .rows("layer")
    .find((r) => normalizeCopperLayerId(r.layer_id) === normalized);
  if (existing) return existing.layer_id;

  const numId = Number(normalized);
  if (!Number.isInteger(numId)) return undefined;
  const spec = V5_LAYER_META.get(numId);
  if (!spec) return undefined;

  const isConductor = numId >= 0 && numId < 1000;
  board.table("layer").add({
    id: board.nextId("layer", LAYER_TABLE_TYPE_ID),
    layer_id: String(spec.id),
    cad_layer_name: spec.name,
    logical_layer_name: spec.name,
    layer_group: spec.group,
    is_conductor: isConductor ? "1" : "",
    conductor_index: isConductor ? String(spec.id) : "",
    is_visible: "1",
  });

  if (board.hasTable("layer_configuration")) {
    const hasCfg = board
      .rows("layer_configuration")
      .some((r) => String(r.id).trim() === String(spec.id));
    if (!hasCfg) {
      board.table("layer_configuration").add({
        id: String(spec.id),
        name: spec.name,
        mode: spec.group === "board" || spec.group === "constraint" || spec.group === "keepout" ? "1" : "2",
        last_mode: "",
        angle: "",
        pitch: "5",
        width: "1",
        outline: "2",
        r: String(spec.color[0]),
        g: String(spec.color[1]),
        b: String(spec.color[2]),
        a: String(spec.color[3]),
        selected: "1",
      });
    }
  }
  return String(spec.id);
}

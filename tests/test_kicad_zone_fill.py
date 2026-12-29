"""Zone identity, layer grouping and KiCad nanometre conversion without a KiCad install."""

from pathlib import Path
import runpy
from types import SimpleNamespace
import unittest
from uuid import UUID

lite = Path(__file__).resolve().parents[1]
module = runpy.run_path(str(lite / "src/kicad/assets/refill_zones.py"))
replace = module['replace_fills']
polygons = module['filled_polygons']
A, B, FP = UUID(int=1), UUID(int=2), UUID(int=3)
HEADER = b'(kicad_pcb (version 20260206)\r\n'


def zone(key, fields=b''):
    return b'(zone (uuid "' + str(key).encode() + b'")' + fields + b')'


class ManufacturingDate(unittest.TestCase):
    def test_civil_date_format(self):
        import argparse

        parse = module['plot_date']
        self.assertEqual(parse('2024-02-29'), '2024-02-29')
        for value in ('', '20240229', '2024-2-29', '2023-02-29', '2024-02-29Z', '２０２４-02-29'):
            with self.subTest(value=value), self.assertRaises(argparse.ArgumentTypeError):
                parse(value)

    def test_only_text_payloads_change(self):
        # Mark expected text positions independently of all other occurrences.
        template = b"""(kicad_pcb
 # (gr_text "${CURRENT_DATE}")
 (property "${CURRENT_DATE}" "@")
 (title_block (date "@") (comment 1 "@"))
 (footprint "${CURRENT_DATE}" (fp_text reference locked "ref-@")
  (model "${CURRENT_DATE}") (property "Value" "val-@"))
 (gr_text "locked" (render_cache "${CURRENT_DATE}" 0))
 (gr_text locked "@ @"
  (render_cache "${CURRENT_DATE}" 0))
 (table (cells (table_cell "a@b")))
 (dimension (format (override_value "@")))
 (net 1 "${CURRENT_DATE}"))"""
        source = template.replace(b'@', b'${CURRENT_DATE}')
        result = module['dated_text'](source, '2024-02-29')
        self.assertEqual(result, template.replace(b'@', b'2024-02-29'))

    def test_editable_import_rejects_job_date(self):
        import subprocess
        import sys

        script = lite / 'src/kicad/assets/refill_zones.py'
        proc = subprocess.run([sys.executable, '-I', script, 'unused.kicad_pcb', 'unused',
                               '--editable', '--plot-date', '2024-02-29'], capture_output=True)
        self.assertEqual(proc.returncode, 2)
        self.assertIn(b'only valid for manufacturing', proc.stderr)


class LegacyProject(unittest.TestCase):
    def test_version_scope(self):
        valid = module['has_legacy_version']
        self.assertTrue(valid(b'version = 1\r\n[general]\r\n'))
        self.assertTrue(valid(b'last_client=kicad\n[pcbnew]\nversion=1\n'))
        self.assertFalse(valid(b'[pcbnew]\n[eeschema]\nversion=1\n'))
        self.assertFalse(valid(b'[pcbnew/libraries]\nversion=1\n'))
        self.assertFalse(valid(b'[pcbnew]\nversion=invalid\n'))


class InheritedDrills(unittest.TestCase):
    def test_legacy_net_name_for_inherited_drill(self):
        update = module['resolve_drills']
        data = b'(kicad_pcb(version 20171130)(net 3 /~RESET)(via(net 3)))'
        resolved = update(data, {('/~{RESET}', False): 400000})
        self.assertEqual(resolved, data[:-2] + b'(drill 0.4)))')
        current = data.replace(b'20171130', b'20210606')
        with self.assertRaises(ValueError):
            update(current, {('/~{RESET}', False): 400000})
        self.assertEqual(module['legacy_net_name']('~A~|~B C~~D'), '~{A}|~{B} C~D')
        self.assertEqual(module['legacy_net_name']('~{A}'), '~{A}')
        self.assertEqual(module['legacy_net_name']('~'), '~')

    def test_net_class_and_microvia_drills_do_not_override_explicit_sizes(self):
        source = (HEADER + b'(net 3 "P WR")(via (net 3))(via micro (net 3))'
                  b'(via (drill 0.8)(net 3))(via (net "GND")))')
        sizes = {('P WR', False): 400000, ('P WR', True): 100000, ('GND', False): 350000}
        update = module['resolve_drills']
        expected = (HEADER + b'(net 3 "P WR")(via (net 3)(drill 0.4))(via micro (net 3)(drill 0.1))'
                    b'(via (drill 0.8)(net 3))(via (net "GND")(drill 0.35)))')
        self.assertEqual(update(source, sizes), expected)
        self.assertEqual(update(expected, sizes), expected)
        with self.assertRaises(ValueError):
            update(source, {('P WR', False): 400000})


class ZoneConnections(unittest.TestCase):
    def test_only_forced_zone_layers_are_serialized_for_pads_and_vias(self):
        class Pad:
            m_Uuid = SimpleNamespace(AsString=lambda: str(A))

            def GetRemoveUnconnected(self):
                return True

            def GetZoneLayerOverride(self, layer):
                return {0: 0, 4: 1, 2: 2}[layer]

            def GetParentFootprint(self):
                return SimpleNamespace(m_Uuid=SimpleNamespace(AsString=lambda: str(FP)))

            def GetNumber(self):
                return '9'

            def GetFPRelativePosition(self):
                return SimpleNamespace(x=1000, y=2000)

        class Via:
            m_Uuid = SimpleNamespace(AsString=lambda: str(B))

            def GetRemoveUnconnected(self):
                return True

            def GetZoneLayerOverride(self, layer):
                return {0: 0, 4: 1, 2: 2}[layer]

            def GetPosition(self):
                return SimpleNamespace(x=3000, y=4000)

        pcb = SimpleNamespace(PCB_VIA=Via, ZLO_FORCE_FLASHED=1)
        design = SimpleNamespace(GetTracks=lambda: [object(), Via()], GetPads=lambda: [Pad()],
                                 GetEnabledLayers=lambda: SimpleNamespace(CuStack=lambda: [0, 4, 2]))
        tokens = {0: 'F.Cu', 4: 'In1.Cu', 2: 'B.Cu'}
        result = module['zone_connections'](pcb, design, tokens)
        self.assertEqual(result, {
            (b'pad', A, FP, '9', 1000, 2000): b'(zone_layer_connections "In1.Cu")',
            (b'via', B, 3000, 4000): b'(zone_layer_connections "In1.Cu")',
        })
        design.GetTracks = lambda: [Via(), Via()]
        with self.assertRaises(ValueError):
            module['zone_connections'](pcb, design, tokens)

        class PadDup(Pad):
            def GetFPRelativePosition(self):
                return SimpleNamespace(x=1000, y=5000)

        design.GetTracks = lambda: [Via()]
        design.GetPads = lambda: [Pad(), PadDup()]
        dup = module['zone_connections'](pcb, design, tokens)
        self.assertEqual(set(dup), {
            (b'pad', A, FP, '9', 1000, 2000),
            (b'pad', A, FP, '9', 1000, 5000),
            (b'via', B, 3000, 4000),
        })

    def test_refresh_by_identity_and_preserve_nested_properties(self):
        stale = b'(zone_layer_connections "In1.Cu")'
        new = b'(zone_layer_connections "B.Cu")'
        via = b'(via (at 0.003 0.004) (tstamp 02)(remove_unused_layers))'
        pad = (b'(pad "9" thru_hole circle (at 0.001 0.002) (uuid "' + str(A).encode()
               + b'")(remove_unused_layers yes)' + stale + b')')
        data = HEADER + via + b'(footprint "x" (uuid "' + str(FP).encode() + b'") (property "x" ' + stale + b')' + pad + b'))'
        updates = {
            (b'pad', A, FP, '9', 1000, 2000): b'(zone_layer_connections)',
            (b'via', B, 3000, 4000): new,
        }
        update = module['replace_connections']
        expect = data.replace(pad, pad.replace(stale, updates[b'pad', A, FP, '9', 1000, 2000])).replace(via, via[:-1] + new + b')')
        self.assertEqual(update(data, updates), expect)
        self.assertEqual(update(expect, updates), expect)
        no_id = b'(uuid "' + str(FP).encode() + b'")'
        self.assertEqual(update(data.replace(no_id, b''), updates), expect.replace(no_id, b''))
        other = (b'pad', A, UUID(int=4), '9', 1000, 2000)
        with self.assertRaisesRegex(ValueError, 'Ambiguous pad'):
            update(data.replace(no_id, b''), {**updates, other: new})
        with self.assertRaises(ValueError):
            update(data.replace(no_id, no_id * 2), updates)
        # Irrelevant footprints need no identity when only vias are being refreshed.
        self.assertEqual(update(data.replace(no_id, b''), {(b'via', B, 3000, 4000): new}),
                         data.replace(no_id, b'').replace(via, via[:-1] + new + b')'))
        for bad in (data.replace(pad, b''), data.replace(pad, pad * 2), data.replace(stale, stale * 2)):
            with self.assertRaises(ValueError):
                update(bad, updates)

        pad2 = pad.replace(b'(at 0.001 0.002)', b'(at 0.001 0.005)')
        dup = HEADER + via + b'(footprint "x" (uuid "' + str(FP).encode() + b'") ' + pad + pad2 + b'))'
        dup_updates = {
            (b'pad', A, FP, '9', 1000, 2000): b'(zone_layer_connections)',
            (b'pad', A, FP, '9', 1000, 5000): b'(zone_layer_connections "B.Cu")',
            (b'via', B, 3000, 4000): new,
        }
        rewritten = update(dup, dup_updates)
        self.assertIn(b'(at 0.001 0.002)' + b' (uuid "' + str(A).encode() + b'")(remove_unused_layers yes)(zone_layer_connections)', rewritten)
        self.assertIn(b'(at 0.001 0.005)' + b' (uuid "' + str(A).encode() + b'")(remove_unused_layers yes)(zone_layer_connections "B.Cu")', rewritten)


class PatternedCurves(unittest.TestCase):
    layers = SimpleNamespace(Name=lambda index: "User." + str(index),
                             UserDefinedLayersMask=lambda: SimpleNamespace(Seq=lambda: [1, 2, 3]))

    def test_chain_carries_marks_and_gaps_over_vertices(self):
        walk = module['curve_strokes']
        points = [(0, 0), (3, 0), (3, 0), (3, 3), (3, 10)]
        self.assertEqual(list(walk(points, [5, 3, 1, 3])), [
            ((0, 0), (3, 0)), ((3, 0), (3, 2)), ((3, 5), (3, 6)), ((3, 9), (3, 10))])
        with self.assertRaises(ValueError):
            list(walk(points, [0, 0]))

    def test_drawing_only_curves_remain_intact_without_tessellation(self):
        # The stub deliberately has no PCB_SHAPE. No drawing-only curve
        # should request a plot polyline, even for a grouped footprint.
        design = SimpleNamespace(GetPlotOptions=lambda: None,
                                 GetDesignSettings=lambda: SimpleNamespace(m_MaxError=100))
        style = b'(stroke (width 0.2) (type solid))'
        data = (HEADER + b'(gr_curve (layer Cmts.User)' + style + b')'
                b'(footprint "K" (fp_curve (layer "Dwgs.User")' + style + b')'
                b'(fp_curve (layers "Eco1.User" "Margin" "User.2")' + style + b')))')
        pcb = SimpleNamespace(LSET=self.layers)
        self.assertEqual(module['normalize_curves'](data, pcb, design), data)

    def test_board_and_footprint_curves_use_plot_or_pattern_tolerance(self):
        # A synthetic native shape supplies a fixed polyline. Its first two
        # edges are shorter than one complete period of the board pattern.
        tolerances = []

        class Shape:
            def set_point(self, value):
                pass

            SetStart = SetEnd = SetBezierC1 = SetBezierC2 = set_point

            def RebuildBezierToSegmentsPointsList(self, tolerance):
                tolerances.append(tolerance)

            def GetBezierPoints(self):
                return [SimpleNamespace(x=x, y=0) for x in (0, 150000, 350000, 600000)]

        shape = Shape()
        pcb = SimpleNamespace(LSET=self.layers, FromMM=lambda mm: round(mm * 1e6), SHAPE_T_BEZIER=1,
                              PCB_SHAPE=lambda *_: shape, VECTOR2I=lambda x, y: (x, y))
        options = SimpleNamespace(GetDashedLineGapRatio=lambda: 1, GetDashedLineDashRatio=lambda: 3)
        board = SimpleNamespace(GetPlotOptions=lambda: options,
                                GetDesignSettings=lambda: SimpleNamespace(m_MaxError=1234))
        fields = (b'(pts (xy 0 0)(xy 0.2 0)(xy 0.4 0)(xy 0.6 0))'
                  b'(stroke (width 0.1) (type dash)) (layer "F.SilkS")')
        solid = b'(gr_curve ' + fields.replace(b'dash', b'solid') + b')'
        data = HEADER + solid + b'(gr_curve ' + fields + b')(footprint "IC" (fp_curve ' + fields + b')))'
        out = module['normalize_curves'](data, pcb, board)
        self.assertEqual(tolerances, [10, 1234, 1234])
        self.assertNotIn(solid, out)
        self.assertIn(b"(start 0.15 0) (end 0.35 0)", out)
        self.assertEqual(out.count(b'(gr_line '), 6)
        self.assertEqual(out.count(b'(fp_line '), 3)
        self.assertEqual(out.count(b'(start 0.4 0) (end 0.6 0)'), 2)
        self.assertEqual(out.count(b'(layer "F.SilkS")'), 9)
        mixed = solid.replace(b'layer "F.SilkS"', b'layers "Dwgs.User" "F.Cu"')
        copper = module['normalize_curves'](HEADER + mixed + b')', pcb, board)
        self.assertEqual(copper.count(b'(gr_line '), 3)
        self.assertEqual(copper.count(b'(layers "Dwgs.User" "F.Cu")'), 3)
        self.assertEqual(list(module['children'](out, b'kicad_pcb'))[-1][0], b'footprint')


class MaskOwnership(unittest.TestCase):
    def test_strip_only_matched_openings_and_mask_zones(self):
        front = frozenset(['F.Mask'])
        back = frozenset(['B.Mask'])
        keep = (b'(zone (layer F.Mask) (keepout (pads not_allowed)))'
                b'(zone (layer F.Cu) (tstamp 2))')
        src = (HEADER + b'(setup (solder_mask_min_width 0.1)(pad_to_mask_clearance 0.05))'
               b'(module X (pad 1 thru_hole circle (layers *.Cu *.Mask) (drill 0.3))'
               b'(pad 2 smd rect (layers "F.Cu" "F.Paste" "F.Mask")))'
               b'(zone (layer F.Mask) (tstamp 1))(zone (layer B.Mask) (tstamp 1))' + keep + b')')

        def strip(board):
            pads = module['Counter']([front | back, front])
            zones = module['Counter']([(A, front), (A, back)])
            return module['strip_mask_sources'](board, pads, zones)

        result = strip(src)
        self.assertIn(b'(layers *.Cu) (drill 0.3)', result)
        self.assertIn(b'(layers "F.Cu" "F.Paste")', result)
        self.assertIn(b'(pad_to_mask_clearance 0.05)', result)
        self.assertIn(b'(solder_mask_min_width 0)', result)
        self.assertIn(keep, result)
        self.assertNotIn(b'(tstamp 1)', result)
        for other in (src.replace(b'*.Cu *.Mask', b'*.Mask'),
                      src.replace(b'*.Mask', b'B.Mask'),
                      src.replace(b'layer B.Mask', b'layers B.Mask B.Paste'),
                      src.replace(b'B.Mask) (tstamp 1', b'B.Mask) (tstamp 2')):
            self.assertIsNone(strip(other))

    def test_mask_tracks_or_graphics_prevent_partial_layer_replacement(self):
        pcb = SimpleNamespace(F_Mask=1, B_Mask=2, LSET=SimpleNamespace(Name=str))
        zone = SimpleNamespace(GetIsRuleArea=lambda: False, IsOnLayer=lambda layer: layer == 1)
        other = SimpleNamespace(IsOnLayer=lambda layer: layer == 2)
        for tracks, drawings in [([other], []), ([], [other])]:
            board = SimpleNamespace(GetDesignSettings=lambda: SimpleNamespace(m_SolderMaskMinWidth=250000),
                                    Zones=lambda: [zone], GetTracks=lambda: tracks,
                                    GetDrawings=lambda: drawings)
            self.assertIsNone(module['pad_zone_mask'](HEADER + b')', pcb, board))


class MaskArtwork(unittest.TestCase):
    def test_no_bridge_keeps_the_original_sources(self):
        data = HEADER + b'(gr_poly (layer "B.Mask"))(gr_text "original" (layer "F.Mask")))'
        board = SimpleNamespace(GetDesignSettings=lambda: SimpleNamespace(m_SolderMaskMinWidth=0))
        self.assertIs(module['mask_artwork'](data, None, board), data)

    def test_mask_primitives_are_merged_by_side_before_deflation(self):
        calls = []

        class Shape:
            def __init__(self, identity, layer):
                self.m_Uuid = SimpleNamespace(AsString=lambda: str(identity))
                self.layer = layer

            def GetLayer(self):
                return self.layer

            def GetShape(self):
                return 8

            def IsSolidFill(self):
                return True

            def TransformShapeToPolySet(self, target, layer, delta, error, side):
                calls.append(('shape', layer, delta, error, side))

        class Text:
            m_Uuid = SimpleNamespace(AsString=lambda: str(B))

            def GetLayer(self):
                return 2

            def IsKnockout(self):
                return knockout

            def TransformTextToPolySet(self, target, delta, error, side):
                calls.append(('text', delta, error, side))

        class Faces:
            def Simplify(self):
                calls.append('union')

            def Deflate(self, half, join, error):
                calls.append(('deflate', half, join, error))

            def BooleanAdd(self, exact):
                self.exact = exact
                calls.append('restore')

            def UnitSet(self, index):
                island = Faces()
                island.index = index
                island.fractured = False
                return island

            def Fracture(self):
                calls.append('fracture')
                self.fractured = True

            def OutlineCount(self):
                return 1 if hasattr(self, 'index') else 2

            def HoleCount(self, index):
                return 0 if self.index else 1

            def Hole(self, index, hole):
                return self.chain([(4, 4), (4, 8), (8, 8), (8, 4)])

            def Outline(self, index):
                pts = [(0, 0), (20, 0), (20, 20), (0, 20)]
                if self.index:
                    pts = [(30, 0), (40, 0), (40, 10)]
                elif self.fractured:
                    pts.extend([(0, 0), (4, 4), (4, 8), (8, 8), (8, 4), (4, 4)])
                return self.chain(pts)

            def chain(self, pts):
                return SimpleNamespace(PointCount=lambda: len(pts),
                                       CPoint=lambda j: SimpleNamespace(x=pts[j][0], y=pts[j][1]))

        pcb = SimpleNamespace(F_Mask=1, B_Mask=2, PCB_SHAPE=Shape, PCB_TEXT=Text,
                              SHAPE_T_POLY=8, ERROR_INSIDE=0, ERROR_OUTSIDE=1, SHAPE_POLY_SET=Faces,
                              CORNER_STRATEGY_CHAMFER_ALL_CORNERS=3,
                              LSET=SimpleNamespace(Name=lambda layer: 'F.Mask' if layer == 1 else 'B.Mask'))
        settings = SimpleNamespace(m_SolderMaskMinWidth=100001, m_MaxError=2300)
        fp = SimpleNamespace(GraphicalItems=lambda: [Shape(A, 1)])
        board = SimpleNamespace(GetDesignSettings=lambda: settings, GetDrawings=lambda: [Text()],
                                GetFootprints=lambda: [fp])
        keep = b'(gr_poly (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000003"))'
        data = HEADER + keep + (f'(footprint "part" (fp_poly (stroke (width 0)) (fill yes)'
                                f' (layer "F.Mask") (uuid "{A}")))'
                                f'(gr_text "mask" (layer "B.Mask") (uuid "{B}")))').encode()
        knockout = False
        result = module['mask_artwork'](data, pcb, board)
        self.assertIn(keep, result)
        self.assertNotIn(b'(fp_poly', result)
        self.assertNotIn(b'(gr_text', result)
        self.assertEqual(result.count(b'(gr_poly '), 1)  # unchanged copper
        for layer in (b'F.Mask', b'B.Mask'):
            tag = b'(layer "' + layer + b'")'
            self.assertEqual(result.count(b'(zone ' + tag), 2)
            self.assertEqual(result.count(b'(filled_polygon ' + tag), 2)
        self.assertEqual(result.count(b'(filled_areas_thickness no)'), 4)
        self.assertEqual(result.count(b'(polygon (pts '), 6)
        self.assertEqual(result.count(b'(xy 0.000004 0.000004)'), 6)
        merge = ['union', ('deflate', 49999, 3, 2300), 'restore', 'fracture', 'fracture']
        self.assertEqual(calls, [('shape', 1, 0, 2300, 1), ('shape', 1, 49999, 2300, 1)] + merge +
                         [('text', 2300, 2300, 0), ('text', 52299, 2300, 0)] + merge)

        knockout = True
        calls.clear()
        module['mask_artwork'](data, pcb, board)
        self.assertEqual([c for c in calls if c[0] == 'text'],
                         [('text', 0, 2300, 0), ('text', 49999, 2300, 0)])


class CacheReplacement(unittest.TestCase):
    def test_quoted_pad_groups_are_nested_data(self):
        groups = br'(jumper_pad_groups ("14" "17") ( "A\"(zone)" "B"))'
        prefix = HEADER + b'(footprint "IC" ' + groups + b')'
        fill = b'(filled_polygon (layer "B.Cu"))'
        self.assertEqual(replace(prefix + zone(A) + b')', {A: fill}),
                         prefix + zone(A, fill) + b')')
        for invalid in (b'("zone" "A")', b'(footprint (groups ("open)))',
                        b'(footprint (groups ("A" "B"))'):
            with self.assertRaises(ValueError):
                replace(HEADER + invalid + b')', {})

    def test_only_direct_children_change_and_identity_is_not_positional(self):
        old = b'(filled_polygon (layer "F.Cu") (pts (xy 1 2)))'
        prefix = (HEADER + b'# (zone (uuid ignored))\r\n' +
                  b'(property "text" "escaped \\"(zone)(filled_polygon)\\"")' +
                  b'(footprint "IC" ' + zone(A, old) + b')' + zone(B, old))
        rules = b'(connect_pads thru_hole_only (clearance 0.2))(fill yes (thermal_gap 0.5))'
        outline = b'(polygon (pts (xy 1 2) (xy 3 4) (xy 5 6)))'
        data = prefix + zone(A, old + rules + old + outline) + b')\r\n'
        new = b'(filled_polygon (layer "B.Cu") (pts (xy -1 3)))'
        self.assertEqual(replace(data, {A: new, B: None}),
                         prefix + zone(A, rules + outline + new) + b')\r\n')

    def test_empty_result_removes_old_islands_and_missing_cache_can_gain_islands(self):
        cache = b'(filled_polygon (layer "In1.Cu"))'
        self.assertEqual(replace(HEADER + zone(A, cache) + zone(B) + b')', {B: cache, A: b''}),
                         HEADER + zone(A) + zone(B, cache) + b')')

    def test_full_refill_keeps_empty_zone_empty_without_changing_connection_rules(self):
        cache = b'(filled_polygon (layer "F.Cu"))'
        rules = b'(connect_pads thru_hole_only (clearance 0.2))(min_thickness 0.15)'
        options = b'(mode hatch)(thermal_gap 0.3)(thermal_bridge_width 0.2)(hatch_border_algorithm yes)'
        fill = b'(fill yes ' + options + b')'
        original = HEADER + zone(A, rules + fill + cache) + zone(B, fill) + b')'
        fills = {A: b'', B: cache}
        expected = HEADER + zone(A, rules + b'(fill  ' + options + b')') + zone(B, fill + cache) + b')'
        self.assertEqual(replace(original, fills), expected)
        self.assertEqual(replace(expected, fills), expected)
        self.assertEqual(replace(original, fills, editable=True),
                         HEADER + zone(A, rules + fill) + zone(B, fill + cache) + b')')
        self.assertEqual(replace(original, {A: None, B: None}), original)

    def test_only_direct_fill_state_changes_on_empty_result(self):
        field = b'(fill\n # yes (fill yes)\n (mode hatch) yes(thermal_gap 0.4))'
        data = HEADER + zone(A, b'(name "fill yes")' + field) + b')'
        self.assertEqual(replace(data, {A: b''}), data.replace(b'yes(thermal', b'(thermal'))

    def test_uuid_and_tstamp_are_the_same_kicad_identity(self):
        header = b'(kicad_pcb (version 20221018)'
        identity = UUID('0b34abcd-aaf8-4f2d-88aa-839ae675ffab')
        for value, key in [(str(identity).encode(), identity),
                           (b'"' + str(identity).upper().encode() + b'"', identity),
                           (b'A09bcDeF', UUID(int=0xa09bcdef)), (b'7ab', UUID(int=0x7ab))]:
            with self.subTest(value=value):
                tag = b'(zone (tstamp ' + value + b') (filled_areas_thickness no)'
                cache = b'(filled_polygon (layer "B.Cu"))'
                data = header + tag + cache + b')' + zone(B, b'(filled_areas_thickness no)') + b')'
                self.assertEqual(replace(data, {B: b'', key: b''}), data.replace(cache, b''))

    def test_reject_ambiguous_or_invalid_legacy_ids(self):
        for body in [zone(A, b'(tstamp 1)'), zone(A) + b'(zone (tstamp 00000001))',
                     b'(zone (tstamp 000000001))', b'(zone (tstamp x1))', b'(zone (tstamp 1 2))']:
            with self.subTest(body=body), self.assertRaises(ValueError):
                replace(HEADER + body + b')', {A: b''})

    def test_legacy_timestamp_on_distinct_layers_and_rule_areas(self):
        keepout = b'(zone (tstamp 0) (layer B.Cu) (keepout (copperpour not_allowed)))'
        top = b'(zone (tstamp 0)(layer F.Cu)(filled_areas_thickness no))'
        bot = top.replace(b'F.Cu', b'"B.Cu"')
        data = HEADER + keepout * 2 + top + bot + b')'
        a, b = b'(filled_polygon (layer F.Cu))', b'(filled_polygon (layer B.Cu))'
        mapping = {(UUID(int=0), 'B.Cu'): b, (UUID(int=0), 'F.Cu'): a}
        self.assertEqual(replace(data, mapping), HEADER + keepout * 2 + top[:-1] + a + b')' +
                         bot[:-1] + b + b'))')
        for invalid in (data.replace(bot, top), data.replace(b'tstamp 0', b'uuid 0'),
                        data.replace(b'(layer F.Cu)', b'(layers F.Cu B.Cu)')):
            with self.assertRaises(ValueError):
                replace(invalid, mapping)

    def test_legacy_same_layer_same_stamp_requires_exact_source_rings(self):
        # Equal extents on the same layer and a stale cache in both zones.
        head = b'(zone (tstamp 0)(layer F.Cu)(filled_areas_thickness no)'
        a = b'(polygon (pts (xy -0.000001 0)(xy 1 0)(xy 0 1)))'
        b = a.replace(b'(xy 1 0)', b'(xy 1 1)')
        cache = b'(filled_polygon (pts (xy 5 5))))'
        data = HEADER + head + a + cache + head + b + cache + b')'
        key = UUID(int=0), 'F.Cu'
        first = key + ((((-1, 0), (1000000, 0), (0, 1000000)),),)
        second = key + ((((-1, 0), (1000000, 1000000), (0, 1000000)),),)
        fill = b'(filled_polygon (layer F.Cu))'
        # Reverse dictionary order. The first zone has no surviving islands.
        mapping = {second: fill, first: b''}
        self.assertEqual(replace(data, mapping), HEADER + head + a + b')' + head + b + fill + b'))')
        for bad in (data.replace(a, b), data.replace(b'-0.000001', b'-0.000002'),
                    data.replace(b'-0.000001', b'-0.0000011'), data.replace(b'tstamp 0', b'uuid 0')):
            with self.assertRaises(ValueError):
                replace(bad, mapping)

    def test_migrated_mask_paste_rules_use_effective_internal_units(self):
        rules = dict(solder_mask_clearance=0.05, solder_mask_min_width=0.05,
                     solder_paste_clearance=-0.01, solder_paste_margin_ratio=-0.02)
        meta = dict(version=1)
        settings = dict(board=dict(design_settings=dict(meta=meta, rules=rules)))
        native = SimpleNamespace(m_SolderMaskExpansion=49999, m_SolderMaskMinWidth=49999,
                                 m_SolderPasteMargin=-10000, m_SolderPasteMarginRatio=-0.02)
        design = SimpleNamespace(GetDesignSettings=lambda: native)
        margins = module['migrated_margins'](settings, design)
        fp = b'(footprint "IC"(solder_mask_margin 0.37)(pad "1" smd circle))'
        data = HEADER + b'(setup (pad_to_mask_clearance 0)(pcbplotparams (viasonmask no)))' + fp + b')'
        result = replace(data, {}, margins=margins)
        self.assertIn(b'(pad_to_mask_clearance 0.049999)', result)
        self.assertIn(b'(solder_mask_min_width 0.049999)', result)
        self.assertIn(b'(pad_to_paste_clearance -0.01)', result)
        self.assertIn(b'(pad_to_paste_clearance_ratio -0.02)', result)
        self.assertIn(fp, result)
        self.assertEqual(result.count(b'pad_to_mask_clearance'), 1)
        meta['version'] = 2
        self.assertEqual(module['migrated_margins'](settings, design), {})

    def test_layer_table_uses_file_token_and_not_user_alias(self):
        data = HEADER + b'(layers (0 "F.Cu" signal "Display")(1 Inner_GND.Cu power hide)' \
                        b'(31 "Back 4.Cu" mixed)(38 "B.Mask" user)))'
        lookup = {'F.Cu': 0, 'Inner_GND.Cu': 4, 'Back 4.Cu': 2}
        design = SimpleNamespace(GetLayerID=lookup.__getitem__)
        self.assertEqual(module['copper_tokens'](data, design), {v: k for k, v in lookup.items()})
        with self.assertRaises(ValueError):
            module['copper_tokens'](data.replace(b'Inner_GND.Cu', b'F.Cu'), design)

    def test_identity_failure_is_fatal(self):
        for body in (zone(B), zone(A) + zone(A), b'(zone)', b'', zone(A)[:-1]):
            with self.subTest(body=body), self.assertRaises(ValueError):
                replace(HEADER + body + b')', {A: b''})

    def test_no_second_expansion_of_a_physical_fill(self):
        old = b'(kicad_pcb (version 20241229)'
        fill = b'(filled_polygon (layer "B.Cu") (pts (xy 1 2)))'
        rules = b'(min_thickness 0.254)(connect_pads thru_hole_only)'
        flag = b'(filled_areas_thickness no)'
        for flags in (b'', b'(filled_areas_thickness yes)', flag):
            with self.subTest(flags=flags):
                data = old + zone(A, rules + flags + b'(fill_segments (pts (xy 0 0)))' + fill) + b')'
                actual = replace(data, {A: fill})
                expected = old + zone(A, rules + (b'' if flags else b' ') + flag + fill) + b')'
                self.assertEqual(actual, expected)
                self.assertEqual(replace(actual, {A: fill}), expected)
        for invalid in (flag + flag, b'(filled_areas_thickness maybe)'):
            with self.assertRaises(ValueError):
                replace(old + zone(A, invalid) + b')', {A: fill})
        data = old + zone(A, b'(filled_areas_thickness no)') + b')'
        self.assertEqual(replace(data, {A: b''}), data)


class GeneratedTeardrops(unittest.TestCase):
    attr = b'(attr (teardrop (type padvia)))'
    drop = b'(zone (net "GND A")(layer "F.Cu")' + attr + b'(polygon (pts (xy 0 1)(xy 1 2)(xy 2 1))))'

    def test_replace_generated_set_without_pairing_or_changing_other_objects(self):
        prefix = b'(kicad_pcb (version 20241229)(net 13 "GND A")'
        fp = b'(footprint "A" (property "text" "(teardrop)")' + self.drop + b')'
        other = zone(A, b'(filled_areas_thickness no)(connect_pads yes)')
        old = zone(B, self.attr)
        tail = b'\n# trailing comment )\n)'
        data = prefix + fp + old + other + tail
        # Generated zones deliberately carry no UUID in KiCad 10. The new
        # count and order need not match the source board's derived zones.
        new = HEADER + self.drop * 2 + b'(gr_line (layer "F.Cu")))'
        translated = self.drop.replace(b'(net "GND A")', b'(net 13)(net_name "GND A")')
        translated = translated[:-1] + b'(filled_areas_thickness no))'
        self.assertEqual(replace(data, {A: b''}, new),
                         prefix + fp + other + translated + b'\n' + translated + tail)
        self.assertEqual(replace(data, {A: b''}, HEADER + b')'), prefix + fp + other + tail)

    def test_no_matching_net_is_fatal_and_named_nets_are_preserved(self):
        native = HEADER + self.drop + b')'
        self.assertEqual(replace(HEADER + b')', {}, native), HEADER.rstrip() + self.drop + b'\r\n)')
        for nets in [b'(net 1 "GND")', b'(net 1 "GND A")(net 2 "GND A")']:
            with self.subTest(nets=nets), self.assertRaises(ValueError):
                replace(HEADER + nets + b')', {}, native)


class NativeZones(unittest.TestCase):
    def setUp(self):
        points = [(0, -1), (1, 2345678), (0, -1), (3000000, 0)]
        self.chain = SimpleNamespace(ArcCount=lambda: 0, PointCount=lambda: len(points),
                                     CPoint=lambda i: SimpleNamespace(x=points[i][0], y=points[i][1]))
        self.poly = SimpleNamespace(OutlineCount=lambda: 2, Outline=lambda i: self.chain,
                                    HoleCount=lambda i: 0)
        self.engine = SimpleNamespace(F_SilkS=5, B_SilkS=7, F_Mask=1, B_Mask=3,
                                      F_Paste=13, B_Paste=15, IsCopperLayer=lambda layer: layer in (0, 2),
                                      LSET=SimpleNamespace(Name={0: 'F.Cu', 2: 'B.Cu'}.__getitem__))
        self.zone = SimpleNamespace(GetIsRuleArea=lambda: False, GetLayerSet=lambda: SimpleNamespace(Seq=lambda: [0, 2]),
                                    IsIsland=lambda layer, i: i == 1, GetFilledPolysList=lambda layer: self.poly)

    def test_group_by_layer_preserving_return_bridges_and_one_nanometre(self):
        data = polygons(self.engine, self.zone)
        self.assertEqual(data.count(b'(layer "F.Cu")'), 2)
        self.assertEqual(data.count(b'(layer "B.Cu")'), 2)
        self.assertEqual(data.count(b'(island)'), 2)
        self.assertEqual(data.count(b'(xy 0 -0.000001) (xy 0.000001 2.345678) (xy 0 -0.000001) (xy 3 0)'), 4)

    def test_do_not_discard_separate_holes_or_arcs(self):
        self.poly.HoleCount = lambda i: 1
        with self.assertRaises(ValueError):
            polygons(self.engine, self.zone)
        self.poly.HoleCount = lambda i: 0
        self.chain.ArcCount = lambda: 1
        with self.assertRaises(ValueError):
            polygons(self.engine, self.zone)

    def test_silk_hatch_keeps_native_islands_and_bridges(self):
        self.zone.GetLayerSet = lambda: SimpleNamespace(Seq=lambda: [7])
        self.engine.LSET.Name = {7: 'B.SilkS'}.__getitem__
        data = polygons(self.engine, self.zone)
        self.assertEqual(data.count(b'(layer "B.SilkS")'), 2)
        self.assertEqual(data.count(b'(island)'), 1)
        self.zone.GetLayerSet = lambda: SimpleNamespace(Seq=lambda: [0, 7])
        with self.assertRaises(ValueError):
            polygons(self.engine, self.zone)

    def test_mask_and_paste_use_each_layers_actual_islands(self):
        self.zone.GetLayerSet = lambda: SimpleNamespace(Seq=lambda: [1, 15])
        self.engine.LSET.Name = {1: 'F.Mask', 15: 'B.Paste'}.__getitem__
        data = polygons(self.engine, self.zone)
        self.assertEqual(data.count(b'(layer "F.Mask")'), 2)
        self.assertEqual(data.count(b'(layer "B.Paste")'), 2)
        self.assertEqual(data.count(b'(island)'), 2)

    def test_keepouts_and_other_artwork_are_not_refilled(self):
        self.zone.GetIsRuleArea = lambda: True
        self.assertIsNone(polygons(self.engine, self.zone))
        self.zone.GetIsRuleArea = lambda: False
        self.zone.GetLayerSet = lambda: SimpleNamespace(Seq=lambda: [9])
        self.assertIsNone(polygons(self.engine, self.zone))

#!/usr/bin/env python3
"""Fill only copper zones that have no saved filled_polygon cache."""

import json
import sys

import pcbnew


def zone_uuid(zone):
    return zone.m_Uuid.AsString().lower()  # pcbnew expands legacy timestamps to UUID text.


def outline_count(zone):
    total = 0
    for layer in zone.GetLayerSet().Seq():
        total += zone.GetFilledPolysList(layer).OutlineCount()  # saved cache, not the zone outline.
    return total


def fractured_fills(board, zone):
    fills = []
    for layer_id in zone.GetLayerSet().Seq():
        poly = zone.GetFilledPolysList(layer_id)
        if poly.OutlineCount() == 0:
            continue
        poly.Fracture()  # KiCad stores each plotted island as one fractured ring.
        layer = board.GetStandardLayerName(layer_id)  # canonical F.Cu/B.Cu, not the user alias.
        for index in range(poly.OutlineCount()):
            outline = poly.COutline(index)
            pts = []
            for i in range(outline.PointCount()):
                point = outline.CPoint(i)
                pts.append([pcbnew.ToMM(point.x), pcbnew.ToMM(point.y)])  # KiCad millimetres, Y not flipped.
            if len(pts) >= 3:
                fills.append({"uuid": zone_uuid(zone), "layer": layer, "pts": pts})
    return fills


def main():
    if len(sys.argv) < 3:
        raise SystemExit("usage: fill_missing_zones.py board.kicad_pcb out.json [uuid...]")
    board_path, out_path = sys.argv[1], sys.argv[2]
    wanted = {item.lower() for item in sys.argv[3:]}
    board = pcbnew.LoadBoard(board_path)
    targets = []
    for zone in board.Zones():
        if zone.GetIsRuleArea():
            continue  # keepouts have no copper cache to manufacture.
        uid = zone_uuid(zone)
        if wanted and uid not in wanted:
            continue  # importer already decided which zones lack a saved cache.
        if outline_count(zone) == 0:
            targets.append(zone)
    if targets:
        pcbnew.ZONE_FILLER(board).Fill(targets)  # only zones with no saved filled polygons.
    fills = []
    for zone in targets:
        fills.extend(fractured_fills(board, zone))
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump({"fills": fills}, handle)


if __name__ == "__main__":
    main()

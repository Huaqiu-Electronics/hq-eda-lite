#!/usr/bin/env python3
"""Prepare a private KiCad import directory with zone fills computed from design rules."""

import argparse
import datetime
from collections import Counter
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import uuid


# Walk lists, never lines. Quoted properties, embedded files, comments and
# footprint zones must not be interpreted as board-level copper.
QUOTED_HEAD = re.compile(rb'\s*"')
TOKEN = re.compile(rb'"[^"\\]*(?:\\.[^"\\]*)*"|^[ \t]*#[^\r\n]*|\(\s*([^()\s"]+)|[()"]', re.S | re.M)


def children(data, root):
    depth = 0
    seen = False
    for match in TOKEN.finditer(data):
        if match[1]:
            if depth == 0:
                if seen or match[1] != root:
                    raise ValueError(f"Expected one {root.decode()} list")
                seen = True
            elif depth == 1:
                name, start = match[1], match.start()
            depth += 1
        elif match[0] == b')':
            depth -= 1
            if depth < 0:
                raise ValueError("Unexpected closing parenthesis")
            if depth == 1:
                yield name, start, match.end()
        elif match[0] == b'(' and depth >= 2 and QUOTED_HEAD.match(data, match.end()):
            # Nested lists can start with a string, e.g. jumper_pad_groups.
            # Leave the string for TOKEN so escapes and balancing stay checked.
            depth += 1
        elif match[0] in (b'(', b'"'):
            raise ValueError("Invalid list or unterminated string")
    if depth or not seen:
        raise ValueError(f"Incomplete {root.decode()} list")


def item_id(item, fields):
    # KiCad reads both tstamp and uuid through CurStrToKIID.
    ids = [item[a + 1:b - 1].split()[1:] for tag, a, b in fields if tag in (b'uuid', b'tstamp')]
    if len(ids) != 1 or len(ids[0]) != 1:
        raise ValueError("A board item needs exactly one uuid or tstamp")
    value = ids[0][0].decode('ascii')
    if value.startswith('"') and value.endswith('"'):
        value = value[1:-1]
    # KIID stores a legacy hexadecimal timestamp in the low four bytes.
    if re.fullmatch('[0-9a-fA-F]{1,8}', value):
        return uuid.UUID(int=int(value, 16))
    return uuid.UUID(value)


def kiround_nm(token):
    # Match KiCad KiROUND: half away from zero, source millimetres to integer nm.
    value = float(token) * 1000000.0
    return int(value + 0.5) if value >= 0 else int(value - 0.5)


def child_list(item, fields, tag):
    matches = [(a, b) for name, a, b in fields if name == tag]
    if len(matches) != 1:
        raise ValueError(f"A board item needs exactly one {tag.decode()} list")
    a, b = matches[0]
    return item[a:b]


def list_atoms(node):
    inner = node[1:-1].strip()
    atoms = []
    token = bytearray()
    quoted = False
    escape = False
    for byte in inner:
        ch = bytes([byte])
        if quoted:
            token.extend(ch)
            if escape:
                escape = False
            elif ch == b'\\':
                escape = True
            elif ch == b'"':
                quoted = False
            continue
        if ch == b'"':
            quoted = True
            token.extend(ch)
            continue
        if ch in b' \t\r\n':
            if token:
                atoms.append(bytes(token))
                token.clear()
            continue
        token.extend(ch)
    if quoted:
        raise ValueError("Unterminated string in board item")
    if token:
        atoms.append(bytes(token))
    return atoms


def decode_atom(atom):
    if atom.startswith(b'"') and atom.endswith(b'"'):
        return json.loads(atom.decode('utf-8'))
    return atom.decode('utf-8')


def item_at_nm(item, fields):
    atoms = list_atoms(child_list(item, fields, b'at'))
    if len(atoms) < 3:
        raise ValueError("A board item needs an at position")
    return kiround_nm(atoms[1]), kiround_nm(atoms[2])


def pad_number(item):
    atoms = list_atoms(item)
    if len(atoms) < 2 or atoms[0] != b'pad':
        raise ValueError("Expected a pad list")
    return decode_atom(atoms[1])


def is_teardrop(zone, fields):
    # Generated zones have an explicit attr. KiCad 10 deliberately omits
    # their UUIDs, so they must be regenerated as a set, never paired by order.
    for tag, start, end in fields:
        if tag == b'attr' and any(key == b'teardrop' for key, _, _ in children(zone[start:end], b'attr')):
            return True
    return False


def generated_zones(board, net_codes, version):
    """Translate KiCad 10 generated zones to the input board's net and fill syntax."""
    result = []
    for tag, start, end in children(board, b'kicad_pcb'):
        if tag != b'zone':
            continue
        zone = board[start:end]
        fields = list(children(zone, b'zone'))
        if not is_teardrop(zone, fields):
            continue
        if not any(key == b'polygon' for key, _, _ in fields):
            raise ValueError("Generated teardrop has no boundary")
        # Pre-10 boards reference their own numeric net table. Never take a
        # netcode from the reserialized board or infer one from the copper.
        if net_codes:
            nets = [(a, b) for name, a, b in fields if name == b'net']
            if len(nets) != 1:
                raise ValueError("Expected a named teardrop net")
            a, b = nets[0]
            name = zone[a + 1:b - 1].split(None, 1)[1].strip()
            if name not in net_codes:
                raise ValueError(f"Unknown teardrop net {name!r}")
            zone = zone[:a] + b'(net ' + net_codes[name] + b')(net_name ' + name + b')' + zone[b:]
        if version < 20250210:
            zone = zone[:-1] + b'(filled_areas_thickness no))'
        result.append(zone)
    return b'\n'.join(result)


def legacy_boundary(zone, fields):
    """Read ordered source rings, never a fill cache or a bounding box."""
    def nm(value):
        # Reject sub-nanometre points instead of rounding two keys together.
        try:
            number = Decimal(value.decode('ascii'))
        except ArithmeticError as exc:
            raise ValueError("Invalid legacy KiCad coordinate") from exc
        if not number.is_finite() or (number and not -6 <= number.adjusted() <= 3):
            raise ValueError("Invalid legacy KiCad coordinate")
        numerator, denominator = number.as_integer_ratio()
        units, remainder = divmod(numerator * 1_000_000, denominator)
        if remainder or not -(1 << 31) <= units < (1 << 31):
            raise ValueError("Legacy zone coordinate is not a signed 32-bit nanometre value")
        return units

    rings = []
    for tag, start, end in fields:
        if tag != b'polygon':
            continue
        polygon = zone[start:end]
        (points,) = (polygon[a:b] for key, a, b in children(polygon, tag) if key == b'pts')
        ring = []
        for key, a, b in children(points, b'pts'):
            if key != b'xy':
                raise ValueError("Expected straight legacy zone edges")
            _, x, y = points[a + 1:b - 1].split()
            ring.append((nm(x), nm(y)))
        if len(ring) < 3:
            raise ValueError("Incomplete legacy zone outline")
        rings.append(tuple(ring))
    if not rings:
        raise ValueError("Missing legacy zone boundary")
    return tuple(rings)


def native_boundary(zone):
    # Preserve the outer ring and every hole separately. KiCad keeps the
    # design outline even when the resulting physical fill has no islands.
    outline = zone.Outline()
    if outline.OutlineCount() != 1:
        raise ValueError("Expected a single legacy zone outline")

    def ring(chain):
        if chain.ArcCount() or chain.PointCount() < 3:
            raise ValueError("Invalid legacy zone outline")
        points = (chain.CPoint(i) for i in range(chain.PointCount()))
        return tuple((pt.x, pt.y) for pt in points)

    return (ring(outline.Outline(0)),) + tuple(
        ring(outline.Hole(0, i)) for i in range(outline.HoleCount(0)))


def source_key(zone, fields, by_id):
    key = item_id(zone, fields)
    if key in by_id:
        return key
    # KiCad 5 timestamps can repeat on distinct layers (including zero).
    # Only legacy numeric tokens may be disambiguated by an explicit layer.
    stamp = next((zone[a + 1:b - 1].split()[1] for tag, a, b in fields if tag == b'tstamp'), b'')
    if re.fullmatch(rb'[0-9A-Fa-f]{1,8}', stamp):
        layers = [zone[a + 1:b - 1].split(None, 1)[1].strip() for tag, a, b in fields
                  if tag == b'layer']
        if len(layers) == 1:
            layered = key, layers[0].strip(b'"').decode('utf-8')
            if layered in by_id:
                return layered
            # Use exact ordered nm rings only for a same-layer collision.
            return layered + (legacy_boundary(zone, fields),)
    return key


def migrated_margins(settings, design):
    # BOARD_DESIGN_SETTINGS schema 1 -> 2 moved these four parameters
    # from project rules to PCB setup. Read KiCad's actual integer IU values,
    # including its truncation of floating point millimetres.
    spec = settings.get('board', {}).get('design_settings', {})
    if spec.get('meta', {}).get('version') not in (0, 1):
        return {}
    rules = spec.get('rules', {})
    values = {}
    for old, tag, attr in (
        ('solder_mask_clearance', b'pad_to_mask_clearance', 'm_SolderMaskExpansion'),
        ('solder_mask_min_width', b'solder_mask_min_width', 'm_SolderMaskMinWidth'),
        ('solder_paste_clearance', b'pad_to_paste_clearance', 'm_SolderPasteMargin'),
        ('solder_paste_margin_ratio', b'pad_to_paste_clearance_ratio', 'm_SolderPasteMarginRatio'),
    ):
        if old in rules:
            value = getattr(design.GetDesignSettings(), attr)
            text = repr(value) if old == 'solder_paste_margin_ratio' else mm(value)
            values[tag] = text.encode('ascii')
    return values


def setup_with_margins(setup, margins):
    # Only replace board-level settings. Never alter pad or footprint overrides.
    chunks = []
    cursor = 0
    for tag, start, end in children(setup, b'setup'):
        if tag == b'solder_mask_margin':
            tag = b'pad_to_mask_clearance'
        if tag in margins:
            chunks.append(setup[cursor:start])
            cursor = end
    chunks.append(setup[cursor:-1])
    for tag, value in margins.items():
        chunks.append(b' (' + tag + b' ' + value + b')')
    return b''.join(chunks) + b')'


def empty_fill_state(field):
    """Remove only the direct 'yes' flag from a KiCad fill with no physical islands."""
    # Sub-lists hold mode, thermal dimensions and island rules. Keep them
    # byte-for-byte, including their own yes/no atoms. Ignore quoted strings
    # and line comments even if they contain a literal 'yes'.
    atoms = re.compile(rb'"[^"\\]*(?:\\.[^"\\]*)*"|^[ \t]*#[^\r\n]*|[^\s()"]+', re.M)
    def without_flag(part):
        return atoms.sub(lambda m: b'' if m[0] == b'yes' else m[0], part)

    chunks = []
    cursor = 0
    for _, a, b in children(field, b'fill'):
        chunks.append(without_flag(field[cursor:a]))
        chunks.append(field[a:b])
        cursor = b
    chunks.append(without_flag(field[cursor:]))
    return b''.join(chunks)


def replace_fills(data, by_id, regenerated=None, margins=None, *, editable=False):
    """Install physical fills by zone identity. None preserves the entire zone."""
    remaining = by_id.copy()
    chunks = []
    cursor = 0
    version = None
    net_codes = {}
    last_child = None
    for name, start, end in children(data, b'kicad_pcb'):
        last_child = end
        if margins and name == b'setup':
            chunks.extend((data[cursor:start], setup_with_margins(data[start:end], margins)))
            cursor = end
            margins = None
        if regenerated is not None and name == b'net':
            parts = data[start + 1:end - 1].split(None, 2)
            if len(parts) == 3 and parts[1].isdigit():
                net = parts[2].strip()
                if net in net_codes:
                    raise ValueError("Duplicate source net name")
                net_codes[net] = parts[1]
        if name == b'version':
            _, value = data[start + 1:end - 1].split()
            version = int(value)
        if name != b'zone':
            continue
        zone = data[start:end]
        fields = list(children(zone, b'zone'))
        if regenerated is not None and is_teardrop(zone, fields):
            chunks.append(data[cursor:start])
            cursor = end
            continue
        # Rule areas participate in filling but have no physical fill to install.
        # Legacy keepouts can all carry the same zero timestamp.
        if any(tag == b'keepout' for tag, _, _ in fields):
            continue
        key = source_key(zone, fields, by_id)
        if key not in remaining:
            raise ValueError(f"Unmatched or duplicate board zone {key}")
        fill = remaining.pop(key)
        if fill is None:
            continue
        if version is None:
            raise ValueError("Missing KiCad board version")
        # ZONE_FILLER returns physical boundaries, including the minimum-width
        # stroke. Normalize the cache convention only on refreshed zones in
        # this private copy. Keep min_thickness and all connection rules.
        flag = None
        for tag, a, b in fields:
            if tag == b'filled_areas_thickness':
                value = zone[a + 1:b - 1].split()[1:]
                if flag is not None or value not in ([b'yes'], [b'no']):
                    raise ValueError("Invalid filled_areas_thickness")
                flag = value[0]
                if flag == b'yes':
                    chunks.extend((data[cursor:start + a], b'(filled_areas_thickness no)'))
                    cursor = start + b
            elif tag == b'fill' and fill == b'' and not editable:
                # Empty after a full-board refill is authoritative. Keeping
                # (fill yes) with no polygons asks the missing-cache importer
                # to fill this zone alone, losing other zones' interactions.
                chunks.extend((data[cursor:start + a], empty_fill_state(zone[a:b])))
                cursor = start + b
            elif tag in (b'filled_polygon', b'fill_segments'):
                # Remove both legacy segment caches and polygon caches, even
                # when the new result is empty. Never touch nested polygons.
                chunks.append(data[cursor:start + a])
                cursor = start + b
        chunks.append(data[cursor:end - 1])
        if flag is None and version < 20250210:
            chunks.append(b' (filled_areas_thickness no)')
        chunks.append(fill)
        cursor = end - 1
    if margins:
        raise ValueError("Missing KiCad setup for migrated mask/paste rules")
    if remaining:
        raise ValueError("Zone identities changed during fill")
    if regenerated is not None:
        if version is None:
            raise ValueError("Missing KiCad board version")
        # Insert after the last direct child, before any trailing comments.
        chunks.extend((data[cursor:last_child], generated_zones(regenerated, net_codes, version)))
        cursor = last_child
    chunks.append(data[cursor:])
    return b''.join(chunks)


def mm(nm):
    # KiCad internal units are integer nanometres. Avoid float formatting.
    sign = '-' if nm < 0 else ''
    return sign + ('%d.%06d' % divmod(abs(nm), 1000000)).rstrip('0').rstrip('.')


def copper_tokens(data, design):
    # Match the file tokens in the board layer table, not optional display
    # aliases. KiCad has already resolved the copper stack to physical IDs.
    names = {}
    for tag, start, end in children(data, b'kicad_pcb'):
        if tag != b'layers':
            continue
        table = data[start:end]
        for _, a, b in children(table, b'layers'):
            row = table[a:b]
            match = re.match(rb'\(\s*\d+\s+("(?:[^"\\]|\\.)*"|[^\s()]+)\s+(signal|power|mixed|jumper)(?=[\s)])', row)
            if not match:
                continue
            token = match[1].decode('utf-8')
            name = json.loads(token) if token.startswith('"') else token
            layer = design.GetLayerID(name)
            if layer < 0 or layer in names:
                raise ValueError(f"Unresolved or duplicate copper layer {name}")
            names[layer] = name
        break
    return names


def inherited_drills(pcb, design):
    # PCB_VIA::GetDrillValue resolves a missing drill by effective netclass
    # and via kind. Old boards do not necessarily assign an ID to each via.
    result = {}
    for via in design.GetTracks():
        if not isinstance(via, pcb.PCB_VIA) or via.GetDrill() > 0:
            continue
        key = via.GetNetname(), via.GetViaType() == pcb.VIATYPE_MICROVIA
        value = via.GetDrillValue()
        if value <= 0 or result.setdefault(key, value) != value:
            raise ValueError(f"Invalid or inconsistent inherited drill for {key}")
    return result


def legacy_net_name(value):
    """Match parseNETINFO_ITEM / ConvertToNewOverbarNotation before 20210606."""
    if value == '~' or '~{' in value:
        return value
    parts = []
    active = False
    # A doubled tilde produces one literal tilde. A lone tilde switches
    # overbar state. Separators close the bar but stay in the net name.
    for token in re.findall(r'~~|.', value, re.S):
        if token == '~~':
            parts.append('~')
        elif token == '~':
            parts.append('}' if active else '~{')
            active = not active
        else:
            if active and token in ' })':
                parts.append('}')
                active = False
            parts.append(token)
    if active:
        parts.append('}')
    return ''.join(parts)


def resolve_drills(data, drills):
    if not drills:
        return data

    def name(token):
        value = token.decode('utf-8')
        return json.loads(value) if value.startswith('"') else value

    legacy = False
    nets = {b'0': ''}
    chunks = []
    cursor = 0
    for tag, start, end in children(data, b'kicad_pcb'):
        if tag == b'version':
            legacy = int(data[start + 1:end - 1].split()[1]) < 20210606
        if tag == b'net':
            fields = data[start + 1:end - 1].split(None, 2)
            if len(fields) == 3 and fields[1].isdigit():
                # Only the lookup key is normalized. Retain the original
                # net spelling and code in the private input for both readers.
                raw = name(fields[2].strip())
                nets[fields[1]] = legacy_net_name(raw) if legacy else raw
        if tag != b'via':
            continue
        via = data[start:end]
        fields = {k: (a, b) for k, a, b in children(via, b'via')}
        if b'drill' in fields:
            a, b = fields[b'drill']
            if float(via[a + 1:b - 1].split()[1]) > 0:
                continue
        else:
            a = b = len(via) - 1
        net = ''
        if b'net' in fields:
            left, right = fields[b'net']
            token = via[left + 1:right - 1].split(None, 1)[1].strip()
            net = nets[token] if token.isdigit() else name(token)
        micro = bool(re.match(rb'\(\s*via\s+micro(?=[\s(])', via))
        value = drills.get((net, micro))
        if value is None:
            raise ValueError(f"Cannot resolve inherited via drill on net {net}")
        chunks.extend((data[cursor:start + a], b'(drill ' + mm(value).encode() + b')'))
        cursor = start + b
    chunks.append(data[cursor:])
    return b''.join(chunks)


def pad_connection_key(item):
    parent = item.GetParentFootprint()
    if parent is None:
        raise ValueError("A pad needs a parent footprint")
    # Source pad (at) is footprint-local; GetPosition() is board-absolute.
    pos = item.GetFPRelativePosition()
    return (b'pad', uuid.UUID(item.m_Uuid.AsString()), uuid.UUID(parent.m_Uuid.AsString()),
            item.GetNumber(), int(pos.x), int(pos.y))


def via_connection_key(item):
    pos = item.GetPosition()
    return (b'via', uuid.UUID(item.m_Uuid.AsString()), int(pos.x), int(pos.y))


def zone_connections(pcb, design, copper):
    # Mirror KiCad's pad/via serializer. FlashLayer also counts tracks and
    # preserved end layers, which do not belong in zone_layer_connections.
    # Source boards can reuse a pad UUID; footprint, number and position
    # distinguish those pads without changing unique-UUID boards.
    result = {}
    vias = (item for item in design.GetTracks() if isinstance(item, pcb.PCB_VIA))
    for kind, items, key_of in (
            (b'pad', design.GetPads(), pad_connection_key),
            (b'via', vias, via_connection_key)):
        for item in items:
            if not item.GetRemoveUnconnected():
                continue
            key = key_of(item)
            if key in result:
                raise ValueError(f"Duplicate KiCad connection identity {key}")
            forced = [copper[layer] for layer in design.GetEnabledLayers().CuStack()
                      if item.GetZoneLayerOverride(layer) == pcb.ZLO_FORCE_FLASHED]
            result[key] = b'(zone_layer_connections' + b''.join(
                b' ' + json.dumps(name, ensure_ascii=False).encode() for name in forced) + b')'
    return result


def connection_items(data):
    # Coordinates and pad numbers need not be unique. Only direct board vias
    # and direct pads inside a footprint participate in the board refill.
    for tag, start, end in children(data, b'kicad_pcb'):
        if tag == b'via':
            yield tag, start, end, None
        elif tag in (b'footprint', b'module'):
            footprint = data[start:end]
            fields = list(children(footprint, tag))
            parent = (item_id(footprint, fields)
                      if any(k in (b'uuid', b'tstamp') for k, _, _ in fields) else None)
            for kind, a, b in fields:
                if kind == b'pad':
                    yield kind, start + a, start + b, parent


def source_connection_key(kind, item, fields, parent):
    ident = item_id(item, fields)
    x, y = item_at_nm(item, fields)
    if kind == b'pad':
        return kind, ident, parent, pad_number(item), x, y
    return kind, ident, x, y


def replace_connections(data, connections):
    if not connections:
        return data
    # A footprint may omit its UUID. KiCad assigns one on load, so a source
    # pad can only be bound by its own complete, unambiguous identity here.
    by_pad = {}
    for key in connections:
        if key[0] == b'pad':
            by_pad.setdefault(key[:2] + key[3:], []).append(key)
    remaining = connections.copy()
    chunks = []
    cursor = 0
    for kind, start, end, parent in connection_items(data):
        item = data[start:end]
        fields = list(children(item, kind))
        if not any(tag in (b'remove_unused_layers', b'zone_layer_connections') for tag, _, _ in fields):
            continue
        if not any(tag in (b'uuid', b'tstamp') for tag, _, _ in fields):
            continue
        key = source_connection_key(kind, item, fields, parent)
        if kind == b'pad' and parent is None:
            matches = by_pad.get(key[:2] + key[3:], [])
            if len(matches) > 1:
                raise ValueError(f"Ambiguous pad without footprint UUID {key}")
            if not matches:
                continue
            key = matches[0]
        if key not in connections:
            continue
        caches = [(a, b) for tag, a, b in fields if tag == b'zone_layer_connections']
        if len(caches) > 1 or key not in remaining:
            raise ValueError(f"Ambiguous source connection {key}")
        # An empty result clears a stale layer list. A missing list can
        # acquire a connection in the new fill.
        a, b = caches[0] if caches else (len(item) - 1, len(item) - 1)
        chunks.extend((data[cursor:start + a], remaining.pop(key)))
        cursor = start + b
    if remaining:
        raise ValueError(f"Unmatched KiCad connection {next(iter(remaining))}")
    chunks.append(data[cursor:])
    return b''.join(chunks)


def filled_polygons(pcb, zone, copper=None):
    layers = list(zone.GetLayerSet().Seq())
    if zone.GetIsRuleArea() or not layers:
        return None
    # KiCad PlotLayer reads filled chains for manufacturing artwork too.
    # Store each island here. Opening merges still use the board plot rules.
    if not any(map(pcb.IsCopperLayer, layers)):
        artwork = {pcb.F_SilkS, pcb.B_SilkS, pcb.F_Mask, pcb.B_Mask, pcb.F_Paste, pcb.B_Paste}
        if not any(layer in artwork for layer in layers):
            return None
        if not all(layer in artwork for layer in layers):
            raise ValueError("Cannot refresh mixed manufacturing and drawing layers")
    elif not all(map(pcb.IsCopperLayer, layers)):
        raise ValueError("Cannot refresh a mixed copper and non-copper zone")
    result = []
    for layer in layers:
        # Use KiCad's file-format layer token, not the user-facing name
        # (B.SilkS and B.Silkscreen differ even for a default project).
        name = copper[layer] if copper is not None and pcb.IsCopperLayer(layer) else pcb.LSET.Name(layer)
        quoted = json.dumps(name, ensure_ascii=False)
        polys = zone.GetFilledPolysList(layer)
        for index in range(polys.OutlineCount()):
            chain = polys.Outline(index)
            # KiCad stores holes as return bridges in a fractured chain. Do
            # not drop separate holes, tessellate arcs or merge nearby points.
            if polys.HoleCount(index) or chain.ArcCount() or chain.PointCount() < 3:
                raise ValueError(f"Expected a fractured polygon on {name}")
            island = ' (island)' if zone.IsIsland(layer, index) else ''
            points = (chain.CPoint(i) for i in range(chain.PointCount()))
            pts = ' '.join(f'(xy {mm(pt.x)} {mm(pt.y)})' for pt in points)
            result.append(f'\n\t\t(filled_polygon (layer {quoted}){island} (pts {pts}))')
    return ''.join(result).encode('utf-8')


def regenerate_teardrops(board):
    # FillAllZones updates the teardrop manager before ordinary zone filling.
    # The Python binding exposes ZONE_FILLER but not TEARDROP_MANAGER.
    cli = os.environ.get('KICAD_CLI')
    if not cli and sys.platform == 'darwin':
        # The Python runtime and CLI ship in the same macOS application.
        for parent in Path(sys.executable).resolve().parents:
            if parent.name == 'KiCad.app':
                cli = str(parent / 'Contents/MacOS/kicad-cli')
                break
    cli = shutil.which(cli or 'kicad-cli')
    if not cli:
        raise ValueError("Set KICAD_CLI to the KiCad 10 executable to regenerate teardrops")
    cli = str(Path(cli).absolute())
    version = subprocess.check_output([cli, 'version'], text=True).strip()
    if version.split('.')[0] != '10':
        raise ValueError(f"Expected KiCad 10 generated zone syntax, got {version}")
    work = board.parent / 'native'
    work.mkdir()
    for suffix in ('.kicad_pcb', '.kicad_pro', '.kicad_dru'):
        source = board.with_suffix(suffix)
        if source.is_file():
            shutil.copyfile(source, work / source.name)
    copy = work / board.name
    subprocess.run([cli, 'pcb', 'drc', '--refill-zones', '--save-board', '--format', 'json',
                    '--output', str(work / 'drc.json'), str(copy)], cwd=work,
                   stdout=subprocess.DEVNULL, check=True)
    return copy


def has_legacy_version(data):
    # Older wxFileConfig projects may only have [pcbnew]/version.
    section = b''
    for line in data.splitlines():
        line = line.strip(b' \t')
        if line.startswith(b'['):
            section = line
        elif section in (b'', b'[pcbnew]') and re.fullmatch(rb'version[ \t]*=[ \t]*[0-9]+', line):
            return True
    return False


def migrate_project(pcb, project):
    # pcbnew.LoadBoard checks only the modern suffix. Register the legacy
    # project first so KiCad migrates it instead of creating a default project.
    modern = project.with_suffix('.kicad_pro')
    manager = pcb.GetSettingsManager()
    if not manager.LoadProject(str(project), False):
        raise ValueError(f"KiCad could not migrate {project.name}")
    handle = manager.GetProject(str(modern))
    if not handle or not manager.SaveProject(str(modern), handle) or not modern.is_file():
        raise ValueError(f"KiCad could not save the migrated {project.name}")


def curve_strokes(points, pattern):
    """Walk a KiCad SH_LINE_CHAIN in integer IU, carrying the dash phase over vertices."""
    import math

    def rounded(point):
        return tuple(int(v + (0.5 if v >= 0 else -0.5)) for v in point)

    if not all(math.isfinite(n) and n > 0 for n in pattern):
        raise ValueError("Invalid KiCad stroke pattern")
    slot = 0
    remaining = pattern[slot]
    for start, end in zip(points, points[1:]):
        dx, dy = end[0] - start[0], end[1] - start[1]
        length = math.hypot(dx, dy)
        if not length:
            continue
        ux, uy = dx / length, dy / length
        walked = 0.0
        while walked < length:
            take = min(remaining, length - walked)
            stop = start[0] + ux * take, start[1] + uy * take
            if slot % 2 == 0:
                yield rounded(start), rounded(stop)
            start = stop
            walked += take
            remaining -= take
            if remaining <= 0:
                slot = (slot + 1) % len(pattern)
                remaining = pattern[slot]


def normalize_curves(data, pcb, design):
    """Convert cubic strokes into ordinary line segments in their local coordinate frame."""
    if b'gr_curve' not in data and b'fp_curve' not in data:
        return data
    options = design.GetPlotOptions()
    tolerance = design.GetDesignSettings().m_MaxError

    # These standard layers have no manufacturing destination in either
    # KicadDtoLayer or mapKicadLayer. Keep their original cubic and UUID.
    # A mixed or unknown layer list still needs the full plot conversion.
    drawing_layers = {'Dwgs.User', 'Cmts.User', 'Eco1.User', 'Eco2.User', 'Margin'}
    # Use KiCad's canonical layer names, never a substring of a custom copper alias.
    drawing_layers.update(pcb.LSET.Name(index) for index in pcb.LSET.UserDefinedLayersMask().Seq())

    def lines(item, kind):
        fields = list(children(item, kind))
        declarations = [item[a:b] for key, a, b in fields if key in (b'layer', b'layers')]
        names = [decode_atom(atom) for decl in declarations for atom in list_atoms(decl)[1:]]
        if names and drawing_layers.issuperset(names):
            return item
        parts = {key: item[a:b] for key, a, b in fields}
        if b'stroke' not in parts:
            return item
        stroke = parts[b'stroke']
        attrs = {key: stroke[a+1:b-1].split()[1] for key, a, b in children(stroke, b'stroke')
                 if key in (b'type', b'width')}
        style = attrs.get(b'type')
        solid = style in (None, b'default', b'solid')
        if not solid and style not in (b'dash', b'dot', b'dash_dot', b'dash_dot_dot'):
            return item
        if b'width' not in attrs:
            return item
        width = pcb.FromMM(float(attrs[b'width']))
        if not width:
            return b''
        if width < 0:
            raise ValueError('Negative Bezier width')
        # RENDER_SETTINGS accounts for the round caps at both ends of each mark.
        gap = max(options.GetDashedLineGapRatio() + 1, 1) * width
        dash = max(options.GetDashedLineDashRatio() - 1, 1) * width
        dot = width * 0.2
        pattern = None if solid else {
            b'dot': [dot, gap], b'dash': [dash, gap],
            b'dash_dot': [dash, gap, dot, gap],
            b'dash_dot_dot': [dash, gap, dot, gap, dot, gap]}[style]

        # EDA_SHAPE::MakeEffectiveShapes uses the board design tolerance for
        # SH_LINE_CHAIN. Solid Gerber curves use BEZIER_POLY::GetPoly at 10 IU.
        pts = parts[b'pts']
        controls = []
        for key, a, b in children(pts, b'pts'):
            if key != b'xy':
                raise ValueError('Expected cubic Bezier control point')
            _, x, y = pts[a+1:b-1].split()
            controls.append(pcb.VECTOR2I(pcb.FromMM(float(x)), pcb.FromMM(float(y))))
        if len(controls) != 4:
            raise ValueError('Expected four cubic Bezier control points')
        shape = pcb.PCB_SHAPE(None, pcb.SHAPE_T_BEZIER)
        shape.SetStart(controls[0])
        shape.SetBezierC1(controls[1])
        shape.SetBezierC2(controls[2])
        shape.SetEnd(controls[3])
        shape.RebuildBezierToSegmentsPointsList(10 if solid else tolerance)
        path = [(pt.x, pt.y) for pt in shape.GetBezierPoints()]

        # Only the private manufacturing input changes. Keep footprint ownership,
        # layer declarations and width. Do not duplicate an item's UUID.
        tag = 'gr_line' if kind == b'gr_curve' else 'fp_line'
        layers = b' '.join(declarations)
        if not layers:
            raise ValueError('Missing Bezier layer')
        segments = []
        edges = zip(path, path[1:]) if solid else curve_strokes(path, pattern)
        for (x, y), (u, v) in edges:
            if (x, y) == (u, v):
                continue
            prefix = (f'({tag} (start {mm(x)} {mm(y)}) (end {mm(u)} {mm(v)})'
                      f' (stroke (width {mm(width)}) (type solid)) ')
            segments.append(prefix.encode('ascii') + layers + b')')
        return b'\n'.join(segments)

    def visit(block, root, kind):
        chunks = []
        cursor = 0
        for key, a, b in children(block, root):
            if key == kind:
                replacement = lines(block[a:b], kind)
            elif root == b'kicad_pcb' and key in (b'footprint', b'module') and b'fp_curve' in block[a:b]:
                replacement = visit(block[a:b], key, b'fp_curve')
            else:
                continue
            chunks.extend((block[cursor:a], replacement))
            cursor = b
        return b''.join(chunks + [block[cursor:]])

    return visit(data, b'kicad_pcb', b'gr_curve')


def mask_island_faces(name, polygons):
    # The shapes now carry the plotted area. An ordinary gr_poly would
    # acquire the drawing stroke and ERROR_OUTSIDE a second time. Use
    # standard non-copper zone geometry, one island with its own holes.
    faces = []

    def coords(chain):
        points = (chain.CPoint(j) for j in range(chain.PointCount()))
        return ' '.join(f'(xy {mm(p.x)} {mm(p.y)})' for p in points)

    for index in range(polygons.OutlineCount()):
        island = polygons.UnitSet(index)
        faces.append(f'\n(zone (layer "{name}") (hatch edge 0.5)'
                     ' (filled_areas_thickness no) (fill yes)')
        faces.append(f' (polygon (pts {coords(island.Outline(0))}))')
        for hole in range(island.HoleCount(0)):
            faces.append(f' (polygon (pts {coords(island.Hole(0, hole))}))')
        island.Fracture()
        if not island.OutlineCount():
            raise ValueError(f"Empty non-copper artwork after fracture on {name}")
        for sub in range(island.OutlineCount()):
            faces.append(f' (filled_polygon (layer "{name}")'
                         f' (pts {coords(island.Outline(sub))}))')
        faces.append(')')
    return faces


def merged_mask_faces(pcb, layer, exact, expanded, half, error):
    # GenerateLayerPoly simplifies before chamfered deflation, then restores
    # exact material so narrow openings cannot vanish.
    expanded.Simplify()
    expanded.Deflate(half, pcb.CORNER_STRATEGY_CHAMFER_ALL_CORNERS, error)
    expanded.BooleanAdd(exact)
    return mask_island_faces(pcb.LSET.Name(layer), expanded)


def strip_mask_sources(data, pads, zones):
    """Consume the complete mask inputs or leave the original private board intact."""
    sides = {'F.Mask', 'B.Mask'}

    def mask_names(names):
        return frozenset(sides if '*.Mask' in names else sides.intersection(names))

    def visit(block, root):
        chunks, cursor = [], 0
        for kind, a, b in children(block, root):
            item = block[a:b]
            if kind in (b'footprint', b'module', b'pad'):
                replacement = visit(item, kind)
                if replacement is None:
                    return None
            elif root == b'kicad_pcb' and kind == b'setup':
                # The merged layer already accounts for minimum mask width.
                replacement = setup_with_margins(item, {b'solder_mask_min_width': b'0'})
            elif root == b'pad' and kind == b'layers':
                values = list_atoms(item)[1:]
                names = [decode_atom(value) for value in values]
                mask = mask_names(names)
                if not mask:
                    continue
                remaining = [v for v, name in zip(values, names) if name not in sides and name != '*.Mask']
                if not remaining:  # a mask-only pad would become layerless
                    return None
                pads[mask] -= 1
                replacement = b'(layers ' + b' '.join(remaining) + b')'
            elif kind == b'zone':
                fields = list(children(item, kind))
                if any(tag == b'keepout' for tag, _, _ in fields):
                    continue
                names = {decode_atom(x) for tag, i, j in fields if tag in (b'layer', b'layers')
                         for x in list_atoms(item[i:j])[1:]}
                mask = mask_names(names)
                if not mask:
                    continue
                if root != b'kicad_pcb' or names - sides - {'*.Mask'}:
                    return None
                # Legacy timestamps may be shared by opposite sides.
                zones[item_id(item, fields), mask] -= 1
                replacement = b''
            else:
                continue
            chunks.extend((block[cursor:a], replacement))
            cursor = b
        return b''.join(chunks + [block[cursor:]])

    stripped = visit(data, b'kicad_pcb')
    if any(pads.values()) or any(zones.values()):
        return None
    return stripped


def pad_zone_mask(data, pcb, design):
    """Make final openings only when pads and board zones own the entire mask."""
    settings = design.GetDesignSettings()
    half = settings.m_SolderMaskMinWidth // 2 - 1
    if half <= 0:
        return None
    layers = (pcb.F_Mask, pcb.B_Mask)

    def sides(item):
        return frozenset(pcb.LSET.Name(layer) for layer in layers if item.IsOnLayer(layer))

    zones = [z for z in design.Zones() if not z.GetIsRuleArea() and sides(z)]
    if not zones:
        return None
    # Width is a board setting. Never consume just one side or omit another
    # contributor such as an untented via, a mask graphic or a footprint zone.
    if any(map(sides, design.GetTracks())) or any(map(sides, design.GetDrawings())):
        return None
    allowed = (pcb.PAD_SHAPE_CIRCLE, pcb.PAD_SHAPE_OVAL, pcb.PAD_SHAPE_RECTANGLE)
    pads = Counter()
    for fp in design.GetFootprints():
        if (any(map(sides, fp.GraphicalItems())) or any(map(sides, fp.GetFields()))
                or any(map(sides, fp.Zones()))):
            return None
        for pad in fp.Pads():
            mask = sides(pad)
            if not mask:
                continue
            if pad.Padstack().Mode() != pcb.PADSTACK.MODE_NORMAL or pad.GetShape() not in allowed:
                return None
            pads[mask] += 1
    if not pads:
        return None
    expected = Counter((uuid.UUID(z.m_Uuid.AsString()), sides(z)) for z in zones)
    stripped = strip_mask_sources(data, pads, expected)
    if stripped is None:
        return None

    faces = []
    error = settings.m_MaxError
    for layer in layers:
        exact = pcb.SHAPE_POLY_SET()
        expanded = pcb.SHAPE_POLY_SET()
        for fp in design.GetFootprints():
            # GenerateLayerPoly disables arc radius correction. SWIG exposes
            # the same uncorrected caps as ERROR_INSIDE for these basic pads.
            fp.TransformPadsToPolySet(exact, layer, 0, error, pcb.ERROR_INSIDE)
            fp.TransformPadsToPolySet(expanded, layer, half, error, pcb.ERROR_INSIDE)
        for zone in zones:
            if not zone.IsOnLayer(layer):
                continue
            fill = zone.GetFill(layer)
            if not fill:
                continue
            exact.Append(fill)
            area = pcb.SHAPE_POLY_SET()
            area.Append(fill)  # Inflate mutates its receiver, never modify GetFill().
            area.Inflate(half, pcb.CORNER_STRATEGY_CHAMFER_ALL_CORNERS, error)
            expanded.Append(area)
        faces.extend(merged_mask_faces(pcb, layer, exact, expanded, half, error))
    pos = stripped.rindex(b')')
    return stripped[:pos] + ''.join(faces).encode('utf-8') + stripped[pos:]


def mask_artwork(data, pcb, design):
    """Convert mask artwork into board-coordinate faces on the private import copy.

    A zero-width filled polygon acquires ERROR_OUTSIDE only on the expanded
    pass. Text must use the font's original stroke geometry on both passes.
    Pads, tracks, vias and zone fills keep their own typed import paths.
    """
    settings = design.GetDesignSettings()
    half = settings.m_SolderMaskMinWidth // 2 - 1
    if half <= 0:
        return data
    error = settings.m_MaxError
    layers = (pcb.F_Mask, pcb.B_Mask)
    candidates = {}

    def collect(item):
        if item.GetLayer() not in layers:
            return
        if isinstance(item, pcb.PCB_SHAPE):
            if item.GetShape() != pcb.SHAPE_T_POLY or not item.IsSolidFill():
                return
        elif not isinstance(item, pcb.PCB_TEXT):
            return
        key = uuid.UUID(item.m_Uuid.AsString())
        if key in candidates:
            raise ValueError(f"Ambiguous mask artwork identity {key}")
        candidates[key] = item

    for item in design.GetDrawings():
        collect(item)
    for footprint in design.GetFootprints():
        for item in footprint.GraphicalItems():
            if isinstance(item, pcb.PCB_SHAPE):
                collect(item)
    if not candidates:
        return data

    # Match by KiCad identity, never by coordinates or nearest outline. Leave
    # legacy items without a persistent identifier and multi-layer items intact.
    by_layer = {layer: [] for layer in layers}

    def visit(block, root):
        chunks, cursor = [], 0
        for kind, a, b in children(block, root):
            if root == b'kicad_pcb' and kind in (b'footprint', b'module'):
                replacement = visit(block[a:b], kind)
            elif kind in (b'gr_text', b'gr_poly', b'fp_poly'):
                element = block[a:b]
                fields = list(children(element, kind))
                tags = {key for key, _, _ in fields}
                if b'layers' in tags or not tags.intersection((b'uuid', b'tstamp')):
                    continue
                item = candidates.get(item_id(element, fields))
                if item is None:
                    continue
                by_layer[item.GetLayer()].append(item)
                replacement = b''
            else:
                continue
            chunks.extend((block[cursor:a], replacement))
            cursor = b
        return b''.join(chunks + [block[cursor:]])

    stripped = visit(data, b'kicad_pcb')
    faces = []
    for layer, items in by_layer.items():
        if not items:
            continue
        exact = pcb.SHAPE_POLY_SET()
        expanded = pcb.SHAPE_POLY_SET()
        for item in items:
            for target, delta in ((exact, 0), (expanded, half)):
                if isinstance(item, pcb.PCB_TEXT):
                    # GenerateLayerPoly disables arc radius correction. SWIG
                    # has no such guard. ERROR_INSIDE gives the same stroke
                    # caps, but PCB_TEXT adds maxError to the clearance
                    # separately for ordinary (non-knockout) text.
                    clearance = delta if item.IsKnockout() else delta + error
                    item.TransformTextToPolySet(target, clearance, error, pcb.ERROR_INSIDE)
                else:
                    item.TransformShapeToPolySet(target, layer, delta, error, pcb.ERROR_OUTSIDE)

        faces.extend(merged_mask_faces(pcb, layer, exact, expanded, half, error))
    pos = stripped.rindex(b')')
    return stripped[:pos] + ''.join(faces).encode('utf-8') + stripped[pos:]


def saved_glyphs(pcb, cache, polygons):
    """KiCad parseRenderCache: first pts is the outline, further pts are holes."""
    glyphs = pcb.SHAPE_POLY_SET()
    for kind, a, b in polygons:
        if kind != b'polygon':
            raise ValueError('Expected a render_cache polygon')
        poly = cache[a:b]
        glyph = pcb.SHAPE_POLY_SET()
        for tag, start, end in children(poly, kind):
            if tag != b'pts':
                raise ValueError('Expected render_cache points')
            ring = poly[start:end]
            chain = pcb.SHAPE_LINE_CHAIN()
            for name, left, right in children(ring, tag):
                # Font caches are flattened. Never silently discard an arc or a vertex.
                if name != b'xy':
                    raise ValueError('Expected a render_cache xy pair')
                _, x, y = list_atoms(ring[left:right])
                chain.Append(kiround_nm(x), kiround_nm(y))
            chain.SetClosed(True)
            if chain.PointCount() < 3:
                raise ValueError('Incomplete render_cache contour')
            if glyph.OutlineCount():
                glyph.AddHole(chain)
            else:
                glyph.AddOutline(chain)
        if not glyph.OutlineCount():
            raise ValueError('Empty render_cache polygon')
        # Resolve fractured outlines and counters before joining overlapping glyphs.
        glyph.Simplify()
        glyphs.Append(glyph)
    glyphs.Simplify()
    return glyphs


def knockout_silk(pcb, text, glyphs):
    """PCB_TEXT::buildBoundingHull in integer board coordinates, then subtract the glyphs."""
    angle, origin = text.GetDrawRotation(), text.GetDrawPos()
    local = pcb.SHAPE_POLY_SET(glyphs)
    local.Rotate(pcb.EDA_ANGLE(-angle.AsDegrees(), pcb.DEGREES_T), origin)
    margin = max((text.GetEffectiveTextPenWidth() + 1) // 2, (text.GetTextHeight() + 4) // 9)
    box = local.BBox(margin)
    first, right, bottom = box.GetOrigin(), box.GetRight(), box.GetBottom()
    hull = pcb.SHAPE_POLY_SET()
    hull.NewOutline()
    hull.Append(first.x, first.y)
    hull.Append(right, first.y)
    hull.Append(right, bottom)
    hull.Append(first.x, bottom)
    hull.Rotate(angle, origin)
    hull.BooleanSubtract(glyphs)
    return hull


def saved_silk_artwork(data, pcb, design):
    """Replace matching text on the private manufacturing copy, in board coordinates."""
    labels = {}

    def collect(item, parent):
        if item.Type() == pcb.PCB_TEXT_T:
            kind = b'gr_text' if parent is None else b'fp_text'
        elif parent is not None and item.Type() == pcb.PCB_TEXTBOX_T and not item.IsBorderEnabled():
            # A cache describes glyphs only. Removing a bordered box would lose its frame.
            kind = b'fp_text_box'
        else:
            return
        if (item.GetLayer() not in (pcb.F_SilkS, pcb.B_SilkS)
                or not item.IsVisible() or not item.GetFontName()):
            return
        key = parent, kind, uuid.UUID(item.m_Uuid.AsString())
        if key in labels:
            raise ValueError(f'Ambiguous silkscreen text identity {key}')
        labels[key] = item

    for item in design.GetDrawings():
        collect(item, None)
    for footprint in design.GetFootprints():
        # Fields (including reference, value and hidden legacy text) are not graphics.
        parent = uuid.UUID(footprint.m_Uuid.AsString())
        for item in footprint.GraphicalItems():
            collect(item, parent)
    if not labels:
        return data

    def artwork(node, kind, parent):
        fields = list(children(node, kind))
        tags = {tag for tag, _, _ in fields}
        if b'render_cache' not in tags or not tags.intersection((b'uuid', b'tstamp')):
            return None
        key = parent, kind, item_id(node, fields)
        item = labels.get(key)
        if item is None:
            return None
        cache = child_list(node, fields, b'render_cache')
        polygons = list(children(cache, b'render_cache'))
        if not polygons:
            return None
        # KiCad permits literal tabs in quoted cache keys. Let KiCad determine line
        # wrapping and final newlines for the concrete item, without trimming either side.
        atoms = list_atoms(cache[:polygons[0][1]] + b')')
        if (len(atoms) != 3 or decode_atom(atoms[1].replace(b'\t', b'\\t')) != item.GetShownText(True)
                or float(atoms[2]) != item.GetDrawRotation().AsDegrees()):
            return None
        glyphs = saved_glyphs(pcb, cache, polygons)
        if not glyphs.OutlineCount():
            raise ValueError('No filled glyphs in silkscreen text cache')
        if item.IsKnockout():
            glyphs = knockout_silk(pcb, item, glyphs)
        faces = mask_island_faces(pcb.LSET.Name(item.GetLayer()), glyphs)
        if not faces:
            raise ValueError('Empty saved silkscreen artwork')
        return ''.join(faces).encode('utf-8')

    parts, last, used = [], 0, 0
    for kind, a, b in children(data, b'kicad_pcb'):
        if kind == b'gr_text':
            faces = artwork(data[a:b], kind, None)
            if faces is None:
                continue
            parts.extend((data[last:a], faces))
            used += 1
        elif kind in (b'footprint', b'module'):
            block = data[a:b]
            if b'render_cache' not in block:
                continue
            fields = list(children(block, kind))
            if not any(tag in (b'uuid', b'tstamp') for tag, _, _ in fields):
                continue
            parent = item_id(block, fields)
            keep, zones, cursor = [], [], 0
            for tag, left, right in fields:
                if tag not in (b'fp_text', b'fp_text_box'):
                    continue
                faces = artwork(block[left:right], tag, parent)
                if faces is not None:
                    keep.append(block[cursor:left])
                    zones.append(faces)
                    cursor = right
            if not zones:
                continue
            # Cached footprint glyphs already include placement, rotation and mirroring.
            # Emit the faces outside the footprint so the importer cannot place them twice.
            parts.extend((data[last:a], *keep, block[cursor:], *zones))
            used += len(zones)
        else:
            continue
        last = b
    print(f'Saved silkscreen labels: {used}', file=sys.stderr)
    return b''.join(parts) + data[last:]


def refill(board, settings, *, editable=False, silk_text="redraw"):
    import pcbnew as pcb

    legacy = board.with_suffix('.pro')
    if legacy.is_file():
        migrate_project(pcb, legacy)
    design = pcb.LoadBoard(str(board))
    if not design:
        raise ValueError(f"KiCad cannot load {board.name}")
    drills = inherited_drills(pcb, design)
    regenerated = None
    if (any(zone.IsTeardropArea() for zone in design.Zones())
            or any(pad.GetTeardropsEnabled() for pad in design.GetPads())
            or any(track.GetTeardropsEnabled() for track in design.GetTracks())):
        copy = regenerate_teardrops(board)
        regenerated = copy.read_bytes()
        design = pcb.LoadBoard(str(copy))
        if not design:
            raise ValueError("Cannot read regenerated KiCad zones")
    else:
        design.BuildConnectivity()
        filler = pcb.ZONE_FILLER(design)
        if not filler.Fill(design.Zones()):
            raise ValueError("KiCad could not fill all zones")
    data = resolve_drills(board.read_bytes(), drills)
    copper = copper_tokens(data, design)
    groups = {}
    for zone in design.Zones():
        if zone.GetIsRuleArea() or (regenerated is not None and zone.IsTeardropArea()):
            continue
        key = uuid.UUID(zone.m_Uuid.AsString())
        groups.setdefault(key, []).append(zone)
    fills = {}
    for identity, zones in groups.items():
        if len(zones) == 1:
            fills[identity] = filled_polygons(pcb, zones[0], copper)
            continue
        by_layer = {}
        for zone in zones:
            layers = list(zone.GetLayerSet().Seq())
            if identity.int > 0xffffffff or len(layers) != 1:
                raise ValueError(f"Ambiguous KiCad zone {identity}")
            layer = copper.get(layers[0], pcb.LSET.Name(layers[0]))
            by_layer.setdefault(layer, []).append(zone)
        for layer, members in by_layer.items():
            for zone in members:
                key = identity, layer
                if len(members) > 1:
                    key += (native_boundary(zone),)
                if key in fills:
                    raise ValueError(f"Duplicate KiCad zone {identity} on {layer}")
                fills[key] = filled_polygons(pcb, zone, copper)
    print(f'KiCad {pcb.GetBuildVersion()}, {sum(v is not None for v in fills.values())} manufacturing zones', file=sys.stderr, flush=True)
    data = replace_connections(data, zone_connections(pcb, design, copper))
    data = replace_fills(data, fills, regenerated, migrated_margins(settings, design), editable=editable)
    # The manufacturing copy may replace pad openings by complete layer
    # faces. Editable imports must keep the mask ownership on each pad.
    merged = None if editable else pad_zone_mask(data, pcb, design)
    data = mask_artwork(data, pcb, design) if merged is None else merged
    if silk_text == "saved" and not editable:
        data = saved_silk_artwork(data, pcb, design)
    return normalize_curves(data, pcb, design)


def pinned_project(source, rules):
    """Resolve detached settings only from a complete, revision-locked input set."""
    folder = source.parent / 'kicad-source'
    index = folder / source.with_suffix('.sources.json').name
    if not index.exists() and not index.is_symlink():
        return None, None
    if rules or source.with_suffix('.kicad_dru').exists():
        raise ValueError('Cannot combine detached project with external rules')
    metadata = json.loads(index.read_text(encoding='utf-8'))
    if not isinstance(metadata, dict) or not re.fullmatch('[0-9a-f]{40}', str(metadata.get('commit'))):
        raise ValueError(f'Invalid source revision in {index}')
    # Never take paths from the index. Require exactly one same-stem project.
    projects = [folder / source.with_suffix(ext).name for ext in ('.kicad_pro', '.pro')]
    projects = [p for p in projects if p.exists() or p.is_symlink()]
    if len(projects) != 1:
        raise ValueError(f'Expected one detached project for {source.name}')
    project = projects[0]
    custom = project.with_suffix('.kicad_dru')
    names = {source.name, project.name}
    if custom.exists() or custom.is_symlink():
        names.add(custom.name)
    hashes = metadata.get('sha256')
    if not isinstance(hashes, dict) or hashes.keys() != names:
        raise ValueError(f'Incomplete or unexpected input set in {index}')
    print(f"KiCad source revision {metadata['commit']}", file=sys.stderr)
    return project, hashes


def plot_date(value):
    """Accept the civil date of a manufacturing job, without timezone conversion."""
    if not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
        raise argparse.ArgumentTypeError('Expected YYYY-MM-DD')
    try:
        return datetime.date.fromisoformat(value).isoformat()
    except ValueError as exc:
        raise argparse.ArgumentTypeError('Invalid plot date') from exc


def dated_text(data, date):
    """Freeze CURRENT_DATE only in text payloads, before KiCad computes clearances."""
    marker = b'${CURRENT_DATE}'
    if marker not in data:
        return data
    replacement = date.encode('ascii')
    containers = {b'footprint', b'module', b'table', b'cells', b'dimension', b'format', b'title_block'}
    texts = {b'gr_text', b'gr_text_box', b'fp_text', b'fp_text_box', b'table_cell'}
    # Field names, fp_text roles and title comment numbers precede the payload.
    fields = {b'property': 2, b'comment': 2, b'title': 1, b'company': 1, b'date': 1,
              b'rev': 1, b'override_value': 1}
    atom = re.compile(rb'"[^"\\]*(?:\\.[^"\\]*)*"|(?P<comment>^[ \t]*#[^\r\n]*)|[^\s()"]+|[()"]', re.M)

    def resolve(item, kind):
        index = fields.get(kind, 2 if kind == b'fp_text' else 1)
        for match in atom.finditer(item, 1):
            token = match[0]
            if token in (b'(', b')'):
                break  # Nested effects, UUIDs and render caches are never payloads.
            if match.lastgroup == 'comment':
                continue
            if index:
                index -= 1
                continue
            if kind in texts and token == b'locked':
                continue
            return item[:match.start()] + token.replace(marker, replacement) + item[match.end():]
        return item

    def visit(block, parent):
        result, cursor = [], 0
        for kind, start, end in children(block, parent):
            if block.find(marker, start, end) < 0:
                continue
            if kind in containers:
                updated = visit(block[start:end], kind)
            elif kind in texts or kind in fields:
                updated = resolve(block[start:end], kind)
            else:
                continue
            result.extend((block[cursor:start], updated))
            cursor = end
        result.append(block[cursor:])
        return b''.join(result)

    return visit(data, b'kicad_pcb')


def apply_plot_date(board, settings, date):
    # Only the already verified workspace copies are mutable. An unexpanded
    # project variable may itself contain CURRENT_DATE (e.g. a revision label).
    board.write_bytes(dated_text(board.read_bytes(), date))
    variables = settings.get('text_variables')
    if isinstance(variables, dict):
        changed = False
        for key, value in variables.items():
            if isinstance(value, str) and '${CURRENT_DATE}' in value:
                variables[key] = value.replace('${CURRENT_DATE}', date)
                changed = True
        if changed:
            board.with_suffix('.kicad_pro').write_text(json.dumps(settings, ensure_ascii=False), encoding='utf-8')
    print(f'KiCad plot date {date}', file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('board', type=Path)
    parser.add_argument('output', type=Path, help='new directory owned and removed by the importer')
    parser.add_argument('--project', type=Path, help='same-revision .kicad_pro or legacy .pro (default next to PCB)')
    parser.add_argument('--rules', type=Path, help='same-revision .kicad_dru (default next to project)')
    parser.add_argument('--editable', action='store_true', help='retain per-pad mask ownership for editing')
    parser.add_argument('--plot-date', type=plot_date, help='manufacturing date for CURRENT_DATE (YYYY-MM-DD)')
    parser.add_argument('--silk-text', choices=('redraw', 'saved'), help='board and footprint silkscreen outline source')
    args = parser.parse_args()
    if args.editable and args.silk_text:
        parser.error('--silk-text is only valid for manufacturing')
    if args.editable and args.plot_date:
        parser.error('--plot-date is only valid for manufacturing')
    source = args.board.absolute()
    project = args.project or source.with_suffix('.kicad_pro')
    if not args.project and not project.exists() and source.with_suffix('.pro').is_file():
        project = source.with_suffix('.pro')
    hashes = None
    if not args.project and not project.exists() and not project.is_symlink():
        detached, hashes = pinned_project(source, args.rules)
        if detached:
            project = detached
    if project.suffix not in ('.kicad_pro', '.pro'):
        parser.error('Expected a .kicad_pro or .pro project')
    rules = args.rules or project.with_suffix('.kicad_dru')
    files = {'.kicad_pcb': source, project.suffix: project}
    if args.rules or rules.exists():
        files['.kicad_dru'] = rules
    for suffix, path in files.items():
        if path.suffix != suffix or not path.is_file():
            parser.error(f'Expected a matching {suffix} file at {path}')
    output = args.output.absolute()
    if output.exists() or output.is_symlink():
        parser.error(f'Output already exists at {output}')

    # Never load a board in its source directory. KiCad writes local settings.
    output.mkdir()
    board = output / source.name
    for suffix, path in files.items():
        copy = board.with_suffix(suffix)
        shutil.copyfile(path, copy)
        digest = hashlib.sha256(copy.read_bytes()).hexdigest()
        if hashes is not None and hashes[copy.name] != digest:
            raise ValueError(f'SHA-256 mismatch for {copy.name}')
        print(f'{suffix} SHA-256 {digest}', file=sys.stderr)
    # Do not let unreadable settings silently select the engine's defaults.
    settings = {}
    if project.suffix == '.pro':
        if not has_legacy_version(board.with_suffix('.pro').read_bytes()):
            raise ValueError('Missing legacy KiCad project version')
    else:
        settings = json.loads(board.with_suffix('.kicad_pro').read_text(encoding='utf-8-sig'))
        if not isinstance(settings, dict):
            raise ValueError('Expected a KiCad project object')
    if args.plot_date:
        apply_plot_date(board, settings, args.plot_date)
    data = refill(board, settings, editable=args.editable, silk_text=args.silk_text or 'redraw')
    board.write_bytes(data)
    print(f'Filled PCB SHA-256 {hashlib.sha256(data).hexdigest()}', file=sys.stderr, flush=True)


if __name__ == '__main__':
    try:
        main()
    except (ImportError, OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(f'KiCad zone import failed: {error}') from error

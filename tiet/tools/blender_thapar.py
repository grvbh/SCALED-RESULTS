"""
Thapar Campus World — satellite imagery + OpenStreetMap  ->  Blender scene  ->  GLB

Run inside Blender (Scripting tab ▸ Open ▸ Run Script), or headless:

    blender -b -P tools/blender_thapar.py -- --scene thapar_campus_2km
    blender -b -P tools/blender_thapar.py -- --lat 30.3564 --lon 76.3625 --size 2400 --zoom 17
    blender -b -P tools/blender_thapar.py -- --gkey YOUR_GOOGLE_MAP_TILES_KEY     (Google satellite)
    blender -b -P tools/blender_thapar.py -- --offline   (re-use cached data only)

What it does
  1. Downloads satellite tiles for the bounding box (Esri World Imagery, or Google
     Map Tiles API when --gkey is given) and stitches them into one texture.
  2. Downloads buildings, roads, water, green areas and trees from OpenStreetMap
     (Overpass API).
  3. Builds: textured ground, extruded buildings (roof colour sampled from the
     imagery, heights from height / building:levels tags), road ribbons, water,
     trees (from OSM + canopy detected in the imagery).
  4. Exports  viewer/3d/data/<scene>.glb  (+ .blend) and writes the viewer cache
     <scene>.osm.json / .sat.jpg / .sat.json so the web viewer loads offline.

Coordinate frame (identical to the web viewer):
  Blender X = east (m), Blender Y = north (m), Z = up, origin = scene centre.
  glTF export turns that into Y-up with north = -Z, which is what app.js uses.

Works with Blender 3.6 – 5.x. No extra Python packages needed (uses numpy shipped with Blender).
"""
import bpy, bmesh, json, math, os, sys, time, random, urllib.request, urllib.parse
import numpy as np

# ------------------------------------------------------------------ config
SCENES = {
    "thapar_campus_2km":    dict(lat=30.3564, lon=76.3625, size=2400, zoom=17),
    "thapar_core_1km":      dict(lat=30.3564, lon=76.3625, size=1200, zoom=18),
    "patiala_corridor_6km": dict(lat=30.3420, lon=76.3800, size=6000, zoom=16),
}
ARGS = dict(scene="thapar_campus_2km", gkey="", out="", offline=False, no_trees=False, max_tex=8192)


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    i = 0
    while i < len(argv):
        k = argv[i].lstrip("-").replace("-", "_")
        if k in ("offline", "no_trees"):
            ARGS[k] = True; i += 1; continue
        ARGS[k] = argv[i + 1]; i += 2
    cfg = dict(SCENES.get(ARGS["scene"], SCENES["thapar_campus_2km"]))
    for k in ("lat", "lon", "size", "zoom"):
        if k in ARGS:
            cfg[k] = float(ARGS[k])
    cfg["zoom"] = int(cfg["zoom"])
    return cfg


CFG = parse_args()
SID = ARGS["scene"]
try:
    HERE = os.path.dirname(os.path.abspath(__file__))
except NameError:
    HERE = bpy.path.abspath("//") or os.getcwd()
if not os.path.isdir(HERE):  # running from Blender's text editor
    HERE = bpy.path.abspath("//") or os.getcwd()
OUT = ARGS["out"] or os.path.normpath(os.path.join(HERE, "..", "viewer", "3d", "data"))
os.makedirs(OUT, exist_ok=True)
UA = {"User-Agent": "thapar-campus-world/1.0 (Blender script; educational)"}

D2R, RE = math.pi / 180, 6378137.0
LAT0, LON0, HALF = CFG["lat"], CFG["lon"], CFG["size"] / 2
K0 = math.cos(LAT0 * D2R)
DLAT = HALF / (RE * D2R); DLON = DLAT / K0
BB = dict(s=LAT0 - DLAT, n=LAT0 + DLAT, w=LON0 - DLON, e=LON0 + DLON)


def en(lat, lon):
    """lat/lon -> (east, north) metres from centre (Blender X, Y)."""
    return ((lon - LON0) * D2R * RE * K0, (lat - LAT0) * D2R * RE)


def to_ll(x, y):
    return LAT0 + y / (RE * D2R), LON0 + x / (RE * D2R * K0)


def log(*a):
    print("[thapar]", *a, flush=True)


def hsh(i):
    h = (int(i) * 2654435761) & 0xFFFFFFFF
    h ^= h >> 15; h = (h * 2246822519) & 0xFFFFFFFF; h ^= h >> 13
    return h / 4294967296.0


# ------------------------------------------------------------------ http
def http(url, data=None, headers=None, tries=3):
    for t in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers={**UA, **(headers or {})})
            with urllib.request.urlopen(req, timeout=180) as r:
                return r.read()
        except Exception as e:
            log("retry", t + 1, url.split("?")[0], e)
            time.sleep(2 + 3 * t)
    raise RuntimeError("download failed: " + url.split("?")[0])


# ------------------------------------------------------------------ imagery
def lon2t(lon, z): return (lon + 180) / 360 * 2 ** z
def lat2t(lat, z):
    r = lat * D2R
    return (1 - math.log(math.tan(r) + 1 / math.cos(r)) / math.pi) / 2 * 2 ** z
def t2lon(x, z): return x / 2 ** z * 360 - 180
def t2lat(y, z): return math.atan(math.sinh(math.pi - 2 * math.pi * y / 2 ** z)) / D2R


def fetch_imagery():
    """Returns (rgb uint8 array top-down HxWx3, meta dict)."""
    jpg, meta_p = os.path.join(OUT, SID + ".sat.jpg"), os.path.join(OUT, SID + ".sat.json")
    if ARGS["offline"] and os.path.exists(jpg):
        meta = json.load(open(meta_p))
        img = bpy.data.images.load(jpg)
        return image_to_np(img), meta

    z = CFG["zoom"]
    while True:
        x0, x1 = int(lon2t(BB["w"], z)), int(lon2t(BB["e"], z))
        y0, y1 = int(lat2t(BB["n"], z)), int(lat2t(BB["s"], z))
        if max(x1 - x0 + 1, y1 - y0 + 1) * 256 <= int(ARGS["max_tex"]): break
        z -= 1
    nx, ny = x1 - x0 + 1, y1 - y0 + 1
    provider = "Esri World Imagery"
    if ARGS["gkey"]:
        ses = json.loads(http("https://tile.googleapis.com/v1/createSession?key=" + ARGS["gkey"],
                              data=json.dumps({"mapType": "satellite", "language": "en-US", "region": "IN"}).encode(),
                              headers={"Content-Type": "application/json"}))["session"]
        url = lambda x, y: f"https://tile.googleapis.com/v1/2dtiles/{z}/{x}/{y}?session={ses}&key={ARGS['gkey']}"
        provider = "Google Map Tiles (satellite)"
    else:
        url = lambda x, y: f"https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"

    log(f"imagery: {nx}x{ny} tiles @ z{z} from {provider}")
    big = np.zeros((ny * 256, nx * 256, 3), np.uint8); big[:] = (111, 108, 82)
    tdir = os.path.join(OUT, "tiles_cache", ("g" if ARGS["gkey"] else "e") + str(z)); os.makedirs(tdir, exist_ok=True)
    for j, y in enumerate(range(y0, y1 + 1)):
        for i, x in enumerate(range(x0, x1 + 1)):
            p = os.path.join(tdir, f"{x}_{y}.img")
            if not os.path.exists(p):
                try:
                    open(p, "wb").write(http(url(x, y)))
                except Exception as e:
                    log("tile failed", x, y, e); continue
            try:
                im = bpy.data.images.load(p)
                a = image_to_np(im); bpy.data.images.remove(im)
                if a.shape[0] == 256 and a.shape[1] == 256:
                    big[j * 256:(j + 1) * 256, i * 256:(i + 1) * 256] = a
            except Exception as e:
                log("tile decode failed", p, e)
        log(f"  row {j + 1}/{ny}")
    meta = dict(bounds=dict(w=t2lon(x0, z), e=t2lon(x1 + 1, z), n=t2lat(y0, z), s=t2lat(y1 + 1, z)),
                mercator=True, provider=provider, z=z, x0=x0, y0=y0)
    save_np_jpeg(big, jpg)
    json.dump(meta, open(meta_p, "w"), indent=1)
    return big, meta


def image_to_np(img):
    w, h = img.size
    a = np.empty(w * h * 4, np.float32); img.pixels.foreach_get(a)
    a = a.reshape(h, w, 4)[::-1, :, :3]  # Blender stores bottom-up; byte images give raw sRGB values
    return (np.clip(a, 0, 1) * 255 + 0.5).astype(np.uint8)


def save_np_jpeg(rgb, path):
    h, w = rgb.shape[:2]
    img = bpy.data.images.new("thapar_sat_tmp", w, h, alpha=False)
    img.colorspace_settings.name = "sRGB"
    f = rgb[::-1].astype(np.float32) / 255.0  # byte image: values are stored as-is (sRGB)
    px = np.ones((h, w, 4), np.float32); px[..., :3] = f
    img.pixels.foreach_set(px.ravel())
    img.filepath_raw = path; img.file_format = "JPEG"
    try:
        img.save(quality=90)
    except TypeError:
        img.save()
    bpy.data.images.remove(img)


class Sat:
    def __init__(self, rgb, meta):
        self.rgb, self.m = rgb, meta
        b = meta["bounds"]; self.b = b
        self.yn, self.ys = lat2t(b["n"], 20), lat2t(b["s"], 20)
        self.H, self.W = rgb.shape[:2]

    def uv(self, lat, lon):
        u = (lon - self.b["w"]) / (self.b["e"] - self.b["w"])
        if self.m.get("mercator", True):
            v = (lat2t(lat, 20) - self.yn) / (self.ys - self.yn)
        else:
            v = (self.b["n"] - lat) / (self.b["n"] - self.b["s"])
        return u, v

    def px(self, x, y):
        u, v = self.uv(*to_ll(x, y))
        i, j = int(u * self.W), int(v * self.H)
        if 0 <= i < self.W and 0 <= j < self.H:
            return self.rgb[j, i]
        return None


# ------------------------------------------------------------------ OSM
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
            "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]


def fetch_osm():
    p = os.path.join(OUT, SID + ".osm.json")
    if os.path.exists(p) and (ARGS["offline"] or time.time() - os.path.getmtime(p) < 86400):
        log("OSM: using cache", p); return json.load(open(p))
    b = f'{BB["s"]},{BB["w"]},{BB["n"]},{BB["e"]}'
    q = f"""[out:json][timeout:120];(
way["building"]({b});relation["building"]({b});
way["highway"]({b});
way["natural"~"water|wood|scrub|tree_row|grassland"]({b});relation["natural"="water"]({b});
way["landuse"~"grass|forest|recreation_ground|meadow|reservoir|basin|orchard|village_green"]({b});
way["leisure"~"park|garden|pitch|stadium|track|swimming_pool"]({b});
way["waterway"]({b});
node["natural"="tree"]({b});
way["amenity"="university"]({b});
);out body;>;out skel qt;"""
    for u in OVERPASS:
        try:
            log("OSM: querying", u)
            raw = http(u, data=urllib.parse.urlencode({"data": q}).encode(),
                       headers={"Content-Type": "application/x-www-form-urlencoded"}, tries=2)
            j = json.loads(raw); json.dump(j, open(p, "w")); return j
        except Exception as e:
            log("OSM mirror failed", e)
    raise RuntimeError("all Overpass mirrors failed")


def join_rings(segs):
    segs = [list(s) for s in segs if len(s) > 1]; out = []
    while segs:
        cur = segs.pop(); guard = 0
        while cur[0] != cur[-1] and guard < 500:
            guard += 1; k = -1; rev = False
            for i, s in enumerate(segs):
                if s[0] == cur[-1]: k = i; break
                if s[-1] == cur[-1]: k = i; rev = True; break
            if k < 0: break
            s = segs.pop(k)
            if rev: s.reverse()
            cur += s[1:]
        out.append(cur)
    return out


def in_poly(x, y, r):
    c = False; j = len(r) - 1
    for i in range(len(r)):
        (xi, yi), (xj, yj) = r[i], r[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi: c = not c
        j = i
    return c


def area(r):
    return abs(sum(r[i - 1][0] * r[i][1] - r[i][0] * r[i - 1][1] for i in range(len(r)))) / 2


def parse_osm(j):
    N, W, rels, trees = {}, {}, [], []
    for e in j["elements"]:
        if e["type"] == "node":
            N[e["id"]] = en(e["lat"], e["lon"])
            if e.get("tags", {}).get("natural") == "tree": trees.append(N[e["id"]])
        elif e["type"] == "way": W[e["id"]] = e
        elif e["type"] == "relation": rels.append(e)
    polys, lines = [], []
    ids = lambda w: [n for n in w["nodes"] if n in N]
    for r in rels:
        t = r.get("tags")
        if not t: continue
        o = [ids(W[m["ref"]]) for m in r.get("members", []) if m["type"] == "way" and m["ref"] in W and m.get("role") != "inner"]
        inn = [ids(W[m["ref"]]) for m in r.get("members", []) if m["type"] == "way" and m["ref"] in W and m.get("role") == "inner"]
        rings = lambda segs: [[N[n] for n in (s[:-1] if s[0] == s[-1] else s)] for s in join_rings(segs)]
        outers, inners = [x for x in rings(o) if len(x) > 2], [x for x in rings(inn) if len(x) > 2]
        for ring in outers:
            polys.append(dict(tags=t, outer=ring, holes=[h for h in inners if in_poly(h[0][0], h[0][1], ring)], id="r%d" % r["id"]))
    for w in W.values():
        t = w.get("tags")
        if not t: continue
        nid = ids(w)
        if len(nid) < 2: continue
        closed = w["nodes"][0] == w["nodes"][-1] and len(nid) > 3
        is_area = closed and (t.get("building") or t.get("landuse") or t.get("leisure") or t.get("amenity")
                              or (t.get("natural") and t.get("natural") != "tree_row") or t.get("area") == "yes")
        if is_area and not (t.get("highway") and t.get("area") != "yes"):
            polys.append(dict(tags=t, outer=[N[n] for n in nid[:-1]], holes=[], id="w%d" % w["id"]))
        else:
            lines.append(dict(tags=t, pts=[N[n] for n in nid], id="w%d" % w["id"]))
    return polys, lines, trees


# ------------------------------------------------------------------ blender helpers
def collection(name):
    if name in bpy.data.collections:
        c = bpy.data.collections[name]
        for o in list(c.objects): bpy.data.objects.remove(o, do_unlink=True)
    else:
        c = bpy.data.collections.new(name); bpy.context.scene.collection.children.link(c)
    return c


def vcol_material(name, rough=0.85, alpha=1.0, color=None):
    m = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree; bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Roughness"].default_value = rough
    if color is None:
        attr = nt.nodes.new("ShaderNodeVertexColor"); attr.layer_name = "Col"
        nt.links.new(attr.outputs["Color"], bsdf.inputs["Base Color"])
    else:
        bsdf.inputs["Base Color"].default_value = (*color, 1)
    if alpha < 1:
        bsdf.inputs["Alpha"].default_value = alpha
        try: m.blend_method = "BLEND"
        except Exception: pass
    return m


def srgb2lin(c):
    return tuple((v / 12.92) if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c)


def hex_rgb(h):
    h = h.lstrip("#"); return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))


def add_color_layer(me):
    """Face-corner byte colour layer named Col (works on 3.x – 5.x)."""
    try:
        return me.color_attributes.new("Col", "BYTE_COLOR", "CORNER")
    except Exception:
        return me.vertex_colors.new(name="Col")


def set_active_color(me):
    """Make 'Col' the active + render colour so the glTF exporter writes it as COLOR_0."""
    try:
        ca = me.color_attributes; ca.active_color = ca["Col"]; ca.render_color_index = ca.find("Col")
    except Exception:
        pass


# ------------------------------------------------------------------ build: ground
def build_ground(col, sat, jpg_path):
    b = sat.b; seg = 32
    yn, ys = sat.yn, sat.ys
    verts, uvs = [], []
    for j in range(seg + 1):
        v = j / seg
        for i in range(seg + 1):
            u = i / seg
            lon = b["w"] + u * (b["e"] - b["w"])
            lat = t2lat(yn + v * (ys - yn), 20) if sat.m.get("mercator", True) else b["n"] - v * (b["n"] - b["s"])
            x, y = en(lat, lon); verts.append((x, y, 0)); uvs.append((u, 1 - v))
    faces = [(j * (seg + 1) + i, (j + 1) * (seg + 1) + i, (j + 1) * (seg + 1) + i + 1, j * (seg + 1) + i + 1)
             for j in range(seg) for i in range(seg)]
    me = bpy.data.meshes.new("satellite_ground"); me.from_pydata(verts, [], faces); me.update()
    uvl = me.uv_layers.new(name="UVMap")
    for poly in me.polygons:
        for li in poly.loop_indices:
            uvl.data[li].uv = uvs[me.loops[li].vertex_index]
    # make sure faces point up
    for p in me.polygons:
        if p.normal.z < 0: p.flip()
    m = bpy.data.materials.new("satellite"); m.use_nodes = True
    nt = m.node_tree; bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    tex = nt.nodes.new("ShaderNodeTexImage"); tex.image = bpy.data.images.load(jpg_path, check_existing=True)
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"]); bsdf.inputs["Roughness"].default_value = 0.95
    me.materials.append(m)
    ob = bpy.data.objects.new("satellite_ground", me); col.objects.link(ob)


# ------------------------------------------------------------------ build: buildings
DEFH = dict(house=7, residential=9, apartments=16, dormitory=13, hostel=13, university=13, college=13, school=10,
            commercial=10, office=14, retail=5, garage=3, garages=3, shed=3, roof=4, hut=3, industrial=8, warehouse=8,
            service=4, temple=10, religious=10, mosque=10, gurdwara=10, church=12, stadium=12, sports_hall=10, hospital=14, yes=9)
BRICK = ["#9b4a34", "#a65a3f", "#8c4433", "#b3654a", "#93503c"]
PLASTER = ["#d9cfbd", "#e8e1d3", "#c9c3b6", "#bfb4a0"]


def num(v):
    try: return float(str(v).replace(",", ".").split()[0])
    except Exception: return None


def b_height(t, i):
    h = num(t.get("height")); lv = num(t.get("building:levels"))
    if h is None and lv is not None: h = lv * 3.4 + (num(t.get("roof:levels")) or 0) * 2
    if h is None: h = DEFH.get(t.get("building"), 9) * (0.85 + 0.3 * hsh(i))
    mh = num(t.get("min_height"))
    if mh is None and num(t.get("building:min_level")) is not None: mh = num(t.get("building:min_level")) * 3.4
    h = min(h, 250); return h, max(0.0, min(mh or 0.0, h - 1))


def wall_rgb(t, i):
    if t.get("building:colour", "").startswith("#") and len(t["building:colour"]) == 7: return hex_rgb(t["building:colour"])
    import re
    academic = re.search(r"university|college|school|dormitory|hostel|yes|office|library", t.get("building", "")) or \
        re.search(r"Thapar|TIET|Block|Hall|Hostel", t.get("name", ""), re.I)
    r = hsh(i + 7)
    return hex_rgb(BRICK[int(r * 97) % 5] if (r < 0.72 if academic else r < 0.3) else PLASTER[int(r * 61) % 4])


def roof_rgb(ring, i, sat):
    xs, ys = [p[0] for p in ring], [p[1] for p in ring]; acc = []
    for k in range(24):
        x = min(xs) + (max(xs) - min(xs)) * hsh(i * 31 + k); y = min(ys) + (max(ys) - min(ys)) * hsh(i * 17 + k + 5)
        if in_poly(x, y, ring):
            p = sat.px(x, y)
            if p is not None: acc.append(p)
        if len(acc) >= 9: break
    if acc: return tuple(min(1, c / 255 * 1.05) for c in np.mean(acc, axis=0))
    return (0.72, 0.69, 0.65)


class Grid:
    def __init__(self, cell=30): self.c, self.d, self.items = cell, {}, []
    def add(self, ring, holes):
        xs, ys = [p[0] for p in ring], [p[1] for p in ring]; bb = (min(xs), max(xs), min(ys), max(ys)); idx = len(self.items)
        self.items.append((ring, holes, bb))
        for i in range(int(bb[0] // self.c), int(bb[1] // self.c) + 1):
            for j in range(int(bb[2] // self.c), int(bb[3] // self.c) + 1): self.d.setdefault((i, j), []).append(idx)
    def inside(self, x, y):
        for k in self.d.get((int(x // self.c), int(y // self.c)), ()):
            ring, holes, bb = self.items[k]
            if bb[0] <= x <= bb[1] and bb[2] <= y <= bb[3] and in_poly(x, y, ring) and not any(in_poly(x, y, h) for h in holes): return True
        return False


def build_buildings(col, polys, sat, grid):
    bm = bmesh.new(); cl = bm.loops.layers.color.new("Col"); count = 0
    for i, p in enumerate(q for q in polys if q["tags"].get("building") and q["tags"]["building"] != "no"):
        ring = p["outer"]
        if len(ring) < 3 or area(ring) < 4: continue
        h, mh = b_height(p["tags"], i)
        rc = srgb2lin(roof_rgb(ring, i, sat)) if sat else (0.45, 0.42, 0.4)
        wc = srgb2lin(wall_rgb(p["tags"], i))
        edges = []
        for r in [ring] + p["holes"]:
            vs = [bm.verts.new((x, y, mh)) for x, y in r]
            for a in range(len(vs)):
                try: edges.append(bm.edges.new((vs[a], vs[(a + 1) % len(vs)])))
                except ValueError: pass
        try:
            res = bmesh.ops.triangle_fill(bm, use_beauty=True, use_dissolve=True, edges=edges)
        except Exception:
            continue
        faces = [f for f in res["geom"] if isinstance(f, bmesh.types.BMFace)]
        if not faces: continue
        for f in faces:
            if f.normal.z < 0: f.normal_flip()
        ext = bmesh.ops.extrude_face_region(bm, geom=faces)
        top_v = [v for v in ext["geom"] if isinstance(v, bmesh.types.BMVert)]
        bmesh.ops.translate(bm, vec=(0, 0, h - mh), verts=top_v)
        top_set = set(top_v)
        # every face touching the raised verts = roof faces + the new side walls
        for f in {f for v in top_v for f in v.link_faces}:
            is_roof = all(v in top_set for v in f.verts)
            c = (*(rc if is_roof else wc), 1.0)
            for lp in f.loops: lp[cl] = c
        for f in faces:  # floor faces (kept for closed solids), facing down
            f.normal_flip()
            for lp in f.loops: lp[cl] = (*wc, 1.0)
        grid.add(ring, p["holes"]); count += 1
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("buildings"); bm.to_mesh(me); bm.free()
    set_active_color(me)
    me.materials.append(vcol_material("building_vcol", 0.88))
    ob = bpy.data.objects.new("buildings", me); col.objects.link(ob)
    log("buildings:", count); return count


# ------------------------------------------------------------------ build: roads, water
RW = dict(motorway=12, trunk=11, primary=10, secondary=8.5, tertiary=7.5, residential=6, unclassified=6, living_street=5,
          service=4.5, track=3, footway=2.2, path=1.8, pedestrian=4, cycleway=2.2, steps=2, corridor=2)


def ribbon(pts, w, z, verts, faces):
    n = len(pts)
    if n < 2: return
    base = len(verts)
    for i in range(n):
        a, b, c = pts[max(0, i - 1)], pts[i], pts[min(n - 1, i + 1)]
        d1 = (b[0] - a[0], b[1] - a[1]); d2 = (c[0] - b[0], c[1] - b[1])
        l1 = math.hypot(*d1) or 1; l2 = math.hypot(*d2) or 1
        d1 = (d1[0] / l1, d1[1] / l1); d2 = (d2[0] / l2, d2[1] / l2)
        if i == 0: d1 = d2
        if i == n - 1: d2 = d1
        nx, ny = -(d1[1] + d2[1]), d1[0] + d2[0]; nl = math.hypot(nx, ny) or 1; nx, ny = nx / nl, ny / nl
        s = min(2.5, 1 / max(0.35, nx * -d1[1] + ny * d1[0])) * w / 2
        verts += [(b[0] + nx * s, b[1] + ny * s, z), (b[0] - nx * s, b[1] - ny * s, z)]
    for i in range(n - 1):
        k = base + 2 * i; faces.append((k, k + 1, k + 3, k + 2))


def mesh_obj(col, name, verts, faces, mat):
    if not verts: return None
    me = bpy.data.meshes.new(name); me.from_pydata(verts, [], faces); me.update()
    for p in me.polygons:
        if p.normal.z < 0: p.flip()
    me.materials.append(mat); ob = bpy.data.objects.new(name, me); col.objects.link(ob); return ob


def build_roads(col, lines):
    av, af, pv, pf = [], [], [], []
    for l in lines:
        t = l["tags"].get("highway")
        if not t or l["tags"].get("area") == "yes" or t in ("proposed", "construction"): continue
        w = RW.get(t.replace("_link", ""), 4)
        if any(k in t for k in ("footway", "path", "pedestrian", "steps", "cycleway", "corridor", "track")):
            ribbon(l["pts"], w, 0.09, pv, pf)
        else:
            lanes = num(l["tags"].get("lanes"))
            ribbon(l["pts"], w * (max(0.7, lanes / 2) if lanes else 1), 0.06, av, af)
    mesh_obj(col, "roads", av, af, vcol_material("asphalt", 0.9, color=srgb2lin(hex_rgb("#3e4044"))))
    mesh_obj(col, "paths", pv, pf, vcol_material("paving", 0.9, color=srgb2lin(hex_rgb("#c7bba4"))))


def build_water(col, polys, lines):
    bm = bmesh.new()
    for p in polys:
        t = p["tags"]
        if not (t.get("natural") == "water" or t.get("landuse") in ("reservoir", "basin") or t.get("leisure") == "swimming_pool"): continue
        edges = []
        for r in [p["outer"]] + p["holes"]:
            vs = [bm.verts.new((x, y, 0.12)) for x, y in r]
            for a in range(len(vs)):
                try: edges.append(bm.edges.new((vs[a], vs[(a + 1) % len(vs)])))
                except ValueError: pass
        try: bmesh.ops.triangle_fill(bm, use_beauty=True, use_dissolve=True, edges=edges)
        except Exception: pass
    wv, wf = [], []
    for l in lines:
        ww = l["tags"].get("waterway")
        if ww and not l["tags"].get("tunnel"): ribbon(l["pts"], dict(river=18, canal=10, stream=3, drain=2.5, ditch=2).get(ww, 3), 0.1, wv, wf)
    for f in wf:
        vs = [bm.verts.new(wv[k]) for k in f]
        try: bm.faces.new(vs)
        except ValueError: pass
    for f in bm.faces:
        if f.normal.z < 0: f.normal_flip()
    if not bm.faces: bm.free(); return
    me = bpy.data.meshes.new("water"); bm.to_mesh(me); bm.free()
    me.materials.append(vcol_material("water", 0.15, alpha=0.88, color=srgb2lin(hex_rgb("#2f6f86"))))
    ob = bpy.data.objects.new("water", me); col.objects.link(ob)


# ------------------------------------------------------------------ build: trees
def tree_template():
    """low-poly tree: 5-sided trunk + icosphere crown (unit scale)."""
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=5, radius1=0.2, radius2=0.14, depth=3.4,
                          matrix=__import__("mathutils").Matrix.Translation((0, 0, 1.7)))
    nt = len(bm.verts)
    try:
        bmesh.ops.create_icosphere(bm, subdivisions=1, radius=1.0)
    except TypeError:
        bmesh.ops.create_icosphere(bm, subdivisions=1, diameter=1.0)
    bm.verts.ensure_lookup_table()
    for v in bm.verts[nt:]:
        v.co = (v.co.x * 2.7, v.co.y * 2.7, v.co.z * 2.2 + 4.6)
    V = np.array([v.co[:] for v in bm.verts], np.float32)
    F = [[v.index for v in f.verts] for f in bm.faces]
    crown = [all(i >= nt for i in f) for f in F]
    bm.free(); return V, F, crown


def build_trees(col, pts, name, seed):
    if not pts: return 0
    pts = pts[:26000]
    V, F, crown = tree_template(); nv = len(V)
    verts = np.empty((len(pts) * nv, 3), np.float32); faces, colors = [], []
    trunk_c = (*srgb2lin(hex_rgb("#5a4330")), 1)
    import colorsys
    for k, (x, y, s0) in enumerate(pts):
        r = hsh(k + seed); s = s0 * (0.75 + 0.6 * r); a = r * 6.283
        ca, sa = math.cos(a), math.sin(a)
        v = V * s; vx = v[:, 0] * ca - v[:, 1] * sa; vy = v[:, 0] * sa + v[:, 1] * ca
        verts[k * nv:(k + 1) * nv] = np.stack([vx + x, vy + y, v[:, 2]], 1)
        g = colorsys.hls_to_rgb(0.24 + 0.08 * hsh(k + seed + 3), 0.2 + 0.1 * hsh(k + seed + 9), 0.42 + 0.2 * r)
        cc = (*srgb2lin(g), 1)
        for fi, f in enumerate(F):
            faces.append([i + k * nv for i in f]); colors.append(cc if crown[fi] else trunk_c)
    me = bpy.data.meshes.new(name); me.from_pydata(verts.tolist(), [], faces); me.update()
    layer = add_color_layer(me); set_active_color(me)
    data = layer.data
    for p, c in zip(me.polygons, colors):
        for li in p.loop_indices: data[li].color = c
    me.materials.append(vcol_material("tree_vcol", 0.95))
    ob = bpy.data.objects.new(name, me); col.objects.link(ob)
    return len(pts)


def osm_tree_points(polys, lines, nodes, grid):
    rnd = random.Random(7); out = [(x, y, 1) for x, y in nodes]
    for l in lines:
        if l["tags"].get("natural") != "tree_row": continue
        P = l["pts"]
        for a, b in zip(P, P[1:]):
            d = math.hypot(b[0] - a[0], b[1] - a[1]); t = 0
            while t < d: out.append((a[0] + (b[0] - a[0]) * t / d, a[1] + (b[1] - a[1]) * t / d, 1)); t += 8
    for p in polys:
        t = p["tags"]; tag = (t.get("natural") or "") + (t.get("landuse") or "")
        dens = 1 / 90 if any(k in tag for k in ("wood", "forest", "orchard")) else (1 / 400 if t.get("leisure") in ("park", "garden") or t.get("natural") == "scrub" else 0)
        if not dens: continue
        r = p["outer"]; xs, ys = [q[0] for q in r], [q[1] for q in r]
        want = int(min(4000, area(r) * dens)); k = tries = 0
        while k < want and tries < want * 4:
            tries += 1; x = rnd.uniform(min(xs), max(xs)); y = rnd.uniform(min(ys), max(ys))
            if in_poly(x, y, r) and not grid.inside(x, y): out.append((x, y, 1)); k += 1
    return out


def sat_tree_points(sat, grid):
    """Tree canopy from imagery: dark saturated green pixels on a 5.5 m jittered grid."""
    step = 5.5; out = []
    zs = np.arange(-HALF, HALF, step)
    for yy in zs:
        for xx in zs:
            jx = xx + (hsh(int(xx * 7.1 + yy) & 0xFFFFFF) - 0.5) * step
            jy = yy + (hsh(int(yy * 3.3 - xx) & 0xFFFFFF) - 0.5) * step
            p = sat.px(jx, jy)
            if p is None: continue
            r, g, b = int(p[0]), int(p[1]), int(p[2]); lum = 0.3 * r + 0.59 * g + 0.11 * b
            if not (g > r * 1.06 and g > b * 1.12 and 18 < lum < 105): continue
            if hsh(int(jx * 13 + jy * 7) & 0xFFFFFF) > 0.62: continue
            if grid.inside(jx, jy): continue
            out.append((jx, jy, 0.8 + (105 - lum) / 120))
            if len(out) >= 26000: return out
    return out


# ------------------------------------------------------------------ lighting / camera
def setup_scene_view():
    sc = bpy.context.scene
    sun = bpy.data.objects.get("thapar_sun")
    if not sun:
        ld = bpy.data.lights.new("thapar_sun", "SUN"); ld.energy = 4.0; ld.angle = 0.01
        sun = bpy.data.objects.new("thapar_sun", ld); sc.collection.objects.link(sun)
    sun.rotation_euler = (math.radians(40), 0, math.radians(150))
    cam = bpy.data.objects.get("thapar_cam")
    if not cam:
        cd = bpy.data.cameras.new("thapar_cam"); cd.clip_end = CFG["size"] * 4
        cam = bpy.data.objects.new("thapar_cam", cd); sc.collection.objects.link(cam)
    cam.location = (-CFG["size"] * 0.32, -CFG["size"] * 0.42, CFG["size"] * 0.34)
    cam.rotation_euler = (math.radians(52), 0, math.radians(-37))
    sc.camera = cam
    w = sc.world or bpy.data.worlds.new("World"); sc.world = w; w.use_nodes = True
    bg = w.node_tree.nodes.get("Background")
    if bg: bg.inputs[0].default_value = (0.55, 0.7, 0.88, 1); bg.inputs[1].default_value = 1.0


# ------------------------------------------------------------------ main
def main():
    t0 = time.time()
    log(f"scene {SID}: centre {LAT0:.5f},{LON0:.5f}  size {CFG['size']:.0f} m  zoom {CFG['zoom']}  out {OUT}")
    if "Cube" in bpy.data.objects and len(bpy.data.objects) <= 3:
        bpy.data.objects.remove(bpy.data.objects["Cube"], do_unlink=True)
    col = collection("Thapar_World")

    rgb, meta = fetch_imagery(); sat = Sat(rgb, meta)
    jpg = os.path.join(OUT, SID + ".sat.jpg")
    build_ground(col, sat, jpg)

    polys, lines, tree_nodes = parse_osm(fetch_osm())
    log(f"OSM: {len(polys)} polygons, {len(lines)} lines, {len(tree_nodes)} tree nodes")
    grid = Grid()
    build_buildings(col, polys, sat, grid)
    build_roads(col, lines)
    build_water(col, polys, lines)
    if not ARGS["no_trees"]:
        n1 = build_trees(col, osm_tree_points(polys, lines, tree_nodes, grid), "trees_osm", 11)
        n2 = build_trees(col, sat_tree_points(sat, grid), "trees_canopy", 101)
        log("trees:", n1, "osm +", n2, "from imagery")
    setup_scene_view()

    glb = os.path.join(OUT, SID + ".glb")
    for o in bpy.context.scene.objects: o.select_set(False)
    for o in col.objects: o.select_set(True)
    kw = dict(filepath=glb, export_format="GLB", use_selection=True, export_apply=True)
    try:
        bpy.ops.export_scene.gltf(**kw, export_vertex_color="ACTIVE")  # Blender 4.2+
    except TypeError:
        try: bpy.ops.export_scene.gltf(**kw, export_colors=True)       # Blender 3.x
        except TypeError: bpy.ops.export_scene.gltf(**kw)
    log("wrote", glb, f"{os.path.getsize(glb) / 1e6:.1f} MB")
    try:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.join(OUT, SID + ".blend"))
    except Exception as e:
        log("could not save .blend:", e)
    log(f"done in {time.time() - t0:.0f}s")


main()

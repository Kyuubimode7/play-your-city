# Run inside Rhino 8 (ScriptEditor, Python 3) with gameworld.3dm open.
# Writes assets/gameworld.glb (one mesh per material, Y-up, offset by zones.json offsetRhino).
# Read-only on the model. Then run `npm run voxelize`.
import Rhino, struct, json, os

d = Rhino.RhinoDoc.ActiveDoc
out = os.path.join(os.path.dirname(d.Path), "assets")
MAT = [("COMPOUND WALLS", 6, "walls"), ("BLD. CONC.", 5, "building"), ("CONCRETE", 4, "concrete"),
       ("WATER", 3, "water"), ("GRASS", 2, "grass"), ("SOIL", 1, "soil")]

def matof(path):
    for k, i, n in MAT:
        if k in path:
            return i, n

# Default meshing: "Minimal" leaves holes in large trimmed faces.
mp = Rhino.Geometry.MeshingParameters.Default
groups = {}
for o in d.Objects:
    g = o.Geometry
    if not isinstance(g, Rhino.Geometry.Brep):
        continue
    path = d.Layers[o.Attributes.LayerIndex].FullPath
    if not path.startswith("77. GAME WORLD"):
        continue
    m = matof(path)
    if not m:
        continue
    mesh = Rhino.Geometry.Mesh()
    for x in Rhino.Geometry.Mesh.CreateFromBrep(g, mp):
        mesh.Append(x)
    mesh.Vertices.CombineIdentical(True, True)
    mesh.Faces.ConvertQuadsToTriangles()
    groups.setdefault(m, []).append(mesh)

zones = json.load(open(os.path.join(out, "zones.json")))
off = zones["offsetRhino"]
bin = bytearray(); bviews = []; acc = []; meshes = []; nodes = []

def pad():
    while len(bin) % 4:
        bin.append(0)

for (mid, name), ml in sorted(groups.items()):
    pos = []; idx = []; base = 0
    for mesh in ml:
        for v in mesh.Vertices:
            pos.append((v.X - off[0], v.Z - off[2], -(v.Y - off[1])))
        for f in mesh.Faces:
            idx += [base + f.A, base + f.B, base + f.C]
        base += mesh.Vertices.Count
    pad(); o1 = len(bin); bin += struct.pack("<%df" % (len(pos) * 3), *[c for p in pos for c in p])
    bviews.append({"buffer": 0, "byteOffset": o1, "byteLength": len(bin) - o1, "target": 34962})
    acc.append({"bufferView": len(bviews) - 1, "componentType": 5126, "count": len(pos), "type": "VEC3",
                "min": [min(p[i] for p in pos) for i in range(3)], "max": [max(p[i] for p in pos) for i in range(3)]})
    pad(); o2 = len(bin); bin += struct.pack("<%dI" % len(idx), *idx)
    bviews.append({"buffer": 0, "byteOffset": o2, "byteLength": len(bin) - o2, "target": 34963})
    acc.append({"bufferView": len(bviews) - 1, "componentType": 5125, "count": len(idx), "type": "SCALAR"})
    meshes.append({"name": name, "primitives": [{"attributes": {"POSITION": len(acc) - 2}, "indices": len(acc) - 1}]})
    nodes.append({"name": name, "mesh": len(meshes) - 1, "extras": {"materialId": mid, "objects": len(ml)}})
pad()
gl = {"asset": {"version": "2.0", "generator": "play-your-city rhino export"}, "scene": 0,
      "scenes": [{"nodes": list(range(len(nodes)))}], "nodes": nodes, "meshes": meshes,
      "accessors": acc, "bufferViews": bviews, "buffers": [{"byteLength": len(bin)}]}
js = json.dumps(gl).encode()
while len(js) % 4:
    js += b" "
glb = (struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(bin)) + struct.pack("<II", len(js), 0x4E4F534A)
       + js + struct.pack("<II", len(bin), 0x004E4942) + bytes(bin))
open(os.path.join(out, "gameworld.glb"), "wb").write(glb)
print("wrote", len(glb), "bytes")

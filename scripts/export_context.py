# Run inside Rhino 8 (ScriptEditor, Python 3) with gameworld.3dm open. Read-only on the model.
# Exports every '99. real model' object that overlaps the 'satellite' surface's outline
# to public/context/context.glb (Y-up, offset by assets/zones.json offsetRhino). Visual only.
import Rhino, struct, json, os

d = Rhino.RhinoDoc.ActiveDoc
root = os.path.dirname(d.Path)
off = json.load(open(os.path.join(root, "assets", "zones.json")))["offsetRhino"]
sb = [x for x in d.Objects if x.Attributes.Name == "satellite"][0].Geometry.GetBoundingBox(True)
mp = Rhino.Geometry.MeshingParameters.Default

bin = bytearray(); bv = []; acc = []; meshes = []; nodes = []

def pad():
    while len(bin) % 4:
        bin.append(0)

tris = 0
for o in d.Objects:
    p = d.Layers[o.Attributes.LayerIndex].FullPath
    if not p.startswith("99. real model"):
        continue
    g = o.Geometry
    if isinstance(g, Rhino.Geometry.Extrusion):
        g = g.ToBrep()
    if not isinstance(g, Rhino.Geometry.Brep):
        continue
    b = g.GetBoundingBox(True); c = b.Center
    if b.Max.X < sb.Min.X or b.Min.X > sb.Max.X or b.Max.Y < sb.Min.Y or b.Min.Y > sb.Max.Y:
        continue
    m = Rhino.Geometry.Mesh()
    for x in Rhino.Geometry.Mesh.CreateFromBrep(g, mp) or []:
        m.Append(x)
    if m.Vertices.Count == 0:
        continue
    m.Vertices.CombineIdentical(True, True); m.Faces.ConvertQuadsToTriangles()
    pos = [(v.X - off[0], v.Z - off[2], -(v.Y - off[1])) for v in m.Vertices]
    idx = [i for f in m.Faces for i in (f.A, f.B, f.C)]
    tris += len(idx) // 3
    pad(); o1 = len(bin); bin += struct.pack("<%df" % (len(pos) * 3), *[q for p3 in pos for q in p3])
    bv.append({"buffer": 0, "byteOffset": o1, "byteLength": len(bin) - o1})
    acc.append({"bufferView": len(bv) - 1, "componentType": 5126, "count": len(pos), "type": "VEC3",
                "min": [min(t[i] for t in pos) for i in range(3)], "max": [max(t[i] for t in pos) for i in range(3)]})
    pad(); o2 = len(bin); bin += struct.pack("<%dI" % len(idx), *idx)
    bv.append({"buffer": 0, "byteOffset": o2, "byteLength": len(bin) - o2})
    acc.append({"bufferView": len(bv) - 1, "componentType": 5125, "count": len(idx), "type": "SCALAR"})
    meshes.append({"primitives": [{"attributes": {"POSITION": len(acc) - 2}, "indices": len(acc) - 1}]})
    nm = o.Attributes.Name or ""
    nodes.append({"name": nm or p.split("::")[-1], "mesh": len(meshes) - 1,
                  "extras": {"layer": p, "name": nm, "cx": c.X - off[0], "cy": c.Y - off[1]}})
pad()
gl = {"asset": {"version": "2.0", "generator": "play-your-city context export"}, "scene": 0,
      "scenes": [{"nodes": list(range(len(nodes)))}], "nodes": nodes, "meshes": meshes,
      "accessors": acc, "bufferViews": bv, "buffers": [{"byteLength": len(bin)}]}
js = json.dumps(gl).encode()
while len(js) % 4:
    js += b" "
glb = (struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(bin)) + struct.pack("<II", len(js), 0x4E4F534A)
       + js + struct.pack("<II", len(bin), 0x004E4942) + bytes(bin))
os.makedirs(os.path.join(root, "public", "context"), exist_ok=True)
open(os.path.join(root, "public", "context", "context.glb"), "wb").write(glb)
print(len(nodes), "objects,", tris, "triangles,", len(glb), "bytes")

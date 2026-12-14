// Adds a per-fragment polygon clip (in world XZ) to a built-in material.
// keepInside=true keeps fragments inside the polygon (rotated zone), false keeps outside (main grid).
export function clipToPolygon(material, polyXZ, keepInside) {
  const n = polyXZ.length;
  material.onBeforeCompile = shader => {
    shader.uniforms.uPoly = { value: polyXZ.flat() };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vClipXZ;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvClipXZ = (modelMatrix * vec4(transformed, 1.0)).xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec2 vClipXZ;
uniform float uPoly[${n * 2}];
bool insidePoly(vec2 p) {
  bool c = false;
  for (int i = 0, j = ${n - 1}; i < ${n}; j = i++) {
    vec2 a = vec2(uPoly[i * 2], uPoly[i * 2 + 1]);
    vec2 b = vec2(uPoly[j * 2], uPoly[j * 2 + 1]);
    if ((a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}`
      )
      .replace('void main() {', `void main() {\n  if (insidePoly(vClipXZ) != ${keepInside}) discard;`);
  };
  material.customProgramCacheKey = () => `clip-${keepInside}-${n}`;
  return material;
}

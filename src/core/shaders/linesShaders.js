/**
 * 线段着色器（用于 LINES RenderType）
 * 与 axisGridRenderer 相同格式：position + color，gl.LINES
 */

export const linesVertexShaderSource = `#version 300 es
precision highp float;

uniform mat4 projection;
uniform mat4 view;
uniform mat4 model;
uniform float depthBias;

in vec3 position;
in vec3 color;

out vec3 vColor;

void main() {
  vec4 viewPos = view * model * vec4(position, 1.0);
  float bias = max(0.0, depthBias);
  // Push line depth slightly away from the camera along the viewing ray so co-located
  // point-cloud quads cleanly occlude their attached track lines without shifting screen XY
  // and while keeping true 3D foreground-track-over-background-point occlusion intact.
  bool isPerspective = abs(projection[2][3]) > 0.5;
  if (bias > 0.0 && isPerspective) {
    viewPos.xyz *= (1.0 + bias);
  }
  vec4 clip = projection * viewPos;
  if (bias > 0.0 && clip.w > 0.0) {
    float ndcFloor = isPerspective ? 2e-5 : bias * 0.01;
    clip.z += ndcFloor * clip.w;
  }
  gl_Position = clip;
  vColor = color;
}
`;

export const linesFragmentShaderSource = `#version 300 es
precision highp float;

in vec3 vColor;
uniform float alpha;

out vec4 fragColor;

void main() {
  fragColor = vec4(vColor, alpha);
}
`;

/**
 * HoloEngineRuntime - 统一的渲染引擎封装
 * 
 * 提供以下功能：
 * - WebGL 上下文和程序管理
 * - 相机控制（鼠标、键盘、触摸）
 * - Raycasting 工具函数
 * - React 组件集成
 * - HoloRP 核心渲染管线（原 holo-rp-core）
 * 
 * 使用示例：
 * ```js
 * import { 
 *   useWebGL, 
 *   useFpsCameraControl,
 *   useOrbitCameraControl,
 *   screenToRay, 
 *   HoloEngineRuntime,
 *   HoloRP,
 *   RenderableObject,
 *   RenderType
 * } from '@holoengineruntime';
 * ```
 */

// Core (原 holo-rp-core)
export { HoloRP, RenderableObject, RenderType } from './src/core/utils/holoRP';
export { CanvasRenderTarget, WebXRRenderTarget, RenderTarget } from './src/core/utils/renderTarget';
export { initAxisGridRenderer, renderAxisGrid, renderGrid, renderAxes } from './src/core/utils/axisGridRenderer';
export * from './src/core/utils/webgl';
export { Camera } from './src/core/utils/Camera';
export { DepthVisualizationRenderer } from './src/core/utils/depthVisualizationRenderer';
export { ShaderRegistry } from './src/core/utils/ShaderRegistry';
export { Material } from './src/core/utils/Material';
export { MaterialFactory } from './src/core/utils/MaterialFactory';

// Hooks
export { useWebGL } from './src/hooks/useWebGL';
export { useFpsCameraControl } from './src/hooks/useFpsCameraControl';
export { useOrbitCameraControl, computeOrbitFocusGoal, stepOrbitFocusTransition, stepOrbitForwardBackward, DEFAULT_MIN_ORBIT_RADIUS, DEFAULT_MAX_ORBIT_RADIUS } from './src/hooks/useOrbitCameraControl';
export { useAutoInterpCamera } from './src/hooks/useAutoInterpCamera';
export { usePanView } from './src/hooks/usePanView';
export { usePlyLoader, loadPlyFile } from './src/hooks/usePlyLoader';
export { useSplatLoader } from './src/hooks/useSplatLoader';

// Components
export { default as HoloEngineRuntime } from './src/components/HoloEngineRuntime';

// Utils
export * from './src/utils/raycasting';
export { globalGizmoDragging } from './src/utils/gizmoState';
export { createDepthWorker } from './src/utils/depthWorker';
export { loadAndSetup3DGSObject, create3DGSTexture, create3DGSIndexBuffer, create3DGSWorker } from './src/utils/ply3dgsLoader';
export { loadAndSetupSplatObject, createSplatTexture, createSplatIndexBuffer, createSplatWorker, loadSplatObject } from './src/utils/splatObjectLoader';
export { parseKiriV, validateKiriVHeader, KIRIV_MAGIC, KIRIV_LAYOUTS } from './src/utils/kiriv.js';
export { parseK4D, parseK4DHeader, validateK4DManifest, fetchK4DManifestRange, loadK4DProgressiveRange, evaluateK4DRecord, K4D_MAGIC } from './src/utils/k4d.js';
export { loadAndSetupMeshObject, parseOBJ, loadOBJFile, createMeshBuffers } from './src/utils/meshLoader';
export { createPointCloudBuffers, createPointCloudObject, rebaseToSecondsF32, POINT_TIME_TIMELESS } from './src/utils/pointCloudLoader';
export { createLinesObject, updateLinesObject } from './src/utils/linesLoader';
export { SceneManager, SplatObject } from './src/utils/sceneManager';

// Shaders（供 XR / 自定义渲染使用，splat 4DGS）
export { vertexShaderSource, fragmentShaderSource } from './src/shaders/splatShaders';

export { deleteDataTexture } from './src/utils/dataTextureArray';

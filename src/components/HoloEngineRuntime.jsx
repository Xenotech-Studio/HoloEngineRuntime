import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useCallback, useState, useMemo } from 'react';
import { useWebGL } from '../hooks/useWebGL';
import { useSplatLoader } from '../hooks/useSplatLoader';
import { useFpsCameraControl } from '../hooks/useFpsCameraControl';
import { useOrbitCameraControl } from '../hooks/useOrbitCameraControl';
import { loadAndSetupSplatObject } from '../utils/splatObjectLoader';
import { isPlyUrl, plyRenderType } from '../utils/ftgsPly.js';
import { loadAndSetupMeshObject } from '../utils/meshLoader';
import { getViewMatrix, createTransformMatrix, getProjectionMatrix, calculateDynamicFocal, multiply4, invert4, getGLErrorName } from '../core/utils/webgl';
import { clientPointToRay, transformPointByMatrix, transformRayByMatrix } from '../utils/raycasting';
import { Camera } from '../core/utils/Camera';
import { initAxisGridRenderer } from '../core/utils/axisGridRenderer';
import { SceneManager } from '../utils/sceneManager';
import { HoloRP, RenderableObject, RenderType } from '../core/utils/holoRP';
import { CanvasRenderTarget } from '../core/utils/renderTarget';

/**
 * Holo Engine 运行时
 * 负责编辑器场景窗口的渲染，支持多对象场景管理
 */
export default function HoloEngineRuntime({ 
  canvasRef, 
  sceneManager, // SceneManager 实例
  camera,
  onLoadComplete,
  onDownloadProgress,
  modelRefresh,
  onError,
  skipFileCameraInit = true,
  onViewMatrixRefReady = null,
  onCameraRefReady = null,
  onCameraStateReady = null,
  disableLeftMouseButton = false,
  sceneVersion = 0, // 场景版本号，用于触发重新加载
  targetVerticalFOV = null, // 目标垂直 FOV（角度），如果提供则根据 canvas 高度动态计算 fy
  meshDebugMode = 0, // Mesh 调试模式：0=法线颜色, 1=位置颜色, 2=法线长度, 3=法线-位置差异
  selectedObjectId = null, // 选中的对象ID，用于计算距离以调整移动速度
  cameraSpeedMultiplier = 0.5, // 相机移动速度倍率（由 EditorViewer 计算）
  navigation = null,
  cameraMode = 'fly', // 相机模式：'fly' (FPS) 或 'orbit'，默认 'fly'（向前兼容）
  showDepthVisualization = false, // 是否显示深度可视化
  depthRange = 30.0, // 深度范围（米），用于调整颜色渐变的最远距离
  depthRangeNear = 10.0, // 近处深度范围（米），用于调整颜色渐变的起始距离
  depthGamma = 1.5, // Gamma 值，用于调整映射曲线的非线性程度
  depthWritePassEnabled = true, // 与 mesh/点云混合时需要 GS 深度第二遍
  depthOpacityThreshold = 0.13, // 深度写入的像素不透明度阈值（0.0-1.0）
  centerOpacityThreshold = 0.65, // 深度写入的中心点不透明度阈值（0.0-1.0）
  // ``null`` keeps HoloRP's built-in animation; [0, 1] pins 4DGS time.
  fourDGaussianTime = null,
  // Optional viewer-owned numeric ref for animation without React rerenders.
  fourDGaussianTimeRef = null,
  // Opt-in: existing COLMAP/editor consumers retain continuous rendering.
  suspended = false,
  redrawVersion = 0,
  // Optional imperative invalidation for viewer-owned refs changed outside React.
  requestRenderRef = null,
  ssaaFactor = 3,
  showGrid,
  showAxes
}) {
  // Retain host zoom even if its message arrives before WebGL initialization.
  const renderScaleRef = useRef(1);
  const invalidateRef = useRef(() => {});
  useImperativeHandle(requestRenderRef, () => () => invalidateRef.current(), []);
  const suspendedRef = useRef(suspended);
  const observedWorkersRef = useRef(new WeakSet());
  const renderStatsRef = useRef({ version: 'focus-suspend-v1', frames: 0, sortRequests: 0, sortResults: 0, suspended });
  useLayoutEffect(() => { suspendedRef.current = suspended; renderStatsRef.current.suspended = suspended; }, [suspended]);
  useEffect(() => {
    const onRenderScale = (event) => {
      if (event.origin !== location.origin || event.source !== parent) return;
      if (event.data?.type !== 'set-render-scale' || !Number.isFinite(event.data.scale)) return;
      const scale = Math.max(0.25, event.data.scale);
      if (scale === renderScaleRef.current) return;
      renderScaleRef.current = scale;
      renderTargetRef.current?.setRenderScale(renderScaleRef.current);
      invalidateRef.current();
    };
    window.addEventListener('message', onRenderScale);
    return () => window.removeEventListener('message', onRenderScale);
  }, []);

  // 移除调试日志 - 功能已正常工作
  
  const { gl, program, program3DGS, meshProgram, programPointCloud, programLines, uniforms, attributes, uniforms3DGS, attributes3DGS, meshUniforms, meshAttributes, pointCloudUniforms, pointCloudAttributes, linesUniforms, linesAttributes, error: webGLError } = useWebGL(canvasRef, { antialias: false });
  
  const animationFrameRef = useRef(null);
  const renderPipelineRef = useRef(null);
  const renderTargetRef = useRef(null);
  const requestedTime = fourDGaussianTimeRef?.current ?? fourDGaussianTime;
  const controlledTime = typeof requestedTime === 'number' && Number.isFinite(requestedTime)
    ? Math.min(1, Math.max(0, requestedTime))
    : null;
  // The RAF callback is long-lived; read the latest committed prop through a
  // ref, not a controlledTime captured when that callback was created.
  const controlledTimeRef = useRef(controlledTime);
  const timeSourceRef = useRef(fourDGaussianTimeRef);
  const helpersRef = useRef({ showGrid, showAxes });
  useLayoutEffect(() => { helpersRef.current = { showGrid, showAxes }; }, [showGrid, showAxes]);
  
  useEffect(() => {
    if (!gl || !program || !uniforms || !attributes || !canvasRef.current) return;
    
    const extendedOptions = {};
    if (programPointCloud && pointCloudUniforms && pointCloudAttributes) {
      extendedOptions.pointCloudProgram = programPointCloud;
      extendedOptions.pointCloudUniforms = pointCloudUniforms;
      extendedOptions.pointCloudAttributes = pointCloudAttributes;
    }
    if (programLines && linesUniforms && linesAttributes) {
      extendedOptions.linesProgram = programLines;
      extendedOptions.linesUniforms = linesUniforms;
      extendedOptions.linesAttributes = linesAttributes;
    }
    const pipeline = new HoloRP(
      gl, program, program3DGS, meshProgram || program,
      uniforms, uniforms3DGS, meshUniforms || uniforms,
      attributes, attributes3DGS, meshAttributes || attributes,
      extendedOptions
    );
    // WebGL becomes ready AFTER mount. A time-only effect may already have
    // run with no pipeline and will not rerun for an unchanged prop. Seed
    // every new/recreated pipeline before exposing it to the render loop.
    pipeline.fourDGaussianTimeUser = controlledTime;
    pipeline.setDepthWritePassEnabled(depthWritePassEnabled);
    pipeline.initAxisGrid(initAxisGridRenderer);
    renderPipelineRef.current = pipeline;
    
    // 创建 Canvas 渲染目标
    const renderTarget = new CanvasRenderTarget(canvasRef.current, gl);
    renderTarget.setSsaaFactor(ssaaFactor);
    renderTarget.setRenderScale(renderScaleRef.current);
    renderTargetRef.current = renderTarget;
    invalidateRef.current();
    
    return () => {
      if (renderPipelineRef.current) {
        renderPipelineRef.current.dispose();
        renderPipelineRef.current = null;
      }
      if (renderTargetRef.current) {
        renderTargetRef.current.dispose();
        renderTargetRef.current = null;
      }
    };
  }, [gl, program, program3DGS, meshProgram, programPointCloud, programLines, uniforms, attributes, uniforms3DGS, attributes3DGS, meshUniforms, meshAttributes, pointCloudUniforms, pointCloudAttributes, linesUniforms, linesAttributes]);

  useEffect(() => {
    renderTargetRef.current?.setSsaaFactor(ssaaFactor);
    invalidateRef.current();
  }, [ssaaFactor]);

  // 单独更新 FOV（不重新创建渲染管线）
  // FOV 仅存在 Camera.targetVerticalFOV；HoloRP 用其 projectionMatrix getter
  useEffect(() => {
    if (cameraRef.current && cameraRef.current instanceof Camera) {
      cameraRef.current.targetVerticalFOV = targetVerticalFOV;
    }
  }, [targetVerticalFOV]);

  // 单独更新 Mesh 调试模式（不重新创建渲染管线）
  useEffect(() => {
    if (renderPipelineRef.current) {
      renderPipelineRef.current.setMeshDebugMode(meshDebugMode);
    }
  }, [meshDebugMode]);

  // 单独更新深度可视化设置（不重新创建渲染管线）
  useEffect(() => {
    if (renderPipelineRef.current) {
      renderPipelineRef.current.setShowDepthVisualization(showDepthVisualization);
    }
  }, [showDepthVisualization]);

  // 单独更新深度范围（不重新创建渲染管线）
  useEffect(() => {
    if (renderPipelineRef.current) {
      renderPipelineRef.current.setDepthRange(depthRange);
    }
  }, [depthRange]);

  // 单独更新近处深度范围（不重新创建渲染管线）
  useEffect(() => {
    if (renderPipelineRef.current) {
      renderPipelineRef.current.setDepthRangeNear(depthRangeNear);
    }
  }, [depthRangeNear]);

  // 单独更新深度 Gamma（不重新创建渲染管线）
  useEffect(() => {
    if (renderPipelineRef.current) {
      renderPipelineRef.current.setDepthGamma(depthGamma);
    }
  }, [depthGamma]);

  // 单独同步开关，不重建管线；初始化时也应用，覆盖 WebGL 延迟就绪。
  useEffect(() => {
    if (renderPipelineRef.current) {
      renderPipelineRef.current.setDepthWritePassEnabled(depthWritePassEnabled);
    }
  }, [depthWritePassEnabled]);

  // 设置深度写入的不透明度阈值
  useEffect(() => {
    if (renderPipelineRef.current) {
      renderPipelineRef.current.setDepthOpacityThreshold(depthOpacityThreshold);
    }
  }, [depthOpacityThreshold]);

  useEffect(() => {
    if (renderPipelineRef.current) {
      renderPipelineRef.current.setCenterOpacityThreshold(centerOpacityThreshold);
    }
  }, [centerOpacityThreshold]);

  // The core renderer already owns the time uniform and its automatic
  // animation. This prop merely exposes its documented manual override to
  // embedding applications such as the SplaTV viewer. Update before paint
  // so the next animation frame uses the committed slider value.
  useLayoutEffect(() => {
    controlledTimeRef.current = controlledTime;
    timeSourceRef.current = fourDGaussianTimeRef;
    if (renderPipelineRef.current) {
      renderPipelineRef.current.fourDGaussianTimeUser = controlledTime;
    }
  }, [controlledTime, fourDGaussianTimeRef]);

  // 获取默认相机（使用 Camera 类）
  const getDefaultCamera = useCallback(() => {
    return new Camera({
      id: 0,
      width: 1920,
      height: 1080,
      position: [0, 0, 15],  // 默认位置稍微向后，便于观察
      yawRad: 0,
      pitchRad: 0,
      forwardHorizontalRef: [0, 0, 1],
      worldUp: [0, 1, 0],
      fx: 1000,
      fy: 1000,
      targetVerticalFOV: targetVerticalFOV,
    });
  }, [targetVerticalFOV]);


  // 将外部传入的 camera 转换为 Camera 实例（如果是普通对象）
  const normalizedCamera = useMemo(() => {
    if (!camera) return null;
    // 如果已经是 Camera 实例，直接返回
    if (camera instanceof Camera) {
      return camera;
    }
    // 如果是普通对象，转换为 Camera 实例
    return Camera.fromPlainObject(camera);
  }, [camera]);

  const initialViewMatrix = useMemo(() => {
    if (skipFileCameraInit) {
      const defaultCamera = getDefaultCamera();
      return defaultCamera.viewMatrix;
    } else if (normalizedCamera) {
      return normalizedCamera.viewMatrix;
    }
    return [0.99, 0.01, -0.14, 0, 0.02, 0.99, 0.12, 0, 0.14, -0.12, 0.98, 0, -0.09, -0.26, 0.2, 1];
  }, [skipFileCameraInit, normalizedCamera, getDefaultCamera]);
  
  const viewMatrixRef = useRef(initialViewMatrix);
  
  // 初始化 viewMatrixRef
  useEffect(() => {
    if (skipFileCameraInit) {
      if (!viewMatrixRef.current || viewMatrixRef.current.length !== 16) {
        const defaultCamera = getDefaultCamera();
        viewMatrixRef.current = defaultCamera.viewMatrix;
      }
    } else if (normalizedCamera) {
      if (!viewMatrixRef.current || viewMatrixRef.current.length !== 16) {
        viewMatrixRef.current = normalizedCamera.viewMatrix;
      }
    }
    
    if (onViewMatrixRefReady && viewMatrixRef.current) {
      onViewMatrixRefReady(viewMatrixRef);
    }
  }, [skipFileCameraInit, normalizedCamera, getDefaultCamera, onViewMatrixRefReady]);
  
  // 相机控制相关的 refs（确保都是 Camera 实例）
  const initialCameraRefValue = skipFileCameraInit 
    ? getDefaultCamera() 
    : (normalizedCamera || getDefaultCamera());
  const cameraRef = useRef(initialCameraRefValue);
  const camerasRef = useRef([initialCameraRefValue]);
  const [camerasVersion, setCamerasVersion] = useState(0);
  const camerasVersionBump = () => {
    setCamerasVersion((v) => v + 1);
  };
  
  const cameraInitializedRef = useRef(false);
  
  useEffect(() => {
    if (!cameraInitializedRef.current) {
      if (skipFileCameraInit) {
        if (!viewMatrixRef.current || viewMatrixRef.current.length !== 16) {
          const defaultCamera = getDefaultCamera();
          cameraRef.current = defaultCamera;
          camerasRef.current = [defaultCamera];
          viewMatrixRef.current = defaultCamera.viewMatrix;
          camerasVersionBump();
        }
      } else {
        if (!cameraRef.current) {
          cameraRef.current = normalizedCamera || getDefaultCamera();
        }
      }
      cameraInitializedRef.current = true;
    }

    // 确保 cameraRef.current 始终是 Camera 实例
    if (cameraRef.current && !(cameraRef.current instanceof Camera)) {
      try {
        cameraRef.current = Camera.fromPlainObject(cameraRef.current);
        // 同时更新 camerasRef
        if (camerasRef.current && camerasRef.current.length > 0) {
          const index = camerasRef.current.findIndex(cam => cam === cameraRef.current || (cam && !(cam instanceof Camera)));
          if (index >= 0) {
            camerasRef.current[index] = cameraRef.current;
          }
        }
      } catch (error) {
        console.error('[HoloEngineRuntime] Failed to convert camera to Camera instance:', error);
        // 如果转换失败，使用默认相机
        cameraRef.current = getDefaultCamera();
      }
    }
    
    if (onCameraRefReady && cameraRef.current && cameraInitializedRef.current) {
      onCameraRefReady(cameraRef);
    }
  }, [normalizedCamera, skipFileCameraInit, getDefaultCamera, onCameraRefReady]);
  
  // 集成相机控制 - 直接使用对应的相机控制 hook
  const isOrbitMode = cameraMode === 'orbit';
  
  const fpsControls = useFpsCameraControl(
    canvasRef,
    viewMatrixRef,
    cameraRef,
    camerasRef,
    (newViewMatrix) => {
      if (newViewMatrix && newViewMatrix.length === 16) {
        viewMatrixRef.current = newViewMatrix;
      }
    },
    (nextCamera) => {
      if (nextCamera) {
        cameraRef.current = nextCamera;
      }
    },
    camerasVersion,
    null, // worldUpPitchAdjust
    null, // onNotifyUserInput
    disableLeftMouseButton,
    cameraSpeedMultiplier, // 相机移动速度倍率（由 EditorViewer 计算）
    !isOrbitMode,
    null, // onFovDelta
    navigation
  );
  
  const orbitControls = useOrbitCameraControl(
    canvasRef,
    viewMatrixRef,
    cameraRef,
    camerasRef,
    (newViewMatrix) => {
      if (newViewMatrix && newViewMatrix.length === 16) {
        viewMatrixRef.current = newViewMatrix;
      }
    },
    (nextCamera) => {
      if (nextCamera) {
        cameraRef.current = nextCamera;
      }
    },
    camerasVersion,
    null, // worldUpPitchAdjust
    null, // onNotifyUserInput
    disableLeftMouseButton,
    cameraSpeedMultiplier, // 相机移动速度倍率（由 EditorViewer 计算）
    isOrbitMode, // preserve the runtime’s existing initial orbit radius
    undefined, // minOrbitRadius
    navigation ? isOrbitMode : undefined,
    navigation
  );
  
  const { updateCameraFromInput } = isOrbitMode ? orbitControls : fpsControls;
  // Input hooks close over embedder callbacks. Their identity can change on
  // an unrelated React update; that must not restart a suspended RAF loop or
  // churn DOM event listeners / in-flight worker pick tokens.
  const cameraInputRef = useRef(updateCameraFromInput);
  const orbitControlsRef = useRef(orbitControls);
  useLayoutEffect(() => {
    cameraInputRef.current = updateCameraFromInput;
    orbitControlsRef.current = orbitControls;
  }, [updateCameraFromInput, orbitControls]);

  // Embedders that need to persist a portable orbit view receive refs rather
  // than a second camera implementation.  The refs remain owned by the
  // runtime/control hook, so applying a restored view cannot desynchronise
  // camera, target and orbit radius.
  useEffect(() => {
    if (!onCameraStateReady) return;
    onCameraStateReady({
      cameraRef,
      orbitTargetRef: orbitControls.orbitTargetRef,
      orbitDistanceRef: orbitControls.orbitDistanceRef,
      orbitTargetDistanceRef: orbitControls.orbitTargetDistanceRef,
      focusOnTarget: (...args) => orbitControlsRef.current?.focusOnTarget?.(...args),
      cancelFocusTransition: (...args) => orbitControlsRef.current?.cancelFocusTransition?.(...args),
    });
  }, [onCameraStateReady, orbitControls.orbitTargetRef, orbitControls.orbitDistanceRef]);

  // Double-click ray pick on Gaussians in orbit mode: immediately switches orbit center
  // and orbit distance to the picked 3D Gaussian and smoothly pans the camera to match.
  const pickSeqRef = useRef(0);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !isOrbitMode || !sceneManager) return;

    const handleDoubleClick = async (event) => {
      if (event.target !== canvas || event.button !== 0 || event.defaultPrevented) return;
      const oc = orbitControlsRef.current;
      if (oc?.hasDragged?.current || oc?.wasRecentlyDragged?.(250)) return;
      const cam = cameraRef.current;
      if (!cam) return;

      const view = cam.viewMatrix;
      const proj = cam.projectionMatrix;
      const mapped = clientPointToRay(canvas, event.clientX, event.clientY, view, proj);
      if (!mapped) return;

      const projFx = Math.abs((proj?.[0] ?? 0) * mapped.width * 0.5);
      const fx = projFx > 0 ? projFx : mapped.width * 0.5;
      // 6 CSS-px pick radius scaled into framebuffer pixels, matching ColmapVisualizer point hover
      const hitRadiusPx = Math.max(3, 6 * Math.max(mapped.scaleX, mapped.scaleY));
      const tanHalfAngle = hitRadiusPx / fx;
      const pickTime = renderPipelineRef.current?._frameTargetTime
        ?? (typeof timeSourceRef.current?.current === 'number' ? timeSourceRef.current.current : controlledTimeRef.current ?? 0.5);

      const seq = ++pickSeqRef.current;
      const objects = sceneManager.getAllObjects().filter(o => o.loaded && o.worker);
      if (objects.length === 0) return;

      const pickOne = (obj) => new Promise((resolve) => {
        const modelMatrix = (obj.position && obj.rotation && obj.scale)
          ? obj.getModelMatrix(createTransformMatrix)
          : null;
        const invModel = modelMatrix ? invert4(modelMatrix) : null;
        const localRay = invModel ? transformRayByMatrix(mapped.ray, invModel) : mapped.ray;
        if (!localRay) { resolve(null); return; }

        const reqId = `${seq}:${obj.id}`;
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          obj.worker?.removeEventListener?.('message', onMsg);
          resolve(value);
        };
        const onMsg = (msgEvent) => {
          const res = msgEvent.data?.pickResult;
          if (!res || res.requestId !== reqId) return;
          if (!res.hit) { finish(null); return; }
          const worldPos = modelMatrix ? transformPointByMatrix(res.hit.position, modelMatrix) : res.hit.position;
          const dx = worldPos[0] - mapped.ray.origin[0];
          const dy = worldPos[1] - mapped.ray.origin[1];
          const dz = worldPos[2] - mapped.ray.origin[2];
          const worldT = dx * mapped.ray.direction[0] + dy * mapped.ray.direction[1] + dz * mapped.ray.direction[2];
          finish(worldT > 0 ? { position: worldPos, t: worldT, index: res.hit.index } : null);
        };
        const timer = setTimeout(() => finish(null), 1500);
        obj.worker.addEventListener('message', onMsg);
        obj.worker.postMessage({
          pickRay: {
            requestId: reqId,
            origin: localRay.origin,
            direction: localRay.direction,
            tanHalfAngle,
            minRadius: 0.001,
            minT: 0.05,
            time: pickTime,
          },
        });
      });

      const hits = await Promise.all(objects.map(pickOne));
      if (seq !== pickSeqRef.current) return;
      let best = null;
      for (const h of hits) {
        if (h && (!best || h.t < best.t)) best = h;
      }
      if (!best) return;
      orbitControlsRef.current?.focusOnTarget(best.position, { smooth: true });
      invalidateRef.current();
    };

    canvas.addEventListener('dblclick', handleDoubleClick);
    return () => {
      pickSeqRef.current += 1;
      canvas.removeEventListener('dblclick', handleDoubleClick);
    };
  }, [canvasRef, isOrbitMode, sceneManager]);

  // 加载所有场景对象相关的 refs
  const loadingRef = useRef(new Set());
  const workerReadyRef = useRef(new Map()); // 跟踪每个对象的Worker是否完成第一次深度排序
  const loadCompleteCheckRef = useRef(null); // 用于延迟检查加载完成
  
  // 使用 ref 跟踪上次的场景版本，以便检测变化
  const lastSceneVersionRef = useRef(sceneVersion);
  
  // 同步场景对象到渲染管线的辅助函数
  const syncObjectToPipeline = useCallback((sceneObj, pipeline, workerReadyRef) => {
    let renderObj = pipeline.getObject(sceneObj.id);
    
    if (!renderObj) {
      // 创建新的渲染对象
      renderObj = new RenderableObject(sceneObj.id);
      pipeline.addObject(renderObj);
    }
    
    renderObj.sortSource = sceneObj;

    // 更新渲染对象的资源（如果场景对象已加载）
    if (sceneObj.loaded) {
      // 根据asset的type字段判断类型（优先），如果没有type则根据文件扩展名推断
      let objType = sceneObj.plyRenderType || sceneObj.type;
      if (!objType) {
        // 向后兼容：根据文件扩展名推断
        if (sceneObj.modelUrl && (sceneObj.modelUrl.endsWith('.obj') || sceneObj.modelUrl.endsWith('.OBJ'))) {
          objType = 'mesh';
        } else if (sceneObj.modelUrl && (sceneObj.modelUrl.endsWith('.ply') || sceneObj.modelUrl.endsWith('.PLY'))) {
          objType = '3dgs';
        } else {
          objType = '4dgs';
        }
      }
      
      if (objType === 'mesh') {
        // Mesh 对象
        renderObj.renderType = RenderType.MESH;
        renderObj.vertexBuffer = sceneObj.vertexBuffer;
        renderObj.elementBuffer = sceneObj.elementBuffer;
        renderObj.elementCount = sceneObj.elementCount || 0;
        renderObj.vertexAttributes = sceneObj.vertexAttributes;
        // 清除 splat 相关属性，避免混淆
        renderObj.texture = null;
        renderObj.indexBuffer = null;
        renderObj.vertexCount = 0;
        renderObj.worker = null;
      } else if (objType === '3dgs') {
        // 3DGS 对象
        renderObj.renderType = RenderType['3DGS'];
        renderObj.texture = sceneObj.texture;
        renderObj.indexBuffer = sceneObj.indexBuffer;
        renderObj.vertexCount = sceneObj.vertexCount || 0;
        renderObj.worker = sceneObj.worker;
        renderObj.shTexture = sceneObj.shTexture;
        renderObj.sphericalHarmonicsDegree = sceneObj.sphericalHarmonicsDegree || 0;
        // 清除 mesh 相关属性，避免混淆
        renderObj.vertexBuffer = null;
        renderObj.elementBuffer = null;
        renderObj.elementCount = 0;
        renderObj.vertexAttributes = null;
      } else {
        // 4DGS 对象（默认）
        renderObj.renderType = RenderType['4DGS'];
        renderObj.ftgsMetadata = sceneObj.ftgsMetadata;
        for (const key of ['gaussStridePixels', 'precisionVariant', 'representation', 'sourceFormat', 'colorEncoding', 'shDegree', 'opacityFloor', 'kirivHeader', 'k4dHeader', 'k4dTimeStart', 'k4dTimeSpan', 'k4dCullMode', 'k4dCullThreshold', 'k4dColorClamp', 'k4dDepthFade', 'quadTailSigma', 'gaussianCount', 'textureWidth', 'textureHeight']) renderObj[key] = sceneObj[key];
        renderObj.texture = sceneObj.texture;
        renderObj.indexBuffer = sceneObj.indexBuffer;
        renderObj.vertexCount = sceneObj.vertexCount || 0;
        renderObj.worker = sceneObj.worker;
        // 清除 mesh 相关属性，避免混淆
        renderObj.vertexBuffer = null;
        renderObj.elementBuffer = null;
        renderObj.elementCount = 0;
        renderObj.vertexAttributes = null;
      }
      
      // 计算模型矩阵（每次更新，因为位置/旋转/缩放可能变化）
      if (sceneObj.position && sceneObj.rotation && sceneObj.scale) {
        const rotationRad = sceneObj.rotation.map(deg => (deg * Math.PI) / 180);
        renderObj.modelMatrix = createTransformMatrix(sceneObj.position, rotationRad, sceneObj.scale);
      }
      
      // 检查是否准备好渲染
      if (objType === 'mesh') {
        // Mesh 对象不需要 Worker，直接标记为就绪
        renderObj.ready = true;
      } else {
        // Splat 对象需要 Worker 完成第一次深度排序
        if (sceneObj.worker) {
          const workerReady = workerReadyRef.current.get(sceneObj.id);
          renderObj.ready = workerReady === true;
        } else {
          renderObj.ready = true; // 没有 Worker 的对象认为已就绪
        }
      }
    } else {
      // 场景对象未加载，标记为未就绪
      renderObj.ready = false;
    }
  }, []);
  
  // 同步场景对象到渲染管线
  useEffect(() => {
    if (!renderPipelineRef.current || !sceneManager) {
      return;
    }
    
    const pipeline = renderPipelineRef.current;
    const sceneObjects = sceneManager.getAllObjects();
    
    // 获取当前渲染管线中的对象 ID
    const pipelineObjectIds = new Set(pipeline.getAllObjects().map(obj => obj.id));
    const sceneObjectIds = new Set(sceneObjects.map(obj => obj.id));
    
    // 移除不在场景中的对象
    pipelineObjectIds.forEach(id => {
      if (!sceneObjectIds.has(id)) {
        pipeline.removeObject(id);
      }
    });
    
    // 添加或更新场景中的对象
    sceneObjects.forEach(sceneObj => {
      syncObjectToPipeline(sceneObj, pipeline, workerReadyRef);
    });
    invalidateRef.current();
  }, [sceneManager, sceneVersion, syncObjectToPipeline]);

  // 加载所有场景对象
  const { loadSplatFile } = useSplatLoader();
  const downloadProgressRef = useRef(onDownloadProgress);
  downloadProgressRef.current = onDownloadProgress;
  const modelLifetime = useMemo(() => ({ active: false, controllers: new Set() }), [gl, sceneManager]);
  useEffect(() => {
    modelLifetime.active = true;
    return () => {
      modelLifetime.active = false;
      for (const controller of modelLifetime.controllers) controller.abort();
      modelLifetime.controllers.clear();
    };
  }, [modelLifetime]);
  
  // 检查所有对象是否真正加载完成
  const checkAllLoaded = useCallback(() => {
    if (!gl || !sceneManager) return;
    
    const objects = sceneManager.getAllObjects();
    
    // 检查条件：
    // 1. 没有对象正在加载中
    // 2. 所有对象都已标记为loaded
    // 3. 所有对象的Worker都完成了第一次深度排序
    const noLoading = loadingRef.current.size === 0;
    const allLoaded = objects.length === 0 || objects.every(obj => obj.loaded);
    const allWorkersReady = objects.length === 0 || objects.every(obj => {
      if (!obj.loaded) return false;
      // 如果有Worker，检查是否完成第一次深度排序
      if (obj.worker) {
        return workerReadyRef.current.get(obj.id) === true;
      }
      // 没有Worker的对象认为已就绪
      return true;
    });
    
    if (noLoading && allLoaded && allWorkersReady) {
      invalidateRef.current();
      if (!onLoadComplete) return;
      // 延迟一小段时间确保所有资源都已就绪
      if (loadCompleteCheckRef.current) {
        clearTimeout(loadCompleteCheckRef.current);
      }
      loadCompleteCheckRef.current = setTimeout(() => {
        onLoadComplete();
        loadCompleteCheckRef.current = null;
      }, 100); // 100ms延迟确保所有异步操作完成
    }
  }, [gl, sceneManager, onLoadComplete]);
  
  useEffect(() => {
    if (!gl || !sceneManager) return;
    
    const loadAllObjects = async () => {
      const objects = sceneManager.getAllObjects();
      
      // 如果场景版本变化，只重置未加载对象的加载状态
      // 对于已经加载的对象，保留它们的workerReadyRef状态，这样它们可以继续渲染
      if (sceneVersion !== lastSceneVersionRef.current) {
        lastSceneVersionRef.current = sceneVersion;
        objects.forEach(obj => {
          if (obj.loaded) {
            // 已经加载的对象，如果worker还在工作，说明已经完成第一次深度排序
            // 保留或重新设置workerReadyRef状态，确保可以继续渲染
            if (obj.worker) {
              // 如果worker存在且对象已加载，说明已经完成初始化，设置为就绪
              if (!workerReadyRef.current.has(obj.id)) {
                workerReadyRef.current.set(obj.id, true);
                // 立即更新渲染对象的 ready 状态
                if (renderPipelineRef.current) {
                  const renderObj = renderPipelineRef.current.getObject(obj.id);
                  if (renderObj) {
                    renderObj.ready = true;
                  }
                }
              }
            } else {
              // 没有worker的对象，不需要workerReadyRef状态
              workerReadyRef.current.delete(obj.id);
            }
          } else {
            // 未加载的对象，重置加载状态
            obj.loading = false;
            workerReadyRef.current.delete(obj.id);
          }
        });
        // 只清除正在加载的对象
        loadingRef.current.forEach(id => {
          const obj = objects.find(o => o.id === id);
          if (!obj || !obj.loaded) {
            loadingRef.current.delete(id);
          }
        });
      }
      
      for (const obj of objects) {
        if (obj.loaded || obj.loading) continue;
        // A reloaded object may now refer to another source format.
        delete obj.plyRenderType;
        delete obj.ftgsMetadata;
        
        obj.loading = true;
        loadingRef.current.add(obj.id);
        workerReadyRef.current.set(obj.id, false); // 初始状态：Worker未就绪
        const controller = new AbortController();
        modelLifetime.controllers.add(controller);
        const downloadOptions = {
          signal: controller.signal,
          refresh: modelRefresh,
          onProgress: value => {
            if (modelLifetime.active && !controller.signal.aborted) {
              downloadProgressRef.current?.({ ...value, modelUrl: obj.modelUrl, objectId: obj.id });
            }
          },
        };
        
        try {
          // 根据asset的type字段判断类型（优先），如果没有type则根据文件扩展名推断
          let objType = obj.type;
          if (!objType) {
            // 向后兼容：根据文件扩展名推断
            if (obj.modelUrl && (obj.modelUrl.endsWith('.obj') || obj.modelUrl.endsWith('.OBJ'))) {
              objType = 'mesh';
            } else if (obj.modelUrl && (obj.modelUrl.endsWith('.ply') || obj.modelUrl.endsWith('.PLY'))) {
              objType = '3dgs'; // PLY文件默认为3DGS
            } else {
              objType = '4dgs'; // 默认4DGS（.splatv格式）
            }
          }
          
          if (objType === 'mesh') {
            // 加载 mesh 对象
            if (gl) {
              await loadAndSetupMeshObject({
                gl,
                objUrl: obj.modelUrl,
                targetObject: obj
              });
              
              obj.loaded = true;
              obj.loading = false;
              loadingRef.current.delete(obj.id);
              workerReadyRef.current.set(obj.id, true); // mesh 不需要 worker，直接标记为就绪
              
              console.log(`[HoloEngineRuntime] Mesh 加载完成: ${obj.id.substring(0, 8)}... (${obj.elementCount} 索引)`);
              
              // 立即同步到渲染管线
              if (renderPipelineRef.current) {
                syncObjectToPipeline(obj, renderPipelineRef.current, workerReadyRef);
              }
              
              checkAllLoaded();
            }
          } else if (objType === '3dgs' || isPlyUrl(obj.modelUrl)) {
            // PLY is an input format, not a static render-type guarantee. This
            // also permits explicitly requested 4dgs + native .ftgs.ply URLs.
            const { loadPlyFile } = await import('../hooks/usePlyLoader');
            const textureData = await loadPlyFile(obj.modelUrl, downloadOptions);
            if (!modelLifetime.active || controller.signal.aborted) { obj.loading = false; return; }
            
            if (textureData && gl) {
              obj.plyRenderType = plyRenderType(textureData);
              obj.ftgsMetadata = textureData.ftgsMetadata;
              const { loadAndSetup3DGSObject } = await import('../utils/ply3dgsLoader');
              const setupPlyObject = obj.plyRenderType === '4dgs' ? loadAndSetupSplatObject : loadAndSetup3DGSObject;
              const { worker } = setupPlyObject({
                gl,
                textureData,
                targetObject: obj,
                onFirstDepthSort: (vertexCount) => {
                  if (!modelLifetime.active) return;
                  workerReadyRef.current.set(obj.id, true);
                  console.log(`[HoloEngineRuntime] ${obj.plyRenderType === '4dgs' ? 'FTGS 4DGS' : '3DGS'} Worker 第一次深度排序完成: ${obj.id.substring(0, 8)}... (${vertexCount} 顶点)`);
                  // Like 4DGS, publish asynchronous readiness to the existing
                  // render object; no scene/React update is required to draw it.
                  const renderObj = renderPipelineRef.current?.getObject(obj.id);
                  if (renderObj) {
                    renderObj.ready = true;
                    renderObj.vertexCount = vertexCount;
                  }
                  checkAllLoaded();
                },
                onWorkerError: (err) => {
                  console.error(`[HoloEngineRuntime] Worker 错误 (${obj.id}):`, err);
                  if (modelLifetime.active) onError?.(err);
                },
                onWebGLError: (error, errorName) => {
                  console.error(`[HoloEngineRuntime] Worker 消息处理时 WebGL 错误:`, error, errorName);
                }
              });
              
              obj.loaded = true;
              obj.loading = false;
              loadingRef.current.delete(obj.id);
              
              // 打印3DGS加载统计信息
              const sourceVertexCount = textureData.gaussianCount ?? (textureData.vertices ? textureData.vertices.length : 0);
              const textureSize = `${textureData.width}x${textureData.height}`;
              const actualVertexCount = obj.vertexCount || 0;
              console.log(`[HoloEngineRuntime] ${obj.plyRenderType === '4dgs' ? 'FTGS 4DGS' : '3DGS'} 加载完成: ${obj.id.substring(0, 8)}...`, {
                源文件总点数: sourceVertexCount,
                实际渲染点数: actualVertexCount,
                纹理尺寸: textureSize,
                SH阶数: obj.sphericalHarmonicsDegree || 0,
                纹理数据大小: `${(textureData.data.byteLength / 1024 / 1024).toFixed(2)} MB`
              });
              
              // 立即同步到渲染管线
              if (renderPipelineRef.current) {
                syncObjectToPipeline(obj, renderPipelineRef.current, workerReadyRef);
              }
              
              invalidateRef.current();

              checkAllLoaded();
            }
          } else {
            // 加载 4DGS splat 对象（默认）
            const textureData = await loadSplatFile(obj.modelUrl, { color: [0, 0, 0], intensity: 0, tolerance: 0 }, downloadOptions);
            if (!modelLifetime.active || controller.signal.aborted) { obj.loading = false; return; }
            
            if (textureData && gl) {
              // 使用高度封装的工具函数加载splat对象
              const { worker } = loadAndSetupSplatObject({
                gl,
                textureData,
                targetObject: obj,
                onFirstDepthSort: (vertexCount) => {
                  if (!modelLifetime.active) return;
                  // 第一次深度排序完成时的回调
                  workerReadyRef.current.set(obj.id, true);
                  
                  // 立即更新渲染对象的 ready 状态
                  if (renderPipelineRef.current) {
                    const renderObj = renderPipelineRef.current.getObject(obj.id);
                    if (renderObj) {
                      renderObj.ready = true;
                    }
                  }
                  
                  checkAllLoaded(); // 检查是否可以完成加载
                },
                onWorkerError: (err) => {
                  console.error(`[HoloEngineRuntime] Worker 错误 (${obj.id}):`, err);
                  if (modelLifetime.active) onError?.(err);
                },
                onWebGLError: (error, errorName) => {
                  console.error(`[HoloEngineRuntime] Worker 消息处理时 WebGL 错误:`, error, errorName);
                }
              });
              
              obj.loaded = true;
              obj.loading = false;
              loadingRef.current.delete(obj.id);
              
              console.log(`[HoloEngineRuntime] 4DGS 加载完成: ${obj.id.substring(0, 8)}... (${obj.vertexCount} 顶点)`);
              
              // 立即同步到渲染管线
              if (renderPipelineRef.current) {
                syncObjectToPipeline(obj, renderPipelineRef.current, workerReadyRef);
              }
              
              invalidateRef.current();

              // Worker的第一次深度排序完成后会通过onmessage回调标记为就绪
              // 这里不立即检查，等待Worker返回第一次深度排序结果
            }
          }
        } catch (err) {
          if (!modelLifetime.active || controller.signal.aborted) { obj.loading = false; return; }
          console.error(`[HoloEngineRuntime] 加载对象 ${obj.id} 失败:`, err);
          obj.loading = false;
          loadingRef.current.delete(obj.id);
          workerReadyRef.current.delete(obj.id);
          if (onError) {
            onError(err);
          }
          checkAllLoaded(); // 即使出错也要检查，避免永远显示loading
        } finally {
          modelLifetime.controllers.delete(controller);
        }
      }
      
      // 如果没有对象需要加载，立即检查
      if (objects.length === 0 || objects.every(obj => obj.loaded || obj.loading === false)) {
        checkAllLoaded();
      }
    };
    
    loadAllObjects();
    
    // 清理函数
    return () => {
      if (loadCompleteCheckRef.current) {
        clearTimeout(loadCompleteCheckRef.current);
        loadCompleteCheckRef.current = null;
      }
    };
  }, [gl, sceneManager, loadSplatFile, getDefaultCamera, onLoadComplete, onError, sceneVersion, checkAllLoaded, modelLifetime, modelRefresh]);

  const lastFrameTimeRef = useRef(performance.now());

  // 渲染循环
  const render = useCallback(() => {
    animationFrameRef.current = null;
    if (!renderPipelineRef.current || !renderTargetRef.current || !sceneManager) {
      return;
    }
    
    // 获取hierarchy顺序的对象ID列表（确保按照SceneManager中的顺序渲染）
    const objectOrder = sceneManager.getAllObjects().map(obj => obj.id);
    
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    canvas.__holoRenderStats = renderStatsRef.current;
    renderStatsRef.current.frames++;
    // Sorting may finish after suspension. Upload then draw that result once;
    // an unchanged view/time does not schedule another worker sort.
    for (const obj of sceneManager.getAllObjects()) {
      if (obj.worker && !observedWorkersRef.current.has(obj.worker)) {
        observedWorkersRef.current.add(obj.worker);
        obj.worker.addEventListener('message', event => {
          if (!event.data.snapshot && !event.data.sortInvalidated) return;
          renderStatsRef.current.sortResults++;
          invalidateRef.current();
        });
      }
    }

    // 更新相机输入（业务逻辑：用户交互；或正在进行的双击平滑对焦过渡）
    const now = performance.now();
    const deltaTime = (now - lastFrameTimeRef.current) / 1000;
    lastFrameTimeRef.current = now;
    const transitionRunning = isOrbitMode && orbitControlsRef.current?.isFocusTransitionActive?.();
    if (!suspendedRef.current || transitionRunning) cameraInputRef.current(Math.min(deltaTime, 0.1));

    // 更新渲染管线的视图矩阵和相机
    const pipeline = renderPipelineRef.current;
    // Final authority for controlled playback: repair the override before
    // every draw (and its worker sort request), even after a late pipeline
    // recreation or another caller resetting it. null retains auto mode.
    const sourceTime = timeSourceRef.current?.current;
    // Undefined preserves existing callers' pipeline-owned visibility settings.
    if (typeof helpersRef.current.showGrid === 'boolean') pipeline.showGrid = helpersRef.current.showGrid;
    if (typeof helpersRef.current.showAxes === 'boolean') pipeline.showAxes = helpersRef.current.showAxes;
    const frameTime = typeof sourceTime === 'number' && Number.isFinite(sourceTime)
      ? Math.min(1, Math.max(0, sourceTime)) : controlledTimeRef.current;
    if (frameTime !== null && pipeline.fourDGaussianTimeUser !== frameTime) {
      pipeline.fourDGaussianTimeUser = frameTime;
    }
    if (cameraRef.current) {
      // 更新相机的 canvas 尺寸（如果变化）
      const canvasWidth = canvas.clientWidth || canvas.width || window.innerWidth;
      const canvasHeight = canvas.clientHeight || canvas.height || window.innerHeight;
      if (cameraRef.current.width !== canvasWidth || cameraRef.current.height !== canvasHeight) {
        cameraRef.current.width = canvasWidth;
        cameraRef.current.height = canvasHeight;
      }
      
      // 使用 Camera 类的 viewMatrix getter
      pipeline.setViewMatrix(cameraRef.current.viewMatrix);
      // 传递 Camera 实例；HoloRP 用其 projectionMatrix getter（含 targetVerticalFOV）
      pipeline.setCamera(cameraRef.current);
    }

    // 调用渲染管线进行渲染（使用 RenderTarget）
    // 传入objectOrder确保按照hierarchy顺序渲染
    pipeline.render(
      renderTargetRef.current,
      null, // 渲染前回调（已在上面更新）
      (objId, worker, viewProj, time) => {
        // 更新 Worker（用于深度排序）
        if (viewProj && Array.isArray(viewProj) && viewProj.length >= 16) {
          renderStatsRef.current.sortRequests++;
          // Pipeline already sent the versioned snapshot.
        }
      },
      null, // XR frame（非XR模式）
      objectOrder // 对象顺序列表（按hierarchy顺序）
    );

    if (!suspendedRef.current || (isOrbitMode && orbitControlsRef.current?.isFocusTransitionActive?.())) {
      animationFrameRef.current = requestAnimationFrame(render);
    }
  }, [canvasRef, sceneManager, isOrbitMode]);

  // 启动渲染循环
  useEffect(() => {
    if (!gl || !uniforms) {
      return;
    }

    if (!canvasRef.current) {
      return;
    }

    const invalidate = () => {
      if (animationFrameRef.current === null) animationFrameRef.current = requestAnimationFrame(render);
    };
    invalidateRef.current = invalidate;
    const observer = new ResizeObserver(invalidate);
    observer.observe(canvasRef.current);
    invalidate();

    return () => {
      invalidateRef.current = () => {};
      observer.disconnect();
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
    };
  }, [gl, uniforms, render]);

  useEffect(() => {
    if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current);
    animationFrameRef.current = null;
    lastFrameTimeRef.current = performance.now();
    invalidateRef.current();
  }, [suspended, redrawVersion, showGrid, showAxes, controlledTime, targetVerticalFOV,
    meshDebugMode, showDepthVisualization, depthRange, depthRangeNear, depthGamma,
    depthWritePassEnabled, depthOpacityThreshold, centerOpacityThreshold]);


  // 处理错误
  const errorHandledRef = useRef(false);
  
  useEffect(() => {
    if (webGLError && onError && !errorHandledRef.current) {
      errorHandledRef.current = true;
      onError(webGLError);
    }
  }, [webGLError, onError]);

  return null;
}

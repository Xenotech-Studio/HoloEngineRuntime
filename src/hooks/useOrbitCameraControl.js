import { useEffect, useRef, useCallback } from 'react';
import { Camera, PITCH_LIMIT_RAD } from '../core/utils/Camera';
import { globalGizmoDragging } from '../utils/gizmoState';

const DEFAULT_FOCUS_DURATION_MS = 280;
export const DEFAULT_MIN_ORBIT_RADIUS = 0.6;
export const DEFAULT_MAX_ORBIT_RADIUS = 100;

/**
 * Pure frame-rate-independent orbit forward/backward step for ArrowUp/ArrowDown:
 * - Moving forward (`step > 0`): shrinks `distance` first down to `effectiveMin = min(distance, minOrbitRadius)`
 *   while keeping `target` fixed; any remaining forward travel moves both `position` and `target` together.
 * - Moving backward (`step < 0`): grows `distance` first up to `effectiveMax = max(distance, maxOrbitRadius)`
 *   while keeping `target` fixed (reversible with forward travel and matching existing orbit zoom semantics);
 *   any remaining backward travel moves both `position` and `target` together.
 *
 * Guarantees C0/C1 camera continuity across thresholds and never jumps `distance` when starting
 * inside `[0.1, minOrbitRadius)` (e.g. after close double-click focus or wheel zoom).
 */
export function stepOrbitForwardBackward({
  position,
  target,
  forward,
  distance,
  step,
  minOrbitRadius = DEFAULT_MIN_ORBIT_RADIUS,
  maxOrbitRadius = DEFAULT_MAX_ORBIT_RADIUS,
}) {
  if (!Array.isArray(position) || position.length !== 3 ||
      !Array.isArray(forward) || forward.length !== 3 ||
      !Number.isFinite(distance) || !Number.isFinite(step) || Math.abs(step) < 1e-12) {
    return null;
  }
  const fLen = Math.hypot(forward[0], forward[1], forward[2]);
  if (!(fLen > 1e-6)) return null;
  const fwd = [forward[0] / fLen, forward[1] / fLen, forward[2] / fLen];

  const baseDist = Math.max(0.1, distance);
  const baseTarget = Array.isArray(target) && target.length === 3
    ? [target[0], target[1], target[2]]
    : [
        position[0] + fwd[0] * baseDist,
        position[1] + fwd[1] * baseDist,
        position[2] + fwd[2] * baseDist,
      ];

  const nextPosition = [
    position[0] + fwd[0] * step,
    position[1] + fwd[1] * step,
    position[2] + fwd[2] * step,
  ];

  let nextDistance = baseDist;
  let targetShift = 0;

  if (step > 0) {
    // Forward: shrink orbit radius down to min threshold first, then push target forward.
    const minThresh = Number.isFinite(minOrbitRadius) && minOrbitRadius > 0
      ? Math.min(baseDist, minOrbitRadius)
      : Math.min(baseDist, DEFAULT_MIN_ORBIT_RADIUS);
    const shrink = Math.min(step, Math.max(0, baseDist - minThresh));
    nextDistance = baseDist - shrink;
    targetShift = step - shrink;
  } else {
    // Backward: grow orbit radius up to max threshold first, then pull target backward.
    const back = -step;
    const maxThresh = Number.isFinite(maxOrbitRadius) && maxOrbitRadius > 0
      ? Math.max(baseDist, maxOrbitRadius)
      : Infinity;
    const grow = Math.min(back, Math.max(0, maxThresh - baseDist));
    nextDistance = baseDist + grow;
    targetShift = -(back - grow);
  }

  const nextTarget = [
    baseTarget[0] + fwd[0] * targetShift,
    baseTarget[1] + fwd[1] * targetShift,
    baseTarget[2] + fwd[2] * targetShift,
  ];

  return {
    position: nextPosition,
    target: nextTarget,
    distance: nextDistance,
    targetMoved: Math.abs(targetShift) > 1e-12,
  };
}

/**
 * Pure geometric goal computation for orbiting around a newly picked target point.
 *
 * Preserves the camera's current viewing direction (`forward`) so camera translation is
 * purely lateral (screen-parallel pan) with zero rotation jump:
 * - `orbitRadius` is updated immediately to the target's depth along `forward` (clamped >= minDistance).
 * - `endPos = target - forward * orbitRadius` places `target` at the exact center of the view
 *   in a stable orbit state once the smooth translation completes.
 */
export function computeOrbitFocusGoal(cameraPos, forward, target, minDistance = 0.1) {
  if (!Array.isArray(cameraPos) || cameraPos.length !== 3 ||
      !Array.isArray(forward) || forward.length !== 3 ||
      !Array.isArray(target) || target.length !== 3) {
    return null;
  }
  const fLen = Math.hypot(forward[0], forward[1], forward[2]);
  if (!(fLen > 1e-6)) return null;
  const fwd = [forward[0] / fLen, forward[1] / fLen, forward[2] / fLen];
  const dx = target[0] - cameraPos[0];
  const dy = target[1] - cameraPos[1];
  const dz = target[2] - cameraPos[2];
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return null;

  const planeDistance = Math.abs(fwd[0] * dx + fwd[1] * dy + fwd[2] * dz);
  const rawDistance = planeDistance > 1e-6 ? planeDistance : Math.hypot(dx, dy, dz);
  const orbitRadius = Math.max(minDistance, rawDistance);
  const endPos = [
    target[0] - fwd[0] * orbitRadius,
    target[1] - fwd[1] * orbitRadius,
    target[2] - fwd[2] * orbitRadius,
  ];
  return {
    orbitRadius,
    startPos: [cameraPos[0], cameraPos[1], cameraPos[2]],
    endPos,
    target: [target[0], target[1], target[2]],
  };
}

/**
 * Cubic ease-out step for smooth orbit-focus camera translation.
 * Uses wall-clock `nowMs - startedAt` when available so transitions finish in true real time
 * regardless of frame rate or clamped deltaTime; falls back to `deltaSec` for deterministic tests.
 */
export function stepOrbitFocusTransition(transition, deltaSec, nowMs = null) {
  if (!transition) return null;
  const durationMs = transition.durationMs > 0 ? transition.durationMs : DEFAULT_FOCUS_DURATION_MS;
  let elapsedMs;
  if (Number.isFinite(nowMs) && Number.isFinite(transition.startedAt)) {
    elapsedMs = Math.max(transition.elapsedMs ?? 0, nowMs - transition.startedAt);
  } else {
    const dtMs = Number.isFinite(deltaSec) && deltaSec > 0 ? deltaSec * 1000 : 0;
    elapsedMs = (transition.elapsedMs ?? 0) + dtMs;
  }
  const u = Math.min(1, elapsedMs / durationMs);
  const ease = 1 - Math.pow(1 - u, 3);
  const pos = [
    transition.startPos[0] + (transition.endPos[0] - transition.startPos[0]) * ease,
    transition.startPos[1] + (transition.endPos[1] - transition.startPos[1]) * ease,
    transition.startPos[2] + (transition.endPos[2] - transition.startPos[2]) * ease,
  ];
  return {
    elapsedMs,
    u,
    done: u >= 1,
    position: u >= 1 ? [...transition.endPos] : pos,
  };
}

/**
 * Orbit 风格相机控制 Hook
 * 实现轨道相机控制：相机围绕目标点旋转，鼠标拖拽旋转，滚轮缩放
 */
export function useOrbitCameraControl(
  canvasRef,
  viewMatrixRef,
  cameraRef,
  camerasRef,
  onViewMatrixChange,
  onCameraChange,
  camerasVersion = 0,
  worldUpPitchAdjust = 0,
  onNotifyUserInput = null,
  disableLeftMouseButton = false,
  cameraSpeedMultiplier = 0.5,
  initialOrbitRadius = 15,
  minOrbitRadius = DEFAULT_MIN_ORBIT_RADIUS,
  enabled = true,
  navigation = null, // 是否启用此控制模式
  maxOrbitRadius = DEFAULT_MAX_ORBIT_RADIUS,
  surfaceOnly = false
) {
  const activeKeysRef = useRef([]);
  const mouseDownRef = useRef(false);
  const mouseStartRef = useRef({ x: 0, y: 0 });
  const touchStartRef = useRef({ x: 0, y: 0, altX: 0, altY: 0 });
  const currentCameraIndexRef = useRef(0);
  const worldUpRef = useRef(null);
  const cameraSpeedMultiplierRef = useRef(cameraSpeedMultiplier);
  const minOrbitRadiusRef = useRef(minOrbitRadius);
  const maxOrbitRadiusRef = useRef(maxOrbitRadius);
  
  // 拖拽检测相关 refs（暴露给外部使用）
  const hasDraggedRef = useRef(false); // 是否已经发生了拖拽
  const lastDragAtRef = useRef(0);     // 最近一次有效拖拽结束时间戳（防止拖拽尾随双击误触）
  const mouseDownPosRef = useRef(null); // 鼠标按下的位置（用于检测拖拽）
  const DRAG_THRESHOLD = 5; // 拖拽阈值（像素）
  
  // Orbit 模式特有的状态：目标点和距离
  const targetRef = useRef([0, 0, 0]); // 目标点（世界坐标）
  const distanceRef = useRef(initialOrbitRadius); // 相机到目标点的距离
  const targetDistanceRef = useRef(initialOrbitRadius); // 目标距离（用于平滑缩放）
  // 双击对焦平滑平移状态：target/distance 立即切换到命中点，camera.position 平滑平移至稳定 orbit 位置
  const focusTransitionRef = useRef(null);
  
  cameraSpeedMultiplierRef.current = cameraSpeedMultiplier;
  minOrbitRadiusRef.current = minOrbitRadius;
  maxOrbitRadiusRef.current = maxOrbitRadius;

  const normalize = useCallback((v, fallback = [0, 0, 1]) => {
    const len = Math.hypot(v[0], v[1], v[2]);
    return len > 1e-6 ? [v[0] / len, v[1] / len, v[2] / len] : [...fallback];
  }, []);

  const dot = useCallback((a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], []);

  const cross = useCallback((a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ], []);

  const rotateAroundAxis = useCallback((v, axis, rad) => {
    const u = normalize(axis, [0, 1, 0]);
    const [x, y, z] = u;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const dotVal = dot(v, u);
    return [
      v[0] * c + (y * v[2] - z * v[1]) * s + x * dotVal * (1 - c),
      v[1] * c + (z * v[0] - x * v[2]) * s + y * dotVal * (1 - c),
      v[2] * c + (x * v[1] - y * v[0]) * s + z * dotVal * (1 - c),
    ];
  }, [dot, normalize]);

  // 更新视图矩阵（从 Camera 实例同步）
  const updateViewMatrix = useCallback((camera) => {
    if (globalGizmoDragging.current) {
      return;
    }
    if (camera && camera instanceof Camera) {
      const newViewMatrix = camera.viewMatrix;
      viewMatrixRef.current = newViewMatrix;
      if (onViewMatrixChange) {
        onViewMatrixChange(newViewMatrix);
      }
    } else if (Array.isArray(camera) && camera.length === 16) {
      // 向后兼容：直接传入矩阵
      viewMatrixRef.current = camera;
      if (onViewMatrixChange) {
        onViewMatrixChange(camera);
      }
    }
  }, [viewMatrixRef, onViewMatrixChange]);

  // 从视图矩阵计算目标点和距离（使用 Camera 类）
  const updateTargetAndDistance = useCallback(() => {
    if (!cameraRef.current) {
      return;
    }

    if (!(cameraRef.current instanceof Camera)) {
      try {
        cameraRef.current = Camera.fromPlainObject(cameraRef.current);
      } catch (error) {
        console.error('[useOrbitCameraControl] Failed to convert camera to Camera instance:', error);
        return;
      }
    }

    const camera = cameraRef.current;
    const cameraPos = camera.position;

    // 提取 forward 向量（从 rotation 矩阵）
    const rotation = camera.rotation;
    const forward = [rotation[0][2], rotation[1][2], rotation[2][2]];

    const forwardNorm = normalize(forward, [0, 0, 1]);

    // 使用 orbit 半径计算支点（相机前方）
    const orbitRadius = Math.max(0.1, distanceRef.current);
    const pivot = [
      cameraPos[0] + forwardNorm[0] * orbitRadius,
      cameraPos[1] + forwardNorm[1] * orbitRadius,
      cameraPos[2] + forwardNorm[2] * orbitRadius,
    ];

    targetRef.current = pivot;
    distanceRef.current = orbitRadius;
    targetDistanceRef.current = orbitRadius;
  }, [cameraRef, normalize]);

  // 根据目标点、距离和当前相机方向计算视图矩阵
  const computeViewMatrix = useCallback(() => {
    if (!cameraRef.current) {
      return viewMatrixRef.current;
    }

    if (!(cameraRef.current instanceof Camera)) {
      try {
        cameraRef.current = Camera.fromPlainObject(cameraRef.current);
      } catch (error) {
        console.error('[useOrbitCameraControl] Failed to convert camera to Camera instance:', error);
        return viewMatrixRef.current;
      }
    }

    const camera = cameraRef.current;
    if (navigation) {
      const forward = camera.rotation.map(row => row[2]);
      const distance = Math.max(0.1, distanceRef.current);
      camera.position = targetRef.current.map((value, i) => value - forward[i] * distance);
      return camera.viewMatrix;
    }

    const worldUp = worldUpRef.current || camera.worldUp || [0, 1, 0];
    const target = targetRef.current;
    const distance = Math.max(0.1, distanceRef.current);

    const cameraPos = camera.position;
    let offset = [
      cameraPos[0] - target[0],
      cameraPos[1] - target[1],
      cameraPos[2] - target[2],
    ];
    let offsetLen = Math.hypot(offset[0], offset[1], offset[2]);
    if (offsetLen < 1e-6) {
      offset = [0, 0, distance];
      offsetLen = distance;
    }
    const scale = distance / offsetLen;
    offset = [offset[0] * scale, offset[1] * scale, offset[2] * scale];

    const newCameraPos = [
      target[0] + offset[0],
      target[1] + offset[1],
      target[2] + offset[2],
    ];

    const forward = normalize([
      target[0] - newCameraPos[0],
      target[1] - newCameraPos[1],
      target[2] - newCameraPos[2],
    ], [0, 0, 1]);

    const forwardUpComponent = dot(forward, worldUp);
    const pitchRad = Math.asin(Math.max(-1, Math.min(1, forwardUpComponent)));

    let forwardHorizontal = [
      forward[0] - forwardUpComponent * worldUp[0],
      forward[1] - forwardUpComponent * worldUp[1],
      forward[2] - forwardUpComponent * worldUp[2],
    ];
    const forwardHorizontalLen = Math.hypot(forwardHorizontal[0], forwardHorizontal[1], forwardHorizontal[2]);
    if (forwardHorizontalLen < 1e-6) {
      const fallbackRight = normalize(cross(worldUp, [1, 0, 0]), [1, 0, 0]);
      forwardHorizontal = normalize(cross(fallbackRight, worldUp), [0, 0, 1]);
    } else {
      forwardHorizontal = normalize(forwardHorizontal);
    }

    camera.position = newCameraPos;
    camera.yawRad = 0;
    camera.pitchRad = pitchRad;
    camera.forwardHorizontalRef = forwardHorizontal;
    camera.worldUp = worldUp;

    return camera.viewMatrix;
  }, [cameraRef, cross, dot, normalize, viewMatrixRef, navigation]);

  // 中断正在进行的双击平滑平移。syncTargetToCamera=true 时将 target 同步到当前相机朝向的真实几何支点，
  // 防止用户中途滚轮/拖拽触发 computeViewMatrix 时发生视角跳变。
  const cancelFocusTransition = useCallback((syncTargetToCamera = true) => {
    if (!focusTransitionRef.current) return false;
    focusTransitionRef.current = null;
    if (syncTargetToCamera && cameraRef.current) {
      if (!(cameraRef.current instanceof Camera)) {
        try {
          cameraRef.current = Camera.fromPlainObject(cameraRef.current);
        } catch {
          return true;
        }
      }
      const camera = cameraRef.current;
      const rotation = camera.rotation;
      const forward = normalize([rotation[0][2], rotation[1][2], rotation[2][2]], [0, 0, 1]);
      const pos = camera.position;
      const radius = Math.max(0.1, distanceRef.current);
      targetRef.current = [
        pos[0] + forward[0] * radius,
        pos[1] + forward[1] * radius,
        pos[2] + forward[2] * radius,
      ];
      targetDistanceRef.current = radius;
    }
    return true;
  }, [cameraRef, normalize]);

  const focusOnTarget = useCallback((target, options = {}) => {
    if (!cameraRef.current || !Array.isArray(target) || target.length !== 3) {
      return false;
    }

    if (!(cameraRef.current instanceof Camera)) {
      try {
        cameraRef.current = Camera.fromPlainObject(cameraRef.current);
      } catch (error) {
        console.error('[useOrbitCameraControl] Failed to convert camera to Camera instance:', error);
        return false;
      }
    }

    const camera = cameraRef.current;
    const rotation = camera.rotation;
    const forward = normalize([rotation[0][2], rotation[1][2], rotation[2][2]], [0, 0, 1]);
    const goal = computeOrbitFocusGoal(camera.position, forward, target, 0.1);
    if (!goal) return false;

    // 无论是否平滑平移，orbit 中心与 orbit 距离立即切换到命中点的新稳定值
    targetRef.current = [...goal.target];
    distanceRef.current = goal.orbitRadius;
    targetDistanceRef.current = goal.orbitRadius;

    const smooth = options?.smooth === true;
    const moveDist = Math.hypot(
      goal.endPos[0] - goal.startPos[0],
      goal.endPos[1] - goal.startPos[1],
      goal.endPos[2] - goal.startPos[2]
    );
    if (!smooth || moveDist < 1e-6) {
      focusTransitionRef.current = null;
      camera.position = goal.endPos;
      updateViewMatrix(camera);
      return true;
    }

    const durationMs = typeof options?.durationMs === 'number' && options.durationMs > 0
      ? options.durationMs
      : DEFAULT_FOCUS_DURATION_MS;
    focusTransitionRef.current = {
      startPos: goal.startPos,
      endPos: goal.endPos,
      target: goal.target,
      orbitRadius: goal.orbitRadius,
      startedAt: performance.now(),
      elapsedMs: 0,
      durationMs,
    };
    return true;
  }, [cameraRef, normalize, updateViewMatrix]);

  const applyOrbitRotation = useCallback((dYaw, dPitch) => {
    if (globalGizmoDragging.current) {
      return;
    }

    if (!cameraRef.current) {
      return;
    }

    if (!(cameraRef.current instanceof Camera)) {
      try {
        cameraRef.current = Camera.fromPlainObject(cameraRef.current);
      } catch (error) {
        console.error('[useOrbitCameraControl] Failed to convert camera to Camera instance:', error);
        return;
      }
    }

    const camera = cameraRef.current;
    cancelFocusTransition(true);
    const worldUp = worldUpRef.current || camera.worldUp || [0, 1, 0];
    const cameraPos = camera.position;
    const rotation = camera.rotation;
    const forward = normalize([rotation[0][2], rotation[1][2], rotation[2][2]], [0, 0, 1]);

    const orbitRadius = Math.max(0.1, distanceRef.current);
    const pivot = [
      cameraPos[0] + forward[0] * orbitRadius,
      cameraPos[1] + forward[1] * orbitRadius,
      cameraPos[2] + forward[2] * orbitRadius,
    ];
    targetRef.current = pivot;

    if (navigation) {
      camera.rotateNavigation(dYaw, -dPitch);
      const nextForward = camera.rotation.map(row => row[2]);
      camera.position = pivot.map((value, i) => value - nextForward[i] * orbitRadius);
      distanceRef.current = orbitRadius;
      updateViewMatrix(camera);
      return;
    }

    // 单一状态源：把朝向分解为「水平方向 + 仰角」，增量与 clamp 都在角度空间进行，
    // 再用与 Camera._buildRotationFromYawPitch 完全相同的公式重建 forward，
    // 位置与朝向由同一组已 clamp 的角度导出——两者在定义上一致，
    // 不存在“位置先转过头、朝向再被 setter 截断”的失配泄漏成平移的可能
    const upComponent = dot(forward, worldUp);
    const elevation = Math.asin(Math.max(-1, Math.min(1, upComponent)));

    let horizontal = [
      forward[0] - upComponent * worldUp[0],
      forward[1] - upComponent * worldUp[1],
      forward[2] - upComponent * worldUp[2],
    ];
    const horizontalLen = Math.hypot(horizontal[0], horizontal[1], horizontal[2]);
    if (horizontalLen < 1e-6) {
      const fallbackRight = normalize(cross(worldUp, [1, 0, 0]), [1, 0, 0]);
      horizontal = normalize(cross(fallbackRight, worldUp), [0, 0, 1]);
    } else {
      horizontal = normalize(horizontal);
    }

    // dPitch 为正 = 相机绕到支点上方俯视（几何仰角减小），与原有拖拽手感一致
    const nextElevation = Math.max(-PITCH_LIMIT_RAD, Math.min(PITCH_LIMIT_RAD, elevation - dPitch));
    const nextHorizontal = Math.abs(dYaw) > 1e-6
      ? normalize(rotateAroundAxis(horizontal, worldUp, dYaw))
      : horizontal;

    const cosElevation = Math.cos(nextElevation);
    const sinElevation = Math.sin(nextElevation);
    const newForward = normalize([
      nextHorizontal[0] * cosElevation + worldUp[0] * sinElevation,
      nextHorizontal[1] * cosElevation + worldUp[1] * sinElevation,
      nextHorizontal[2] * cosElevation + worldUp[2] * sinElevation,
    ]);

    camera.position = [
      pivot[0] - newForward[0] * orbitRadius,
      pivot[1] - newForward[1] * orbitRadius,
      pivot[2] - newForward[2] * orbitRadius,
    ];
    camera.yawRad = 0;
    camera.pitchRad = nextElevation; // 已在 ±PITCH_LIMIT_RAD 内，setter 的 clamp 不会改动它
    camera.forwardHorizontalRef = nextHorizontal;
    camera.worldUp = worldUp;

    distanceRef.current = orbitRadius;
    updateViewMatrix(camera);
  }, [cameraRef, cross, dot, normalize, rotateAroundAxis, updateViewMatrix, navigation]);

  // 初始化世界的"上"方向
  useEffect(() => {
    if (surfaceOnly && !enabled) return;
    if (camerasRef.current && camerasRef.current.length > 0) {
      const initialCamIndex = camerasRef.current.length >= 3 ? 1 : 0;
      const initialCam = camerasRef.current[initialCamIndex];
      
      if (initialCam && initialCam.worldUp) {
        worldUpRef.current = initialCam.worldUp;
      } else if (initialCam && initialCam.rotation) {
        const normalize = (v) => {
          const len = Math.hypot(v[0], v[1], v[2]);
          return len > 1e-6 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 1, 0];
        };
        
        const r = initialCam.rotation.flat();
        const initialUp = [r[1], r[4], r[7]];
        worldUpRef.current = normalize(initialUp);
      } else {
        worldUpRef.current = [0, 1, 0];
      }
      
      // 初始化目标点和距离
      if (viewMatrixRef.current) {
        updateTargetAndDistance();
      }
    }
  }, [camerasVersion, worldUpPitchAdjust, viewMatrixRef, updateTargetAndDistance, surfaceOnly, enabled]);

  useEffect(() => {
    if (navigation && enabled) updateTargetAndDistance();
  }, [enabled, navigation, updateTargetAndDistance]);

  // 通知外部有用户输入
  const notifyUserInput = useCallback((hasUserInput = true) => {
    if (onNotifyUserInput && hasUserInput) {
      onNotifyUserInput(hasUserInput);
    }
  }, [onNotifyUserInput]);

  // 键盘控制
  useEffect(() => {
    if (!enabled) return; // 如果未启用，不注册事件监听器
    
    const handleKeyDown = (e) => {
      if (navigation && (e.defaultPrevented || e.metaKey || e.altKey || e.ctrlKey ||
        ['+', '=', '-', '_'].includes(e.key))) return;
      const activeElement = document.activeElement;
      if (activeElement && (activeElement.tagName === 'INPUT' || activeElement.tagName === 'TEXTAREA' || activeElement.contentEditable === 'true')) {
        return;
      }
      
      const canvas = canvasRef?.current;
      if (!canvas) {
        return;
      }
      
      const isCanvasFocused = activeElement === canvas;
      if (!isCanvasFocused) {
        return;
      }
      
      const isViewControlKey = ['KeyA', 'KeyD', 'KeyW', 'KeyS', 'Space', 
                                'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight',
                                'ArrowUp', 'ArrowDown'].includes(e.code);
      
      if (isViewControlKey) {
        notifyUserInput();
        e.preventDefault();
      }
      
      if (!activeKeysRef.current.includes(e.code)) {
        activeKeysRef.current.push(e.code);
      }

      // 数字键切换相机
      if (/\d/.test(e.key) && camerasRef.current) {
        const index = parseInt(e.key);
        if (index < camerasRef.current.length) {
          cancelFocusTransition(false);
          currentCameraIndexRef.current = index;
          let cam = camerasRef.current[index];
          // 确保是 Camera 实例
          if (!(cam instanceof Camera)) {
            cam = Camera.fromPlainObject(cam);
            camerasRef.current[index] = cam;
          }
          cameraRef.current = cam;
          updateViewMatrix(cam);
          updateTargetAndDistance();
          notifyUserInput();
          if (onCameraChange) onCameraChange(cam, index);
        }
      }

      // +/- 切换相机
      if (['-', '_'].includes(e.key) && camerasRef.current) {
        cancelFocusTransition(false);
        currentCameraIndexRef.current = (currentCameraIndexRef.current + camerasRef.current.length - 1) % camerasRef.current.length;
        let cam = camerasRef.current[currentCameraIndexRef.current];
        if (!(cam instanceof Camera)) {
          cam = Camera.fromPlainObject(cam);
          camerasRef.current[currentCameraIndexRef.current] = cam;
        }
        cameraRef.current = cam;
        updateViewMatrix(cam);
        updateTargetAndDistance();
        notifyUserInput();
        if (onCameraChange) onCameraChange(cam, currentCameraIndexRef.current);
      }
      if (['+', '='].includes(e.key) && camerasRef.current) {
        cancelFocusTransition(false);
        currentCameraIndexRef.current = (currentCameraIndexRef.current + 1) % camerasRef.current.length;
        let cam = camerasRef.current[currentCameraIndexRef.current];
        if (!(cam instanceof Camera)) {
          cam = Camera.fromPlainObject(cam);
          camerasRef.current[currentCameraIndexRef.current] = cam;
        }
        cameraRef.current = cam;
        updateViewMatrix(cam);
        updateTargetAndDistance();
        notifyUserInput();
        if (onCameraChange) onCameraChange(cam, currentCameraIndexRef.current);
      }
    };

    const handleKeyUp = (e) => {
      const activeElement = document.activeElement;
      if (activeElement && (activeElement.tagName === 'INPUT' || activeElement.tagName === 'TEXTAREA' || activeElement.contentEditable === 'true')) {
        return;
      }
      
      const canvas = canvasRef?.current;
      if (!canvas) {
        return;
      }
      
      const isCanvasFocused = activeElement === canvas;
      if (!isCanvasFocused) {
        return;
      }
      
      activeKeysRef.current = activeKeysRef.current.filter((k) => k !== e.code);
    };

    const handleBlur = () => {
      activeKeysRef.current = [];
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [enabled, viewMatrixRef, camerasRef, updateViewMatrix, onCameraChange, notifyUserInput, updateTargetAndDistance, navigation, cancelFocusTransition]);

  // 鼠标控制
  useEffect(() => {
    if (!enabled) return; // 如果未启用，不注册事件监听器
    
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleMouseDown = (e) => {
      if (globalGizmoDragging.current) {
        mouseDownRef.current = false;
        return;
      }

      if (disableLeftMouseButton && e.button === 0) {
        mouseDownRef.current = false;
        return;
      }
      
      if (e.button !== 0 && e.button !== 2) {
        mouseDownRef.current = false;
        return;
      }
      
      if (e.defaultPrevented) {
        mouseDownRef.current = false;
        return;
      }
      
      if (canvas && canvas.focus) {
        canvas.focus();
      }
      
      cancelFocusTransition(true);
      notifyUserInput();
      e.preventDefault();
      e.stopPropagation();
      mouseStartRef.current = { x: e.clientX, y: e.clientY };
      mouseDownRef.current = true;
      // 记录鼠标按下位置（用于拖拽检测）
      mouseDownPosRef.current = { x: e.clientX, y: e.clientY };
      hasDraggedRef.current = false;
    };

    const handleContextMenu = (e) => {
      e.preventDefault();
    };

    const handleMouseMove = (e) => {
      if (globalGizmoDragging.current) {
        mouseDownRef.current = false;
        mouseStartRef.current = { x: 0, y: 0 };
        return;
      }

      if (!mouseDownRef.current) return;

      if (disableLeftMouseButton && (e.buttons & 1) === 1 && (e.buttons & 2) === 0) {
        mouseDownRef.current = false;
        return;
      }
      
      if (e.defaultPrevented) {
        return;
      }

      const dx = e.clientX - mouseStartRef.current.x;
      const dy = e.clientY - mouseStartRef.current.y;
      
      // 检测是否发生拖拽（基于鼠标按下位置）
      if (mouseDownPosRef.current) {
        const dragDx = Math.abs(e.clientX - mouseDownPosRef.current.x);
        const dragDy = Math.abs(e.clientY - mouseDownPosRef.current.y);
        if (dragDx > DRAG_THRESHOLD || dragDy > DRAG_THRESHOLD) {
          hasDraggedRef.current = true;
          lastDragAtRef.current = performance.now();
        }
      }

      if (Math.abs(dx) > 0.1 || Math.abs(dy) > 0.1) {
        notifyUserInput();
      }

      // Orbit 模式：鼠标拖拽旋转相机围绕支点
      const sensitivity = 0.005;
      const dYaw = dx * sensitivity;
      const dPitch = -dy * sensitivity;
      applyOrbitRotation(dYaw, dPitch);
      
      mouseStartRef.current = { x: e.clientX, y: e.clientY };
      e.preventDefault();
    };

    const handleMouseUp = (e) => {
      if (surfaceOnly && !mouseDownRef.current) return;
      if (disableLeftMouseButton && e.button === 0) {
        return;
      }
      
      if (e.button === 0 || e.button === 2) {
        mouseDownRef.current = false;
        mouseStartRef.current = { x: 0, y: 0 };
        // 延迟清除拖拽状态，以便在 click 事件中能够检测到
        setTimeout(() => {
          hasDraggedRef.current = false;
          mouseDownPosRef.current = null;
        }, 0);
        e.preventDefault();
        e.stopPropagation();
      }
    };

    canvas.addEventListener('mousedown', handleMouseDown, true);
    canvas.addEventListener('contextmenu', handleContextMenu, true);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);

    return () => {
      canvas.removeEventListener('mousedown', handleMouseDown, true);
      canvas.removeEventListener('contextmenu', handleContextMenu, true);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [enabled, canvasRef, viewMatrixRef, updateViewMatrix, notifyUserInput, applyOrbitRotation, disableLeftMouseButton, cancelFocusTransition, surfaceOnly]);

  // 滚轮控制（缩放）
  useEffect(() => {
    if (!enabled) return; // 如果未启用，不注册事件监听器
    
    const handleWheel = (e) => {
      // Orbit 模式：滚轮缩放（改变距离）
      cancelFocusTransition(true);
      notifyUserInput();
      e.preventDefault();

      const { innerHeight } = window;
      const lineHeight = 10;
      const scale = e.deltaMode === 1 ? lineHeight : e.deltaMode === 2 ? innerHeight : 1;
      
      // 根据滚轮方向调整距离
      const zoomSpeed = 0.1;
      const delta = e.deltaY * scale * zoomSpeed;
      
      const oldDistance = targetDistanceRef.current;
      targetDistanceRef.current = Math.max(0.1, Math.min(100, targetDistanceRef.current + delta));
      
      // 平滑过渡到目标距离
      distanceRef.current += (targetDistanceRef.current - distanceRef.current) * 0.1;
      
      const newViewMatrix = computeViewMatrix();
      updateViewMatrix(newViewMatrix);
    };

    const wheelSurface = surfaceOnly ? canvasRef.current : window;
    wheelSurface?.addEventListener('wheel', handleWheel, { passive: false });
    return () => wheelSurface?.removeEventListener('wheel', handleWheel);
  }, [enabled, viewMatrixRef, updateViewMatrix, notifyUserInput, computeViewMatrix, cancelFocusTransition, canvasRef, surfaceOnly]);

  // 触摸控制
  useEffect(() => {
    if (!enabled) return; // 如果未启用，不注册事件监听器
    
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleTouchStart = (e) => {
      cancelFocusTransition(true);
      e.preventDefault();
      if (e.touches.length === 1) {
        notifyUserInput();
        touchStartRef.current = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          altX: 0,
          altY: 0,
        };
      } else if (e.touches.length === 2) {
        notifyUserInput();
        touchStartRef.current = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          altX: e.touches[1].clientX,
          altY: e.touches[1].clientY,
        };
      }
    };

    const handleTouchMove = (e) => {
      e.preventDefault();
      const { innerWidth, innerHeight } = window;

      if (e.touches.length === 1 && touchStartRef.current.x > 0) {
        // 单指：旋转
        const dx = (4 * (e.touches[0].clientX - touchStartRef.current.x)) / innerWidth;
        const dy = (4 * (e.touches[0].clientY - touchStartRef.current.y)) / innerHeight;
        
        if (Math.abs(dx) > 0.001 || Math.abs(dy) > 0.001) {
          notifyUserInput();
        }

        applyOrbitRotation(dx, -dy);
        
        touchStartRef.current = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          altX: 0,
          altY: 0,
        };
      } else if (e.touches.length === 2 && touchStartRef.current.altX > 0) {
        // 双指：缩放
        const dscale =
          Math.hypot(touchStartRef.current.x - touchStartRef.current.altX, touchStartRef.current.y - touchStartRef.current.altY) /
          Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);

        if (Math.abs(dscale - 1) > 0.001) {
          notifyUserInput();
        }

        targetDistanceRef.current = Math.max(0.1, Math.min(100, targetDistanceRef.current * dscale));
        distanceRef.current += (targetDistanceRef.current - distanceRef.current) * 0.1;

        const newViewMatrix = computeViewMatrix();
        updateViewMatrix(newViewMatrix);
        
        touchStartRef.current = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          altX: e.touches[1].clientX,
          altY: e.touches[1].clientY,
        };
      }
    };

    const handleTouchEnd = (e) => {
      e.preventDefault();
      touchStartRef.current = { x: 0, y: 0, altX: 0, altY: 0 };
    };

    canvas.addEventListener('touchstart', handleTouchStart, { passive: false });
    canvas.addEventListener('touchmove', handleTouchMove, { passive: false });
    canvas.addEventListener('touchend', handleTouchEnd, { passive: false });

    return () => {
      canvas.removeEventListener('touchstart', handleTouchStart);
      canvas.removeEventListener('touchmove', handleTouchMove);
      canvas.removeEventListener('touchend', handleTouchEnd);
    };
  }, [enabled, canvasRef, viewMatrixRef, updateViewMatrix, notifyUserInput, applyOrbitRotation, computeViewMatrix, cancelFocusTransition]);

  // 在渲染循环中处理键盘输入（Orbit 模式：按 Fly 模式同样的键盘响应）
  const updateCameraFromInput = useCallback((deltaTime) => {
    if (!enabled || !cameraRef.current) {
      return;
    }

    // 确保是 Camera 实例
    if (!(cameraRef.current instanceof Camera)) {
      try {
        cameraRef.current = Camera.fromPlainObject(cameraRef.current);
      } catch (error) {
        console.error('[useOrbitCameraControl] Failed to convert camera to Camera instance:', error);
        return;
      }
    }

    const camera = cameraRef.current;
    const viewerInput = navigation?.controls();
    const keys = navigation?.keys ?? new Set(activeKeysRef.current);
    const shiftKey = keys.has('Shift') ||
                     keys.has('ShiftLeft') ||
                     keys.has('ShiftRight');

    const hasWASD = keys.has('KeyA') ||
                    keys.has('KeyD') ||
                    keys.has('KeyW') ||
                    keys.has('KeyS');
    const hasSpace = keys.has('Space');
    const hasShiftAlt = viewerInput?.descending ?? (shiftKey || keys.has('AltLeft') || keys.has('AltRight'));
    const hasArrowKeys = keys.has('ArrowUp') ||
                         keys.has('ArrowDown') ||
                         keys.has('ArrowLeft') ||
                         keys.has('ArrowRight');
    
    if (hasWASD || hasSpace || hasShiftAlt || hasArrowKeys) {
      cancelFocusTransition(true);
      notifyUserInput(true);
    }

    if (viewerInput?.roll && deltaTime) {
      cancelFocusTransition(true);
      camera.rollNavigation(viewerInput.roll * deltaTime * Math.PI / 2);
      updateViewMatrix(camera);
      notifyUserInput(true);
    }
    const speedMultiplier = cameraSpeedMultiplierRef.current * (viewerInput?.speed ?? 1);
    const moveSpeed = speedMultiplier * deltaTime * 60;
    const verticalSpeedMultiplier = 0.5; // 上下移动（空格/Alt）相对水平 WASD 的倍率
    const verticalMoveSpeed = moveSpeed * verticalSpeedMultiplier;

    let moved = false;
    const beforePos = camera.position;
    const minOrbitRadius = minOrbitRadiusRef.current;
    const maxOrbitRadius = maxOrbitRadiusRef.current;

    // W/S：拉近/拉远（同时调整环绕半径，直到阈值）
    const rotation = camera.rotation;
    const forward = normalize([rotation[0][2], rotation[1][2], rotation[2][2]], [0, 0, 1]);
    const hasW = keys.has('KeyW');
    const hasS = keys.has('KeyS');
    const hasArrowUp = keys.has('ArrowUp');
    const hasArrowDown = keys.has('ArrowDown');

    if (hasW) {
      const delta = [forward[0] * moveSpeed, forward[1] * moveSpeed, forward[2] * moveSpeed];
      camera.position = [
        camera.position[0] + delta[0],
        camera.position[1] + delta[1],
        camera.position[2] + delta[2],
      ];
      moved = true;

      if (distanceRef.current > minOrbitRadius) {
        const nextRadius = Math.max(minOrbitRadius, distanceRef.current - moveSpeed);
        distanceRef.current = nextRadius;
        targetDistanceRef.current = nextRadius;
      } else {
        targetRef.current = [
          targetRef.current[0] + delta[0],
          targetRef.current[1] + delta[1],
          targetRef.current[2] + delta[2],
        ];
      }
    }

    if (hasS) {
      const delta = [forward[0] * moveSpeed, forward[1] * moveSpeed, forward[2] * moveSpeed];
      camera.position = [
        camera.position[0] - delta[0],
        camera.position[1] - delta[1],
        camera.position[2] - delta[2],
      ];
      moved = true;

      distanceRef.current += moveSpeed;
      targetDistanceRef.current = distanceRef.current;
    }

    // 前后方向键（ArrowUp/ArrowDown）：优先沿视线改变 orbit 轴长，达到阈值后相机与 orbit target 一起移动
    const arrowStep = (hasArrowUp ? moveSpeed : 0) - (hasArrowDown ? moveSpeed : 0);
    if (Math.abs(arrowStep) > 1e-12) {
      const res = stepOrbitForwardBackward({
        position: camera.position,
        target: targetRef.current,
        forward,
        distance: distanceRef.current,
        step: arrowStep,
        minOrbitRadius,
        maxOrbitRadius,
      });
      if (res) {
        camera.position = res.position;
        targetRef.current = res.target;
        distanceRef.current = res.distance;
        targetDistanceRef.current = res.distance;
        moved = true;
      }
    }

    // A/D：左移/右移
    if (keys.has('KeyA')) {
      camera.moveLocal(-moveSpeed, 0, 0);
      moved = true;
    }
    if (keys.has('KeyD')) {
      camera.moveLocal(moveSpeed, 0, 0);
      moved = true;
    }

    // 空格：上升（使用 verticalMoveSpeed）
    if (hasSpace) {
      const worldUp = navigation ? camera.worldUp : worldUpRef.current || camera.worldUp;
      camera.moveWorld(-worldUp[0] * verticalMoveSpeed, -worldUp[1] * verticalMoveSpeed, -worldUp[2] * verticalMoveSpeed);
      moved = true;
    }

    // Shift / Alt：下降（使用 verticalMoveSpeed）
    if (hasShiftAlt) {
      const worldUp = navigation ? camera.worldUp : worldUpRef.current || camera.worldUp;
      camera.moveWorld(worldUp[0] * verticalMoveSpeed, worldUp[1] * verticalMoveSpeed, worldUp[2] * verticalMoveSpeed);
      moved = true;
    }

    if (moved) {
      const afterPos = camera.position;
      targetRef.current = afterPos.map((value, i) => value + forward[i] * distanceRef.current);
      updateViewMatrix(camera);
    }

    // 推进双击对焦平滑平移（若未被用户输入打断）
    if (focusTransitionRef.current) {
      const step = stepOrbitFocusTransition(focusTransitionRef.current, deltaTime, performance.now());
      if (step) {
        focusTransitionRef.current.elapsedMs = step.elapsedMs;
        camera.position = step.position;
        if (step.done) {
          targetRef.current = [...focusTransitionRef.current.target];
          distanceRef.current = focusTransitionRef.current.orbitRadius;
          targetDistanceRef.current = focusTransitionRef.current.orbitRadius;
          focusTransitionRef.current = null;
        }
        updateViewMatrix(camera);
      }
    } else if (Math.abs(targetDistanceRef.current - distanceRef.current) > 0.001) {
      distanceRef.current += (targetDistanceRef.current - distanceRef.current) * 0.1;
      const newViewMatrix = computeViewMatrix();
      updateViewMatrix(newViewMatrix);
    }
  }, [enabled, cameraRef, updateViewMatrix, notifyUserInput, computeViewMatrix, cameraSpeedMultiplier, navigation, cancelFocusTransition]);

  // 暴露只读 orbit 状态查询函数在 canvas 上，零渲染开销，供自动化验证与调试读取
  useEffect(() => {
    const canvas = canvasRef?.current;
    if (!canvas || !enabled) return;
    canvas.__holoOrbitState = () => {
      const cam = cameraRef.current;
      const pos = cam ? (cam._position ?? cam.position) : null;
      return {
        target: [...targetRef.current],
        distance: distanceRef.current,
        targetDistance: targetDistanceRef.current,
        position: pos ? [...pos] : null,
        transitioning: focusTransitionRef.current !== null,
      };
    };
    return () => {
      if (canvas.__holoOrbitState) delete canvas.__holoOrbitState;
    };
  }, [canvasRef, enabled, cameraRef]);

  return {
    updateCameraFromInput,
    focusOnTarget,
    cancelFocusTransition,
    isFocusTransitionActive: () => focusTransitionRef.current !== null,
    activeKeys: activeKeysRef.current,
    carousel: false,
    // 拖拽检测 API
    hasDragged: hasDraggedRef, // ref，外部可以通过 .current 访问，表示是否已经发生了拖拽
    wasRecentlyDragged: (windowMs = 300) => (performance.now() - lastDragAtRef.current) < windowMs,
    getMouseDownPos: () => mouseDownPosRef.current, // 获取鼠标按下位置
    // 视角保存/恢复 API（供外部序列化 orbit 状态）
    orbitTargetRef: targetRef,
    orbitDistanceRef: distanceRef,
    orbitTargetDistanceRef: targetDistanceRef,
  };
}

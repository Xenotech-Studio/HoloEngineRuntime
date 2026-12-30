import { useEffect, useRef } from 'react';

export const DEFAULT_KEYBOARD_SPEED = 0.5;
const SPEED_STEP = 1.25;
const SHIFT_BOOST = 2;
// A nearby right press wins over modifier-first descent. After this delay a
// held modifier starts continuous movement, which cannot predict a later click.
const DESCENT_DELAY_MS = 180;
const MOVEMENT_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'BracketLeft', 'BracketRight', 'KeyQ', 'KeyE',
]);

function createNavigation() {
  const keys = new Set();
  const shifts = new Set();
  const descentKeys = new Set();
  let baseSpeed = DEFAULT_KEYBOARD_SPEED;
  let descentAt = Infinity;
  let rightDown = false;
  let rightMenuModifier = false;
  // A suppressed modifier must be released before it can start descending again.
  let descentSuppressed = false;
  return {
    keys,
    isMenuModifier(event) {
      return this.isMac ? event.metaKey : event.altKey && !event.ctrlKey;
    },
    setRightDown(value) {
      rightDown = value;
      rightMenuModifier = value && !this.isMac && descentKeys.size > 0;
      if (value && descentKeys.size) descentSuppressed = true;
    },
    hasRightMenuModifier() {
      return rightMenuModifier;
    },
    controls() {
      return {
        speed: (this.configuredSpeed ?? baseSpeed) * (shifts.size ? SHIFT_BOOST : 1),
        descending: !rightDown && !descentSuppressed && performance.now() >= descentAt,
        roll: Number(keys.has('KeyQ')) - Number(keys.has('KeyE')),
      };
    },
    keyDown(event, getSpeed, setSpeed) {
      if (this.isMac && event.key === 'Meta') {
        keys.clear(); // macOS may omit keyup for keys released while Command is held.
        if (descentKeys.size) descentSuppressed = true;
        if (rightDown) rightMenuModifier = true;
        return;
      }
      if (event.key === 'Alt' && !event.ctrlKey && !event.metaKey) {
        keys.clear();
        if (!event.repeat && !descentKeys.size) {
          descentAt = performance.now() + DESCENT_DELAY_MS;
          descentSuppressed = rightDown;
        }
        descentKeys.add(event.code);
        if (rightDown && !this.isMac) rightMenuModifier = true;
        if (!this.isMac) event.preventDefault();
        return;
      }
      if (event.key === 'Shift') {
        shifts.add(event.code);
        return;
      }
      if (event.metaKey || event.altKey || event.ctrlKey) {
        descentSuppressed = true;
        return;
      }
      const step = event.key === '+' || event.code === 'NumpadAdd' ? 1
        : event.key === '-' || event.code === 'NumpadSubtract' ? -1 : 0;
      if (step) {
        event.preventDefault();
        if (!event.repeat) {
          const configured = getSpeed?.();
          const current = Number.isFinite(configured) ? configured : baseSpeed;
          const next = Math.max(0.1, Math.min(10, current * SPEED_STEP ** step));
          if (setSpeed) setSpeed(next);
          else baseSpeed = next;
        }
        return;
      }
      if (MOVEMENT_KEYS.has(event.code)) {
        keys.add(event.code);
        event.preventDefault();
      }
    },
    keyUp(event) {
      keys.delete(event.code);
      shifts.delete(event.code);
      if (this.isMac && event.key === 'Meta') {
        keys.clear();
        if (!event.shiftKey) shifts.clear();
      }
      if (descentKeys.delete(event.code) && !descentKeys.size) {
        keys.clear();
        descentAt = Infinity;
        descentSuppressed = false;
      }
    },
    clear() {
      keys.clear();
      shifts.clear();
      descentKeys.clear();
      descentAt = Infinity;
      descentSuppressed = false;
      rightDown = false;
      rightMenuModifier = false;
    },
  };
}

export function useViewerNavigation(canvasRef, { enabled = true, getSpeed, setSpeed } = {}) {
  const navigationRef = useRef(null);
  if (!navigationRef.current) navigationRef.current = createNavigation();
  const navigation = navigationRef.current;
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !enabled) return;
    navigation.isMac = /^mac/i.test(navigator.userAgentData?.platform || navigator.platform);
    const down = event => navigation.keyDown(event, getSpeed, setSpeed);
    const up = event => navigation.keyUp(event);
    const clear = () => navigation.clear();
    canvas.addEventListener('keydown', down);
    canvas.addEventListener('blur', clear);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', clear);
    document.addEventListener('visibilitychange', clear);
    return () => {
      clear();
      canvas.removeEventListener('keydown', down);
      canvas.removeEventListener('blur', clear);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('blur', clear);
      document.removeEventListener('visibilitychange', clear);
    };
  }, [canvasRef, enabled, getSpeed, navigation, setSpeed]);
  return navigation;
}

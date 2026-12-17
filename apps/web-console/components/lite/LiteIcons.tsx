import type React from 'react';

type LiteSvgShape =
  | { readonly tag: 'path'; readonly d: string }
  | { readonly tag: 'circle'; readonly cx: number; readonly cy: number; readonly r: number }
  | { readonly tag: 'rect'; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly rx?: number };

const LITE_ICON_SHAPES = {
  sidebar: [
    { tag: 'rect', x: 3.5, y: 4.5, width: 17, height: 15, rx: 2 },
    { tag: 'path', d: 'M9 4.5v15' },
  ],
  plus: [
    { tag: 'path', d: 'M12 5v14' },
    { tag: 'path', d: 'M5 12h14' },
  ],
  search: [
    { tag: 'circle', cx: 10.5, cy: 10.5, r: 6.5 },
    { tag: 'path', d: 'M15.4 15.4L20 20' },
  ],
  close: [
    { tag: 'path', d: 'M6 6l12 12' },
    { tag: 'path', d: 'M18 6L6 18' },
  ],
  trash: [
    { tag: 'path', d: 'M4.5 7h15' },
    { tag: 'path', d: 'M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2' },
    { tag: 'path', d: 'M6.5 7l1 12a1 1 0 0 0 1 .9h7a1 1 0 0 0 1-.9l1-12' },
    { tag: 'path', d: 'M10 11v5' },
    { tag: 'path', d: 'M14 11v5' },
  ],
  bot: [
    { tag: 'rect', x: 4, y: 7, width: 16, height: 12, rx: 2.5 },
    { tag: 'path', d: 'M12 3.5V7' },
    { tag: 'circle', cx: 9.5, cy: 13, r: 1 },
    { tag: 'circle', cx: 14.5, cy: 13, r: 1 },
  ],
  chat: [
    { tag: 'path', d: 'M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3.5V16A2.5 2.5 0 0 1 5 13.5v-7Z' },
  ],
  sliders: [
    { tag: 'path', d: 'M4 7h4' },
    { tag: 'path', d: 'M12 7h8' },
    { tag: 'circle', cx: 10, cy: 7, r: 2 },
    { tag: 'path', d: 'M4 12h10' },
    { tag: 'path', d: 'M18 12h2' },
    { tag: 'circle', cx: 16, cy: 12, r: 2 },
    { tag: 'path', d: 'M4 17h3' },
    { tag: 'path', d: 'M11 17h9' },
    { tag: 'circle', cx: 9, cy: 17, r: 2 },
  ],
  settings: [
    { tag: 'path', d: 'M12 3.5l7.4 4.25v8.5L12 20.5l-7.4-4.25v-8.5L12 3.5Z' },
    { tag: 'circle', cx: 12, cy: 12, r: 2.8 },
  ],
  external: [
    { tag: 'path', d: 'M7 17L17 7' },
    { tag: 'path', d: 'M9 7h8v8' },
  ],
  sun: [
    { tag: 'circle', cx: 12, cy: 12, r: 3.8 },
    { tag: 'path', d: 'M12 3v2' },
    { tag: 'path', d: 'M12 19v2' },
    { tag: 'path', d: 'M3 12h2' },
    { tag: 'path', d: 'M19 12h2' },
    { tag: 'path', d: 'M5.6 5.6L7 7' },
    { tag: 'path', d: 'M17 17l1.4 1.4' },
    { tag: 'path', d: 'M18.4 5.6L17 7' },
    { tag: 'path', d: 'M7 17l-1.4 1.4' },
  ],
  moon: [
    { tag: 'path', d: 'M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10Z' },
  ],
  monitor: [
    { tag: 'rect', x: 3.5, y: 4.5, width: 17, height: 11.5, rx: 2 },
    { tag: 'path', d: 'M9 20h6' },
    { tag: 'path', d: 'M12 16v4' },
  ],
  globe: [
    { tag: 'circle', cx: 12, cy: 12, r: 8.5 },
    { tag: 'path', d: 'M3.5 12h17' },
    { tag: 'path', d: 'M12 3.5a12.5 12.5 0 0 1 0 17' },
    { tag: 'path', d: 'M12 3.5a12.5 12.5 0 0 0 0 17' },
  ],
  chevronDown: [
    { tag: 'path', d: 'M6.5 9.5L12 15l5.5-5.5' },
  ],
  chevronRight: [
    { tag: 'path', d: 'M9.5 6.5L15 12l-5.5 5.5' },
  ],
  chevronUp: [
    { tag: 'path', d: 'M6.5 14.5L12 9l5.5 5.5' },
  ],
  thinking: [
    { tag: 'path', d: 'M12 3.5L20.5 12 12 20.5 3.5 12 12 3.5Z' },
    { tag: 'circle', cx: 12, cy: 12, r: 2.2 },
  ],
  tool: [
    { tag: 'path', d: 'M8.5 7L4 12l4.5 5' },
    { tag: 'path', d: 'M15.5 7L20 12l-4.5 5' },
    { tag: 'path', d: 'M13.5 5.5l-3 13' },
  ],
  terminal: [
    { tag: 'rect', x: 3.5, y: 4.5, width: 17, height: 15, rx: 2 },
    { tag: 'path', d: 'M7.5 10l2.5 2.5L7.5 15' },
    { tag: 'path', d: 'M12.5 15h4' },
  ],
  copy: [
    { tag: 'rect', x: 9, y: 9, width: 11, height: 11, rx: 2 },
    { tag: 'path', d: 'M6 15H5.5A1.5 1.5 0 0 1 4 13.5v-8A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5V6' },
  ],
  check: [
    { tag: 'path', d: 'M5 12.5l4.5 4.5L19 7.5' },
  ],
  retry: [
    { tag: 'path', d: 'M19 12a7 7 0 1 1-2.05-4.95' },
    { tag: 'path', d: 'M19 4.5v4h-4' },
  ],
  history: [
    { tag: 'path', d: 'M12 7v5l3 2' },
    { tag: 'path', d: 'M4.5 12a7.5 7.5 0 1 0 2.2-5.3' },
    { tag: 'path', d: 'M4.5 4.5v3.5h3.5' },
  ],
  send: [
    { tag: 'path', d: 'M12 19V5' },
    { tag: 'path', d: 'M6.5 10.5L12 5l5.5 5.5' },
  ],
  stop: [
    { tag: 'rect', x: 6.5, y: 6.5, width: 11, height: 11, rx: 2 },
  ],
  image: [
    { tag: 'rect', x: 3.5, y: 5, width: 17, height: 14, rx: 2 },
    { tag: 'circle', cx: 8.5, cy: 9.5, r: 1.5 },
    { tag: 'path', d: 'M4 16.5l4.5-4.5 3.5 3.5 2.5-2.5 5.5 5.5' },
  ],
  paperclip: [
    { tag: 'path', d: 'M15.5 7.5l-6.8 6.8a2.2 2.2 0 1 0 3.1 3.1l7.1-7.1a3.8 3.8 0 0 0-5.4-5.4l-7.4 7.4a5.4 5.4 0 0 0 7.6 7.6l6.4-6.4' },
  ],
  model: [
    { tag: 'path', d: 'M12 4L4 8.2 12 12.4 20 8.2 12 4Z' },
    { tag: 'path', d: 'M4 12.2L12 16.4 20 12.2' },
    { tag: 'path', d: 'M4 16.2L12 20.4 20 16.2' },
  ],
  alert: [
    { tag: 'path', d: 'M12 4.2L20.4 18.8a1 1 0 0 1-.87 1.5H4.47a1 1 0 0 1-.87-1.5L12 4.2Z' },
    { tag: 'path', d: 'M12 10v4' },
    { tag: 'path', d: 'M12 17h.01' },
  ],
  shield: [
    { tag: 'path', d: 'M12 3.5L5.5 6.2v5.3c0 4.3 2.8 7.6 6.5 9 3.7-1.4 6.5-4.7 6.5-9V6.2L12 3.5Z' },
    { tag: 'path', d: 'M9.5 12.2l1.8 1.8 3.4-3.6' },
  ],
  arrowLeft: [
    { tag: 'path', d: 'M19 12H5' },
    { tag: 'path', d: 'M10.5 6.5L5 12l5.5 5.5' },
  ],
  arrowRight: [
    { tag: 'path', d: 'M5 12h14' },
    { tag: 'path', d: 'M13.5 6.5L19 12l-5.5 5.5' },
  ],
  waveform: [
    { tag: 'path', d: 'M4 10v4' },
    { tag: 'path', d: 'M8 7v10' },
    { tag: 'path', d: 'M12 4v16' },
    { tag: 'path', d: 'M16 7v10' },
    { tag: 'path', d: 'M20 10v4' },
  ],
} as const satisfies Record<string, readonly LiteSvgShape[]>;

export type LiteIconName = keyof typeof LITE_ICON_SHAPES;

export const LITE_ICON_NAMES = Object.keys(LITE_ICON_SHAPES) as readonly LiteIconName[];

export const LITE_ICON_DEFAULT_SIZE = 16;
export const LITE_ICON_DEFAULT_STROKE = 1.5;

export interface LiteIconProps {
  name: LiteIconName;
  size?: number;
  strokeWidth?: number;
  className?: string;
  label?: string;
}

function renderShape(shape: LiteSvgShape, index: number): React.ReactElement {
  if (shape.tag === 'circle') {
    return <circle key={index} cx={shape.cx} cy={shape.cy} r={shape.r} />;
  }
  if (shape.tag === 'rect') {
    return (
      <rect
        key={index}
        x={shape.x}
        y={shape.y}
        width={shape.width}
        height={shape.height}
        rx={shape.rx}
      />
    );
  }
  return <path key={index} d={shape.d} />;
}

function iconA11yProps(label?: string): { 'aria-hidden'?: true; 'aria-label'?: string; role?: 'img' } {
  if (!label) return { 'aria-hidden': true };
  return { 'aria-label': label, role: 'img' };
}

function iconClassName(className?: string): string {
  return className ? `lite-icon ${className}` : 'lite-icon';
}

/**
 * Thin-stroke geometric inline SVG icon set for the /lite editorial console.
 * Uses a uniform 24x24 coordinate grid, 1.5px stroke, and zero external icon packs.
 */
export function LiteIcon({
  name,
  size = LITE_ICON_DEFAULT_SIZE,
  strokeWidth = LITE_ICON_DEFAULT_STROKE,
  className,
  label,
}: LiteIconProps): React.ReactElement {
  const shapes = LITE_ICON_SHAPES[name];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={iconClassName(className)}
      {...iconA11yProps(label)}
    >
      {shapes.map(renderShape)}
    </svg>
  );
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const stylesDir = dirname(fileURLToPath(import.meta.url));
const webConsoleRoot = dirname(stylesDir);
const liteCss = readFileSync(join(stylesDir, 'lite.css'), 'utf8');
const globalsCss = readFileSync(join(webConsoleRoot, 'app/globals.css'), 'utf8');
const iconsSource = readFileSync(join(webConsoleRoot, 'components/lite/LiteIcons.tsx'), 'utf8');
const localRequire = createRequire(import.meta.url);

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Split comma-separated CSS selectors without splitting inside (...) or [...]. */
function splitSelectors(header: string): string[] {
  const out: string[] = [];
  let cur = '';
  let parens = 0;
  let brackets = 0;
  for (const ch of header) {
    if (ch === '(') parens += 1;
    else if (ch === ')') parens -= 1;
    else if (ch === '[') brackets += 1;
    else if (ch === ']') brackets -= 1;
    if (ch === ',' && parens === 0 && brackets === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Extract top-level and @media-nested CSS rule selectors (excluding @keyframes). */
function extractRuleSelectors(css: string): string[] {
  const clean = stripComments(css);
  const selectors: string[] = [];
  let buf = '';
  let depth = 0;
  let inKeyframes = false;
  let keyframesDepth = 0;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '{') {
      const header = buf.trim();
      buf = '';
      if (inKeyframes) {
        depth += 1;
        continue;
      }
      if (header.startsWith('@keyframes')) {
        inKeyframes = true;
        keyframesDepth = depth;
        depth += 1;
        continue;
      }
      if (header.startsWith('@media') || header.startsWith('@supports')) {
        depth += 1;
        continue;
      }
      if (header) selectors.push(header);
      depth += 1;
      continue;
    }
    if (ch === '}') {
      buf = '';
      depth -= 1;
      if (inKeyframes && depth === keyframesDepth) {
        inKeyframes = false;
      }
      continue;
    }
    if (depth === 0 || (!inKeyframes && ch !== ';')) {
      buf += ch;
    } else if (ch === ';') {
      buf = '';
    }
  }
  return selectors;
}

function loadIconsModule(): {
  LiteIcon: React.ComponentType<{
    name: string;
    size?: number;
    strokeWidth?: number;
    className?: string;
    label?: string;
  }>;
  LITE_ICON_NAMES: readonly string[];
  LITE_ICON_DEFAULT_SIZE: number;
  LITE_ICON_DEFAULT_STROKE: number;
} {
  const compiled = ts.transpileModule(iconsSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const req = (id: string) => localRequire(id);
  new Function('require', 'module', 'exports', compiled)(req, mod, mod.exports);
  return mod.exports as ReturnType<typeof loadIconsModule>;
}

test('[AC:lite-minimal-console#AC-2] lite.css defines light (#FBFBFA/#FFFFFF) and dark (#161615/#1D1D1B) warm monochrome paper tokens', () => {
  const darkMarker = "/* Dark Theme — Warm Charcoal Ink */";
  const darkAt = liteCss.indexOf(darkMarker);
  assert.notEqual(darkAt, -1, 'missing dark theme section');
  const lightSection = liteCss.slice(0, darkAt);
  const darkSection = liteCss.slice(darkAt);

  // Light warm monochrome paper palette
  assert.match(lightSection, /--lite-bg:\s*#FBFBFA\b/i);
  assert.match(lightSection, /--lite-surface:\s*#FFFFFF\b/i);
  assert.match(lightSection, /--lite-surface-muted:\s*#F7F6F3\b/i);
  assert.match(lightSection, /--lite-border:\s*#EAEAEA\b/i);
  assert.match(lightSection, /--lite-text:\s*#111111\b/i);
  assert.match(lightSection, /--lite-text-muted:\s*#787774\b/i);

  // Muted pastel semantic tokens
  assert.match(lightSection, /--lite-warn-bg:\s*#FBF3DB\b/i);
  assert.match(lightSection, /--lite-warn-text:\s*#956400\b/i);
  assert.match(lightSection, /--lite-danger-bg:\s*#FDEBEC\b/i);
  assert.match(lightSection, /--lite-danger-text:\s*#9F2F2D\b/i);
  assert.match(lightSection, /--lite-info-bg:\s*#E1F3FE\b/i);
  assert.match(lightSection, /--lite-ok-bg:\s*#EDF3EC\b/i);

  // Dark warm charcoal ink palette
  assert.match(darkSection, /\[data-theme='dark'\]\s+\.lite-root/);
  assert.match(darkSection, /--lite-bg:\s*#161615\b/i);
  assert.match(darkSection, /--lite-surface:\s*#1D1D1B\b/i);
  assert.match(darkSection, /--lite-border:\s*#2C2C29\b/i);
  assert.match(darkSection, /--lite-text:\s*#ECEBE8\b/i);

  // Pre-hydration OS dark fallback
  assert.match(darkSection, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.match(darkSection, /html:not\(\[data-theme\]\)\s+\.lite-root/);
});

test('[AC:lite-minimal-console#AC-2] lite.css bans glassmorphism, gradients, heavy shadows, banned fonts, and emojis', () => {
  const code = stripComments(liteCss);

  // No gradients of any kind
  assert.doesNotMatch(code, /(?:linear|radial|conic|repeating-linear|repeating-radial)-gradient\s*\(/i);

  // No blur() filters; every backdrop-filter declaration must be strictly none
  assert.doesNotMatch(code, /\bblur\s*\(/i);
  const backdropDecls = [...code.matchAll(/(?:-webkit-)?backdrop-filter\s*:\s*([^;]+);/gi)];
  assert.ok(backdropDecls.length > 0, 'expected explicit backdrop-filter: none shields');
  for (const match of backdropDecls) {
    assert.equal(match[1].trim(), 'none', `unexpected backdrop-filter value: ${match[1]}`);
  }

  // No heavy drop shadows: every box-shadow must be none or var(--lite-shadow-subtle)
  const shadowDecls = [...code.matchAll(/box-shadow\s*:\s*([^;]+);/gi)];
  assert.ok(shadowDecls.length > 0);
  for (const match of shadowDecls) {
    const val = match[1].trim();
    assert.ok(
      val === 'none' || val === 'var(--lite-shadow-subtle)',
      `disallowed box-shadow value: ${val}`
    );
  }
  const subtleToken = code.match(/--lite-shadow-subtle\s*:\s*([^;]+);/);
  assert.ok(subtleToken, 'missing --lite-shadow-subtle token');
  const alphaMatch = subtleToken[1].match(/rgba\([^)]*,\s*([0-9.]+)\s*\)/);
  assert.ok(alphaMatch && Number(alphaMatch[1]) <= 0.05, 'subtle shadow opacity must be <= 0.05');

  // No generic banned fonts (Inter, Roboto, Open Sans) or pure black body text
  assert.doesNotMatch(code, /\b(?:Inter|Roboto|Open Sans)\b/i);
  assert.doesNotMatch(code, /--lite-text:\s*#000(?:000)?\b/i);

  // No emojis in CSS or icons
  assert.doesNotMatch(liteCss, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(iconsSource, /\p{Extended_Pictographic}/u);
});

test('[AC:lite-minimal-console#AC-2] lite.css isolates .lite-* namespace, shields against skins/glass, and leaves globals.css untouched', () => {
  const code = stripComments(liteCss);

  // globals.css still ends its @import chain with glass.css (zero impact on /)
  const imports = [...globalsCss.matchAll(/@import\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.equal(imports.at(-1), '../styles/glass.css');
  assert.ok(!imports.some((imp) => imp.includes('lite.css')), 'lite.css should not be globally imported in globals.css');

  // Every selector outside @keyframes/@media headers must reference .lite-root or .lite-
  const selectorHeaders = extractRuleSelectors(code);
  assert.ok(selectorHeaders.length > 40, 'expected substantial lite stylesheet rule coverage');
  for (const header of selectorHeaders) {
    for (const selector of splitSelectors(header)) {
      assert.match(
        selector,
        /\.lite-root|\.lite-/,
        `unscoped selector leaked outside .lite-* namespace: ${selector}`
      );
    }
  }

  // Skin and RootLayout [role="dialog"] glass shields
  assert.match(code, /--glass-filter:\s*none/);
  assert.match(code, /--glass-fill:\s*var\(--lite-surface\)/);
  assert.match(code, /html\[data-skin\]\s+body\.lab-root\s+\.lite-root\s+\[role='dialog'\]/);
  assert.match(code, /html\[data-skin\]\s+body\.lab-root\s+\.lite-root\s+:is\(input,\s*textarea,\s*select\)/);
  assert.match(code, /html\[data-skin\]\s+body\.lab-root\s+\.lite-root\s+:focus-visible/);
});

test('[AC:lite-minimal-console#AC-2] lite.css supports mobile (<768px) slide-over drawer and prefers-reduced-motion', () => {
  const mobileIdx = liteCss.indexOf('@media (max-width: 767px)');
  assert.notEqual(mobileIdx, -1, 'missing mobile breakpoint @media (max-width: 767px)');
  const reducedIdx = liteCss.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.notEqual(reducedIdx, -1, 'missing @media (prefers-reduced-motion: reduce)');

  const mobileBlock = liteCss.slice(mobileIdx, reducedIdx);
  assert.match(mobileBlock, /\.lite-sidebar\s*\{[\s\S]*?position:\s*fixed/);
  assert.match(mobileBlock, /translateX\(-100%\)/);
  assert.match(mobileBlock, /\.lite-sidebar--open[\s\S]*?translateX\(0\)/);
  assert.match(mobileBlock, /\.lite-backdrop--open[\s\S]*?background:\s*var\(--lite-scrim\)/);
  assert.match(mobileBlock, /\.lite-starters\s*\{[\s\S]*?grid-template-columns:\s*1fr/);

  const reducedBlock = liteCss.slice(reducedIdx);
  assert.match(reducedBlock, /animation-duration:\s*0\.01ms\s*!important/);
  assert.match(reducedBlock, /transition-duration:\s*0\.01ms\s*!important/);
  assert.match(reducedBlock, /animation:\s*none/);
});

test('[AC:lite-minimal-console#AC-2] lite.css defines core editorial surfaces including prose, disclosures, composer, and warm-yellow approval strip', () => {
  const requiredClasses = [
    '.lite-shell',
    '.lite-sidebar',
    '.lite-header',
    '.lite-popover',
    '.lite-segmented',
    '.lite-welcome__title',
    '.lite-starters',
    '.lite-feed__inner',
    '.lite-turn--user',
    '.lite-turn--assistant',
    '.lite-prose',
    '.lite-prose .chat-md-code',
    '.lite-prose .chat-md-table',
    '.lite-thinking',
    '.lite-tool',
    '.lite-approval',
    '.lite-composer',
    '.lite-model-picker',
    '.lite-a2ui',
  ];
  for (const cls of requiredClasses) {
    assert.ok(liteCss.includes(cls), `missing required design-system selector: ${cls}`);
  }

  // Editorial serif welcome title & warm-yellow semantic approval strip
  const welcomeTitleBlock = liteCss.slice(liteCss.indexOf('.lite-root .lite-welcome__title'));
  assert.match(welcomeTitleBlock.slice(0, 320), /font-family:\s*var\(--lite-font-serif\)/);

  const approvalBlock = liteCss.slice(liteCss.indexOf('.lite-root .lite-approval {'));
  assert.match(approvalBlock.slice(0, 420), /background:\s*var\(--lite-warn-bg\)/);
  assert.match(approvalBlock.slice(0, 420), /border-left:\s*3px solid var\(--lite-warn-text\)/);
  assert.match(approvalBlock.slice(0, 420), /border:\s*1px solid var\(--lite-warn-border\)/);
});

test('[AC:lite-minimal-console#AC-2] [AC:lite-minimal-console#AC-7] brand badge and comparison switch keep readable monochrome contrast', () => {
  const badge = liteCss.slice(liteCss.indexOf('.lite-root .lite-brand__badge'));
  assert.match(badge.slice(0, 420), /border:\s*1px solid var\(--lite-border-strong\)/);
  assert.match(badge.slice(0, 420), /color:\s*var\(--lite-text-secondary\)/);
  assert.doesNotMatch(badge.slice(0, 420), /color:\s*var\(--lite-text-muted\)/);

  const sw = liteCss.slice(liteCss.indexOf('.lite-root .lite-console-switch {'));
  const hoverAt = sw.indexOf('.lite-root .lite-console-switch:hover');
  const base = sw.slice(0, hoverAt);
  const hover = sw.slice(hoverAt, hoverAt + 360);
  assert.match(base, /border:\s*1px solid var\(--lite-border-strong\)/);
  assert.match(base, /color:\s*var\(--lite-text\)/);
  assert.match(hover, /background:\s*var\(--lite-surface-active\)/);
  assert.match(hover, /border-color:\s*var\(--lite-text-secondary\)/);
  assert.doesNotMatch(stripComments(sw.slice(0, 700)), /(?:linear|radial|conic)-gradient\s*\(/i);
});

test('[AC:lite-minimal-console#AC-2] LiteIcons renders thin-stroke geometric inline SVGs without third-party icon libraries', () => {
  // No generic third-party icon libraries imported
  assert.doesNotMatch(iconsSource, /lucide-react|react-icons|@heroicons|feather-icons/i);

  const { LiteIcon, LITE_ICON_NAMES, LITE_ICON_DEFAULT_SIZE, LITE_ICON_DEFAULT_STROKE } = loadIconsModule();
  assert.equal(LITE_ICON_DEFAULT_SIZE, 16);
  assert.equal(LITE_ICON_DEFAULT_STROKE, 1.5);
  assert.ok(LITE_ICON_NAMES.length >= 25, `expected rich geometric icon set, got ${LITE_ICON_NAMES.length}`);

  const requiredIcons = [
    'sidebar',
    'plus',
    'search',
    'close',
    'trash',
    'bot',
    'chat',
    'sliders',
    'settings',
    'external',
    'sun',
    'moon',
    'monitor',
    'globe',
    'chevronDown',
    'chevronRight',
    'thinking',
    'tool',
    'copy',
    'check',
    'retry',
    'send',
    'stop',
    'image',
    'model',
    'alert',
    'shield',
  ];
  for (const name of requiredIcons) {
    assert.ok(LITE_ICON_NAMES.includes(name), `missing required icon: ${name}`);
  }

  // Every icon renders valid thin-stroke geometric SVG markup
  for (const name of LITE_ICON_NAMES) {
    const html = renderToStaticMarkup(React.createElement(LiteIcon, { name }));
    assert.match(html, /^<svg\b[^>]*>.*<\/svg>$/, `icon ${name} did not render clean <svg>`);
    assert.match(html, /viewBox="0 0 24 24"/);
    assert.match(html, /width="16"/);
    assert.match(html, /height="16"/);
    assert.match(html, /fill="none"/);
    assert.match(html, /stroke="currentColor"/);
    assert.match(html, /stroke-width="1\.5"/);
    assert.match(html, /stroke-linecap="round"/);
    assert.match(html, /stroke-linejoin="round"/);
    assert.match(html, /class="lite-icon"/);
    assert.match(html, /aria-hidden="true"/);
    assert.doesNotMatch(html, /role="img"/);
    assert.match(html, /<(?:path|circle|rect)\b/, `icon ${name} must contain geometric primitives`);
  }

  // Labeled icon switches from decorative aria-hidden to accessible role="img"
  const labeled = renderToStaticMarkup(
    React.createElement(LiteIcon, {
      name: 'alert',
      size: 20,
      strokeWidth: 1.75,
      className: 'lite-approval__icon',
      label: 'Confirmation needed',
    })
  );
  assert.match(labeled, /width="20"/);
  assert.match(labeled, /height="20"/);
  assert.match(labeled, /stroke-width="1\.75"/);
  assert.match(labeled, /class="lite-icon lite-approval__icon"/);
  assert.match(labeled, /role="img"/);
  assert.match(labeled, /aria-label="Confirmation needed"/);
  assert.doesNotMatch(labeled, /aria-hidden="true"/);
});

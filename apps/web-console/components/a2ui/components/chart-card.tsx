'use client';

/**
 * Zero-dependency SVG ChartCard (bar / line / pie). Geometry helpers stay pure
 * so single-point, zero, and equal-value series never produce NaN coordinates.
 */

import type { I18nContextValue } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { isDynamicRef } from '../bindings';
import type { ComponentRenderer, RenderProps } from '../registry';

type TFn = I18nContextValue['t'];
export type ChartKind = 'bar' | 'line' | 'pie';

export interface ChartPoint {
  label: string;
  value: number;
  color?: string;
}

export interface ChartScale {
  min: number;
  max: number;
  span: number;
}

export interface BarGeom {
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  valueText: string;
  color: string;
  labelX: number;
  valueX: number;
  valueY: number;
}

export type LineLabelAnchor = 'start' | 'middle' | 'end';

export interface LineGeom {
  x: number;
  y: number;
  label: string;
  valueText: string;
  showLabel: boolean;
  labelAnchor: LineLabelAnchor;
}

export interface PieSlice {
  label: string;
  value: number;
  color: string;
  start: number;
  end: number;
  fraction: number;
}

interface ChartView {
  kind: ChartKind;
  title: string;
  showTitle: boolean;
  subtitle: string;
  unit: string;
  points: ChartPoint[];
  ariaLabel: string;
  totalLabel: string;
  emptyText: string;
}

export const CHART_LAYOUT = {
  barLeft: 16,
  barPlotWidth: 328,
  barTop: 22,
  barHeight: 110,
  barGap: 8,
  lineLeft: 28,
  lineWidth: 300,
  lineTop: 20,
  lineHeight: 120,
  pieCx: 92,
  pieCy: 92,
  pieR: 68
};

const CHART_PALETTE = ['#6ea8fe', '#75d7a1', '#f0b45a', '#f08a8a', '#c4a1ff', '#7fd3e8', '#f2a36b', '#b7c0d4'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function jsonCell(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function renderCell(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return jsonCell(value);
}

function finiteOrUndefined(value: number): number | undefined {
  return Number.isFinite(value) ? value : undefined;
}

function numberFromString(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return finiteOrUndefined(Number(trimmed));
}

export function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return finiteOrUndefined(value);
  if (typeof value === 'string') return numberFromString(value);
  return undefined;
}

export function chartKind(raw: string): ChartKind {
  if (raw === 'line' || raw === 'pie') return raw;
  return 'bar';
}

export function chartSpan(min: number, max: number): number {
  const span = max - min;
  return span === 0 ? 1 : span;
}

export function fmt(value: number): string {
  if (!Number.isFinite(value)) return '0.00';
  return value.toFixed(2);
}

export function formatChartNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Math.abs(value) >= 1e15) return value.toExponential(2);
  return String(Math.round(value * 100) / 100);
}

export function formatChartValue(value: number, unit: string): string {
  const text = formatChartNumber(value);
  if (!unit) return text;
  return `${text} ${unit}`;
}

export function seriesColor(index: number, color: string | undefined): string {
  if (color) return color;
  return CHART_PALETTE[index % CHART_PALETTE.length] ?? CHART_PALETTE[0] ?? '#6ea8fe';
}

const SAFE_CHART_COLOR =
  /^(#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\(\s*\d{1,3}%?(?:\s*,\s*\d{1,3}%?){2}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|var\(--[a-zA-Z0-9_-]+\)|[a-zA-Z]{3,24})$/;

export function sanitizeChartColor(value: unknown): string | undefined {
  const text = stringField(value).trim();
  return SAFE_CHART_COLOR.test(text) ? text : undefined;
}

function optionalColor(value: unknown): string | undefined {
  return sanitizeChartColor(value);
}

function textOf(value: unknown, index: number): string {
  const text = renderCell(value);
  if (text) return text;
  return String(index + 1);
}

function recordValue(item: Record<string, unknown>, yKey: string): unknown {
  if (yKey && yKey in item) return item[yKey];
  return item.value ?? item.y ?? item.count;
}

function recordLabel(item: Record<string, unknown>, xKey: string): unknown {
  if (xKey && xKey in item) return item[xKey];
  return item.label ?? item.name ?? item.x;
}

function pointFromScalar(item: unknown, index: number): ChartPoint | undefined {
  const value = readNumber(item);
  if (value === undefined) return undefined;
  return { label: String(index + 1), value };
}

function pairValue(item: unknown[]): unknown {
  return item.length > 1 ? item[1] : item[0];
}

function pairLabel(item: unknown[], index: number): string {
  if (item.length <= 1) return String(index + 1);
  return textOf(item[0], index);
}

function pointFromPair(item: unknown[], index: number, evalProp: EvalProp): ChartPoint | undefined {
  const resolved = item.map((cell) => evalProp(cell));
  const value = readNumber(pairValue(resolved));
  if (value === undefined) return undefined;
  return { label: pairLabel(resolved, index), value };
}

function pointFromRecord(
  item: Record<string, unknown>,
  index: number,
  xKey: string,
  yKey: string,
  evalProp: EvalProp
): ChartPoint | undefined {
  const value = readNumber(evalProp(recordValue(item, yKey)));
  if (value === undefined) return undefined;
  const label = textOf(evalProp(recordLabel(item, xKey)), index);
  return { label, value, color: optionalColor(evalProp(item.color)) };
}

type EvalProp = (value: unknown) => unknown;
const identityEval: EvalProp = (value) => value;

function pointFromResolvedShape(
  item: unknown,
  index: number,
  xKey: string,
  yKey: string,
  fieldEval: EvalProp
): ChartPoint | undefined {
  if (Array.isArray(item)) return pointFromPair(item, index, fieldEval);
  if (isRecord(item)) return pointFromRecord(item, index, xKey, yKey, fieldEval);
  return pointFromScalar(item, index);
}

function pointFromItem(
  rawItem: unknown,
  index: number,
  xKey: string,
  yKey: string,
  evalProp: EvalProp
): ChartPoint | undefined {
  if (isDynamicRef(rawItem)) {
    return pointFromResolvedShape(evalProp(rawItem), index, xKey, yKey, identityEval);
  }
  return pointFromResolvedShape(rawItem, index, xKey, yKey, evalProp);
}

function collectSeriesPoints(
  list: unknown[],
  xKey: string,
  yKey: string,
  evalProp: EvalProp
): ChartPoint[] {
  const points: ChartPoint[] = [];
  for (const item of list) {
    const point = pointFromItem(item, points.length, xKey, yKey, evalProp);
    if (point) points.push(point);
  }
  return points;
}

export function normalizeSeries(
  raw: unknown,
  xKey: string,
  yKey: string,
  evalProp?: EvalProp
): ChartPoint[] {
  const evaluate = evalProp ?? identityEval;
  if (isDynamicRef(raw)) {
    const bound = evaluate(raw);
    return Array.isArray(bound) ? collectSeriesPoints(bound, xKey, yKey, identityEval) : [];
  }
  return Array.isArray(raw) ? collectSeriesPoints(raw, xKey, yKey, evaluate) : [];
}

export function positiveValue(value: number): number {
  return value > 0 ? value : 0;
}

export function positiveTotal(points: ChartPoint[]): number {
  return points.reduce((sum, point) => sum + positiveValue(point.value), 0);
}

export function chartHasValues(kind: ChartKind, points: ChartPoint[]): boolean {
  if (!points.length) return false;
  if (kind !== 'pie') return true;
  return positiveTotal(points) > 0;
}

export function barExtent(values: number[]): ChartScale {
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  return { min, max, span: chartSpan(min, max) };
}

function scaleRatio(value: number, scale: ChartScale): number {
  if (scale.max <= scale.min) return 0;
  if (Number.isFinite(scale.span)) return (value - scale.min) / scale.span;
  return (value / 2 - scale.min / 2) / (scale.max / 2 - scale.min / 2);
}

export function axisY(value: number, scale: ChartScale): number {
  const bottom = CHART_LAYOUT.barTop + CHART_LAYOUT.barHeight;
  return bottom - scaleRatio(value, scale) * CHART_LAYOUT.barHeight;
}

function zeroBarHeight(value: number): number {
  return value === 0 ? 1 : 0;
}

export function barBox(value: number, scale: ChartScale): { y: number; height: number } {
  const zeroY = axisY(0, scale);
  const valueY = axisY(value, scale);
  return {
    y: Math.min(zeroY, valueY),
    height: Math.max(Math.abs(valueY - zeroY), zeroBarHeight(value))
  };
}

export function barGapFor(count: number): number {
  if (count <= 1 || CHART_LAYOUT.barPlotWidth / count <= 2) return 0;
  const maxGap = (CHART_LAYOUT.barPlotWidth * 0.35) / (count - 1);
  return Math.min(CHART_LAYOUT.barGap, maxGap);
}

export function barWidth(count: number): number {
  if (count <= 0) return CHART_LAYOUT.barPlotWidth;
  const gaps = barGapFor(count) * (count - 1);
  return (CHART_LAYOUT.barPlotWidth - gaps) / count;
}

export function barSlot(index: number, count: number): { x: number; width: number } {
  const width = barWidth(count);
  const gap = barGapFor(count);
  return { x: CHART_LAYOUT.barLeft + index * (width + gap), width };
}

export function valueLabelY(y: number, height: number, value: number): number {
  if (value < 0) return y + height + 12;
  return y - 6;
}

function barGeom(point: ChartPoint, index: number, count: number, scale: ChartScale, unit: string): BarGeom {
  const slot = barSlot(index, count);
  const box = barBox(point.value, scale);
  return {
    x: slot.x,
    y: box.y,
    width: slot.width,
    height: box.height,
    label: point.label,
    valueText: formatChartValue(point.value, unit),
    color: seriesColor(index, point.color),
    labelX: slot.x + slot.width / 2,
    valueX: slot.x + slot.width / 2,
    valueY: valueLabelY(box.y, box.height, point.value)
  };
}

export function layoutBars(points: ChartPoint[], unit = ''): BarGeom[] {
  if (!points.length) return [];
  const scale = barExtent(points.map((point) => point.value));
  return points.map((point, index) => barGeom(point, index, points.length, scale, unit));
}

export function lineExtent(values: number[]): ChartScale {
  const min = Math.min(...values);
  const max = Math.max(...values);
  return { min, max, span: chartSpan(min, max) };
}

export function lineX(index: number, count: number): number {
  if (count <= 1) return CHART_LAYOUT.lineLeft + CHART_LAYOUT.lineWidth / 2;
  return CHART_LAYOUT.lineLeft + (index / (count - 1)) * CHART_LAYOUT.lineWidth;
}

export function lineY(value: number, scale: ChartScale): number {
  const ratio = scaleRatio(value, scale);
  return CHART_LAYOUT.lineTop + (1 - ratio) * CHART_LAYOUT.lineHeight;
}

export function showLineLabel(index: number, count: number): boolean {
  if (count <= 6) return true;
  if (index === 0) return true;
  return index === count - 1;
}

const LINE_VIEW_W = 360;
const LINE_LABEL_PAD = 4;
const LINE_LABEL_MIN_Y = 14;
const LINE_LABEL_MAX_Y = 172;

export function lineLabelAnchor(index: number, count: number): LineLabelAnchor {
  if (count <= 1) return 'middle';
  if (index <= 0) return 'start';
  if (index >= count - 1) return 'end';
  return 'middle';
}

export function lineLabelX(x: number): number {
  if (!Number.isFinite(x)) return LINE_LABEL_PAD;
  return Math.min(LINE_VIEW_W - LINE_LABEL_PAD, Math.max(LINE_LABEL_PAD, x));
}

export function lineLabelY(y: number): number {
  if (!Number.isFinite(y)) return LINE_LABEL_MIN_Y;
  return Math.min(LINE_LABEL_MAX_Y, Math.max(LINE_LABEL_MIN_Y, y - 10));
}

function lineGeom(point: ChartPoint, index: number, count: number, scale: ChartScale, unit: string): LineGeom {
  return {
    x: lineX(index, count),
    y: lineY(point.value, scale),
    label: point.label,
    valueText: formatChartValue(point.value, unit),
    showLabel: showLineLabel(index, count),
    labelAnchor: lineLabelAnchor(index, count)
  };
}

export function layoutLine(points: ChartPoint[], unit = ''): LineGeom[] {
  if (!points.length) return [];
  const scale = lineExtent(points.map((point) => point.value));
  return points.map((point, index) => lineGeom(point, index, points.length, scale, unit));
}

export function linePointsAttr(points: LineGeom[]): string {
  return points.map((point) => `${fmt(point.x)},${fmt(point.y)}`).join(' ');
}

export function shareOf(value: number, total: number): number {
  if (total <= 0) return 0;
  return positiveValue(value) / total;
}

export function percentText(fraction: number): string {
  if (!Number.isFinite(fraction)) return '0%';
  return `${Math.round(fraction * 100)}%`;
}

export function polar(cx: number, cy: number, radius: number, angle: number): { x: number; y: number } {
  return { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
}

export function pieSlicePath(cx: number, cy: number, radius: number, start: number, end: number): string {
  const startPt = polar(cx, cy, radius, start);
  const endPt = polar(cx, cy, radius, end);
  const large = end - start > Math.PI ? 1 : 0;
  return `M ${fmt(cx)} ${fmt(cy)} L ${fmt(startPt.x)} ${fmt(startPt.y)} A ${fmt(radius)} ${fmt(radius)} 0 ${large} 1 ${fmt(endPt.x)} ${fmt(endPt.y)} Z`;
}

export function pieIsCircle(fraction: number): boolean {
  return fraction >= 0.9999;
}

function maxPositivePoint(points: ChartPoint[]): number {
  let max = 0;
  for (const point of points) {
    const val = positiveValue(point.value);
    if (val > max) max = val;
  }
  return max;
}

function scaledPositiveSum(points: ChartPoint[], scale: number): number {
  if (scale <= 0) return 0;
  return points.reduce((sum, point) => sum + positiveValue(point.value) / scale, 0);
}

export function pieTotalText(points: ChartPoint[], unit: string): string {
  const raw = positiveTotal(points);
  if (Number.isFinite(raw)) return formatChartValue(raw, unit);
  const max = maxPositivePoint(points);
  const exp = Math.floor(Math.log10(max));
  const mantissa = scaledPositiveSum(points, max) * (max / 10 ** exp);
  const shift = Math.floor(Math.log10(mantissa));
  const text = `${(mantissa / 10 ** shift).toFixed(2)}e+${exp + shift}`;
  return unit ? `${text} ${unit}` : text;
}

function pieShareAt(point: ChartPoint, rawTotal: number, maxPos: number, scaledTotal: number): number {
  if (Number.isFinite(rawTotal)) return shareOf(point.value, rawTotal);
  if (maxPos <= 0) return 0;
  return shareOf(positiveValue(point.value) / maxPos, scaledTotal);
}

function pushSlice(
  slices: PieSlice[],
  point: ChartPoint,
  index: number,
  fraction: number,
  cursor: number
): number {
  const end = cursor + fraction * Math.PI * 2;
  slices.push({
    label: point.label,
    value: point.value,
    color: seriesColor(index, point.color),
    start: cursor,
    end,
    fraction
  });
  return end;
}

export function layoutPie(points: ChartPoint[]): PieSlice[] {
  const rawTotal = positiveTotal(points);
  const maxPos = Number.isFinite(rawTotal) ? 0 : maxPositivePoint(points);
  const scaledTotal = maxPos > 0 ? scaledPositiveSum(points, maxPos) : 0;
  const slices: PieSlice[] = [];
  let cursor = -Math.PI / 2;
  for (const point of points) {
    const fraction = pieShareAt(point, rawTotal, maxPos, scaledTotal);
    cursor = pushSlice(slices, point, slices.length, fraction, cursor);
  }
  return slices;
}

function kindText(kind: ChartKind, t: TFn): string {
  if (kind === 'line') return t('play.a2ui.chartKindLine');
  if (kind === 'pie') return t('play.a2ui.chartKindPie');
  return t('play.a2ui.chartKindBar');
}

function chartSpec(props: RenderProps) {
  const { component, evalText } = props;
  return {
    kind: chartKind(evalText(component.kind)),
    title: evalText(component.title),
    subtitle: evalText(component.subtitle),
    unit: evalText(component.unit),
    xKey: evalText(component.xKey),
    yKey: evalText(component.yKey),
    data: component.data
  };
}

function readChart(props: RenderProps, t: TFn): ChartView {
  const spec = chartSpec(props);
  const title = spec.title || t('play.a2ui.chartUntitled');
  return {
    kind: spec.kind,
    title,
    showTitle: spec.title.length > 0,
    subtitle: spec.subtitle,
    unit: spec.unit,
    points: normalizeSeries(spec.data, spec.xKey, spec.yKey, props.evalProp),
    ariaLabel: t('play.a2ui.chartAria', { kind: kindText(spec.kind, t), title }),
    totalLabel: t('play.a2ui.chartTotal'),
    emptyText: t('play.a2ui.chartEmpty')
  };
}

function ChartHeading({ view }: { view: ChartView }) {
  return (
    <figcaption className="a2ui-chart-card__caption">
      <ChartTitle view={view} />
      <ChartSubtitle text={view.subtitle} />
    </figcaption>
  );
}

function ChartTitle({ view }: { view: ChartView }) {
  if (!view.showTitle) return null;
  return <strong className="a2ui-chart-card__title">{view.title}</strong>;
}

function ChartSubtitle({ text }: { text: string }) {
  if (!text) return null;
  return <span className="a2ui-chart-card__subtitle">{text}</span>;
}

function ChartEmpty({ view }: { view: ChartView }) {
  return (
    <figure className="a2ui-chart-card">
      <ChartHeading view={view} />
      <p className="a2ui-chart-empty" role="status">{view.emptyText}</p>
    </figure>
  );
}

function BarAxis({ points }: { points: ChartPoint[] }) {
  const y = axisY(0, barExtent(points.map((point) => point.value)));
  return (
    <line
      className="a2ui-chart__axis"
      x1={CHART_LAYOUT.barLeft}
      x2={CHART_LAYOUT.barLeft + CHART_LAYOUT.barPlotWidth}
      y1={fmt(y)}
      y2={fmt(y)}
    />
  );
}

const MIN_BAR_WIDTH = 0.01;

function clampBarX(x: number, maxRight: number, minWidth: number): number {
  const floored = Math.floor(x * 100) / 100;
  return Math.max(CHART_LAYOUT.barLeft, Math.min(maxRight - minWidth, floored));
}

function fmtBarRect(x: number, width: number): { x: string; width: string } {
  const maxRight = CHART_LAYOUT.barLeft + CHART_LAYOUT.barPlotWidth;
  const minWidth = width > 0 ? MIN_BAR_WIDTH : 0;
  const xClamped = clampBarX(x, maxRight, minWidth);
  const maxWidth = Math.max(minWidth, Math.round((maxRight - xClamped) * 100) / 100);
  const wClamped = Math.max(minWidth, Math.min(Math.round(width * 100) / 100, maxWidth));
  return { x: fmt(xClamped), width: fmt(wClamped) };
}

function BarShape({ bar }: { bar: BarGeom }) {
  const rect = fmtBarRect(bar.x, bar.width);
  return (
    <g className="a2ui-chart__bar">
      <title>{`${bar.label} ${bar.valueText}`}</title>
      <rect x={rect.x} y={fmt(bar.y)} width={rect.width} height={fmt(bar.height)} fill={bar.color} rx="3" />
      <text className="a2ui-chart__value" x={fmt(bar.valueX)} y={fmt(bar.valueY)} textAnchor="middle">{bar.valueText}</text>
      <text className="a2ui-chart__label" x={fmt(bar.labelX)} y="168" textAnchor="middle">{bar.label}</text>
    </g>
  );
}

function BarSvg({ view }: { view: ChartView }) {
  const bars = layoutBars(view.points, view.unit);
  return (
    <svg className="a2ui-chart a2ui-chart--bar" role="img" aria-label={view.ariaLabel} viewBox="0 0 360 180">
      <BarAxis points={view.points} />
      {bars.map((bar, index) => (
        <BarShape key={`${bar.label}-${index}`} bar={bar} />
      ))}
    </svg>
  );
}

function LineDotLabel({ point }: { point: LineGeom }) {
  if (!point.showLabel) return null;
  return (
    <text className="a2ui-chart__label" x={fmt(lineLabelX(point.x))} y={fmt(lineLabelY(point.y))} textAnchor={point.labelAnchor}>
      {point.label} {point.valueText}
    </text>
  );
}

function LineDot({ point }: { point: LineGeom }) {
  return (
    <g className="a2ui-chart__dot">
      <circle cx={fmt(point.x)} cy={fmt(point.y)} r="3.5" />
      <LineDotLabel point={point} />
    </g>
  );
}

function LineSvg({ view }: { view: ChartView }) {
  const points = layoutLine(view.points, view.unit);
  return (
    <svg className="a2ui-chart a2ui-chart--line" role="img" aria-label={view.ariaLabel} viewBox="0 0 360 180">
      <polyline className="a2ui-chart__line" points={linePointsAttr(points)} fill="none" />
      {points.map((point, index) => (
        <LineDot key={`${point.label}-${index}`} point={point} />
      ))}
    </svg>
  );
}

function PieCircle({ color }: { color: string }) {
  return <circle className="a2ui-chart__slice" cx={CHART_LAYOUT.pieCx} cy={CHART_LAYOUT.pieCy} r={CHART_LAYOUT.pieR} fill={color} />;
}

function PieArc({ slice }: { slice: PieSlice }) {
  return (
    <path
      className="a2ui-chart__slice"
      d={pieSlicePath(CHART_LAYOUT.pieCx, CHART_LAYOUT.pieCy, CHART_LAYOUT.pieR, slice.start, slice.end)}
      fill={slice.color}
    />
  );
}

function PieShape({ slice }: { slice: PieSlice }) {
  if (slice.fraction <= 0) return null;
  if (pieIsCircle(slice.fraction)) return <PieCircle color={slice.color} />;
  return <PieArc slice={slice} />;
}

function PieSvg({ view }: { view: ChartView }) {
  const slices = layoutPie(view.points);
  return (
    <svg className="a2ui-chart a2ui-chart--pie" role="img" aria-label={view.ariaLabel} viewBox="0 0 360 200">
      {slices.map((slice, index) => (
        <PieShape key={`${slice.label}-${index}`} slice={slice} />
      ))}
    </svg>
  );
}

function ChartSvg({ view }: { view: ChartView }) {
  if (view.kind === 'line') return <LineSvg view={view} />;
  if (view.kind === 'pie') return <PieSvg view={view} />;
  return <BarSvg view={view} />;
}

function PieLegend({ view }: { view: ChartView }) {
  const slices = layoutPie(view.points);
  return (
    <div className="a2ui-chart-legend-wrap">
      <ul className="a2ui-chart-legend">
        {slices.map((slice, index) => (
          <li key={`${slice.label}-${index}`}>
            <span className="a2ui-chart-legend__swatch" style={{ background: slice.color }} />
            <span className="a2ui-chart-legend__label">{slice.label}</span>
            <span className="a2ui-chart-legend__pct">{percentText(slice.fraction)}</span>
          </li>
        ))}
      </ul>
      <p className="a2ui-chart-total">{view.totalLabel} {pieTotalText(view.points, view.unit)}</p>
    </div>
  );
}

function ChartLegend({ view }: { view: ChartView }) {
  if (view.kind !== 'pie') return null;
  return <PieLegend view={view} />;
}

function ChartFigure({ view }: { view: ChartView }) {
  return (
    <figure className={`a2ui-chart-card a2ui-chart-card--${view.kind}`}>
      <ChartHeading view={view} />
      <div className={`a2ui-chart-body a2ui-chart-body--${view.kind}`}>
        <div className="a2ui-chart-wrap">
          <ChartSvg view={view} />
        </div>
        <ChartLegend view={view} />
      </div>
    </figure>
  );
}

export const ChartCard: ComponentRenderer = (props) => {
  const { t } = useI18n();
  const view = readChart(props, t);
  if (!chartHasValues(view.kind, view.points)) return <ChartEmpty view={view} />;
  return <ChartFigure view={view} />;
};

export const Chart: ComponentRenderer = ChartCard;

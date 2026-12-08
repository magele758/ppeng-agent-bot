'use client';

/**
 * Native semantic Table for A2UI. Columns and rows accept literals or `{ path }`.
 */

import type { I18nContextValue } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { isDynamicRef } from '../bindings';
import type { ComponentRenderer, RenderProps } from '../registry';

type TFn = I18nContextValue['t'];
type DispatchAction = (name: string, context?: Record<string, unknown>, label?: string) => void;
type EvalProp = (value: unknown) => unknown;

const identityEval: EvalProp = (value) => value;

export type TableAlign = 'left' | 'center' | 'right';

export interface TableColumn {
  key: string;
  label: string;
  align: TableAlign;
}

interface TableView {
  title: string;
  showTitle: boolean;
  emptyText: string;
  ariaLabel: string;
  columns: TableColumn[];
  rows: unknown[];
  action: string;
}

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

export function renderCell(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return jsonCell(value);
}

function columnFromString(raw: string): TableColumn | undefined {
  if (!raw) return undefined;
  return { key: raw, label: raw, align: 'left' };
}

function columnLabel(raw: Record<string, unknown>, key: string, evalProp: EvalProp): string {
  return stringField(evalProp(raw.label)) || key;
}

function alignOf(value: unknown): TableAlign {
  if (value === 'center' || value === 'right') return value;
  return 'left';
}

function columnFromRecord(raw: Record<string, unknown>, evalProp: EvalProp): TableColumn | undefined {
  const key = stringField(evalProp(raw.key));
  if (!key) return undefined;
  return { key, label: columnLabel(raw, key, evalProp), align: alignOf(evalProp(raw.align)) };
}

function normalizeResolvedColumn(item: unknown): TableColumn | undefined {
  if (typeof item === 'string') return columnFromString(item);
  return isRecord(item) ? columnFromRecord(item, identityEval) : undefined;
}

function normalizeColumn(raw: unknown, evalProp: EvalProp): TableColumn | undefined {
  if (isDynamicRef(raw)) return normalizeResolvedColumn(evalProp(raw));
  if (typeof raw === 'string') return columnFromString(raw);
  return isRecord(raw) ? columnFromRecord(raw, evalProp) : undefined;
}

function collectColumns(top: unknown[], itemEval: EvalProp): TableColumn[] {
  const columns: TableColumn[] = [];
  for (const item of top) {
    const column = normalizeColumn(item, itemEval);
    if (column) columns.push(column);
  }
  return columns;
}

export function normalizeColumns(raw: unknown, evalProp?: EvalProp): TableColumn[] {
  const evaluate = evalProp ?? identityEval;
  if (isDynamicRef(raw)) {
    const bound = evaluate(raw);
    return Array.isArray(bound) ? collectColumns(bound, identityEval) : [];
  }
  return Array.isArray(raw) ? collectColumns(raw, evaluate) : [];
}

function defineRowProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function resolveRowRecord(row: Record<string, unknown>, evalProp: EvalProp): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(row)) defineRowProp(out, key, evalProp(val));
  return out;
}

function columnKeySet(columns?: readonly TableColumn[]): Set<string> {
  const set = new Set<string>();
  for (const col of columns ?? []) set.add(col.key);
  return set;
}

function matchesDeclaredColumns(
  rawRow: unknown,
  colKeys: ReadonlySet<string>
): rawRow is Record<string, unknown> {
  if (!isRecord(rawRow) || colKeys.size === 0) return false;
  const keys = Object.keys(rawRow);
  return keys.length > 0 && keys.every((k) => colKeys.has(k));
}

function resolveInlineRow(
  rawRow: unknown,
  evalProp: EvalProp,
  colKeys: ReadonlySet<string>
): unknown {
  if (matchesDeclaredColumns(rawRow, colKeys)) return resolveRowRecord(rawRow, evalProp);
  if (isDynamicRef(rawRow)) return evalProp(rawRow);
  if (Array.isArray(rawRow)) return rawRow.map((cell) => evalProp(cell));
  return isRecord(rawRow) ? resolveRowRecord(rawRow, evalProp) : rawRow;
}

export function normalizeRows(
  raw: unknown,
  evalProp?: EvalProp,
  columns?: readonly TableColumn[]
): unknown[] {
  const evaluate = evalProp ?? identityEval;
  if (isDynamicRef(raw)) {
    const bound = evaluate(raw);
    return Array.isArray(bound) ? bound : [];
  }
  if (!Array.isArray(raw)) return [];
  const colKeys = columnKeySet(columns);
  return raw.map((row) => resolveInlineRow(row, evaluate, colKeys));
}

function nameFromResolvedAction(resolved: unknown): string {
  if (typeof resolved === 'string') return resolved;
  return isRecord(resolved) ? stringField(resolved.name) : '';
}

export function actionNameOf(raw: unknown, evalProp?: EvalProp): string {
  const evaluate = evalProp ?? identityEval;
  if (isDynamicRef(raw)) return nameFromResolvedAction(evaluate(raw));
  if (typeof raw === 'string') return raw;
  return isRecord(raw) ? stringField(evaluate(raw.name)) : '';
}

function hasDirectColumn(row: unknown, key: string): row is Record<string, unknown> {
  return isRecord(row) && Object.hasOwn(row, key);
}

function readResolvedRowCell(resolved: unknown, columnKey: string, index: number): unknown {
  if (Array.isArray(resolved)) return resolved[index];
  return isRecord(resolved) ? resolved[columnKey] : undefined;
}

function resolvedCellValue(row: unknown, columnKey: string, index: number, evalProp: EvalProp): unknown {
  if (hasDirectColumn(row, columnKey)) return evalProp(row[columnKey]);
  if (isDynamicRef(row)) return readResolvedRowCell(evalProp(row), columnKey, index);
  return readResolvedRowCell(row, columnKey, index);
}

export function cellText(
  row: unknown,
  column: TableColumn,
  index: number,
  evalProp?: EvalProp
): string {
  return renderCell(resolvedCellValue(row, column.key, index, evalProp ?? identityEval));
}

export function rowCells(
  row: unknown,
  columns: TableColumn[],
  evalProp: EvalProp = identityEval
): string[] {
  return columns.map((column, index) => cellText(row, column, index, evalProp));
}

function alignClass(align: TableAlign | undefined): string {
  if (align === 'center') return 'a2ui-table__cell a2ui-table__cell--center';
  if (align === 'right') return 'a2ui-table__cell a2ui-table__cell--right';
  return 'a2ui-table__cell a2ui-table__cell--left';
}

function readTable(props: RenderProps, t: TFn): TableView {
  const providedTitle = props.evalText(props.component.title);
  const providedEmpty = props.evalText(props.component.emptyText);
  const title = providedTitle || t('play.a2ui.tableUntitled');
  const emptyText = providedEmpty || t('play.a2ui.tableEmpty');
  const columns = normalizeColumns(props.component.columns, props.evalProp);
  return {
    title,
    showTitle: providedTitle.length > 0,
    emptyText,
    ariaLabel: t('play.a2ui.tableAria', { title }),
    columns,
    rows: normalizeRows(props.component.rows, props.evalProp, columns),
    action: actionNameOf(props.component.rowAction, props.evalProp)
  };
}

function rowActionLabel(index: number, t: TFn): string {
  return t('play.a2ui.tableRowAction', { row: index + 1 });
}

export function fireRowAction(
  dispatchAction: DispatchAction,
  actionName: string,
  rowIndex: number,
  row: unknown,
  label: string
): void {
  dispatchAction(actionName, { rowIndex, row }, label);
}

function isActivateKey(key: string): boolean {
  return key === 'Enter' || key === ' ';
}

function onRowKeyDown(event: { key: string; preventDefault: () => void }, fire: () => void): void {
  if (!isActivateKey(event.key)) return;
  event.preventDefault();
  fire();
}

function stopAndFire(event: { stopPropagation: () => void }, fire: () => void): void {
  event.stopPropagation();
  fire();
}

function TableHeading({ view }: { view: TableView }) {
  if (!view.showTitle) return null;
  return <h3 className="a2ui-table-card__title">{view.title}</h3>;
}

function TableEmpty({ view }: { view: TableView }) {
  return (
    <section className="a2ui-table-card" aria-label={view.ariaLabel}>
      <TableHeading view={view} />
      <p className="a2ui-table-empty" role="status">{view.emptyText}</p>
    </section>
  );
}

function ActionHead({ action }: { action: string }) {
  if (!action) return null;
  return <th className="a2ui-table__action-col" scope="col" />;
}

function TableHead({ columns, action }: { columns: TableColumn[]; action: string }) {
  return (
    <thead>
      <tr>
        {columns.map((column, index) => (
          <th key={`${column.key}-${index}`} className={alignClass(column.align)} scope="col">
            {column.label}
          </th>
        ))}
        <ActionHead action={action} />
      </tr>
    </thead>
  );
}

function RowCells({ cells, columns }: { cells: string[]; columns: TableColumn[] }) {
  return (
    <>
      {cells.map((cell, index) => (
        <td key={index} className={alignClass(columns[index]?.align)}>{cell}</td>
      ))}
    </>
  );
}

function PlainRow({ cells, columns }: { cells: string[]; columns: TableColumn[] }) {
  return (
    <tr className="a2ui-table__row">
      <RowCells cells={cells} columns={columns} />
    </tr>
  );
}

function ActionRow({
  cells,
  columns,
  label,
  onFire
}: {
  cells: string[];
  columns: TableColumn[];
  label: string;
  onFire: () => void;
}) {
  return (
    <tr
      className="a2ui-table__row a2ui-table__row--action"
      tabIndex={0}
      onClick={onFire}
      onKeyDown={(event) => onRowKeyDown(event, onFire)}
    >
      <RowCells cells={cells} columns={columns} />
      <td className="a2ui-table__action">
        <button
          type="button"
          className="a2ui-button a2ui-table__row-action"
          aria-label={label}
          onClick={(event) => stopAndFire(event, onFire)}
        >
          {label}
        </button>
      </td>
    </tr>
  );
}

function TableDataRow({
  row,
  index,
  view,
  dispatchAction
}: {
  row: unknown;
  index: number;
  view: TableView;
  dispatchAction: DispatchAction;
}) {
  const { t } = useI18n();
  const cells = rowCells(row, view.columns);
  const label = rowActionLabel(index, t);
  if (!view.action) return <PlainRow cells={cells} columns={view.columns} />;
  return (
    <ActionRow
      cells={cells}
      columns={view.columns}
      label={label}
      onFire={() => fireRowAction(dispatchAction, view.action, index, row, label)}
    />
  );
}

function TableBody({ view, dispatchAction }: { view: TableView; dispatchAction: DispatchAction }) {
  return (
    <tbody>
      {view.rows.map((row, index) => (
        <TableDataRow key={index} row={row} index={index} view={view} dispatchAction={dispatchAction} />
      ))}
    </tbody>
  );
}

function TableFrame({ view, dispatchAction }: { view: TableView; dispatchAction: DispatchAction }) {
  return (
    <section className="a2ui-table-card">
      <TableHeading view={view} />
      <div className="a2ui-table-wrap">
        <table className="a2ui-table" aria-label={view.ariaLabel}>
          <TableHead columns={view.columns} action={view.action} />
          <TableBody view={view} dispatchAction={dispatchAction} />
        </table>
      </div>
    </section>
  );
}

export const Table: ComponentRenderer = (props) => {
  const { t } = useI18n();
  const view = readTable(props, t);
  if (view.rows.length === 0) return <TableEmpty view={view} />;
  return <TableFrame view={view} dispatchAction={props.dispatchAction} />;
};

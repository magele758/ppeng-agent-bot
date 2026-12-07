'use client';

/**
 * Native semantic Table for A2UI. Columns and rows accept literals or `{ path }`.
 */

import type { I18nContextValue } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import type { ComponentRenderer } from '../registry';

type TFn = I18nContextValue['t'];
type DispatchAction = (name: string, context?: Record<string, unknown>, label?: string) => void;
type RenderProps = Parameters<ComponentRenderer>[0];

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

function columnLabel(raw: Record<string, unknown>, key: string): string {
  return stringField(raw.label) || key;
}

function alignOf(value: unknown): TableAlign {
  if (value === 'center' || value === 'right') return value;
  return 'left';
}

function columnFromRecord(raw: Record<string, unknown>): TableColumn | undefined {
  const key = stringField(raw.key);
  if (!key) return undefined;
  return { key, label: columnLabel(raw, key), align: alignOf(raw.align) };
}

function normalizeColumn(raw: unknown): TableColumn | undefined {
  if (typeof raw === 'string') return columnFromString(raw);
  if (isRecord(raw)) return columnFromRecord(raw);
  return undefined;
}

export function normalizeColumns(raw: unknown): TableColumn[] {
  if (!Array.isArray(raw)) return [];
  const columns: TableColumn[] = [];
  for (const item of raw) {
    const column = normalizeColumn(item);
    if (column) columns.push(column);
  }
  return columns;
}

export function normalizeRows(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return [];
  return raw;
}

export function actionNameOf(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (isRecord(raw) && typeof raw.name === 'string') return raw.name;
  return '';
}

export function cellText(row: unknown, column: TableColumn, index: number): string {
  if (Array.isArray(row)) return renderCell(row[index]);
  if (isRecord(row)) return renderCell(row[column.key]);
  return '';
}

export function rowCells(row: unknown, columns: TableColumn[]): string[] {
  return columns.map((column, index) => cellText(row, column, index));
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
  return {
    title,
    showTitle: providedTitle.length > 0,
    emptyText,
    ariaLabel: t('play.a2ui.tableAria', { title }),
    columns: normalizeColumns(props.evalProp(props.component.columns)),
    rows: normalizeRows(props.evalProp(props.component.rows)),
    action: actionNameOf(props.evalProp(props.component.rowAction))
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

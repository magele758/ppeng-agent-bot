'use client';

/**
 * A2UI v0.9 basic catalog renderers (subset).
 *
 * Each renderer reads its props off `component` and uses `evalProp` /
 * `evalText` to resolve Dynamic* values against the live data model. Two-way
 * inputs (TextField, CheckBox, ChoicePicker) extract the bound JSON Pointer
 * from `value: { path: "/..." }` and write changes through `setAt`.
 */

import { type ChangeEvent, type ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';
import { isDynamicRef, isPathRef } from '../bindings';
import type { ComponentRenderer } from '../registry';
import { Chart, ChartCard } from './chart-card';
import { Table } from './table-card';

type DispatchAction = (name: string, context?: Record<string, unknown>, label?: string) => void;
type EvalProp = (value: unknown) => unknown;

const identityProp: EvalProp = (value) => value;

function asPlainObj(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  return Array.isArray(value) ? undefined : (value as Record<string, unknown>);
}

function defineOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function nonEmptyActionName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > 0 ? value : undefined;
}

function evalContextEntries(raw: Record<string, unknown>, evalProp: EvalProp): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) defineOwnProp(out, k, evalProp(v));
  return out;
}

function resolveActionContext(ev: Record<string, unknown>, evalProp: EvalProp): Record<string, unknown> {
  if (isDynamicRef(ev.context)) return asPlainObj(evalProp(ev.context)) ?? {};
  const inline = asPlainObj(ev.context);
  return inline ? evalContextEntries(inline, evalProp) : {};
}

function literalEventSpec(
  ev: Record<string, unknown> | undefined
): { name: string; context: Record<string, unknown> } | undefined {
  if (!ev) return undefined;
  const name = nonEmptyActionName(ev.name);
  return name ? { name, context: asPlainObj(ev.context) ?? {} } : undefined;
}

function inlineEventSpec(
  ev: Record<string, unknown> | undefined,
  evalProp: EvalProp
): { name: string; context: Record<string, unknown> } | undefined {
  if (!ev) return undefined;
  const name = nonEmptyActionName(evalProp(ev.name));
  return name ? { name, context: resolveActionContext(ev, evalProp) } : undefined;
}

function actionFromInlineObject(
  action: Record<string, unknown>,
  evalProp: EvalProp
): { name: string; context: Record<string, unknown> } | undefined {
  if (isDynamicRef(action.event)) {
    return literalEventSpec(asPlainObj(evalProp(action.event)));
  }
  return inlineEventSpec(asPlainObj(action.event), evalProp);
}

export function actionFrom(
  component: Record<string, unknown>,
  evalProp?: EvalProp
): { name: string; context: Record<string, unknown> } | undefined {
  const evaluate = evalProp ?? identityProp;
  if (isDynamicRef(component.action)) {
    const bound = asPlainObj(evaluate(component.action));
    return literalEventSpec(bound ? asPlainObj(bound.event) : undefined);
  }
  const action = asPlainObj(component.action);
  return action ? actionFromInlineObject(action, evaluate) : undefined;
}

function pathFromValueRef(component: Record<string, unknown>): string | undefined {
  if (isPathRef(component.value)) return (component.value as { path: string }).path;
  return undefined;
}

const Text: ComponentRenderer = ({ component, evalText }) => {
  const text = evalText(component.text);
  const variant = typeof component.variant === 'string' ? component.variant : 'body';
  const className = `a2ui-text a2ui-text--${variant}`;
  if (variant === 'h1') return <h1 className={className}>{text}</h1>;
  if (variant === 'h2') return <h2 className={className}>{text}</h2>;
  if (variant === 'h3') return <h3 className={className}>{text}</h3>;
  if (variant === 'caption') return <small className={className}>{text}</small>;
  return <span className={className}>{text}</span>;
};

const Icon: ComponentRenderer = ({ component, evalText }) => {
  const name = evalText(component.name);
  return (
    <span className="a2ui-icon" aria-label={name} title={name}>
      [{name}]
    </span>
  );
};

const Image: ComponentRenderer = ({ component, evalText }) => {
  const url = evalText(component.url ?? component.src);
  const alt = evalText(component.alt) || 'image';
  if (!url) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img className="a2ui-image" src={url} alt={alt} />;
};

const Divider: ComponentRenderer = ({ component }) => {
  const axis = component.axis === 'vertical' ? 'vertical' : 'horizontal';
  return <hr className={`a2ui-divider a2ui-divider--${axis}`} />;
};

const Card: ComponentRenderer = ({ renderChildren }) => {
  return <div className="a2ui-card">{renderChildren()}</div>;
};

const Column: ComponentRenderer = ({ renderChildren, component }) => {
  const align = typeof component.align === 'string' ? component.align : 'stretch';
  const justify = typeof component.justify === 'string' ? component.justify : 'start';
  return (
    <div className={`a2ui-column a2ui-column--align-${align} a2ui-column--justify-${justify}`}>
      {renderChildren()}
    </div>
  );
};

const Row: ComponentRenderer = ({ renderChildren, component }) => {
  const align = typeof component.align === 'string' ? component.align : 'center';
  const justify = typeof component.justify === 'string' ? component.justify : 'start';
  return (
    <div className={`a2ui-row a2ui-row--align-${align} a2ui-row--justify-${justify}`}>{renderChildren()}</div>
  );
};

const ListContainer: ComponentRenderer = ({ renderChildren }) => {
  return <ul className="a2ui-list">{renderChildren()}</ul>;
};

function buttonVariant(component: Record<string, unknown>): string {
  return typeof component.variant === 'string' ? component.variant : 'default';
}

function childId(component: Record<string, unknown>): string {
  return typeof component.child === 'string' ? component.child : '';
}

function buttonActionLabel(
  component: Record<string, unknown>,
  evalText: (value: unknown) => string,
  resolveChildText?: (id: string) => string
): string {
  const fromText = evalText(component.text);
  if (fromText) return fromText;
  const id = childId(component);
  if (!id) return '';
  return resolveChildText?.(id) ?? '';
}

function buttonLabel(
  component: Record<string, unknown>,
  evalText: (value: unknown) => string,
  resolveChildText: ((id: string) => string) | undefined,
  fallback: string
): string {
  return buttonActionLabel(component, evalText, resolveChildText) || fallback;
}

function buttonChildren(
  component: Record<string, unknown>,
  evalText: (value: unknown) => string,
  renderChild: (id: string) => ReactNode,
  label: string
): ReactNode {
  const fromText = evalText(component.text);
  if (fromText) return fromText;
  const id = childId(component);
  return id ? renderChild(id) : label;
}

export function dispatchButtonAction(
  action: { name: string; context: Record<string, unknown> } | undefined,
  label: string,
  dispatchAction: DispatchAction
): void {
  if (!action) return;
  dispatchAction(action.name, action.context, label);
}

const Button: ComponentRenderer = ({ component, renderChild, evalProp, evalText, dispatchAction, resolveChildText }) => {
  const { t } = useI18n();
  const action = actionFrom(component, evalProp);
  const label = buttonLabel(component, evalText, resolveChildText, t('play.a2ui.buttonFallback'));
  return (
    <button
      type="button"
      className={`a2ui-button a2ui-button--${buttonVariant(component)}`}
      onClick={() => dispatchButtonAction(action, label, dispatchAction)}
      disabled={!action}
    >
      {buttonChildren(component, evalText, renderChild, label)}
    </button>
  );
};

const TextField: ComponentRenderer = ({ component, evalText, evalProp, setAt }) => {
  const path = pathFromValueRef(component);
  const value = path ? (evalProp({ path }) as unknown) : evalProp(component.value);
  const label = evalText(component.label);
  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (path) setAt(path, e.target.value);
  };
  return (
    <label className="a2ui-textfield">
      {label ? <span className="a2ui-textfield__label">{label}</span> : null}
      <input
        className="a2ui-textfield__input"
        type="text"
        value={typeof value === 'string' ? value : value == null ? '' : String(value)}
        onChange={onChange}
        readOnly={!path}
      />
    </label>
  );
};

const CheckBox: ComponentRenderer = ({ component, evalText, evalProp, setAt }) => {
  const path = pathFromValueRef(component);
  const value = path ? (evalProp({ path }) as unknown) : evalProp(component.value);
  const label = evalText(component.label);
  return (
    <label className="a2ui-checkbox">
      <input
        type="checkbox"
        checked={Boolean(value)}
        onChange={(e) => path && setAt(path, e.target.checked)}
        disabled={!path}
      />
      {label ? <span>{label}</span> : null}
    </label>
  );
};

function readChoiceOptions(
  component: Record<string, unknown>,
  evalProp: EvalProp
): Array<{ label?: unknown; value?: unknown }> {
  const resolved = evalProp(component.options);
  return Array.isArray(resolved) ? (resolved as Array<{ label?: unknown; value?: unknown }>) : [];
}

function choiceRadioGroupName(
  surfaceId: string,
  componentId: string,
  scopePath: string | undefined,
  path: string | undefined
): string {
  return JSON.stringify([surfaceId, scopePath ?? '', componentId, path ?? '']);
}

const ChoicePicker: ComponentRenderer = ({ component, evalProp, setAt, evalText, surfaceId, scopePath }) => {
  const options = readChoiceOptions(component, evalProp);
  const path = pathFromValueRef(component);
  const groupName = choiceRadioGroupName(surfaceId, component.id, scopePath, path);
  const current = path ? (evalProp({ path }) as unknown) : evalProp(component.value);
  const variant = component.variant === 'mutuallyExclusive' ? 'radio' : 'select';
  if (variant === 'radio') {
    return (
      <div className="a2ui-choice a2ui-choice--radio">
        {options.map((opt, i) => {
          const v = evalProp(opt.value);
          const checked =
            Array.isArray(current) ? current.includes(v) : current === v;
          return (
            <label key={i} className="a2ui-choice__option">
              <input
                type="radio"
                name={groupName}
                checked={checked}
                onChange={() => path && setAt(path, [v])}
              />
              <span>{evalText(opt.label) || String(v ?? '')}</span>
            </label>
          );
        })}
      </div>
    );
  }
  return (
    <select
      className="a2ui-choice a2ui-choice--select"
      value={typeof current === 'string' ? current : ''}
      onChange={(e) => path && setAt(path, e.target.value)}
    >
      {options.map((opt, i) => {
        const val = evalProp(opt.value);
        return (
          <option key={i} value={String(val ?? '')}>
            {evalText(opt.label) || String(val ?? '')}
          </option>
        );
      })}
    </select>
  );
};

export const BASIC_RENDERERS: Record<string, ComponentRenderer> = {
  Text,
  Icon,
  Image,
  Divider,
  Card,
  Column,
  Row,
  List: ListContainer,
  Button,
  TextField,
  CheckBox,
  ChoicePicker,
  Table,
  ChartCard,
  Chart
};

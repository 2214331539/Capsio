import { useEffect, useMemo, useState } from 'react';
import { Check, Pin, Search, Settings2, X, Zap } from 'lucide-react';
import { t } from '../../i18n';
import type { ReasoningEffort } from '../../platform/agent';
import { serviceFor } from '../../domain/model-services';
import {
  EFFORT_LEVELS,
  effortLabel,
  modelPinKey,
  optionsForSource,
  type ModelOption,
  type ModelSource,
} from '../../stores/models';
import { openUpgrade } from '../../stores/upgrade';
import type { AISettings } from './model';
import { ProviderIcon } from './ProviderIcon';

export type { ModelSource };

type CandidateRow = {
  source: ModelSource;
  option: ModelOption;
  pinned: boolean;
  selected: boolean;
};

export interface ModelPickerProps {
  verification: AISettings['verification'];
  sources: ModelSource[];
  listed: ModelSource;
  currentSource: string;
  model: string;
  disabled: boolean;
  showEffort: boolean;
  effort: ReasoningEffort | undefined;
  fast?: boolean;
  pinnedModels?: readonly string[];
  onBrowse(source: string): void;
  onChoose(source: string, settings: AISettings): void;
  onEffort(value: ReasoningEffort | undefined): void;
  onFast?(value: boolean): void;
  onTogglePin?(sourceId: string, modelId: string): void;
  onSettings(): void;
}

/**
 * Orca-inspired unified model picker: instant cross-provider search on top,
 * monochrome provider icon rail on the left, flat single-row model list with
 * pin-to-top on the right, and stepped reasoning slider + Fast toggle at bottom.
 */
export function ModelPicker({
  verification,
  sources,
  listed,
  currentSource,
  model,
  disabled,
  showEffort,
  effort,
  fast = false,
  pinnedModels = [],
  onBrowse,
  onChoose,
  onEffort,
  onFast,
  onTogglePin,
  onSettings,
}: ModelPickerProps) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const pinnedSet = useMemo(() => new Set(pinnedModels), [pinnedModels]);
  const searching = query.trim().length > 0;

  const rows = useMemo<CandidateRow[]>(() => {
    const term = query.trim().toLocaleLowerCase();
    const targetSources = term ? sources : [listed];
    const items: CandidateRow[] = [];
    for (const source of targetSources) {
      for (const option of optionsForSource(source)) {
        if (term) {
          const hay = `${option.id} ${option.label} ${source.label}`.toLocaleLowerCase();
          if (!hay.includes(term)) continue;
        }
        items.push({
          source,
          option,
          pinned: pinnedSet.has(modelPinKey(source.id, option.id)),
          selected: source.id === currentSource && option.id === model,
        });
      }
    }
    if (!term) {
      items.sort((a, b) => Number(b.pinned) - Number(a.pinned));
    }
    return items;
  }, [query, sources, listed, pinnedSet, currentSource, model]);

  useEffect(() => {
    const selectedIndex = rows.findIndex((row) => row.selected);
    setActiveIdx(selectedIndex >= 0 ? selectedIndex : 0);
  }, [query, listed.id, rows]);

  const pinnedCount = useMemo(
    () => (searching ? 0 : rows.filter((row) => row.pinned).length),
    [searching, rows],
  );

  function pickRow(row: CandidateRow) {
    if (disabled) return;
    if (!row.option.available) {
      openUpgrade(row.option.label);
      return;
    }
    onChoose(row.source.id, {
      ...row.source.settings,
      model: row.option.id,
      verification:
        row.source.settings.verification?.model === row.option.id
          ? row.source.settings.verification
          : undefined,
    });
  }

  const effortIndex = Math.max(0, EFFORT_LEVELS.indexOf(effort));
  const activeStepFraction = effortIndex / (EFFORT_LEVELS.length - 1);

  return (
    <div
      className="sf-model-picker"
      onKeyDown={(event) => {
        if (!rows.length) return;
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setActiveIdx((idx) => (idx + 1) % rows.length);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          setActiveIdx((idx) => (idx + rows.length - 1) % rows.length);
        } else if (event.key === 'Enter' && document.activeElement?.tagName === 'INPUT') {
          event.preventDefault();
          const chosen = rows[Math.min(activeIdx, rows.length - 1)];
          if (chosen) pickRow(chosen);
        }
      }}
    >
      <div className="sf-model-search">
        <Search size={14} className="sf-model-search-icon" aria-hidden="true" />
        <input
          type="search"
          data-autofocus
          className="sf-model-search-input"
          aria-label={t('搜索模型')}
          placeholder={t('搜索所有模型…')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query ? (
          <button
            type="button"
            className="sf-model-search-clear"
            aria-label={t('清除搜索')}
            onClick={() => setQuery('')}
          >
            <X size={12} />
          </button>
        ) : null}
      </div>

      <div className="sf-model-body">
        <div className="sf-model-rail">
          <div className="sf-model-rail-sources" role="radiogroup" aria-label={t('模型来源')}>
            {sources.map((source) => {
              const sid = source.serviceId ?? serviceFor(source.settings).id;
              const active = !searching && source.id === listed.id;
              return (
                <button
                  key={source.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={source.label}
                  title={source.label}
                  className="sf-model-rail-btn"
                  onClick={() => {
                    if (searching) setQuery('');
                    onBrowse(source.id);
                  }}
                >
                  <ProviderIcon serviceId={sid} size={15} />
                </button>
              );
            })}
          </div>
          <div className="sf-model-rail-bottom">
            <button
              type="button"
              role="menuitem"
              className="sf-model-rail-btn sf-model-rail-settings"
              aria-label={t('配置其他模型')}
              title={t('配置其他模型')}
              onClick={onSettings}
            >
              <Settings2 size={15} />
            </button>
          </div>
        </div>

        <div className="sf-model-list" role="presentation">
          {!searching && sources.length > 1 ? (
            <div className="sf-model-list-heading">
              <span>{listed.label}</span>
              {listed.agentSupported === false ? (
                <span className="sf-model-list-hint">{t('仅问答')}</span>
              ) : null}
            </div>
          ) : null}
          {rows.length === 0 ? (
            <div className="sf-model-empty">{t('未找到匹配的模型')}</div>
          ) : (
            rows.map((row, idx) => {
              const showPinDivider =
                !searching && pinnedCount > 0 && idx === pinnedCount && rows.length > pinnedCount;
              const showIdSubtitle = row.option.label !== row.option.id;
              const secondaryMeta = !row.option.available
                ? row.option.planHint || t('专业版可用')
                : searching
                  ? row.source.label
                  : row.option.multiplier;
              return (
                <div
                  key={`${row.source.id}:${row.option.id}`}
                  className={`sf-model-row-wrap${showPinDivider ? ' has-divider' : ''}`}
                >
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={row.selected}
                    disabled={disabled}
                    data-active={idx === activeIdx || undefined}
                    data-unavailable={!row.option.available || undefined}
                    className="sf-model-row"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => pickRow(row)}
                  >
                    <span className="sf-model-row-main">
                      <span className="sf-model-row-name">{row.option.label}</span>
                      {showIdSubtitle ? (
                        <span className="sf-model-row-id">{row.option.id}</span>
                      ) : null}
                    </span>
                    <span className="sf-model-row-trail">
                      {secondaryMeta ? (
                        <span className="sf-model-row-meta">{secondaryMeta}</span>
                      ) : null}
                      {row.selected ? (
                        <Check size={14} className="sf-model-row-check" aria-hidden="true" />
                      ) : null}
                    </span>
                  </button>
                  {onTogglePin ? (
                    <button
                      type="button"
                      data-keep-menu-open="true"
                      className={`sf-model-pin${row.pinned ? ' is-pinned' : ''}`}
                      aria-label={row.pinned ? t('取消置顶') : t('置顶常用')}
                      title={row.pinned ? t('取消置顶') : t('置顶常用')}
                      aria-pressed={row.pinned}
                      onClick={(event) => {
                        event.stopPropagation();
                        onTogglePin(row.source.id, row.option.id);
                      }}
                    >
                      <Pin size={11} />
                    </button>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </div>

      {verification && !verification.agent ? (
        <div className="sf-model-picker-note" role="status">
          {t('Agent 连接验证未通过，当前将使用快速问答')}
        </div>
      ) : null}

      {showEffort ? (
        <div className="sf-model-footer">
          <div
            className={`sf-model-effort-bar${fast ? ' is-overridden' : ''}`}
            role="radiogroup"
            aria-label={t('思考深度')}
          >
            <span className="sf-model-effort-label">
              {fast ? t('极速') : effortLabel(effort)}
            </span>
            <div className="sf-model-slider-track">
              <span
                className="sf-model-slider-thumb"
                style={{ left: `calc(11px + (100% - 22px) * ${activeStepFraction})` }}
                aria-hidden="true"
              />
              {EFFORT_LEVELS.map((level) => {
                const checked = !fast && effort === level;
                const label = effortLabel(level);
                return (
                  <button
                    key={level ?? 'auto'}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    aria-label={label}
                    title={`${t('思考深度')}：${label}`}
                    disabled={disabled}
                    className="sf-model-slider-dot"
                    onClick={() => {
                      if (fast && onFast) onFast(false);
                      onEffort(level);
                    }}
                  >
                    <span className="sf-model-slider-pip" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>
          {onFast ? (
            <button
              type="button"
              className="sf-model-fast-btn"
              aria-pressed={fast}
              aria-label={t('极速模式')}
              title={t('极速模式：关闭或最小化思考过程以加快响应')}
              disabled={disabled}
              onClick={() => onFast(!fast)}
            >
              <Zap size={12} aria-hidden="true" />
              <span>Fast</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

'use client';
import { useI18n } from '@/lib/i18n';
import { botConnectionsHref } from '@/lib/bot-recovery-link';

export function BotFirstTask({ botId, needsModel, onChoose, onConfigureModel, onDismiss, storageFailed }: {
  botId: string;
  needsModel: boolean;
  onChoose: (text: string) => void;
  onConfigureModel: () => void;
  onDismiss: () => void;
  storageFailed?: boolean;
}) {
  const { t } = useI18n();
  if (storageFailed) return <p role="status">{t('botWork.firstTaskDismissStorageError')}</p>;
  return <section data-testid="bot-first-task" className="ag-panel bot-first-task">
    <div className="ag-panel__head bot-first-task__head">
      <h3 className="bot-first-task__title">{t('botWork.firstTaskTitle')}</h3>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onDismiss}>{t('botWork.firstTaskDismiss')}</button>
    </div>
    <p className="bot-first-task__hint">{t('botWork.firstTaskHint')}</p>
    {needsModel && (
      <p role="status" className="bot-first-task__model-note">
        <span>{t('botWork.firstTaskNeedsModel')}</span>
        <button type="button" className="btn btn-primary btn-sm" onClick={onConfigureModel}>{t('botWork.configureModel')}</button>
      </p>
    )}
    <div className="bot-first-task__examples">
      <button type="button" className="btn btn-secondary btn-sm bot-first-task__example" onClick={() => onChoose(t('botWork.firstTaskMaterialPrompt'))}>{t('botWork.firstTaskMaterials')}</button>
      <button type="button" className="btn btn-secondary btn-sm bot-first-task__example" onClick={() => onChoose(t('botWork.firstTaskPlanPrompt'))}>{t('botWork.firstTaskPlan')}</button>
    </div>
    <p className="bot-first-task__connections">{t('botWork.firstTaskConnectionsHint')} <a className="bot-first-task__link" href={botConnectionsHref(botId)}>{t('botWork.checkSoftware')}</a></p>
  </section>;
}

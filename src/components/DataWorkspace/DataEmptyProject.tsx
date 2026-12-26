/**
 * The Data workspace of a project with no lines (#920): the two ways to get
 * some, kept apart - typing a survey in, and reading a survey file. A
 * read-only project or view offers neither; the banner above says why.
 *
 * The picker shows every survey format, unlike the toolbar's Import (`.dmp`
 * and `.stalx` only, #508): with nothing in the project yet, a diver holding
 * an Ariane or Compass file belongs here too, and the router asks before it
 * opens one as a project of its own.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditingBlocked } from '../../hooks/useEditingBlocked';
import { useUIStore } from '../../store/uiStore';
import { openOrImportFilters } from '../../utils/fileDialogs';
import { pickAndRoute } from '../../utils/openOrImport';
import { setProjectActionSource, setSource } from '../../utils/telemetry';
import { Button } from '../common/Button';
import { PlusIcon } from '../common/icons';

function Card({ title, text, primary = false, children }: { title: string; text: string; primary?: boolean; children: ReactNode }) {
  return (
    <section
      className={`flex w-[18rem] max-w-full flex-col items-start gap-1.5 rounded-md border p-4 text-left ${primary ? 'border-accent' : 'border-border'}`}
    >
      <h3 className="text-sm font-semibold text-text-primary">{title}</h3>
      <p className="flex-1 pb-2 text-xs text-text-secondary">{text}</p>
      {children}
    </section>
  );
}

export function DataEmptyProject() {
  const { t } = useTranslation();
  const editingBlocked = useEditingBlocked();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 overflow-auto p-6 text-center" data-testid="data-empty">
      <h2 className="text-base text-text-primary" data-testid="data-empty-message">
        {t(editingBlocked ? 'dataWorkspace.empty.noLinesReadOnly' : 'dataWorkspace.empty.noLines')}
      </h2>
      {!editingBlocked && (
        <div className="flex flex-wrap items-stretch justify-center gap-4">
          <Card title={t('dataWorkspace.empty.typeTitle')} text={t('dataWorkspace.empty.typeText')} primary>
            <Button
              variant="primary"
              size="sm"
              icon={<PlusIcon size={14} />}
              onClick={() => {
                setSource('data-table');
                useUIStore.getState().openDialog('import');
              }}
              data-testid="data-empty-add-line"
            >
              {t('dataWorkspace.addLine')}
            </Button>
          </Card>
          <Card title={t('dataWorkspace.empty.fileTitle')} text={t('dataWorkspace.empty.fileText')}>
            <Button
              size="sm"
              onClick={() => {
                setProjectActionSource('empty-state');
                void pickAndRoute(openOrImportFilters(), t('dataWorkspace.empty.importFailed'), { importDoor: true });
              }}
              data-testid="data-empty-import-file"
            >
              {t('dataWorkspace.empty.importFile')}
            </Button>
          </Card>
        </div>
      )}
    </div>
  );
}

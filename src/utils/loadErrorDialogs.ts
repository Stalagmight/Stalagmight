import i18n from '../i18n';
import type { NewerSchema } from '../types/ipc/NewerSchema';
import { newerSchemaMessage } from './newerSchema';

/** Refusals that retrying or repairing the same file cannot resolve. */
export function loadErrorDialog(error: {
  code: string;
  message: string;
  newerSchema?: NewerSchema | undefined;
}) {
  const dialog = (title: string, message: string) => ({ title, message, hideReportHint: true });
  switch (error.code) {
    case 'NEWER_SCHEMA':
      return dialog(
        i18n.t('newerSchema.open.title'),
        newerSchemaMessage(error.newerSchema, error.message)
      );
    case 'TOO_LARGE':
      return dialog(
        i18n.t('loadRefusal.tooLarge'),
        i18n.t('loadRefusal.smallerCopy', { reason: error.message })
      );
    case 'TOO_COMPLEX':
      return dialog(
        i18n.t('loadRefusal.tooComplex'),
        i18n.t('loadRefusal.smallerCopy', { reason: error.message })
      );
    case 'UNSUPPORTED_CONVENTIONS':
      return dialog(
        i18n.t('loadRefusal.conventions'),
        i18n.t('loadRefusal.compatibleCopy', { reason: error.message })
      );
    default:
      return null;
  }
}

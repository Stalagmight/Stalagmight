/**
 * The line or station a link goes to, as the app's line pill: `Side Passage`,
 * `Main Line: 3 #3`. Inside a button; the caller handles the click. Below the
 * Full highlighting level it is an underlined link, as in the Detail panel.
 */
import { useTranslation } from 'react-i18next';
import { useIdentityLabels } from '../../hooks/useIdentityLabels';
import { EntityBlob } from '../common/EntityBlob';
import type { LinkPartner } from './model/linkItems';
import { stationIdText } from './model/rowNames';

export function LinkPartnerPill({ partner, className = '' }: { partner: LinkPartner; className?: string }) {
  const { t } = useTranslation();
  const labels = useIdentityLabels();
  const home = partner.homeLineId ?? null;
  return (
    <EntityBlob
      entity={partner.context === null ? 'line' : 'station'}
      lineId={partner.lineId}
      context={partner.context}
      stationId={partner.stationId}
      homeDotLineId={home}
      words={home === null ? undefined : t('identity.homeMarkLabel', { line: labels.lineName(home) })}
      className={`dw-partner-pill${className && ` ${className}`}`}
      plain={
        <>
          <span className={`truncate text-accent underline decoration-dotted underline-offset-2 ${className}`}>{partner.text}</span>
          {partner.stationId !== null && <span className="dw-station-id">{stationIdText(partner.stationId)}</span>}
        </>
      }
    >
      {partner.name}
    </EntityBlob>
  );
}

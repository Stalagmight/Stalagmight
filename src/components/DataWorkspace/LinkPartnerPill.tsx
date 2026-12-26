/**
 * The line or station a link goes to, as the app's line pill: `Side Passage`,
 * `Main Line: 3 #3`. Inside a button; the caller handles the click. Below the
 * Full highlighting level it is an underlined link, as in the Detail panel.
 */
import { EntityBlob } from '../common/EntityBlob';
import type { LinkPartner } from './model/linkItems';

export function LinkPartnerPill({ partner, className = '' }: { partner: LinkPartner; className?: string }) {
  return (
    <EntityBlob
      entity={partner.context === null ? 'line' : 'station'}
      lineId={partner.lineId}
      context={partner.context}
      stationId={partner.stationId}
      className={`dw-partner-pill${className && ` ${className}`}`}
      plain={<span className={`truncate text-accent underline decoration-dotted underline-offset-2 ${className}`}>{partner.text}</span>}
    >
      {partner.name}
    </EntityBlob>
  );
}

import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { openUrl } from '@tauri-apps/plugin-opener';
import { useTileAttribution } from '../../hooks/useTileAttribution';
import { useSatelliteImagery } from '../../hooks/useSatelliteImagery';
import { testIdPart } from '../../utils/testId';

/** Open a link in the system browser; the webview would navigate the app itself. */
function openExternal(event: MouseEvent<HTMLAnchorElement>, url: string) {
  event.preventDefault();
  void openUrl(url).catch((e: unknown) => {
    console.error('[AboutMapImagery] could not open the link:', e);
  });
}

/**
 * Where the satellite imagery comes from, in About.
 *
 * The on-map credit (`MapAttribution`) carries what a provider requires on the
 * map. This is the screen someone opens to find out where the imagery comes
 * from, so it names the provider in use and repeats its credit, and it carries
 * the part a provider allows off the map: an ArcGIS service's "Powered by Esri"
 * notice only has to be "in a window that is accessible from a menu or button"
 * (https://developers.arcgis.com/documentation/esri-and-data-attribution/interactive-maps/),
 * which keeps it off a map where every pixel is survey data.
 *
 * `provider` defaults to the one the saved settings select.
 */
export function AboutMapImagery({ provider }: { provider?: string }) {
  const { t } = useTranslation();
  const imagery = useSatelliteImagery();
  const providerId = provider ?? imagery.providerId;
  const { text, links, notice, noticeUrl } = useTileAttribution(providerId);
  const label = provider === undefined || provider === imagery.providerId ? imagery.label : '';

  // A provider with neither a notice nor a credit has nothing to credit.
  if (!notice && !text && links.length === 0) return null;

  return (
    <div className="border-t border-border pt-2 space-y-1" data-testid="about-map-imagery">
      <p className="text-sm font-medium">{t('dialogs.about.mapImagery.title')}</p>
      {label && (
        <p className="text-sm" data-testid="about-imagery-provider">
          {label}
        </p>
      )}
      {notice && (
        <p>
          {noticeUrl ? (
            <a
              href={noticeUrl}
              data-testid="about-imagery-notice-link"
              className="text-sm text-accent hover:underline"
              onClick={(e) => openExternal(e, noticeUrl)}
            >
              {notice}
            </a>
          ) : (
            <span className="text-sm">{notice}</span>
          )}
        </p>
      )}
      {links.length > 0 ? (
        <p className="flex flex-wrap gap-x-2 text-xs text-text-secondary" data-testid="about-imagery-sources">
          {links.map((link) => (
            <a
              key={link.url}
              href={link.url}
              className="hover:underline"
              onClick={(e) => openExternal(e, link.url)}
              data-testid={`about-imagery-source-link-${testIdPart(link.url)}`}
            >
              {link.label}
            </a>
          ))}
        </p>
      ) : (
        text && (
          // Rendered bare. An ArcGIS string already opens with "Source:", so
          // framing it ("Sources shown on the map: Source: Esri, ...") only
          // stutters, and it is not ours to reword.
          <p className="text-xs text-text-secondary" data-testid="about-imagery-sources">
            {text}
          </p>
        )
      )}
    </div>
  );
}

export default AboutMapImagery;
